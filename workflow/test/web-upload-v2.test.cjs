const assert = require('node:assert/strict');
const { test, afterEach } = require('node:test');
const originalFetch = global.fetch;
afterEach(() => { global.fetch = originalFetch; });
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createDecipheriv, createHash } = require('node:crypto');
require('ts-node').register({ transpileOnly: true });
const { prepare, parseContext, recordDir, save } = require('../../src/core/builder/platforms/web-common/v2/material.ts');
const { uploadPrepared, readPartBuffer } = require('../../src/core/builder/platforms/web-common/v2/upload.ts');
const { api, normalizeApiOptions, tokenIdentity, requestOpenPaasApi, decimalId, ProtocolError, UploadHttpError } = require('../../src/core/builder/platforms/web-common/v2/api.ts');
const { crc_64_xz } = require('js-crc/models');
const JsZip = require('jszip');
const binding = { identity: tokenIdentity('test'), baseUrl: 'https://pink.example', gameId: '9007199254740993', version: '1.0', token: 'ab'.repeat(32), entryPath: 'index.html' };
const context = { code_version: '9007199254740994', policy_version: '1', max_file_size_bytes: 1e6,
    upload_config: { chunk_size: 64, chunk_threshold: 1e6 }, multipart_checksum: 'CRC64_ECMA' };
const now = Date.parse('2026-12-31T00:00:00Z');
const iso = delta => new Date(now + delta).toISOString();
async function fixture(t, multipart = false, chunkSize = 64) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'web-v2-test-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const source = path.join(root, 'source');
    const base = path.join(root, 'cache');
    await fs.mkdir(source);
    await fs.writeFile(path.join(source, 'index.html'), '<html><script>hello()</script></html>');
    await fs.writeFile(path.join(source, 'cocos.compile.config.json'), 'MUST_NOT_BE_IN_ZIP');
    const key = Buffer.alloc(32, 5);
    const config = { ...context, upload_config: { ...context.upload_config, chunk_size: chunkSize, chunk_threshold: multipart ? 1 : 1e6 } };
    const record = await prepare(source, base, config, key, binding, new AbortController().signal);
    assert(key.every(x => x === 0));
    return { source, base, record, dir: recordDir(base, record.buildId), config };
}
function signature(record, expires = 50000, selected) {
    const credential = n => ({ upload_url: `https://cos.example/part-${n}?signature=private`, upload_headers: {
        'Content-Type': 'application/octet-stream',
        'Content-MD5': Buffer.from(n ? record.request.file.parts[n - 1].md5 : record.request.file.checksum.value, 'hex').toString('base64'),
    }, url_expires_at: iso(expires) });
    return { upload_package_id: '123', mode: record.request.mode, upload_deadline: iso(60000), confirm_deadline: iso(120000),
        ...(record.request.mode === 'presigned_put' ? credential(0) : { chunk_size: record.chunkSize, part_count: record.request.file.parts.length,
            part_urls: (selected || record.request.file.parts.map(p => p.part_number)).map(n => ({ part_number: n, ...credential(n) })) }) };
}
function status(state = 'WAIT_UPLOAD') {
    return { upload_package_id: '123', state, next_action: state === 'WAIT_UPLOAD' ? 'UPLOAD' : 'POLL_STATUS', retry_after_ms: 1,
        ...(state === 'SUCCEEDED' ? { result: { package_id: '456', game_id: binding.gameId, type: 'web-mobile', version: binding.version, code_version: context.code_version } } : {}) };
}
const deps = { now: () => now, sleep: async () => {} };
function mockApi(fn) {
    const fallback = global.fetch;
    global.fetch = async (url, init) => {
        if (!String(url).startsWith(binding.baseUrl + '/')) return fallback(url, init);
        const data = await fn(String(url).split('/direct')[1], JSON.parse(init.body), init.signal);
        return { ok: true, status: 200, json: async () => ({ ret_code: 0, data }) };
    };
    return normalizeApiOptions({ baseUrl: binding.baseUrl, accessToken: 'test' });
}
function request(options, path, body, signal) {
    return requestOpenPaasApi(options.baseUrl, options.accessToken, path, body, signal);
}

