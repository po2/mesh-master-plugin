"use strict";
// The last monitors result of every computer (lib/monitors.js) and its section on the device's Details tab
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path'), vm = require('vm');

const DETAILS = 0x00100000, REMOTECOMMAND = 0x00020000;
const RESULT = {
    status: 'done', platform: 'win32',
    data: { monitors: [{ name: 'DELL P2422H', manufacturer: 'Dell', serial: 'CN0ABC', year: 2023, week: 12, diagonalInch: 23.8, widthMm: 527, heightMm: 296, connection: 'DisplayPort', resolution: '1920 × 1080', active: true, raw: 'x'.repeat(5000), edid: { a: 1 } }], adapters: [{ name: 'Intel UHD', resolution: '1920 x 1080', refresh: 60 }] }
};

function env(rights) {
    const datapath = fs.mkdtempSync(path.join(os.tmpdir(), 'mmmon-'));
    const sent = [];
    const webserver = {
        wsagents: { 'node//on': { send: (m) => sent.push(JSON.parse(m)), dbNodeKey: 'node//on' } },
        GetNodeWithRights: (domain, user, nodeid, f) => f(nodeid === 'node//none' ? null : { _id: nodeid, meshid: 'mesh//a', domain: '' }, rights(user), true)
    };
    const meshServer = { datapath, debug() { }, webserver, DispatchEvent() { } };
    const plugin = require('../meshmaster.js').meshmaster({ parent: meshServer });
    return { plugin, datapath, sent, webserver };
}
function session(id) { const out = []; return { out, user: { _id: id, siteadmin: 0 }, domain: '', ws: { send: (m) => out.push(JSON.parse(m)) } }; }

test('monitors: last result kept per computer, only the shown fields, read again after a restart', () => {
    const e = env(() => DETAILS);
    const mon = e.plugin.getMonitors();
    mon.store('node//a', RESULT);
    mon.store('node//a', { status: 'error', error: 'x' });          // a failed run keeps the last good data
    mon.store('node//b', { status: 'done' });                         // no data: nothing
    const k = mon.last['node//a'];
    assert.strictEqual(k.platform, 'win32');
    assert.strictEqual(k.data.monitors[0].serial, 'CN0ABC');
    assert.ok(!('raw' in k.data.monitors[0]) && !('edid' in k.data.monitors[0]), 'nothing else from the agent');
    assert.strictEqual(k.data.adapters[0].refresh, 60);
    assert.ok(!('node//b' in mon.last));
    mon.flush();
    const again = require('../lib/monitors.js')(e.plugin);
    assert.strictEqual(again.last['node//a'].data.monitors[0].name, 'DELL P2422H');
});

test('monitors: kept whenever the task finishes, shown only with the Device Details right', () => {
    const ana = session('user//ana'), ivo = session('user//ivo');
    const e = env((u) => (u._id === 'user//ana') ? (DETAILS | REMOTECOMMAND) : 8);
    // a monitors run on the device page: the agent's answer is kept for the Details tab
    e.plugin.serveraction({ pluginaction: 'runTask', taskId: 'monitors', nodeid: 'node//on' }, ana, e.webserver);
    const req = e.sent[0];
    assert.strictEqual(req.pluginaction, 'runScript');
    const out = JSON.stringify({ monitors: [{ name: 'LG', serial: 'S1' }], adapters: [] });
    e.plugin.serveraction({ pluginaction: 'scriptResult', reqId: req.reqId, platform: 'win32', exitCode: 0, stdout: out }, e.webserver.wsagents['node//on']);
    assert.ok(e.plugin.getMonitors().last['node//on'], 'kept');

    e.plugin.serveraction({ pluginaction: 'monitorsGet', nodeid: 'node//on' }, ana, e.webserver);
    const m = ana.out.find((x) => x.method === 'monitorsInfo');
    assert.strictEqual(m.nodeid, 'node//on');
    assert.strictEqual(m.canRun, true);
    assert.strictEqual(m.online, true);
    assert.ok(m.last && m.last.data.monitors.length >= 0);

    e.plugin.serveraction({ pluginaction: 'monitorsGet', nodeid: 'node//on' }, ivo, e.webserver);
    const h = ivo.out.find((x) => x.method === 'monitorsInfo');
    assert.strictEqual(h.hidden, true, 'no Device Details right: no data');
    assert.ok(!('last' in h));
    e.plugin.serveraction({ pluginaction: 'monitorsGet', nodeid: 'node//none' }, ana, e.webserver);
    assert.strictEqual(ana.out.filter((x) => x.method === 'monitorsInfo').pop().hidden, true);
});

