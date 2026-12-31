import { createCipheriv, createHash, randomBytes, randomUUID } from 'crypto';
import { createReadStream, createWriteStream } from 'fs';
import { promises as fs } from 'fs';
import { join } from 'path';
import { Readable, Transform } from 'stream';
import { pipeline } from 'stream/promises';
import JsZip from 'jszip';
import { crc_64_xz } from 'js-crc/models';
import { decimalId, object, positive } from './transport';

export interface Context {
    code_version: string; policy_version: string; max_file_size_bytes: number;
    upload_config: { chunk_size: number; chunk_threshold: number };
    multipart_checksum: 'MD5' | 'CRC64_ECMA';
}
export interface RecordData {
    schema: 1; buildId: string; identity: string; baseUrl: string;
    request: { game_id: string; type: 'web-mobile'; code_version: string; policy_version: string;
        mode: 'presigned_put' | 'presigned_multipart';
        file: { file_size: number; checksum: { algorithm: string; encoding: string; value: string };
            part_count?: number; parts?: { part_number: number; md5: string }[] };
        metadata: { version: string; web_token_hash: string; plain_md5: string; entry_path: string } };
    chunkSize: number; sha256: string; initialSent?: boolean; uploadId?: string;
    uploadDeadline?: string; confirmDeadline?: string; wholeAttempted?: boolean; wholeUploaded?: boolean;
    state?: string; result?: Record<string, unknown>;
}

export function parseContext(raw: unknown): { context: Context; key: Buffer } {
    const value = object(raw);
    if (typeof value.secret !== 'string' || !/^[a-f0-9]{64}$/.test(value.secret)) throw new Error('Invalid Web V2 secret');
    if (typeof value.policy_version !== 'string' || !value.policy_version) throw new Error('Missing policy version');
    if (!['MD5', 'CRC64_ECMA'].includes(value.multipart_checksum)) throw new Error('Unsupported multipart checksum');
    const config = object(value.upload_config);
    return { key: Buffer.from(value.secret, 'hex'), context: {
        code_version: decimalId(value.code_version), policy_version: value.policy_version,
        max_file_size_bytes: positive(value.max_file_size_bytes), multipart_checksum: value.multipart_checksum,
        upload_config: { chunk_size: positive(config.chunk_size), chunk_threshold: positive(config.chunk_threshold) },
    } };
}

export function validatePath(path: string): void {
    if (!path || path.length > 480 || /[\\:\x00-\x1f\x7f]/.test(path) || path.split('/').some(p => !p || p === '.' || p === '..')) {
        throw new Error('Invalid Web ZIP entry path');
    }
    if (Buffer.byteLength(path, 'utf8') > 900) throw new Error('Web ZIP object path is too long');
}

export function recordDir(base: string, id: string): string {
    if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id)) throw new Error('Invalid upload build reference');
    return join(base, id);
}

export async function save(dir: string, record: RecordData): Promise<void> {
    const tmp = join(dir, `${randomUUID()}.tmp`);
    await fs.writeFile(tmp, JSON.stringify(record), { mode: 0o600, flag: 'wx' });
    try { await fs.rename(tmp, join(dir, 'record.json')); }
    finally { await fs.rm(tmp, { force: true }); }
}

export async function digest(path: string, algorithm = 'sha256', signal?: AbortSignal, start?: number, end?: number): Promise<string> {
    const hash = createHash(algorithm);
    for await (const chunk of createReadStream(path, { signal, start, end })) hash.update(chunk);
    return hash.digest('hex');
}