test('AES-256-GCM layout, ZIP exclusions, key wipe and ZIP-size boundary', async t => {
    const f = await fixture(t);
    const encrypted = await fs.readFile(path.join(f.dir, 'package.bin'));
    const decipher = createDecipheriv('aes-256-gcm', Buffer.alloc(32, 5), encrypted.subarray(0, 12));
    decipher.setAuthTag(encrypted.subarray(-16));
    const plain = Buffer.concat([decipher.update(encrypted.subarray(12, -16)), decipher.final()]);
    const zip = await JsZip.loadAsync(plain);
    assert.deepEqual(Object.keys(zip.files), ['index.html']);
    assert.match(await zip.file('index.html').async('string'), /hello/);
    const exact = { ...context, max_file_size_bytes: plain.length };
    const r = await prepare(f.source, f.base, exact, Buffer.alloc(32, 6), binding, new AbortController().signal);
    assert.equal(r.request.file.file_size, plain.length + 28);
    await assert.rejects(prepare(f.source, f.base, { ...exact, max_file_size_bytes: plain.length - 1 }, Buffer.alloc(32, 6), binding, new AbortController().signal), /ZIP exceeds maxFileSizeBytes/);
    const stored = await fs.readFile(path.join(f.dir, 'record.json'), 'utf8');
    assert(!stored.includes(binding.token));
    assert(!stored.includes('secret'));
});

test('COS CRC64 fixture and lossless int64 IDs', () => {
    assert.equal(crc_64_xz('123456789'), '995dc9bbdf1939fa');
    assert.equal(decimalId('9007199254740993'), '9007199254740993');
    for (const id of [9007199254740993, '01', '0', '9223372036854775808']) assert.throws(() => decimalId(id));
    assert.throws(() => parseContext({ ...context, secret: 'bad' }), /secret/);
});

test('whole upload lost PUT and complete replies reconcile without replaying bytes', async t => {
    const f = await fixture(t);
    let complete = false, puts = 0;
    const calls = [];
    const tr = mockApi(async (endpoint, body) => {
        calls.push(endpoint);
        if (endpoint === '/upload-url') { assert.deepEqual(body, f.record.request); return signature(f.record); }
        assert.deepEqual(body, { upload_package_id: '123' });
        if (endpoint === '/status') return status(complete ? 'SUCCEEDED' : 'WAIT_UPLOAD');
        if (endpoint === '/complete') { complete = true; throw new Error('reply lost'); }
        throw new Error(endpoint);
    });
    const result = await uploadPrepared(f.base, f.record.buildId, tr, binding, new AbortController().signal, { ...deps, put: async () => { puts++; throw new Error('PUT reply lost'); } });
    assert.equal(result.package_id, '456'); assert.equal(puts, 1);
    assert.equal(calls.filter(x => x === '/upload-url').length, 1);
    const stored = await fs.readFile(path.join(f.dir, 'record.json'), 'utf8');
    assert(!stored.includes('signature=private'));
});

test('multipart refresh only missing parts, lost reply reconciles and accepted state only polls', async t => {
    const f = await fixture(t, true);
    const uploaded = new Set([1]);
    const puts = [], refreshes = [];
    let completed = false, acceptedPolls = 0;
    const tr = mockApi(async (endpoint, body) => {
        if (endpoint === '/upload-url') return signature(f.record, 1000);
        if (endpoint === '/status') return status(completed ? (++acceptedPolls === 1 ? 'PROCESSING' : 'SUCCEEDED') : 'WAIT_UPLOAD');
        if (endpoint === '/part/progress') return { upload_package_id: '123', state: 1, part_count: f.record.request.file.parts.length,
            uploaded_parts: [...uploaded].map(n => ({ part_number: n, etag: 'etag' })),
            missing_parts: f.record.request.file.parts.map(p => p.part_number).filter(n => !uploaded.has(n)) };
        if (endpoint === '/upload-url/refresh') { refreshes.push(body); return signature(f.record, 50000, body.parts.map(p => p.part_number)); }
        if (endpoint === '/complete') { assert.equal(uploaded.size, f.record.request.file.parts.length); completed = true; return status('CONFIRMING'); }
        throw new Error(endpoint);
    });
    await uploadPrepared(f.base, f.record.buildId, tr, binding, new AbortController().signal, { ...deps, put: async (_path, start, end) => {
        const n = start / f.record.chunkSize + 1;
        assert(end < f.record.request.file.file_size);
        puts.push(n); uploaded.add(n);
        if (puts.length === 1) throw new Error('lost reply');
    } });
    assert(!puts.includes(1)); assert.equal(new Set(puts).size, puts.length);
    assert.deepEqual(refreshes[0], { upload_package_id: '123', parts: f.record.request.file.parts.slice(1) });
});