// Minimal DOM for the Details tab's section
function dom() {
    const mk = (tag) => {
        const e = { tagName: tag, childNodes: [], attrs: {}, innerHTML: '', parentNode: null };
        e.setAttribute = (k, v) => { e.attrs[k] = v; };
        e.getAttribute = (k) => (k in e.attrs) ? e.attrs[k] : null;
        e.appendChild = (c) => { if (c.parentNode) c.parentNode.childNodes.splice(c.parentNode.childNodes.indexOf(c), 1); c.parentNode = e; e.childNodes.push(c); return c; };
        e.remove = () => { if (e.parentNode) e.parentNode.childNodes.splice(e.parentNode.childNodes.indexOf(e), 1); e.parentNode = null; };
        Object.defineProperty(e, 'lastChild', { get: () => e.childNodes[e.childNodes.length - 1] || null });
        return e;
    };
    const box = mk('div');
    const document = {
        getElementById: (id) => (id === 'p17info2') ? box : (box.childNodes.find((c) => c.id === id) || null),
        createElement: mk
    };
    return { document, box, mk };
}

test('browser: Monitori section on the Details tab', () => {
    const e = env(() => DETAILS);
    const p = e.plugin;
    for (const f of ['detailsWatch', 'detailsSection', 'monitorsInfo', 'refreshDetailsMonitors', 'taskResult']) assert.ok(p.exports.includes(f), f);
    const d = dom(), sent = [], observers = [];
    const ctx = vm.createContext({
        document: d.document, window: {}, meshserver: { send: (m) => sent.push(m) }, currentNode: { _id: 'node//a' },
        MutationObserver: function (f) { this.observe = () => observers.push(f); }, encodeURIComponent
    });
    ctx.window = ctx;
    let src = 'var pluginHandler = { meshmaster: {} };\n';
    for (const f of p.exports) src += 'pluginHandler.meshmaster.' + f + ' = ' + p[f].toString() + ';\n';
    vm.runInContext(src, ctx);
    const mm = (s) => vm.runInContext('pluginHandler.meshmaster.' + s, ctx);
    const section = () => d.box.childNodes.find((c) => c.id === 'mmDetMon');

    mm('detailsWatch("node//a")');
    assert.deepStrictEqual(sent.map((m) => m.pluginaction), ['monitorsGet'], 'asks the server once');
    mm('detailsWatch("node//a")');
    assert.strictEqual(sent.length, 1);
    assert.strictEqual(observers.length, 1, 'one watcher on the tab');
    assert.ok(!section(), 'nothing before the data');

    // MeshCentral has filled the tab, the server's data arrives: the section comes last
    d.box.appendChild(d.mk('table'));
    mm('monitorsInfo(null, ' + JSON.stringify({ nodeid: 'node//a', last: { time: 1, data: RESULT.data }, canRun: true, online: true }) + ')');
    const s = section();
    assert.ok(s && (d.box.lastChild === s));
    assert.ok(s.innerHTML.includes('<b>Monitori</b>') && s.innerHTML.includes('DELL P2422H') && s.innerHTML.includes('CN0ABC'));
    assert.ok(s.innerHTML.includes('Grafički adapteri') && s.innerHTML.includes('Osvježi'));

    // MeshCentral fills the tab again (new data): the section is added again
    d.box.childNodes.length = 0; d.box.appendChild(d.mk('table'));
    observers[0]();
    assert.ok(section() && (d.box.lastChild === section()));

    // Refresh: runs the monitors task, the result updates the section
    mm('refreshDetailsMonitors()');
    assert.strictEqual(sent[1].pluginaction, 'runTask');
    assert.strictEqual(sent[1].taskId, 'monitors');
    assert.ok(section().innerHTML.includes('dohvaćam s računala'));
    mm('taskResult(null, ' + JSON.stringify({ nodeid: 'node//a', taskId: 'monitors', status: 'done', platform: 'linux', data: { monitors: [], adapters: [] } }) + ')');
    assert.ok(section().innerHTML.includes('Nije pronađen nijedan monitor'));
    mm('taskResult(null, ' + JSON.stringify({ nodeid: 'node//a', taskId: 'monitors', status: 'error', error: 'Agent nije spojen <b>' }) + ')');
    assert.ok(section().innerHTML.includes('Greška: Agent nije spojen &lt;b&gt;'), 'escaped');

    // no right to run commands, or offline: no Refresh
    mm('monitorsInfo(null, ' + JSON.stringify({ nodeid: 'node//a', last: null, canRun: false, online: true }) + ')');
    assert.ok(section().innerHTML.includes('još nisu dohvaćeni') && !section().innerHTML.includes('Dohvati'));
    mm('monitorsInfo(null, ' + JSON.stringify({ nodeid: 'node//a', last: null, canRun: true, online: false }) + ')');
    assert.ok(section().innerHTML.includes('računalo je offline'));
    // no Device Details right: no section
    mm('monitorsInfo(null, ' + JSON.stringify({ nodeid: 'node//a', hidden: true }) + ')');
    assert.ok(!section());
    // another device: asks again, the old one's data is not shown
    mm('detailsWatch("node//b")');
    assert.strictEqual(sent[2].nodeid, 'node//b');
});
