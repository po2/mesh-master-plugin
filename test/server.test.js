// Simulates MeshCentral's plugin handler, a user session and an agent.
"use strict";
const test = require('node:test');
const assert = require('node:assert');
const vm = require('node:vm');

function setup(rights, opts) {
    opts = opts || {};
    const toAgent = [], toBrowser = [];
    const agent = { dbNodeKey: 'node/d/abc', send: (s) => toAgent.push(JSON.parse(s)) };
    const meshServer = { debug() { }, DispatchEvent() { }, webserver: { wsagents: opts.offline ? {} : { 'node/d/abc': agent } } };
    const plugin = require('../meshmaster.js').meshmaster({ parent: meshServer });
    const webserver = { GetNodeWithRights: (d, u, n, f) => f(n === 'node/d/abc' ? { _id: n, meshid: 'mesh/d/x', domain: '' } : null, rights, n === 'node/d/abc') };
    const session = { user: { _id: 'user/d/bob', name: 'bob', siteadmin: opts.siteadmin || 0 }, domain: { id: '' }, ws: { send: (s) => toBrowser.push(JSON.parse(s)) } };
    return { plugin, agent, webserver, session, toAgent, toBrowser };
}

test('monitors task round trip', () => {
    const t = setup(0x00020000);
    t.plugin.serveraction({ action: 'plugin', plugin: 'meshmaster', pluginaction: 'runTask', taskId: 'monitors', nodeid: 'node/d/abc' }, t.session, t.webserver);
    assert.strictEqual(t.toAgent.length, 1);
    const cmd = t.toAgent[0];
    assert.strictEqual(cmd.pluginaction, 'runScript');
    assert.ok(cmd.scripts.win32 && cmd.scripts.linux);
    assert.strictEqual(t.toBrowser[0].status, 'running');

    // A different agent must not be able to answer
    t.plugin.serveraction({ pluginaction: 'scriptResult', reqId: cmd.reqId, platform: 'linux', stdout: 'NODRM' }, { dbNodeKey: 'node/d/evil' });
    assert.strictEqual(t.toBrowser.length, 1);

    t.plugin.serveraction({ pluginaction: 'scriptResult', reqId: cmd.reqId, platform: 'linux', exitCode: 0, stdout: 'MM|card0-HDMI-A-1|connected|enabled|1920x1080|\n' }, t.agent);
    const r = t.toBrowser[1];
    assert.strictEqual(r.method, 'taskResult');
    assert.strictEqual(r.status, 'done');
    assert.strictEqual(r.data.monitors[0].connection, 'HDMI');
    assert.deepStrictEqual(Object.keys(t.plugin.pending), []);
});

test('rights and offline checks', () => {
    let t = setup(0x8); // remote control only
    t.plugin.serveraction({ pluginaction: 'runTask', taskId: 'monitors', nodeid: 'node/d/abc' }, t.session, t.webserver);
    assert.strictEqual(t.toAgent.length, 0);
    assert.strictEqual(t.toBrowser[0].status, 'error');

    t = setup(0xFFFFFFFF, { offline: true });
    t.plugin.serveraction({ pluginaction: 'runTask', taskId: 'monitors', nodeid: 'node/d/abc' }, t.session, t.webserver);
    assert.match(t.toBrowser[0].error, /offline/);

    t = setup(0xFFFFFFFF); // device admin but not site admin -> no custom scripts
    t.plugin.serveraction({ pluginaction: 'runCustom', shell: 'sh', script: 'id', nodeid: 'node/d/abc' }, t.session, t.webserver);
    assert.strictEqual(t.toAgent.length, 0);

    t = setup(0xFFFFFFFF, { siteadmin: 0xFFFFFFFF });
    t.plugin.serveraction({ pluginaction: 'runCustom', shell: 'sh', script: 'id', nodeid: 'node/d/abc', timeout: 10 }, t.session, t.webserver);
    assert.deepStrictEqual(t.toAgent[0].scripts.linux, { shell: 'sh', script: 'id' });
    t.plugin.serveraction({ pluginaction: 'scriptResult', reqId: t.toAgent[0].reqId, platform: 'linux', exitCode: 0, stdout: 'uid=0(root)' }, t.agent);
    assert.strictEqual(t.toBrowser[1].stdout, 'uid=0(root)');
    for (const k in t.plugin.pending) clearTimeout(t.plugin.pending[k].timer);
});

test('browser exports serialize and evaluate', () => {
    const plugin = require('../meshmaster.js').meshmaster({ parent: { debug() { } } });
    // Same serialization MeshCentral's pluginHandler.prepExports() does
    let src = '(function(){ var obj = {}; obj.meshmaster = {};\n';
    for (const f of plugin.exports) { assert.strictEqual(typeof plugin[f], 'function', f); src += 'obj.meshmaster.' + f + ' = ' + plugin[f].toString() + '\n'; }
    src += 'return obj; })()';
    const ctx = vm.createContext({});
    const ph = vm.runInContext(src, ctx);
    ctx.pluginHandler = ph;
    const e = ph.meshmaster.esc('<b>"x"</b>');
    assert.strictEqual(e, '&lt;b&gt;&quot;x&quot;&lt;/b&gt;');
    const html = ph.meshmaster.renderMonitors({ monitors: [{ name: '<img>', manufacturer: 'Dell', manufacturerCode: 'DEL', diagonalInch: 27, widthMm: 597, heightMm: 336, active: true }], adapters: [] });
    assert.ok(html.includes('&lt;img&gt;'));
    assert.ok(html.includes('Dell <span'));
});