test('unknown first-sign outcome is persisted and never automatically replayed', async t => {
    const f = await fixture(t); let calls = 0;
    const tr = mockApi(() => { calls++; throw new Error('network'); });
    await assert.rejects(uploadPrepared(f.base, f.record.buildId, tr, binding, new AbortController().signal, deps));
    await assert.rejects(uploadPrepared(f.base, f.record.buildId, tr, binding, new AbortController().signal, deps), /outcome unknown/);
    assert.equal(calls, 1);
});

test('explicit initial rate limit permits bounded replay with identical material', async t => {
    const f = await fixture(t); let initial = 0, done = false;
    const tr = mockApi((p, body) => {
        if (p === '/upload-url') { assert.deepEqual(body, f.record.request); if (++initial === 1) throw new ProtocolError(48014, { retry_after_ms: 1000 }); return signature(f.record); }
        if (p === '/status') return status(done ? 'SUCCEEDED' : 'WAIT_UPLOAD');
        if (p === '/complete') { done = true; return status('CONFIRMING'); }
        throw new Error(p);
    });
    await uploadPrepared(f.base, f.record.buildId, tr, binding, new AbortController().signal, { ...deps, put: async () => {} });
    assert.equal(initial, 2);
});

test('resume begins with status, missing ciphertext integrity/identity prevents network', async t => {
    const f = await fixture(t); const r = f.record;
    Object.assign(r, { uploadId: '123', uploadDeadline: iso(60000), confirmDeadline: iso(120000) });
    await save(f.dir, r);
    const calls = [];
    const tr = mockApi(p => { calls.push(p); return status('SUCCEEDED'); });
    await uploadPrepared(f.base, r.buildId, tr, binding, new AbortController().signal, deps);
    assert.deepEqual(calls, ['/status']);
    await assert.rejects(uploadPrepared(f.base, r.buildId, { ...tr, accessToken: 'different' }, binding, new AbortController().signal, deps), /does not match/);
    await fs.appendFile(path.join(f.dir, 'package.bin'), 'changed');
    await assert.rejects(uploadPrepared(f.base, r.buildId, tr, binding, new AbortController().signal, deps), /ciphertext/);
    assert.equal(calls.length, 1);
});

test('expired upload window permits multipart reconciliation/complete but no missing-part PUT', async t => {
    for (const missing of [true, false]) {
        const f = await fixture(t, true);
        Object.assign(f.record, { uploadId: '123', uploadDeadline: iso(-1000), confirmDeadline: iso(120000) });
        await save(f.dir, f.record); let done = false;
        const tr = mockApi(p => {
            if (p === '/status') return status(done ? 'SUCCEEDED' : 'WAIT_UPLOAD');
            if (p === '/part/progress') return { upload_package_id: '123', state: 1, part_count: f.record.request.file.parts.length,
                missing_parts: missing ? [1] : [], uploaded_parts: f.record.request.file.parts.filter(p => !missing || p.part_number !== 1).map(p => ({ part_number: p.part_number, etag: 'ok' })) };
            if (p === '/complete') { done = true; return status('CONFIRMING'); }
            throw new Error('Unexpected ' + p);
        });
        const promise = uploadPrepared(f.base, f.record.buildId, tr, binding, new AbortController().signal, { ...deps, put: async () => assert.fail('must not PUT') });
        if (missing) await assert.rejects(promise, /deadline expired/); else await promise;
    }
});

test('403 before URL expiry stops without refresh loop; cancellation prevents complete', async t => {
    for (const cancel of [false, true]) {
        const f = await fixture(t); const controller = new AbortController(); const calls = [];
        const tr = mockApi(p => { calls.push(p); if (p === '/upload-url') return signature(f.record); return status(); });
        await assert.rejects(uploadPrepared(f.base, f.record.buildId, tr, binding, controller.signal, { ...deps, put: async () => {
            if (cancel) controller.abort(); else throw new ProtocolError(403);
        } }));
        assert(!calls.includes('/complete')); assert(!calls.includes('/upload-url/refresh'));
    }
});

