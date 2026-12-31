import { join } from 'path';
import { IOptions } from './type';
import builderConfig from '../../../share/builder-config';
import { api, createTransport, decimalId, PinkTransport } from '../../web-common/v2/transport';
import { Context, parseContext, prepare } from '../../web-common/v2/material';
import { uploadPrepared, UploadStateError } from '../../web-common/v2/upload';

interface Task { break?: (...args: any[]) => any; buildExitRes: { custom: Record<string, any> } }
interface Runtime { controller: AbortController; transport: PinkTransport; baseUrl: string; context?: Context; key?: Buffer; buildId?: string; restore: () => void }
const runtimes = new WeakMap<object, Runtime>();
const handoffs = new Map<string, { owner: object; transport: PinkTransport; baseUrl: string }>();
const endpoints = { dev: 'https://dev-agent-api.s00.tech', fat: 'https://fat-agent-api.s00.tech', prod: 'https://cn-000-agent-api.s01.tech' };
const cacheRoot = () => join(builderConfig.projectTempDir, 'web-upload-v2');

/** Keep token/environment precedence aligned with cocos-pal-sudv2/common.ts. */
export function resolveAccessToken(options: IOptions): string {
    return String(options.accessToken || process.env.OPENPAAS_ACCESS_TOKEN || process.env.SUD_ACCESS_TOKEN || '').trim();
}

export function resolveUploadBaseUrl(options: IOptions): string {
    const custom = String(options.uploadBaseUrl || process.env.OPENPAAS_UPLOAD_BASE_URL || '').trim();
    if (custom) return custom.replace(/\/$/, '');
    const valid = (value: unknown): value is keyof typeof endpoints => value === 'dev' || value === 'fat' || value === 'prod';
    const env = [options.uploadEnv, process.env.OPENPAAS_UPLOAD_ENV, process.env.SUD_UPLOAD_ENV].find(valid) || 'prod';
    return endpoints[env];
}

function runtime(task: Task, options: IOptions): Runtime {
    const existing = runtimes.get(task);
    if (existing) return existing;
    const baseUrl = resolveUploadBaseUrl(options);
    const accessToken = resolveAccessToken(options);
    delete options.accessToken;
    delete options.encryptKey;
    const handoff = options.uploadBuildId && handoffs.get(options.uploadBuildId);
    const transport = handoff && handoff.baseUrl === baseUrl && !accessToken
        ? handoff.transport : createTransport({ baseUrl, accessToken, requireEncryption: options.requireSessionEncryption });
    if (!transport.identity) throw new Error('Pink transport must identify the authenticated account');
    const controller = new AbortController();
    const original = task.break;
    if (original) task.break = function (...args) { controller.abort(); return original.apply(this, args); };
    const value = { controller, transport, baseUrl, restore: () => { if (original) task.break = original; } };
    runtimes.set(task, value);
    return value;
}

export function cleanup(task: Task): void {
    const value = runtimes.get(task);
    if (value) {
        value.key?.fill(0); value.controller.abort(); value.restore(); runtimes.delete(task);
        if (value.buildId && handoffs.get(value.buildId)?.owner === task) handoffs.delete(value.buildId);
    }
}

export async function begin(task: Task, options: IOptions): Promise<void> {
    if (!options.uploadEnabled) return;
    delete options.uploadBuildId;
    decimalId(options.appid);
    if (!options.versionName?.trim()) throw new Error('Missing Web package version');
    if (options.entryPath && options.entryPath !== 'index.html') throw new Error('This Web Mobile template currently requires entryPath=index.html');
    const value = runtime(task, options);
    const response = await api(value.transport, '/context', { game_id: options.appid, type: 'web-mobile' }, value.controller.signal);
    const parsed = parseContext(response);
    value.context = parsed.context;
    value.key = parsed.key;
    options.codeVersion = parsed.context.code_version;
}

export async function freeze(task: Task, root: string, options: IOptions): Promise<void> {
    if (!options.uploadEnabled) return;
    const value = runtimes.get(task);
    if (!value?.context || !value.key) throw new Error('Missing Web V2 build context; rebuild required');
    const token = options.bridgeBuildToken;
    if (!token || !/^[a-f0-9]{64}$/.test(token)) throw new Error('Missing Bridge build token');
    try {
        const record = await prepare(root, cacheRoot(), value.context, value.key, {
            identity: value.transport.identity, baseUrl: value.baseUrl, gameId: options.appid!,
            version: options.versionName!, token, entryPath: options.entryPath || 'index.html',
        }, value.controller.signal);
        options.uploadBuildId = record.buildId;
        value.buildId = record.buildId;
        handoffs.set(record.buildId, { owner: task, transport: value.transport, baseUrl: value.baseUrl });
        task.buildExitRes.custom = { ...task.buildExitRes.custom, upload: { prepared: true, buildId: record.buildId, codeVersion: record.request.code_version } };
    } finally { value.key.fill(0); delete value.key; delete options.bridgeBuildToken; }
}

export async function upload(task: Task, options: IOptions): Promise<void> {
    if (!options.uploadEnabled || !options.uploadBuildId) throw new Error('Enable uploadEnabled and rebuild before Web V2 upload');
    const value = runtime(task, options);
    task.buildExitRes.custom = { ...task.buildExitRes.custom, upload: { pending: true, success: false, buildId: options.uploadBuildId } };
    try {
        const result = await uploadPrepared(cacheRoot(), options.uploadBuildId, value.transport, {
            baseUrl: value.baseUrl, gameId: options.appid!, version: options.versionName!,
        }, value.controller.signal);
        task.buildExitRes.custom.upload = { pending: false, success: true, buildId: options.uploadBuildId, result };
    } catch (error) {
        task.buildExitRes.custom.upload = error instanceof UploadStateError
            ? { pending: false, success: false, state: error.state, uploadId: error.uploadId, buildId: options.uploadBuildId }
            : { pending: true, success: false, buildId: options.uploadBuildId, resumable: true };
        throw error;
    }
}
