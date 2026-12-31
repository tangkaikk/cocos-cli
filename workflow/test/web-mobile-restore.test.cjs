const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const ts = require('typescript');

// This branch has no custom editor view. Exercise the actual builder adapter.
function adapter(env = {}) {
    const file = path.resolve(__dirname, '../../src/core/builder/platforms/web-mobile/src/upload-v2.ts');
    const exports = {}, requests = [], uploads = [];
    let key;
    vm.runInNewContext(ts.transpileModule(fs.readFileSync(file, 'utf8'), {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
    }).outputText, {
        exports, Buffer, AbortController, process: { env },
        require(name) {
            if (name.endsWith('builder-config')) return { projectTempDir: 'project-temp' };
            if (name.endsWith('/api')) return {
                normalizeApiOptions: opts => { assert.equal(opts.accessToken, 'fresh-token'); return opts; },
                tokenIdentity: token => { assert.equal(token, 'fresh-token'); return 'account'; },
                decimalId: value => { if (typeof value !== 'string') throw new Error('invalid id'); return value; },
                api: async (_options, endpoint, body) => { requests.push({ endpoint, body }); return {}; },
            };
            if (name.endsWith('/material')) return {
                parseContext: () => ({ context: { code_version: '9007199254740993' }, key: key = Buffer.alloc(32, 1) }),
                prepare: async (_root, _base, _ctx, _key, binding) => {
                    assert.equal(binding.token, 'ab'.repeat(32));
                    return { buildId: 'prepared-reference', request: { code_version: '9007199254740993' } };
                },
            };
            if (name.endsWith('/upload')) return { uploadPrepared: async (...args) => { uploads.push(args); return { package_id: '123' }; } };
            return require(name);
        },
    }, { filename: file });
    return { hooks: exports, requests, uploads, get key() { return key; } };
}
const task = () => ({ break() {}, buildExitRes: { custom: { previewUrl: 'preview' } } });
const options = () => ({ uploadEnabled: true, appid: '42', versionName: '1.0', accessToken: 'fresh-token', bridgeLink: 'https://bridge.example/a.js', bridgeBuildToken: 'ab'.repeat(32) });

test('build owns context, strips token, freezes reference and preserves Bridge URL/preview', async () => {
    const a = adapter(), t = task(), p = options();
    await a.hooks.begin(t, p);
    assert.equal(p.accessToken, undefined);
    assert.equal(p.codeVersion, '9007199254740993');
    assert.equal(a.requests.length, 1);
    assert.equal(a.requests[0].endpoint, '/context');
    assert.equal(a.requests[0].body.type, 'web-mobile');
    await a.hooks.freeze(t, 'output', p);
    assert.equal(p.uploadBuildId, 'prepared-reference');
    assert.equal(p.bridgeBuildToken, undefined);
    assert.equal(p.bridgeLink, 'https://bridge.example/a.js');
    assert(a.key.every(x => x === 0));
    assert.equal(t.buildExitRes.custom.previewUrl, 'preview');
    a.hooks.cleanup(t);
});

test('build-owned upload stage receives in-memory credentials without persisting credentials', async () => {
    const a = adapter(), build = task(), stage = task(), p = options();
    await a.hooks.begin(build, p); await a.hooks.freeze(build, 'output', p);
    await a.hooks.upload(stage, p);
    assert.equal(a.requests.length, 1);
    assert.equal(a.uploads.length, 1);
    assert.equal(stage.buildExitRes.custom.upload.success, true);
    assert.equal(p.accessToken, undefined);
    a.hooks.cleanup(stage); a.hooks.cleanup(build);
});

test('disabled preparation does not authenticate; independent upload requires prepared reference', async () => {
    const a = adapter(), t = task();
    await a.hooks.begin(t, {});
    await a.hooks.freeze(t, 'output', {});
    assert.equal(a.requests.length, 0);
    await assert.rejects(a.hooks.upload(t, {}), /rebuild/);
});

test('cleanup wipes key and restores cancellation handler after failed build', async () => {
    const a = adapter(), t = task(), original = t.break;
    await a.hooks.begin(t, options());
    assert.notEqual(t.break, original);
    t.break('cancel');
    a.hooks.cleanup(t);
    assert(a.key.every(x => x === 0)); assert.equal(t.break, original);
});

test('token and API URL resolution follow SUDV2 precedence and trimming', () => {
    const env = { OPENPAAS_ACCESS_TOKEN: ' openpaas-token ', SUD_ACCESS_TOKEN: ' sud-token ',
        OPENPAAS_UPLOAD_BASE_URL: ' https://custom.example/ ', OPENPAAS_UPLOAD_ENV: 'fat', SUD_UPLOAD_ENV: 'dev' };
    const { hooks } = adapter(env);
    assert.equal(hooks.resolveAccessToken({ accessToken: ' option-token ' }), 'option-token');
    assert.equal(hooks.resolveAccessToken({}), 'openpaas-token');
    delete env.OPENPAAS_ACCESS_TOKEN;
    assert.equal(hooks.resolveAccessToken({}), 'sud-token');
    delete env.SUD_ACCESS_TOKEN;
    assert.equal(hooks.resolveAccessToken({}), '');
    assert.equal(hooks.resolveUploadBaseUrl({ uploadBaseUrl: ' https://option.example/ ' }), 'https://option.example');
    assert.equal(hooks.resolveUploadBaseUrl({ uploadEnv: 'prod' }), 'https://custom.example');
    delete env.OPENPAAS_UPLOAD_BASE_URL;
    assert.equal(hooks.resolveUploadBaseUrl({ uploadEnv: 'prod' }), 'https://cn-000-agent-api.s01.tech');
    assert.equal(hooks.resolveUploadBaseUrl({ uploadEnv: 'invalid' }), 'https://fat-agent-api.s00.tech');
    env.OPENPAAS_UPLOAD_ENV = 'invalid';
    assert.equal(hooks.resolveUploadBaseUrl({}), 'https://dev-agent-api.s00.tech');
    delete env.SUD_UPLOAD_ENV;
    assert.equal(hooks.resolveUploadBaseUrl({}), 'https://cn-000-agent-api.s01.tech');
});