test('terminal registration unknown stops; mismatched success is rejected', async t => {
    for (const invalidSuccess of [false, true]) {
        const f = await fixture(t); Object.assign(f.record, { uploadId: '123' }); await save(f.dir, f.record);
        let calls = 0;
        const tr = mockApi(() => { calls++; const s = status(invalidSuccess ? 'SUCCEEDED' : 'REGISTRATION_UNKNOWN'); if (invalidSuccess) s.result.game_id = '999'; return s; });
        await assert.rejects(uploadPrepared(f.base, f.record.buildId, tr, binding, new AbortController().signal, deps), invalidSuccess ? /binding mismatch/ : /REGISTRATION_UNKNOWN/);
        assert.equal(calls, 1);
    }
});

test('API options validate HTTPS and token; direct HTTP request preserves headers', async () => {
    for (const baseUrl of ['http://pink.example', 'https://user:pass@pink.example', 'https://pink.example?token=x']) {
        assert.throws(() => normalizeApiOptions({ baseUrl, accessToken: 'test' }), /HTTPS/);
    }
    assert.throws(() => normalizeApiOptions({ baseUrl: binding.baseUrl, accessToken: ' ' }), /Missing Pink/);
    const options = normalizeApiOptions({ baseUrl: ' https://pink.example/ ', accessToken: ' test ' });
    assert.deepEqual(options, { baseUrl: binding.baseUrl, accessToken: 'test' });
    assert.equal(tokenIdentity(' test '), binding.identity);
    global.fetch = async (_url, init) => {
        assert.equal(init.method, 'POST'); assert.equal(init.redirect, 'manual'); assert.equal(init.headers['x-sud-at'], 'test');
        assert.equal(init.headers['Content-Type'], 'application/json');
        assert.equal(init.headers['x-sud-encrypt-request'], 'true'); return { status: 428, ok: false };
    };
    await assert.rejects(request(options, '/context', {}, new AbortController().signal), error => error instanceof UploadHttpError && error.status === 428);
});

test('empty refresh response reconciles again instead of using superseded signatures', async t => {
    const f = await fixture(t, true);
    let refreshed = false, done = false, progressCalls = 0;
    const tr = mockApi((endpoint, body) => {
        if (endpoint === '/upload-url') return signature(f.record, 1000);
        if (endpoint === '/status') return status(done ? 'SUCCEEDED' : 'WAIT_UPLOAD');
        if (endpoint === '/part/progress') { progressCalls++; return {
            upload_package_id: '123', state: 1, part_count: f.record.request.file.parts.length,
            missing_parts: refreshed ? [] : f.record.request.file.parts.map(p => p.part_number),
            uploaded_parts: refreshed ? f.record.request.file.parts.map(p => ({ part_number: p.part_number, etag: 'ok' })) : [],
        }; }
        if (endpoint === '/upload-url/refresh') { refreshed = true; return signature(f.record, 50000, []); }
        if (endpoint === '/complete') { done = true; return status('CONFIRMING'); }
        throw new Error(endpoint);
    });
    await uploadPrepared(f.base, f.record.buildId, tr, binding, new AbortController().signal, { ...deps, put: async () => assert.fail('already arrived') });
    assert.equal(progressCalls, 2);
});

test('buffered multipart PUT sends exact encrypted byte ranges and only signed headers', async t => {
    const f = await fixture(t, true); const uploaded = new Set(); let done = false;
    const bytes = await fs.readFile(path.join(f.dir, 'package.bin'));
    const original = global.fetch;
    global.fetch = async (url, init) => {
        const n = Number(new URL(url).pathname.split('-').pop());
        assert(Buffer.isBuffer(init.body));
        assert.equal(init.duplex, undefined);
        const received = init.body;
        assert.equal(init.method, 'PUT'); assert.equal(init.redirect, 'error');
        assert.equal(init.headers['x-sud-at'], undefined);
        assert.equal(init.headers['x-sud-encrypt-request'], undefined);
        const lengthKeys = Object.keys(init.headers).filter(k => k.toLowerCase() === 'content-length');
        assert.equal(lengthKeys.length, 1);
        assert.equal(init.headers[lengthKeys[0]], String(received.length));
        assert.equal(createHash('md5').update(received).digest('hex'), f.record.request.file.parts[n - 1].md5);
        assert.equal(init.headers['Content-MD5'], createHash('md5').update(received).digest('base64'));
        assert.deepEqual(received, bytes.subarray((n - 1) * f.record.chunkSize, n * f.record.chunkSize));
        uploaded.add(n); return { ok: true, body: { cancel: async () => {} } };
    };
    const tr = mockApi(p => {
        if (p === '/upload-url') {
            const signed = signature(f.record);
            for (const part of signed.part_urls) {
                part.upload_headers['content-length'] = Math.min(f.record.chunkSize,
                    f.record.request.file.file_size - (part.part_number - 1) * f.record.chunkSize);
            }
            return signed;
        }
        if (p === '/status') return status(done ? 'SUCCEEDED' : 'WAIT_UPLOAD');
        if (p === '/part/progress') return { upload_package_id: '123', state: 1, part_count: f.record.request.file.parts.length,
            missing_parts: f.record.request.file.parts.map(p => p.part_number).filter(n => !uploaded.has(n)),
            uploaded_parts: [...uploaded].map(n => ({ part_number: n, etag: 'ok' })) };
        if (p === '/complete') { done = true; return status('CONFIRMING'); }
        throw new Error(p);
    });
    try { await uploadPrepared(f.base, f.record.buildId, tr, binding, new AbortController().signal, deps); }
    finally { global.fetch = original; }
    assert.equal(uploaded.size, f.record.request.file.parts.length);
});

