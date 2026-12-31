import { promises as fs, createReadStream } from 'fs';
import { join } from 'path';
import { setTimeout as delay } from 'timers/promises';
import { api, deadline, decimalId, object, ApiOptions, tokenIdentity, normalizeApiOptions, ProtocolError } from './v2/api';
import { digest, RecordData, recordDir, save } from './v2/material';

interface Credential { upload_url: string; upload_headers: Record<string, string>; url_expires_at: string }
export interface UploadDependencies {
    put?: typeof put;
    sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
    now?: () => number;
}
const TERMINAL = ['UPLOAD_FAILED', 'PROCESSING_FAILED', 'REGISTRATION_FAILED', 'REGISTRATION_UNKNOWN', 'CANCELLED'];
const ACCEPTED = ['CONFIRMING', 'PROCESSING'];
const PART_UPLOAD_CONCURRENCY = 3;
class PutDeferred extends Error {}

export class UploadStateError extends Error {
    constructor(public readonly state: string, public readonly uploadId: string, code: unknown) {
        super(`Web V2 ${state} (${typeof code === 'string' ? code.replace(/[^A-Z0-9_]/g, '') : 'no code'}); retain upload ID ${uploadId}`);
    }
}

function credential(raw: unknown): Credential {
    const value = object(raw);
    const url = new URL(value.upload_url);
    if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Invalid COS HTTPS URL');
    deadline(value.url_expires_at);
    const headers: Record<string, string> = {};
    for (const [name, val] of Object.entries(object(value.upload_headers))) {
        if ((typeof val !== 'string' && !(typeof val === 'number' && Number.isFinite(val)))
            || /^x-sud-|^cookie$|^proxy-/i.test(name)) throw new Error('Invalid COS signed headers');
        headers[name] = String(val);
    }
    return { upload_url: value.upload_url, upload_headers: headers, url_expires_at: value.url_expires_at };
}

/** Read one part asynchronously, handling short reads and cancellation without blocking the host. */
export async function readPartBuffer(path: string, start: number, end: number, signal: AbortSignal): Promise<Buffer> {
    signal.throwIfAborted();
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) throw new Error('Invalid upload byte range');
    const file = await fs.open(path, 'r');
    try {
        const buffer = Buffer.alloc(end - start + 1);
        let offset = 0;
        while (offset < buffer.length) {
            signal.throwIfAborted();
            const { bytesRead } = await file.read(buffer, offset, Math.min(buffer.length - offset, 1024 * 1024), start + offset);
            if (!bytesRead) throw new Error('Unexpected end of prepared upload file');
            offset += bytesRead;
        }
        signal.throwIfAborted();
        return buffer;
    } finally { await file.close(); }
}

async function put(path: string, start: number, end: number, signed: Credential, signal: AbortSignal,
    buffered = false, beforeSend?: () => void): Promise<void> {
    const headers = { ...signed.upload_headers };
    const lengthHeader = Object.keys(headers).filter(name => name.toLowerCase() === 'content-length');
    if (lengthHeader.length > 1 || (lengthHeader.length === 1 && headers[lengthHeader[0]] !== String(end - start + 1))) {
        throw new Error('Signed Content-Length does not match upload byte range');
    }
    if (!lengthHeader.length) headers['Content-Length'] = String(end - start + 1);
    // Whole-file PUT remains streamed; only multipart uploads allocate one complete part.
    const buffer = buffered ? await readPartBuffer(path, start, end, signal) : undefined;
    signal.throwIfAborted();
    beforeSend?.();
    const stream = buffer ? undefined : createReadStream(path, { start, end, signal });
    try {
        const response = await fetch(signed.upload_url, {
            method: 'PUT', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(120000)]),
            headers,
            body: (buffer || stream) as unknown as BodyInit,
            ...(stream ? { duplex: 'half' } : {}),
        } as RequestInit);
        await response.body?.cancel();
        if (!response.ok) throw new ProtocolError(response.status);
    } finally { stream?.destroy(); }
}

