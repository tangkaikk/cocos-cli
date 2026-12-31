import { createHash } from 'crypto';

export interface PinkTransport {
    /** Stable authenticated account identifier; never a caller-supplied game ID. */
    identity: string;
    request(path: string, body: unknown, signal: AbortSignal): Promise<unknown>;
}
export interface TransportOptions {
    baseUrl: string;
    accessToken: string;
    requireEncryption?: boolean;
}
export type PinkTransportFactory = (options: TransportOptions) => PinkTransport;
const slot = Symbol.for('cocos.web-upload-v2.transport');
const registry = globalThis as typeof globalThis & { [slot]?: PinkTransportFactory };

/** Register in the process executing builder hooks. The adapter owns handshake and envelopes.
 * It must not automatically replay POST requests, especially /upload-url and /context.
 */
export function setPinkTransportFactory(factory?: PinkTransportFactory): void {
    registry[slot] = factory;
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

/** Same request/envelope boundary as cocos-pal-sudv2's requestOpenPaasApi.
 * Retry decisions belong to the Web upload state machine, not this HTTP helper.
 */
export async function requestOpenPaasApi(baseUrl: string, accessToken: string, apiPath: string,
    body: string, signal: AbortSignal, headers: Record<string, string> = {}): Promise<OpenPaasResponse> {
    signal.throwIfAborted();
    const response = await fetch(`${baseUrl}${apiPath}`, {
        method: 'POST',
        headers: {
            'x-sud-at': accessToken,
            'x-sud-encrypt-request': 'true',
            ...headers,
        },
        body, signal, redirect: 'manual',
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

function postJsonEnvelope(options: TransportOptions, path: string, body: unknown, signal: AbortSignal) {
    return requestOpenPaasApi(options.baseUrl, options.accessToken, path, JSON.stringify(body), signal, {
        'Content-Type': 'application/json',
    });
}

export function createTransport(options: TransportOptions): PinkTransport {
    options = { ...options, baseUrl: options.baseUrl.trim().replace(/\/$/, ''), accessToken: options.accessToken.trim() };
    const url = new URL(options.baseUrl);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
        throw new Error('Pink API requires an HTTPS base URL without credentials');
    }
    if (registry[slot]) return registry[slot]!(options);
    if (options.requireEncryption) throw new Error('Pink session encryption requires a registered transport adapter');
    if (!options.accessToken) throw new Error('Missing Pink access token');
    return {
        // Conservative fallback: resume after token rotation requires an identity-aware adapter.
        identity: createHash('sha256').update(options.accessToken).digest('hex'),
        request: (path, body, signal) => postJsonEnvelope(options, path, body, signal),
    };
}

export async function api(transport: PinkTransport, path: string, body: unknown, signal: AbortSignal) {
    signal.throwIfAborted();
    const timeout = AbortSignal.timeout(60000);
    const combined = AbortSignal.any([signal, timeout]);
    let response: unknown;
    try { response = await transport.request('/api/game/web/package/v2/direct' + path, body, combined); }
    catch (error) {
        signal.throwIfAborted();
        if (error instanceof ProtocolError) throw error;
        // Transport exceptions may contain full URLs, request headers or decrypted bodies.
        throw new Error('Web V2 request failed; check connection or the configured transport. No automatic request replay.');
    }
    signal.throwIfAborted();
    // Also validate envelopes returned by an optional host adapter.
    return readEnvelope(response).data;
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