for (const mode of ['success', 'failure', 'cancel', 'deadline']) {
    test(`multipart concurrency drains in-flight PUTs before reconciliation: ${mode}`, { timeout: 10000 }, async t => {
        const f = await fixture(t, true, 32);
        const uploaded = new Set(), calls = [], started = [], gates = [];
        const controller = new AbortController();
        let active = 0, maximum = 0, done = false, clock = now, notify;
        const threeStarted = new Promise(resolve => { notify = resolve; });
        const tr = mockApi(p => {
            assert.equal(active, 0, `${p} raced with a PUT`);
            calls.push(p);
            if (p === '/upload-url') return signature(f.record);
            if (p === '/status') return status(done ? 'SUCCEEDED' : 'WAIT_UPLOAD');
            if (p === '/part/progress') return { upload_package_id: '123', state: 1, part_count: f.record.request.file.parts.length,
                missing_parts: f.record.request.file.parts.map(p => p.part_number).filter(n => !uploaded.has(n)),
                uploaded_parts: [...uploaded].map(n => ({ part_number: n, etag: 'ok' })) };
            if (p === '/complete') { assert.equal(uploaded.size, f.record.request.file.parts.length); done = true; return status('CONFIRMING'); }
            throw new Error(p);
        });
        const task = uploadPrepared(f.base, f.record.buildId, tr, binding, controller.signal, {
            ...deps, now: () => clock,
            put: async (_path, start, _end, _signed, signal, buffered, beforeSend) => {
                assert.equal(buffered, true); beforeSend();
                const n = start / f.record.chunkSize + 1;
                started.push(n); active++; maximum = Math.max(maximum, active);
                try {
                    if (started.length <= 3) {
                        const gate = new Promise((resolve, reject) => gates.push({ resolve, reject }));
                        if (started.length === 3) notify();
                        await gate;
                    }
                    signal.throwIfAborted(); uploaded.add(n);
                } finally { active--; }
            },
        });
        const outcome = task.then(value => ({ value }), error => ({ error }));
        await threeStarted;
        assert(f.record.request.file.parts.length > 3);
        assert.deepEqual(started, [1, 2, 3]);
        const callCount = calls.length;
        if (mode === 'cancel') controller.abort(new Error('test cancellation'));
        if (mode === 'deadline') clock = now + 61000;
        if (mode === 'failure') gates[0].reject(new Error('temporary PUT failure'));
        else gates[0].resolve();
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(calls.length, callCount);
        await fs.stat(path.join(f.dir, 'upload.lock'));
        if (mode !== 'success') assert.deepEqual(started, [1, 2, 3]);
        else assert(started.length > 3, 'free slot should take queued parts');
        gates[1].resolve(); gates[2].resolve();
        const result = await outcome;
        assert.equal(maximum, 3); assert.equal(active, 0);
        await assert.rejects(fs.stat(path.join(f.dir, 'upload.lock')), { code: 'ENOENT' });
        if (mode === 'cancel' || mode === 'deadline') {
            assert.match(result.error.message, mode === 'cancel' ? /cancellation/ : /deadline expired/);
            assert(!calls.includes('/complete'));
        } else {
            assert.equal(result.error, undefined);
            assert.equal(result.value.package_id, '456');
            assert.equal(started.filter(n => n === 1).length, mode === 'failure' ? 2 : 1);
            assert.equal(started.filter(n => n === 2).length, 1);
            assert.equal(started.filter(n => n === 3).length, 1);
        }
    });
}

