import { createHash } from 'crypto';

/** Request credentials are held in memory only, never persisted with upload records. */
export interface ApiOptions {
    baseUrl: string;
    accessToken: string;
}

export class ProtocolError extends Error {
    constructor(public readonly code: number, public readonly data: Record<string, unknown> = {}) {
        // Do not include server messages or bodies: they can contain credentials/URLs.
        super(`Web V2 API error ${code}`);
    }
}

export class UploadHttpError extends ProtocolError {
    constructor(public readonly status: number, public readonly retryAfter: string | null) {
        const seconds = retryAfter && /^\d+(\.\d+)?$/.test(retryAfter) ? Number(retryAfter) * 1000 : NaN;
        const ms = Number.isFinite(seconds) ? seconds : retryAfter ? Date.parse(retryAfter) - Date.now() : NaN;
        super(status, Number.isFinite(ms) ? { retry_after_ms: Math.max(0, ms) } : {});
        this.message = `Web V2 request failed: HTTP ${status}`;
    }
}

export function object(value: unknown): Record<string, any> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error('Invalid Web V2 response');
    }
    return value as Record<string, any>;
}

interface OpenPaasResponse {
    ret_code: number;
    ret_msg?: string;
    data: Record<string, any>;
}

function readEnvelope(response: unknown): OpenPaasResponse {
    const envelope = object(response);
    if (typeof envelope.ret_code !== 'number') throw new Error('Missing Web V2 ret_code');
    if (envelope.ret_code !== 0) {
        throw new ProtocolError(envelope.ret_code, envelope.data ? object(envelope.data) : {});
    }
    return { ret_code: 0, ret_msg: envelope.ret_msg, data: object(envelope.data) };
}

/** Unified JSON request/envelope boundary, following cocos-pal-sudv2's requestOpenPaasApi.
 * Retry decisions belong to the Web upload state machine, not this HTTP helper.
 */
export async function requestOpenPaasApi(baseUrl: string, accessToken: string, apiPath: string,
    body: unknown, signal: AbortSignal): Promise<OpenPaasResponse> {
    signal.throwIfAborted();
    const response = await fetch(`${baseUrl}${apiPath}`, {
        method: 'POST',
        headers: {
            'x-sud-at': accessToken,
            'x-sud-encrypt-request': 'true',
            'Content-Type': 'application/json',
        },
        body: JSON.stringify(body), signal, redirect: 'manual',
    });
    signal.throwIfAborted();
    if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
        throw new Error('Pink request was redirected; access token was not forwarded');
    }
    if (!response.ok) throw new UploadHttpError(response.status, response.headers?.get('retry-after') || null);
    let envelope: unknown;
    try { envelope = await response.json(); }
    catch { throw new Error('Invalid Web V2 JSON response'); }
    signal.throwIfAborted();
    return readEnvelope(envelope);
}

export function normalizeApiOptions(options: ApiOptions): ApiOptions {
    options = { ...options, baseUrl: options.baseUrl.trim().replace(/\/$/, ''), accessToken: options.accessToken.trim() };
    const url = new URL(options.baseUrl);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
        throw new Error('Pink API requires an HTTPS base URL without credentials');
    }
    if (!options.accessToken) throw new Error('Missing Pink access token');
    return options;
}

/** Token rotation cannot establish account continuity; reject resume with a different token. */
export function tokenIdentity(accessToken: string): string {
    return createHash('sha256').update(accessToken.trim()).digest('hex');
}

export async function api(options: ApiOptions, path: string, body: unknown, signal: AbortSignal) {
    signal.throwIfAborted();
    const { baseUrl, accessToken } = normalizeApiOptions(options);
    const timeout = AbortSignal.timeout(60000);
    const combined = AbortSignal.any([signal, timeout]);
    let response: OpenPaasResponse;
    try { response = await requestOpenPaasApi(baseUrl, accessToken, '/api/game/web/package/v2/direct' + path, body, combined); }
    catch (error) {
        signal.throwIfAborted();
        if (error instanceof ProtocolError) throw error;
        // Network exceptions may contain full URLs or request headers.
        throw new Error('Web V2 request failed; check connection. No automatic request replay.');
    }
    signal.throwIfAborted();
    return response.data;
}

export function decimalId(value: unknown): string {
    if (typeof value !== 'string' || !/^[1-9]\d{0,18}$/.test(value) || BigInt(value) > 9223372036854775807n) {
        throw new Error('Web V2 IDs must be positive decimal int64 strings');
    }
    return value;
}

export function positive(value: unknown): number {
    if (!Number.isSafeInteger(value) || (value as number) <= 0) throw new Error('Invalid Web V2 size/count');
    return value as number;
}

export function deadline(value: unknown): number {
    const time = typeof value === 'string' ? Date.parse(value) : NaN;
    if (!Number.isFinite(time)) throw new Error('Invalid Web V2 deadline');
    return time;
}