export async function prepare(root: string, base: string, context: Context, key: Buffer,
    binding: { identity: string; baseUrl: string; gameId: string; version: string; token: string; entryPath: string },
    signal: AbortSignal): Promise<RecordData> {
    const buildId = randomUUID();
    const dir = recordDir(base, buildId);
    const zipPath = join(dir, 'source.zip');
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const zip = new JsZip();
    const names = new Set<string>();
    let bytes = 0;
    let files = 0;
    let foundEntry = false;
    validatePath(binding.entryPath);
    const visit = async (path: string, prefix: string) => {
        for (const entry of await fs.readdir(path, { withFileTypes: true })) {
            signal.throwIfAborted();
            if (!prefix && ['dist', 'temp', '.cache', 'compile-config.json', 'cocos.compile.config.json'].includes(entry.name)) continue;
            const name = prefix + entry.name;
            validatePath(name);
            const normalized = name.normalize('NFC');
            if (names.has(normalized)) throw new Error('Duplicate normalized ZIP entry');
            names.add(normalized);
            if (names.size > 4096) throw new Error('Web ZIP exceeds 4096 entries');
            const full = join(path, entry.name);
            const stat = await fs.lstat(full);
            if (stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory())) throw new Error('Web ZIP only supports regular files/directories');
            if (stat.isDirectory()) { zip.folder(name); await visit(full, name + '/'); }
            else {
                files++;
                bytes += stat.size;
                if (bytes > 512 * 1024 * 1024) throw new Error('Web ZIP uncompressed data exceeds 512 MiB');
                if (name === binding.entryPath) foundEntry = true;
                // Lazy streams avoid opening thousands of file descriptors at once.
                zip.file(name, Readable.from((async function* () { yield* createReadStream(full, { signal }); })()), { createFolders: false });
            }
        }
    };
    try {
        await visit(root, '');
        if (!files || !foundEntry) throw new Error('Web ZIP entry HTML is missing');
        let zipSize = 0;
        const limit = new Transform({ transform(chunk, _encoding, callback) {
            zipSize += chunk.length;
            callback(zipSize > context.max_file_size_bytes
                ? new Error(`ZIP exceeds maxFileSizeBytes: ${zipSize} > ${context.max_file_size_bytes}`) : null, chunk);
        } });
        await pipeline(zip.generateNodeStream({ streamFiles: true, compression: 'DEFLATE' }), limit,
            createWriteStream(zipPath, { mode: 0o600 }), { signal });
        const plainMd5 = await digest(zipPath, 'md5', signal);
        const iv = randomBytes(12);
        const cipher = createCipheriv('aes-256-gcm', key, iv);
        const encrypted = join(dir, 'package.bin');
        await fs.writeFile(encrypted, iv, { mode: 0o600 });
        await pipeline(createReadStream(zipPath), cipher, createWriteStream(encrypted, { flags: 'a' }), { signal });
        await fs.appendFile(encrypted, cipher.getAuthTag());
        const size = (await fs.stat(encrypted)).size;
        const multipart = size > context.upload_config.chunk_threshold;
        const count = Math.ceil(size / context.upload_config.chunk_size);
        if (multipart && count > 10000) throw new Error('Too many COS parts');
        const parts: { part_number: number; md5: string }[] = [];
        if (multipart) for (let i = 0; i < count; i++) {
            parts.push({ part_number: i + 1, md5: await digest(encrypted, 'md5', signal,
                i * context.upload_config.chunk_size, Math.min(size, (i + 1) * context.upload_config.chunk_size) - 1) });
        }
        const crc = multipart && context.multipart_checksum === 'CRC64_ECMA';
        let checksum: string;
        if (crc) {
            const hash = crc_64_xz.create(); // COS reflected ECMA polynomial (CRC-64/XZ).
            for await (const chunk of createReadStream(encrypted, { signal })) hash.update(chunk);
            checksum = BigInt('0x' + hash.hex()).toString(10);
        } else checksum = await digest(encrypted, 'md5', signal);
        const record: RecordData = { schema: 1, buildId, identity: binding.identity, baseUrl: binding.baseUrl,
            chunkSize: context.upload_config.chunk_size, sha256: await digest(encrypted, 'sha256', signal),
            request: { game_id: decimalId(binding.gameId), type: 'web-mobile', code_version: context.code_version,
                policy_version: context.policy_version, mode: multipart ? 'presigned_multipart' : 'presigned_put',
                file: { file_size: size, checksum: { algorithm: crc ? 'CRC64_ECMA' : 'MD5', encoding: crc ? 'DECIMAL' : 'HEX', value: checksum },
                    ...(multipart ? { parts, part_count: count } : {}) },
                metadata: { version: binding.version, entry_path: binding.entryPath, plain_md5: plainMd5,
                    web_token_hash: createHash('sha256').update(binding.token, 'utf8').digest('hex') } } };
        signal.throwIfAborted();
        await save(dir, record);
        return record;
    } finally {
        key.fill(0);
        await fs.rm(zipPath, { force: true });
    }
}