test('asynchronous part reader handles ranges, EOF and cancellation', async t => {
    const f = await fixture(t);
    const file = path.join(f.dir, 'package.bin');
    const bytes = await fs.readFile(file);
    const controller = new AbortController();
    assert.deepEqual(await readPartBuffer(file, 3, bytes.length - 1, controller.signal), bytes.subarray(3));
    await assert.rejects(readPartBuffer(file, 0, bytes.length, controller.signal), /Unexpected end/);
    await assert.rejects(readPartBuffer(file, -1, 2, controller.signal), /Invalid upload byte range/);
    controller.abort(new Error('cancel read'));
    await assert.rejects(readPartBuffer(file, 0, 1, controller.signal), /cancel read/);
});

test('exclusive lock and accepted-state regression prevent additional uploads', async t => {
    const f = await fixture(t); let calls = 0;
    const tr = mockApi(() => { calls++; return status(); });
    const lock = path.join(f.dir, 'upload.lock');
    await fs.writeFile(lock, 'another uploader');
    await assert.rejects(uploadPrepared(f.base, f.record.buildId, tr, binding, new AbortController().signal, deps), /locked/);
    assert.equal(await fs.readFile(lock, 'utf8'), 'another uploader'); assert.equal(calls, 0);
    await fs.rm(lock);
    Object.assign(f.record, { uploadId: '123', state: 'PROCESSING' }); await save(f.dir, f.record);
    await assert.rejects(uploadPrepared(f.base, f.record.buildId, tr, binding, new AbortController().signal, deps), /regressed/);
    assert.equal(calls, 1);
});

test('Pink redirect is rejected before parsing response or following Location', async () => {
    const original = global.fetch;
    let calls = 0;
    global.fetch = async (_url, init) => {
        calls++;
        assert.equal(init.redirect, 'manual');
        return { status: 302, ok: false, json: () => assert.fail('redirect body must not be parsed') };
    };
    try {
        await assert.rejects(request(normalizeApiOptions({ baseUrl: binding.baseUrl, accessToken: 'test' }), '/context', {}, new AbortController().signal), /redirected/);
        assert.equal(calls, 1);
    } finally { global.fetch = original; }
});

test('default request uses SUDV2-style JSON POST and checks HTTP then business envelope', async () => {
    const original = global.fetch;
    const client = normalizeApiOptions({ baseUrl: binding.baseUrl, accessToken: 'test' });
    const controller = new AbortController();
    let calls = 0;
    try {
        global.fetch = async (url, init) => {
            calls++;
            assert.equal(url, binding.baseUrl + '/api/game/web/package/v2/direct/context');
            assert.equal(init.body, JSON.stringify({ game_id: binding.gameId, type: 'web-mobile' }));
            assert.deepEqual(init.headers, { 'x-sud-at': 'test', 'x-sud-encrypt-request': 'true', 'Content-Type': 'application/json' });
            return { ok: true, status: 200, json: async () => ({ ret_code: 0, ret_msg: 'ok', data: { code_version: '123' } }) };
        };
        assert.deepEqual(await api(client, '/context', { game_id: binding.gameId, type: 'web-mobile' }, controller.signal), { code_version: '123' });
        assert.equal(calls, 1);
        for (const statusCode of [400, 401, 428, 429, 503]) {
            calls = 0;
            global.fetch = async () => { calls++; return { ok: false, status: statusCode, headers: new Headers({ 'retry-after': '7' }), json: () => assert.fail('HTTP errors must precede JSON parsing') }; };
            await assert.rejects(api(client, '/context', {}, controller.signal), e => e instanceof UploadHttpError && e.status === statusCode && e.data.retry_after_ms === 7000);
            assert.equal(calls, 1);
        }
        global.fetch = async () => ({ ok: true, status: 200, json: async () => ({ ret_code: 48012, ret_msg: 'sensitive server detail', data: { retry_after_ms: 8000 } }) });
        await assert.rejects(request(client, '/context', {}, controller.signal), e => e instanceof ProtocolError && e.code === 48012 && e.data.retry_after_ms === 8000 && !e.message.includes('sensitive'));
        global.fetch = async () => ({ ok: true, status: 200, json: async () => ({ data: {} }) });
        await assert.rejects(request(client, '/context', {}, controller.signal), /ret_code/);
        global.fetch = async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('sensitive response'); } });
        await assert.rejects(request(client, '/context', {}, controller.signal), /Invalid Web V2 JSON/);
    } finally { global.fetch = original; }
});
