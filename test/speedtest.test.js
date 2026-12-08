"use strict";
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path'), zlib = require('zlib');
const { ctlScript, RUNNER, CTL } = require('../lib/speedtest-agent.js');

const NODES = [
    { _id: 'node//win1', name: 'PC-1', meshid: 'mesh//ured', osdesc: 'Windows 11 Pro' },
    { _id: 'node//win2', name: 'PC-2', meshid: 'mesh//ured', osdesc: 'Windows 10 Pro' },
    { _id: 'node//lin', name: 'server1', meshid: 'mesh//ured', osdesc: 'Ubuntu 24.04' }
];

// Plugin with a fake MeshCentral; agent requests go to "agents[nodeid](params) -> stdout"
function env() {
    const datapath = fs.mkdtempSync(path.join(os.tmpdir(), 'mmspeed-'));
    const webserver = { wsagents: {}, meshes: { 'mesh//ured': { name: 'Ured', mtype: 2 } }, users: { 'user//admin': { _id: 'user//admin', siteadmin: 0xFFFFFFFF } }, GetNodeRights: () => 0xFFFFFFFF };
    const meshServer = { datapath, debug() { }, webserver, config: { domains: { '': {} } }, DispatchEvent() { }, db: { GetAllTypeNoTypeField: (t, d, f) => f(null, NODES.map((n) => Object.assign({}, n))) } };
    const plugin = require('../meshmaster.js').meshmaster({ parent: meshServer });
    const sent = [], agents = {};
    plugin.dispatch = function (nodeid, taskId, payload, timeout, done) {
        if (webserver.wsagents[nodeid] == null) return 'Agent nije spojen (uređaj je offline).';
        const script = payload.scripts.win32.script;
        const params = JSON.parse(Buffer.from(/FromBase64String\('([^']+)'\)\) \| ConvertFrom-Json/.exec(script)[1], 'base64').toString('utf8'));
        sent.push({ nodeid, params, script, timeout });
        const reply = agents[nodeid](params);
        setImmediate(() => done(typeof reply === 'string' ? { status: 'done', platform: 'win32', stdout: reply } : reply));
        return null;
    };
    plugin.server_startup();
    return { plugin, webserver, sent, agents, datapath, st: plugin.speedtest };
}
function fakeRes() {
    const r = { headers: {}, code: 200, body: null };
    r.set = (k, v) => { if (typeof k === 'object') Object.assign(r.headers, k); else r.headers[k] = v; return r; };
    r.status = (c) => { r.code = c; return r; };
    r.sendStatus = (c) => { r.code = c; r.body = String(c); };
    r.send = (b) => { r.body = b; };
    r.json = (o) => { r.body = JSON.stringify(o); };
    return r;
}
const ADMIN = { _id: 'user//admin', domain: '', siteadmin: 0xFFFFFFFF, name: 'admin' };
const post = (e, body, user) => { const res = fakeRes(); e.plugin.handleAdminPostReq({ body, query: {}, headers: { 'x-meshmaster': '1' } }, res, user || ADMIN); return res; };
const get = (e, query, user) => { const res = fakeRes(); e.plugin.handleAdminReq({ query: Object.assign({ pin: 'meshmaster' }, query) }, res, user || ADMIN); return res; };
const wait = () => new Promise((r) => setTimeout(r, 20));
const status = (o) => 'MMST ' + JSON.stringify(Object.assign({ ok: true, warnings: [], tests: [], task: { exists: true }, ookla: false, count: 0 }, o));
const gz = (rows) => 'MMRS ' + zlib.gzipSync(rows.map((r) => JSON.stringify(r)).join('\n')).toString('base64');

test('speedtest: test validation', () => {
    const { cleanTests } = require('../lib/speedtest.js')({ meshServer: { datapath: fs.mkdtempSync(path.join(os.tmpdir(), 'mmspeed-')), webserver: {} } })._internal;
    const now = Date.parse('2026-12-08T10:00:00Z');
    const ok = cleanTests([
        { type: 'ookla', interval: '15', days: '7', serverId: '' },
        { type: 'mesh', interval: 30, days: 30, size: '10' },
        { type: 'ping', interval: 5, days: 1, target: '8.8.8.8', count: '10' },
        { type: 'httpdown', interval: 60, days: 2, url: 'https://example.com/10MB.bin', size: 25 }
    ], now);
    assert.ifError(ok.error);
    assert.strictEqual(ok.tests.length, 4);
    assert.strictEqual(ok.tests[0].until, '2026-12-15T10:00:00.000Z');
    assert.strictEqual(ok.tests[1].sig, 'mesh|');
    assert.strictEqual(ok.tests[2].sig, 'ping|8.8.8.8');
    assert.ok(/^[0-9a-f]{8}$/.test(ok.tests[0].id));
    const bad = (t) => cleanTests([Object.assign({ type: 'ookla', interval: 15, days: 7 }, t)], now).error;
    assert.ok(bad({ interval: 7 }), 'interval in steps of 5');
    assert.ok(bad({ interval: 65 }));
    assert.ok(bad({ days: 31 }), 'at most 30 days');
    assert.ok(bad({ serverId: '12a' }));
    assert.ok(bad({ type: 'ping', target: '8.8.8.8; calc' }));
    assert.ok(bad({ type: 'httpdown', url: 'file:///c:/x', size: 25 }));
    assert.ok(bad({ type: 'mesh', size: 3 }));
    assert.ok(bad({ type: 'nesto' }));
    assert.ok(cleanTests([{ type: 'ookla', interval: 15, days: 7 }, { type: 'ookla', interval: 30, days: 7 }], now).error, 'the same test twice');
    assert.ok(cleanTests([], now).error);
});

test('speedtest: agent script carries the parameters and the runner', () => {
    assert.ok(!/\$\{|`/.test(RUNNER + CTL), 'no template literal syntax in the PowerShell');
    const s = ctlScript({ action: 'setup', key: 'k', tests: [{ type: 'ping', target: "x'y" }] });
    const b64 = /FromBase64String\('([^']+)'\)\) \| ConvertFrom-Json/.exec(s)[1];
    assert.deepStrictEqual(JSON.parse(Buffer.from(b64, 'base64').toString('utf8')).tests[0].target, "x'y");
    const runner = /FromBase64String\('([^']*)'\)\), \(New-Object/.exec(s)[1];
    assert.strictEqual(Buffer.from(runner, 'base64').toString('utf8'), RUNNER);
    assert.ok(/FromBase64String\(''\)\), \(New-Object/.test(ctlScript({ action: 'status' })), 'runner only sent for setup');
    // scheduled task: only the root folder's task that runs our runner.ps1 is touched
    const { TASKFUNCS } = require('../lib/speedtest-agent.js');
    for (const script of [RUNNER, CTL]) {
        assert.ok(script.includes(TASKFUNCS) && !script.includes('__TASKFUNCS__'));
        assert.ok(!/Unregister-ScheduledTask -TaskName/.test(script), 'never deleted by name only');
        assert.ok(!/schtasks\.exe \/(Delete|Create|Query) \/TN \$TaskName/.test(script), 'schtasks always with the root folder');
    }
    assert.ok(/Unregister-ScheduledTask -InputObject \$f\.task/.test(TASKFUNCS) && /if \(-not \$f\.ours\) \{ return \(ForeignMsg \$f\) \}/.test(TASKFUNCS));
    assert.ok(/Get-ScheduledTask -TaskName \$TaskName -TaskPath '\\'/.test(TASKFUNCS));
    assert.ok(/Register-ScheduledTask -TaskName \$TaskName -TaskPath '\\'/.test(CTL));
    assert.ok(/\$Runner = Join-Path \$Dir 'runner\.ps1'/.test(RUNNER), 'the runner knows its own path');
    // native programs never run with ErrorActionPreference Stop and redirected stderr
    assert.ok(!/^\s*(\$r = )?(& )?(schtasks|icacls|& \$wg)[^\n]*2>&1/m.test(RUNNER + CTL));
});

test('speedtest: schedule, results in parts, stop, delete', async () => {
    const e = env();
    e.webserver.wsagents['node//win1'] = {};
    const all = [];
    for (let i = 0; i < 7; i++) all.push({ t: new Date(Date.UTC(2026, 11, 8, 10, i * 5)).toISOString(), id: 'aa', type: 'ookla', ok: i !== 3, down: 90 + i, up: 40, ping: 12, err: i === 3 ? 'Ookla: Cannot read from socket' : undefined });
    const remoteTests = [{ id: 'aa', type: 'ookla', interval: 5, until: '2026-12-15T10:00:00.000Z', next: '2026-12-08T10:40:00.000Z', sig: 'ookla|' }];
    e.agents['node//win1'] = function (p) {
        if (p.action === 'setup') return status({ tests: remoteTests, warnings: ['Ookla speedtest nije postavljen: test'], count: 0 });
        if (p.action === 'results') {
            const rows = all.filter((r) => !p.since || r.t > p.since);
            const part = rows.slice(0, 3);   // pretend the agent sends 3 rows at a time
            return status({ tests: remoteTests, count: all.length, last: JSON.stringify(all[all.length - 1]), more: rows.length > 3 }) + '\n' + (part.length ? gz(part) : '');
        }
        if (p.action === 'stop') return status({ tests: [], task: { exists: false }, count: all.length, deleted: !!p.deleteData });
    };

    // the form: computers + tests
    const nodes = JSON.parse(get(e, { api: 'stnodes' }).body).nodes;
    assert.deepStrictEqual(nodes.map((n) => n.name), ['PC-1', 'PC-2'], 'Windows only');
    let r = post(e, { api: 'stschedule', nodeids: 'node//win1,node//win2', tests: JSON.stringify([{ type: 'ookla', interval: 5, days: 7 }]), meshUrl: 'https://mesh.example.com/meshmaster-speedtest/' });
    await wait();
    assert.deepStrictEqual(JSON.parse(r.body), { started: 1, queued: 1, errors: [] });
    const setup = e.sent[0].params;
    assert.strictEqual(setup.action, 'setup');
    assert.strictEqual(setup.meshUrl, 'https://mesh.example.com/meshmaster-speedtest/');
    assert.ok(setup.toolUrl.startsWith('https://mesh.example.com/meshmaster-speedtest/speedtest.exe?key='));
    assert.strictEqual(setup.tests[0].type, 'ookla');
    let list = JSON.parse(get(e, { api: 'st' }).body).nodes;
    const pc1 = list.find((n) => n.id === 'node//win1'), pc2 = list.find((n) => n.id === 'node//win2');
    assert.strictEqual(pc1.op.status, 'done');
    assert.deepStrictEqual(pc1.op.warnings, ['Ookla speedtest nije postavljen: test']);
    assert.strictEqual(pc1.tests[0].id, 'aa');
    assert.strictEqual(pc2.op.status, 'queued', 'offline computer waits');

    // results: fetched in parts until the computer has no more
    r = post(e, { api: 'strefresh', id: 'node//win1' });
    for (let i = 0; i < 10; i++) await wait();
    const fetches = e.sent.filter((s) => s.params.action === 'results');
    assert.deepStrictEqual(fetches.map((s) => s.params.since), ['', all[2].t, all[5].t]);
    list = JSON.parse(get(e, { api: 'st' }).body).nodes;
    assert.strictEqual(list.find((n) => n.id === 'node//win1').cached, 7);
    const rows = JSON.parse(get(e, { api: 'strows', id: 'node//win1' }).body);
    assert.strictEqual(rows.rows.length, 7);
    assert.strictEqual(rows.rows[3][2], 0, 'failed measurement');
    assert.strictEqual(rows.tests[0].label, 'Ookla speedtest.net');
    // nothing new: no duplicates
    post(e, { api: 'strefresh', id: 'node//win1' });
    for (let i = 0; i < 5; i++) await wait();
    assert.strictEqual(JSON.parse(get(e, { api: 'strows', id: 'node//win1' }).body).rows.length, 7);

    // CSV
    const csv = get(e, { api: 'stcsv', id: 'node//win1' });
    const lines = csv.body.split('\r\n').filter((x) => x);
    assert.strictEqual(lines.length, 8);
    assert.ok(lines[0].startsWith('\ufeffRačunalo;Grupa;Vrijeme;Test'));
    assert.ok(lines[4].includes('Ookla: Cannot read from socket'));
    assert.ok(lines[1].includes(';90;40;12;'));

    // offline computer comes online -> its setup runs
    e.webserver.wsagents['node//win2'] = {};
    e.agents['node//win2'] = e.agents['node//win1'];
    e.plugin.hook_agentCoreIsStable({ dbNodeKey: 'node//win2' });
    await wait();
    assert.strictEqual(e.sent.filter((s) => s.nodeid === 'node//win2' && s.params.action === 'setup').length, 1);
    assert.strictEqual(JSON.parse(get(e, { api: 'st' }).body).nodes.find((n) => n.id === 'node//win2').op.status, 'done');

    // stop one test: results stay
    post(e, { api: 'ststop', id: 'node//win1', testIds: 'aa' });
    await wait();
    const stop = e.sent[e.sent.length - 1].params;
    assert.deepStrictEqual([stop.action, stop.testIds, stop.deleteData], ['stop', ['aa'], false]);
    assert.strictEqual(JSON.parse(get(e, { api: 'strows', id: 'node//win1' }).body).rows.length, 7);

    // delete: server copy at once, computer entry after the computer confirms
    const file = e.st._internal.cacheFile('node//win1');
    assert.ok(fs.existsSync(file));
    post(e, { api: 'ststop', id: 'node//win1', deleteData: '1' });
    assert.ok(!fs.existsSync(file));
    await wait();
    assert.strictEqual(e.sent[e.sent.length - 1].params.deleteData, true);
    assert.ok(!JSON.parse(get(e, { api: 'st' }).body).nodes.some((n) => n.id === 'node//win1'));
});

test('speedtest: errors from the computer and rights', async () => {
    const e = env();
    e.webserver.wsagents['node//win1'] = {};
    e.agents['node//win1'] = () => 'MMST ' + JSON.stringify({ ok: false, error: 'Potreban je PowerShell 3.0 ili noviji' });
    post(e, { api: 'stschedule', nodeids: 'node//win1', tests: JSON.stringify([{ type: 'ping', interval: 5, days: 1, target: '1.1.1.1' }]) });
    await wait();
    let n = JSON.parse(get(e, { api: 'st' }).body).nodes[0];
    assert.deepStrictEqual([n.op.status, n.op.error], ['error', 'Potreban je PowerShell 3.0 ili noviji']);
    e.agents['node//win1'] = () => ({ status: 'done', platform: 'linux', stdout: '' });
    post(e, { api: 'strefresh', id: 'node//win1' });
    await wait();
    n = JSON.parse(get(e, { api: 'st' }).body).nodes[0];
    assert.ok(/samo na Windowsima/.test(n.op.error));
    // mesh test needs the server address
    const r = post(e, { api: 'stschedule', nodeids: 'node//win1', tests: JSON.stringify([{ type: 'mesh', interval: 5, days: 1, size: 5 }]) });
    assert.strictEqual(r.code, 400);
    // other users: nothing
    const user = { _id: 'user//ana', domain: '', siteadmin: 0 };
    assert.strictEqual(post(e, { api: 'stschedule', nodeids: 'node//win1', tests: '[]' }, user).code, 401);
    assert.strictEqual(get(e, { api: 'st' }, user).code, 401);
    assert.strictEqual(get(e, { page: 'speedtest' }, user).code, 401);
    // POST without the custom header (CSRF)
    const res = fakeRes();
    e.plugin.handleAdminPostReq({ body: { api: 'strefresh', id: 'all' }, query: {}, headers: {} }, res, ADMIN);
    assert.strictEqual(res.code, 403);
});

test('speedtest: endpoints for the computers', async () => {
    const e = env();
    const routes = {};
    const app = { get: (u, f) => { routes['GET ' + u] = f; }, post: (u, f) => { routes['POST ' + u] = f; } };
    e.plugin.hook_setupHttpHandlers({ app });
    assert.ok(routes['GET /meshmaster-speedtest/down'] && routes['POST /meshmaster-speedtest/up'] && routes['POST /meshmaster-speedtest/tool']);
    const key = JSON.parse(fs.readFileSync(path.join(e.datapath, 'meshmaster-speedtest.json'), 'utf8')).key;
    assert.ok(key.length >= 32);
    let res = fakeRes();
    routes['GET /meshmaster-speedtest/ping']({ query: { key: 'wrong' } }, res);
    assert.strictEqual(res.code, 403);
    // download streams size MB
    const { EventEmitter } = require('events');
    const out = new EventEmitter(); let bytes = 0;
    Object.assign(out, fakeRes(), { write: (b) => { bytes += b.length; return true; }, end: () => out.emit('finish') });
    routes['GET /meshmaster-speedtest/down']({ query: { key, size: '5' } }, out);
    assert.strictEqual(bytes, 5 * 1024 * 1024);
    assert.strictEqual(out.headers['Content-Length'], String(5 * 1024 * 1024));
    // speedtest.exe from the Ookla zip
    const exe = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(5000, 7)]);
    const zipped = zlib.deflateRawSync(exe), name = Buffer.from('speedtest.exe');
    const h = Buffer.alloc(30); h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(8, 8); h.writeUInt32LE(zipped.length, 18); h.writeUInt32LE(exe.length, 22); h.writeUInt16LE(name.length, 26);
    assert.ok(e.st._exeFrom(Buffer.concat([h, name, zipped])).equals(exe));
    assert.ok(e.st._exeFrom(exe).equals(exe));
    assert.strictEqual(e.st._exeFrom(Buffer.from('nesto drugo')), null);
});