/** Resumes only frozen ciphertext. No context fetch or encryption is allowed here. */
export async function uploadPrepared(base: string, buildId: string, apiOptions: ApiOptions,
    binding: { baseUrl: string; gameId: string; version: string }, signal: AbortSignal,
    dependencies: UploadDependencies = {}): Promise<Record<string, unknown>> {
    apiOptions = normalizeApiOptions(apiOptions);
    if (apiOptions.baseUrl !== binding.baseUrl) throw new Error('Upload API URL does not match prepared binding');
    const dir = recordDir(base, buildId);
    const lockPath = join(dir, 'upload.lock');
    // Exclusive across processes. A crash leaves a lock requiring explicit operator recovery.
    const lock = await fs.open(lockPath, 'wx', 0o600).catch(() => { throw new Error('Upload is locked; verify no uploader is running before removing upload.lock'); });
    try {
        await lock.writeFile(JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }));
        const record: RecordData = JSON.parse(await fs.readFile(join(dir, 'record.json'), 'utf8'));
        if (record.schema !== 1 || record.buildId !== buildId || record.identity !== tokenIdentity(apiOptions.accessToken) || record.baseUrl !== binding.baseUrl
            || record.request.game_id !== decimalId(binding.gameId) || record.request.type !== 'web-mobile'
            || record.request.metadata.version !== binding.version) throw new Error('Upload environment/account/game/version does not match prepared material');
        const path = join(dir, 'package.bin');
        if ((await fs.stat(path)).size !== record.request.file.file_size || await digest(path, 'sha256', signal) !== record.sha256) {
            throw new Error('Prepared upload ciphertext is missing or changed; rebuild required');
        }
        const now = dependencies.now || Date.now;
        const sleep = dependencies.sleep || (async (ms, s) => { await delay(ms, undefined, { signal: s }); });
        const send = dependencies.put || put;
        const wait = (value: unknown) => {
            const ms = typeof value === 'number' && Number.isFinite(value) ? Math.max(1000, value) : 3000;
            if (ms > 15 * 60 * 1000) throw new Error('Server requests a longer backoff; resume this upload later');
            return sleep(ms, signal);
        };
        const call = (endpoint: string, body: unknown) => api(apiOptions, endpoint, body, signal);
        const signatures = new Map<number, Credential>();
        const multipart = record.request.mode === 'presigned_multipart';
        const parts = record.request.file.parts || [];
        const remember = async (response: Record<string, any>, initial: boolean, requested?: number[]) => {
            const id = decimalId(response.upload_package_id);
            if (initial) { record.uploadId = id; await save(dir, record); }
            if (id !== record.uploadId || response.mode !== record.request.mode) throw new Error('Upload signature binding mismatch');
            deadline(response.upload_deadline); deadline(response.confirm_deadline);
            if (deadline(response.confirm_deadline) < deadline(response.upload_deadline)) throw new Error('Invalid upload windows');
            if (initial) {
                record.uploadDeadline = response.upload_deadline;
                record.confirmDeadline = response.confirm_deadline;
                await save(dir, record);
            } else if (record.uploadDeadline !== response.upload_deadline || record.confirmDeadline !== response.confirm_deadline) {
                throw new Error('Refresh changed upload deadlines');
            }
            if (multipart) {
                if (response.chunk_size !== record.chunkSize || response.part_count !== parts.length || !Array.isArray(response.part_urls)) throw new Error('Invalid multipart plan');
                const seen = new Set<number>();
                for (const raw of response.part_urls) {
                    const n = raw.part_number;
                    if (!parts.some(p => p.part_number === n) || seen.has(n) || (requested && !requested.includes(n))) throw new Error('Invalid signed part number');
                    seen.add(n); signatures.set(n, credential(raw));
                }
                if (initial && seen.size !== parts.length) throw new Error('Initial signatures missing parts');
            } else signatures.set(0, credential(response));
            for (const signed of signatures.values()) {
                if (deadline(signed.url_expires_at) > deadline(response.upload_deadline)) throw new Error('Signed URL exceeds upload deadline');
            }
        };
        if (!record.uploadId) {
            if (record.initialSent) throw new Error('Initial signing outcome unknown; do not replay. Rebuild to create new material.');
            for (let attempt = 0; ; attempt++) {
                signal.throwIfAborted();
                record.initialSent = true;
                await save(dir, record); // Persist before sending a non-idempotent request.
                try { await remember(await call('/upload-url', record.request), true); break; }
                catch (error) {
                    if (!(error instanceof ProtocolError) || error.code !== 48014 || record.uploadId) throw error;
                    record.initialSent = false;
                    await save(dir, record);
                    if (attempt >= 2) throw error;
                    await wait(error.data.retry_after_ms);
                }
            }
        }
        const body = { upload_package_id: record.uploadId };
        const succeeded = async (raw: unknown) => {
            const result = object(raw);
            decimalId(result.package_id);
            if (result.game_id !== record.request.game_id || result.code_version !== record.request.code_version
                || result.type !== 'web-mobile' || result.version !== record.request.metadata.version) throw new Error('Registered package binding mismatch');
            record.state = 'SUCCEEDED';
            record.result = { package_id: result.package_id, game_id: result.game_id, code_version: result.code_version, type: result.type, version: result.version };
            await save(dir, record);
            return record.result;
        };
        let completeFailed = false;
        let failures = 0;
        const until = now() + 15 * 60 * 1000;
        for (let iteration = 0; iteration < 300 && now() < until; iteration++) {
            signal.throwIfAborted();
            let snapshot: Record<string, any>;
            try { snapshot = await call('/status', body); }
            catch (error) {
                if (signal.aborted) throw error;
                if (error instanceof ProtocolError && ![429, 500, 502, 503, 504, 48012].includes(error.code)) throw error;
                if (++failures > 3) throw new Error('Status unavailable; resume later using the same build reference');
                await wait(error instanceof ProtocolError ? error.data.retry_after_ms : undefined); continue;
            }
            if (decimalId(snapshot.upload_package_id) !== record.uploadId) throw new Error('Status upload ID mismatch');
            const state = snapshot.state;
            if (typeof state !== 'string') throw new Error('Invalid Web V2 state');
            if ((ACCEPTED.includes(record.state || '') || record.state === 'SUCCEEDED') && state === 'WAIT_UPLOAD') {
                throw new Error('Accepted upload regressed to WAIT_UPLOAD; automatic work stopped');
            }
            record.state = state;
            await save(dir, record);
            if (state === 'SUCCEEDED') {
                return await succeeded(snapshot.result);
            }
            if (TERMINAL.includes(state)) throw new UploadStateError(state, record.uploadId!, snapshot.error_code);
            if (ACCEPTED.includes(state)) {
                if (snapshot.next_action !== 'POLL_STATUS') throw new Error('Unexpected next_action for accepted upload');
                await wait(snapshot.retry_after_ms); continue;
            }
            if (state !== 'WAIT_UPLOAD' || snapshot.next_action !== 'UPLOAD') throw new Error('Unknown Web V2 state/action; automatic work stopped');
            if (!record.uploadDeadline || !record.confirmDeadline) throw new Error('Upload deadlines unavailable; retain upload ID for investigation');
            if (now() >= deadline(record.confirmDeadline)) throw new Error('Confirmation deadline expired; resume status later or rebuild');
            let missing: number[] = [];
            if (multipart) {
                let progress: Record<string, any>;
                try { progress = await call('/part/progress', body); }
                catch (error) {
                    if (error instanceof ProtocolError && (error.data.next_action === 'POLL_STATUS' || error.code === 48012) && ++failures <= 3) {
                        await wait(error.data.retry_after_ms); continue;
                    }
                    throw error;
                }
                if (decimalId(progress.upload_package_id) !== record.uploadId || progress.state !== 1 || progress.part_count !== parts.length
                    || !Array.isArray(progress.missing_parts) || !Array.isArray(progress.uploaded_parts)) throw new Error('Invalid multipart progress');
                missing = progress.missing_parts;
                const uploaded = progress.uploaded_parts.map((p: any) => {
                    if (typeof p.etag !== 'string' || !p.etag) throw new Error('Missing uploaded part ETag');
                    return p.part_number;
                });
                const all = [...missing, ...uploaded];
                if (all.length !== parts.length || new Set(all).size !== parts.length || all.some(n => !Number.isInteger(n) || n < 1 || n > parts.length)
                    || missing.some((n, i) => i > 0 && n <= missing[i - 1])) throw new Error('Incomplete multipart progress');
            } else if (!record.wholeUploaded && !record.wholeAttempted) missing = [0];
            if (missing.length) {
                if (now() >= deadline(record.uploadDeadline)) throw new Error('Upload deadline expired with missing data; no further PUT/refresh allowed');
                const expired = missing.filter(n => !signatures.has(n) || deadline(signatures.get(n)!.url_expires_at) <= now() + 5000);
                if (expired.length) {
                    for (const n of expired) signatures.delete(n);
                    try {
                        await remember(await call('/upload-url/refresh', { ...body,
                            ...(multipart ? { parts: expired.map(n => parts[n - 1]) } : {}) }), false, expired);
                    } catch (error) {
                        if (error instanceof ProtocolError && error.data.next_action === 'POLL_STATUS') { await wait(error.data.retry_after_ms); continue; }
                        if (error instanceof ProtocolError && error.code === 48012 && ++failures <= 3) { await wait(error.data.retry_after_ms); continue; }
                        throw error;
                    }
                    // An empty/subset refresh response requires another authoritative progress check.
                    if (expired.some(n => !signatures.has(n) || deadline(signatures.get(n)!.url_expires_at) <= now())) { await wait(undefined); continue; }
                }
                let next = 0;
                let stopped = false;
                const errors: { error: unknown; signed: Credential }[] = [];
                const worker = async () => {
                    while (!stopped && next < missing.length) {
                        const n = missing[next++];
                        const signed = signatures.get(n)!;
                        const beforeSend = () => {
                            signal.throwIfAborted();
                            if (stopped || now() >= deadline(record.uploadDeadline) || now() >= deadline(signed.url_expires_at)) {
                                throw new PutDeferred();
                            }
                        };
                        try {
                            beforeSend();
                            if (!multipart) { record.wholeAttempted = true; await save(dir, record); }
                            const start = multipart ? (n - 1) * record.chunkSize : 0;
                            const end = multipart ? Math.min(start + record.chunkSize, record.request.file.file_size) - 1 : record.request.file.file_size - 1;
                            await send(path, start, end, signed, signal, multipart, beforeSend);
                            signal.throwIfAborted();
                            if (!multipart) { record.wholeUploaded = true; await save(dir, record); }
                        } catch (error) {
                            stopped = true; // Stop taking new parts; drain all already-started requests.
                            if (!(error instanceof PutDeferred)) errors.push({ error, signed });
                        }
                    }
                };
                const settled = await Promise.allSettled(Array.from({ length: Math.min(missing.length, multipart ? PART_UPLOAD_CONCURRENCY : 1) }, worker));
                signal.throwIfAborted();
                for (const result of settled) if (result.status === 'rejected') throw result.reason;
                for (const { error, signed } of errors) {
                    // A 403 alone is not proof of expiry. Never loop refreshing permission errors.
                    if (error instanceof ProtocolError && error.code === 403 && now() < deadline(signed.url_expires_at)) throw error;
                }
                failures += errors.length;
                if (failures > 3) throw new Error('COS upload interrupted; resume the same build reference');
                // Only now may status/progress/refresh/complete run; none races with a PUT.
                continue;
            }
            if (completeFailed) { if (++failures > 3) throw new Error('Confirmation outcome unresolved; resume status later'); await wait(undefined); }
            signal.throwIfAborted();
            if (now() >= deadline(record.confirmDeadline)) throw new Error('Confirmation deadline expired');
            let response: Record<string, any>;
            try {
                // Next iteration always reads authoritative status, including after a lost reply.
                response = await call('/complete', body);
            } catch (error) {
                signal.throwIfAborted();
                if (error instanceof ProtocolError && error.data.next_action === 'POLL_STATUS') { await wait(error.data.retry_after_ms); continue; }
                if (error instanceof ProtocolError && ![429, 500, 502, 503, 504, 48012].includes(error.code)) throw error;
                completeFailed = true;
                continue;
            }
            if (decimalId(response.upload_package_id) !== record.uploadId) throw new Error('Complete upload ID mismatch');
            if (typeof response.state !== 'string') throw new Error('Invalid complete state');
            record.state = response.state;
            await save(dir, record);
            if (response.state === 'SUCCEEDED') return await succeeded(response.result);
            if (TERMINAL.includes(response.state)) throw new UploadStateError(response.state, record.uploadId!, response.error_code);
            if (ACCEPTED.includes(response.state)) {
                if (response.next_action !== 'POLL_STATUS') throw new Error('Unexpected complete next_action');
                completeFailed = false;
                await wait(response.retry_after_ms);
            } else if (response.state === 'WAIT_UPLOAD' && response.next_action === 'UPLOAD') {
                completeFailed = true;
            } else throw new Error('Unknown complete state/action; automatic work stopped');
        }
        throw new Error('Upload remains pending; resume later with the same build reference');
    } finally { await lock.close(); await fs.rm(lockPath, { force: true }); }
}
