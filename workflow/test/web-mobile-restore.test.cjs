const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const ts = require('typescript');

function loadHost({ contextData = { context: { game_info: { code_version: '9007199254740993' } } } } = {}) {
    const source = path.resolve(__dirname, '../../src/core/builder/platforms/web-mobile/src/view/build-config-host.ts');
    const { outputText } = ts.transpileModule(fs.readFileSync(source, 'utf8'), {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    });
    const exports = {};
    const requests = [];
    let logins = 0;
    vm.runInNewContext(outputText, {
        exports, __dirname: path.dirname(source), process: { env: {} }, console,
        require(name) {
            if (name === 'pink') return { baseConfig: { getConfig: async () => ({ api: { api: 'https://example.test/' }, env: 'fat' }) } };
            if (name === 'vscode') return { authentication: { getSession: async () => { logins++; return { accessToken: 'fresh-token' }; } } };
            return require(name);
        },
        fetch: async (url, options) => {
            requests.push({ url, options });
            return { ok: true, text: async () => JSON.stringify({ ret_code: 0, data: url.endsWith('/context') ? contextData : { link: 'https://example.test/bridge.js' } }) };
        },
    }, { filename: source });
    return { hooks: exports, requests, get logins() { return logins; } };
}

test('build resolves the selected game context and bridge without changing input', async () => {
    const host = loadHost();
    const options = { packages: { 'web-mobile': { appid: '42', versionName: '1.2', codeVersion: 'old' } } };
    const before = structuredClone(options);
    const result = await host.hooks.preBuildHook(options);
    assert.deepEqual(options, before);
    assert.equal(result.packages['web-mobile'].codeVersion, '9007199254740993');
    assert.equal(result.packages['web-mobile'].versionName, '1.2');
    assert.equal(result.packages['web-mobile'].bridgeLink, 'https://example.test/bridge.js');
    assert.equal(result.packages['web-mobile'].accessToken, 'fresh-token');
    assert.deepEqual(JSON.parse(host.requests[0].options.body), { game_id: '42' });
});

test('build rejects a missing game or invalid context before requesting a bridge', async () => {
    const host = loadHost({ contextData: {} });
    await assert.rejects(host.hooks.preBuildHook({}), /Missing OpenPaaS game id/);
    assert.equal(host.requests.length, 0);
    await assert.rejects(host.hooks.preBuildHook({ packages: { 'web-mobile': { appid: '42' } } }), /Missing OpenPaaS code version/);
    assert.equal(host.requests.length, 1);
});

test('stage refreshes credentials without replacing the built code version or token', async () => {
    const host = loadHost();
    const pkg = { appid: '42', codeVersion: '123', bridgeBuildToken: 'built-token', accessToken: 'expired' };
    const patch = await host.hooks.preStageHook({ packages: { 'web-mobile': pkg } });
    const merged = { ...pkg, ...patch.packages['web-mobile'] };
    assert.equal(merged.accessToken, 'fresh-token');
    assert.equal(merged.codeVersion, '123');
    assert.equal(merged.bridgeBuildToken, 'built-token');
    assert.equal(merged.uploadEnv, 'fat');
    assert.equal(host.requests.length, 0);
});

test('preview without an OpenPaaS artifact does not request authentication', async () => {
    const host = loadHost();
    assert.equal(await host.hooks.preStageHook({ packages: {} }), undefined);
    assert.equal(host.logins, 0);
});
