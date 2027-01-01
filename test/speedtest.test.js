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
    const { TASKFUNCS, PINGER, TRACER, COMMON } = require('../lib/speedtest-agent.js');
    const embedded = [...s.matchAll(/FromBase64String\('([^']*)'\)\), \$bom\)/g)].map((m) => Buffer.from(m[1], 'base64').toString('utf8'));
    assert.deepStrictEqual(embedded, [RUNNER, PINGER, TRACER], 'setup writes runner.ps1, pinger.ps1 and tracer.ps1');
    assert.strictEqual([...ctlScript({ action: 'status' }).matchAll(/FromBase64String\(''\)\), \$bom\)/g)].length, 3, 'scripts only sent for setup');
    assert.ok(!/\$\{|`/.test(PINGER + TRACER), 'no template literal syntax in the pinger and the tracer');
    assert.ok(/^\s*param\(/.test(TRACER), 'param() first in tracer.ps1');
    assert.ok(TRACER.includes(COMMON) && /function TraceRoute/.test(COMMON) && /-Depth 6/.test(COMMON), 'the hops are written whole');
    assert.ok(/TraceOutage \$st/.test(PINGER) && /-File', \$Tracer/.test(PINGER) && /trCount -ge 24/.test(PINGER), 'the ping starts a traceroute at an outage');
    // scheduled tasks: only root folder tasks that run our own script are touched
    for (const script of [RUNNER, PINGER, CTL]) {
        assert.ok(script.includes(COMMON) && script.includes(TASKFUNCS) && !/__(TASKFUNCS|COMMON)__/.test(script));
        assert.ok(!/Unregister-ScheduledTask -TaskName/.test(script), 'never deleted by name only');
        assert.ok(!/schtasks\.exe \/(Delete|Create|Query|End|Run) \/TN \$/.test(script), 'schtasks always with the root folder');
    }
    assert.ok(/Unregister-ScheduledTask -InputObject \$f\.task/.test(TASKFUNCS) && /if \(-not \$f\.ours\) \{ return \(ForeignMsg \$name \$f\) \}/.test(TASKFUNCS));
    assert.ok(/Get-ScheduledTask -TaskName \$name -TaskPath '\\'/.test(TASKFUNCS));
    assert.ok(/Register-ScheduledTask -TaskName \$name -TaskPath '\\'/.test(CTL));
    assert.ok(/\$Runner = Join-Path \$Dir 'runner\.ps1'/.test(COMMON) && /\$Pinger = Join-Path \$Dir 'pinger\.ps1'/.test(COMMON), 'the scripts know their own paths');
    // the pinger: once a second, outage after 3 lost in a row, its own mutex
    assert.ok(/Global\\MeshMasterPing/.test(PINGER) && /\$OUTAGE = 3/.test(PINGER) && /SendPingAsync/.test(PINGER));
    // native programs never run with ErrorActionPreference Stop and redirected stderr
    assert.ok(!/^\s*(\$r = )?(& )?(schtasks|icacls|& \$wg)[^\n]*2>&1/m.test(RUNNER + PINGER + CTL));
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

test('speedtest: continuous ping', async () => {
    const e = env();
    e.webserver.wsagents['node//win1'] = {};
    const { cleanTests } = e.st._internal;
    const c = cleanTests([{ type: 'ping', days: 3, target: '1.1.1.1', interval: 7, count: 99 }], Date.parse('2026-12-08T10:00:00Z'));
    assert.ifError(c.error);
    assert.strictEqual(c.tests[0].interval, null, 'ping has no interval: it runs every second');
    assert.strictEqual(c.tests[0].count, undefined);
    const remoteTests = [{ id: 'pp', type: 'ping', interval: null, target: '1.1.1.1', until: '2026-12-11T10:00:00.000Z', sig: 'ping|1.1.1.1' }];
    const pm = [];
    for (let i = 0; i < 5; i++) pm.push({ t: new Date(Date.UTC(2026, 11, 8, 10, i + 1)).toISOString(), id: 'pp', type: 'pingm', m: new Date(Date.UTC(2026, 11, 8, 10, i)).toISOString(), n: 60, lost: i === 2 ? 12 : 0, avg: 10 + i, min: 8, max: 30, jit: 1.5, load: i === 4 });
    pm.splice(3, 0, { t: '2026-12-08T10:03:00.500Z', id: 'pp', type: 'outage', from: '2026-12-08T10:02:40.000Z', to: '2026-12-08T10:02:52.000Z', dur: 12 });
    const pinger = { t: '2026-12-08T10:05:10.000Z', pid: 4, targets: [{ id: 'pp', target: '1.1.1.1', consec: 0 }] };
    e.agents['node//win1'] = function (p) {
        if (p.action === 'setup') return status({ tests: remoteTests, pingTask: { exists: true, ours: true } });
        if (p.action === 'results') {
            const rows = pm.filter((r) => !p.sinceP || r.t > p.sinceP), part = rows.slice(0, 4);
            const gzp = 'MMRP ' + zlib.gzipSync(part.map((r) => JSON.stringify(r)).join('\n')).toString('base64');
            return status({ tests: remoteTests, pinger, now: '2026-12-08T10:05:20.000Z', pingCount: pm.length, more: rows.length > 4 }) + '\n' + (part.length ? gzp : '');
        }
        if (p.action === 'stop') return status({ tests: [], deleted: !!p.deleteData });
    };
    let r = post(e, { api: 'stschedule', nodeids: 'node//win1', tests: JSON.stringify([{ type: 'ping', days: 3, target: '1.1.1.1' }]) });
    await wait();
    assert.strictEqual(JSON.parse(r.body).started, 1);
    assert.strictEqual(e.sent[0].params.tests[0].interval, null);
    assert.ok(e.sent[0].script.includes(Buffer.from(require('../lib/speedtest-agent.js').PINGER, 'utf8').toString('base64')));

    post(e, { api: 'strefresh', id: 'node//win1' });
    for (let i = 0; i < 10; i++) await wait();
    const fetches = e.sent.filter((s) => s.params.action === 'results');
    assert.deepStrictEqual(fetches.map((s) => s.params.sinceP), ['', pm[3].t]);
    const n = JSON.parse(get(e, { api: 'st' }).body).nodes[0];
    assert.strictEqual(n.cachedP, 6);
    assert.strictEqual(n.pingerAge, 10, 'seconds since the pinger last wrote its state');
    assert.deepStrictEqual(n.pingSum, { secs: 300, lost: 12, outages: 1, last: { pp: { m: '2026-12-08T10:04:00.000Z', avg: 14, n: 60, lost: 0, secs: 300 } } });
    const d = JSON.parse(get(e, { api: 'strows', id: 'node//win1' }).body);
    assert.strictEqual(d.rows.length, 0);
    assert.strictEqual(d.pm.length, 5);
    assert.deepStrictEqual(d.pm[2], [Date.UTC(2026, 11, 8, 10, 2), 'pp', 60, 12, 12, 8, 30, 1.5, 0]);
    assert.strictEqual(d.pm[4][8], 1, 'during a speed test');
    assert.deepStrictEqual(d.out, [[Date.parse('2026-12-08T10:02:40Z'), Date.parse('2026-12-08T10:02:52Z'), 'pp', 12, 0]]);
    assert.strictEqual(d.pinger.pid, 4);
    assert.ok(/neprekidno/.test(d.tests[0].label));

    let lines = get(e, { api: 'stcsv', id: 'node//win1', kind: 'ping' }).body.split('\r\n').filter((x) => x);
    assert.strictEqual(lines.length, 6);
    assert.ok(lines[0].startsWith('﻿Računalo;Grupa;Adresa;Minuta'));
    assert.ok(lines[3].includes(';1.1.1.1;') && lines[3].includes(';60;12;20;'));
    lines = get(e, { api: 'stcsv', id: 'all', kind: 'outages' }).body.split('\r\n').filter((x) => x);
    assert.strictEqual(lines.length, 2);
    assert.ok(lines[1].includes(';12;'));

    const pfile = e.st._internal.cacheFile('node//win1', true);
    assert.ok(fs.existsSync(pfile));
    post(e, { api: 'ststop', id: 'node//win1', deleteData: '1' });
    assert.ok(!fs.existsSync(pfile), 'ping results deleted too');
    assert.strictEqual(JSON.parse(get(e, { api: 'st' }).body).nodes[0].pingSum, null);
});

test('speedtest: the mesh server address is saved', () => {
    const e = env();
    const { cleanMeshUrl } = e.st._internal;
    assert.strictEqual(cleanMeshUrl('https://mesh.firma.hr'), 'https://mesh.firma.hr/meshmaster-speedtest/');
    assert.strictEqual(cleanMeshUrl(' https://mesh.firma.hr:8443/mc/ '), 'https://mesh.firma.hr:8443/mc/meshmaster-speedtest/');
    assert.strictEqual(cleanMeshUrl('https://mesh.firma.hr/meshmaster-speedtest'), 'https://mesh.firma.hr/meshmaster-speedtest/');
    for (const bad of ['', 'mesh.firma.hr', 'ftp://x/', 'https://a b/', 'https://x/"><script>', 'https://x/?a=1']) assert.strictEqual(cleanMeshUrl(bad), null, bad);
    assert.strictEqual(JSON.parse(get(e, { api: 'st' }).body).meshUrl, '');
    assert.strictEqual(post(e, { api: 'stmeshurl', meshUrl: 'nije adresa' }).code, 400);
    const r = post(e, { api: 'stmeshurl', meshUrl: 'https://mesh.firma.hr' });
    assert.deepStrictEqual(JSON.parse(r.body), { ok: true, meshUrl: 'https://mesh.firma.hr/meshmaster-speedtest/' });
    assert.strictEqual(JSON.parse(get(e, { api: 'st' }).body).meshUrl, 'https://mesh.firma.hr/meshmaster-speedtest/');
    // kept after a restart
    const saved = JSON.parse(fs.readFileSync(path.join(e.datapath, 'meshmaster-speedtest.json'), 'utf8'));
    assert.strictEqual(saved.meshUrl, 'https://mesh.firma.hr/meshmaster-speedtest/');
    // other users can not change it
    assert.strictEqual(post(e, { api: 'stmeshurl', meshUrl: 'https://x.hr' }, { _id: 'user//ana', domain: '', siteadmin: 0 }).code, 401);
});

test('speedtest: Oracle listener', async () => {
    const e = env();
    const { cleanTests, testLabel } = e.st._internal;
    const now = Date.parse('2026-12-08T10:00:00Z');
    const base = { type: 'oracle', interval: 15, days: 7, target: 'db.firma.hr', port: '', tcp: '1', tns: '' };
    let c = cleanTests([base, Object.assign({}, base, { tns: '1', tnsTarget: 'PROD' }), Object.assign({}, base, { tcp: '', tns: '1' })], now);
    assert.ifError(c.error);
    assert.deepStrictEqual([c.tests[0].port, c.tests[0].tcp, c.tests[0].tns, c.tests[0].sig], [1521, true, false, 'oracle|db.firma.hr:1521|T|']);
    assert.strictEqual(c.tests[1].sig, 'oracle|db.firma.hr:1521|TN|prod');
    assert.strictEqual(testLabel(c.tests[0]), 'Oracle db.firma.hr:1521 (TCP)');
    assert.strictEqual(testLabel(c.tests[1]), 'Oracle db.firma.hr:1521 (TCP + tnsping PROD)');
    assert.strictEqual(testLabel(c.tests[2]), 'Oracle db.firma.hr:1521 (tnsping)');
    assert.strictEqual(cleanTests([Object.assign({}, base, { tns: '1', tnsTarget: 'db.firma.hr:1521/orcl.firma.hr' })], now).tests[0].tnsTarget, 'db.firma.hr:1521/orcl.firma.hr');
    const bad = (x) => cleanTests([Object.assign({}, base, x)], now).error;
    for (const x of [{ tcp: '', tns: '' }, { target: '' }, { target: 'db firma' }, { port: '99999' }, { tns: '1', tnsTarget: 'PROD & calc' }, { tns: '1', tnsTarget: '"x"' }]) assert.ok(bad(x), JSON.stringify(x));
    const agent = require('../lib/speedtest-agent.js');
    assert.ok(/'oracle' \{ RunOracle \$t \$row \}/.test(agent.RUNNER) && /function TnspingExe/.test(agent.RUNNER));

    // results: graph rows and CSV
    e.webserver.wsagents['node//win1'] = {};
    e.agents['node//win1'] = () => status({ tests: c.tests });
    post(e, { api: 'stschedule', nodeids: 'node//win1', tests: JSON.stringify([Object.assign({}, base, { tns: '1', tnsTarget: 'PROD' })]) });
    await wait();
    const id = c.tests[1].id;
    const rows = [
        { t: '2026-12-08T10:00:00.000Z', id, type: 'oracle', ok: true, tcp: 2.4, tcpMin: 1.9, tcpMax: 3.1, loss: 0, tns: 20, srv: 'db.firma.hr:1521' },
        { t: '2026-12-08T10:15:00.000Z', id, type: 'oracle', ok: false, loss: 100, srv: 'db.firma.hr:1521', err: 'TCP: 10.0.0.5:1521 se ne odaziva: isteklo vrijeme (3 s); tnsping: TNS-12535: TNS:operation timed out' }
    ];
    fs.mkdirSync(path.dirname(e.st._internal.cacheFile('node//win1')), { recursive: true });
    fs.writeFileSync(e.st._internal.cacheFile('node//win1'), rows.map((x) => JSON.stringify(x)).join('\n') + '\n');
    const g = JSON.parse(get(e, { api: 'strows', id: 'node//win1' }).body);
    assert.deepStrictEqual(g.rows[0].slice(9), ['oracle', null, 2.4, 20, 1.9, 3.1]);
    assert.strictEqual(g.rows[1][2], 0);
    const lines = get(e, { api: 'stcsv', id: 'node//win1' }).body.split('\r\n');
    assert.ok(lines[0].includes(';Oracle TCP spajanje (ms);Oracle TCP min (ms);Oracle TCP max (ms);tnsping (ms);Greška'));
    assert.ok(lines[1].includes('Oracle db.firma.hr:1521 (TCP + tnsping PROD)') && lines[1].endsWith(';2,4;1,9;3,1;20;'), lines[1]);
    assert.ok(lines[2].includes(';Ne;') && lines[2].includes('TNS-12535'), lines[2]);
});

test('speedtest: one-off and the first measurement right away', async () => {
    const e = env();
    const { cleanTests, testLabel } = e.st._internal;
    const now = Date.parse('2026-12-08T10:00:00Z');
    let c = cleanTests([{ type: 'ookla', interval: 'once', days: '' }, { type: 'ookla', interval: 15, days: 7 }], now);
    assert.ifError(c.error);
    assert.deepStrictEqual([c.tests[0].once, c.tests[0].interval, c.tests[0].until, c.tests[0].sig], [true, 0, '2026-12-15T10:00:00.000Z', 'once|ookla|']);
    assert.strictEqual(c.tests[1].sig, 'ookla|', 'a one-off and the same test with an interval are two tests');
    assert.strictEqual(testLabel(c.tests[0]), 'Ookla speedtest.net – jednokratno');
    const ip = cleanTests([{ type: 'iperf', interval: 'once', target: '10.7.90.25', port: 5201, dur: 10, dir: 'both', proto: 'tcp', streams: 1 }], now).tests[0];
    assert.ok(ip.once && ip.oldSig === undefined, 'a one-off never replaces an iperf3 test from 0.9.0');
    for (const type of ['mesh', 'ping', 'oracle', 'httpdown']) assert.ok(cleanTests([{ type, interval: 'once', size: 10, target: '1.1.1.1', url: 'https://x.hr/a', tcp: '1' }], now).error, type);

    // only on one computer
    e.webserver.wsagents['node//win1'] = {}; e.webserver.wsagents['node//win2'] = {};
    let r = post(e, { api: 'stschedule', nodeids: 'node//win1,node//win2', tests: JSON.stringify([{ type: 'ookla', interval: 'once' }]) });
    assert.strictEqual(r.code, 400);
    assert.ok(/samo na jednom računalu/.test(JSON.parse(r.body).error));

    // several computers with an interval: the first measurement one minute apart (offset 0, 1, ...)
    e.agents['node//win1'] = e.agents['node//win2'] = () => status({});
    post(e, { api: 'stschedule', nodeids: 'node//win1,node//win2', tests: JSON.stringify([{ type: 'ookla', interval: 15, days: 1 }]) });
    await wait();
    assert.deepStrictEqual(e.sent.map((x) => [x.nodeid, x.params.offset]), [['node//win1', 0], ['node//win2', 1]]);
    const agent = require('../lib/speedtest-agent.js');
    assert.ok(/AddMinutes\(\[int\]\$P\.offset % \[int\]\$n\.interval\)/.test(agent.CTL) && !/\$rnd/.test(agent.CTL), 'no random start any more');
    assert.ok(/finally \{ Unlock \}\s+# the first measurement now[^\n]*\n\s+if \(\$startSpeed\) \{\s+try \{ Start-ScheduledTask -TaskName \$SpeedTask/.test(agent.CTL), 'the task is started right after the setup, outside the lock');
    assert.ok(/if \(\$t\.once\) \{/.test(agent.RUNNER) && /\$mutex\.ReleaseMutex\(\); \$held = \$false/.test(agent.RUNNER), 'the runner waits for a test due soon without the lock');

    // the one-off result is fetched by itself
    e.sent.length = 0;
    const realSetTimeout = global.setTimeout, delays = [];
    global.setTimeout = (f, ms) => { delays.push(ms); return realSetTimeout(f, 0); };
    let done = false;
    const once = { id: 'oo', type: 'ookla', interval: 0, once: true, sig: 'once|ookla|', until: '2026-12-15T10:00:00.000Z' };
    e.agents['node//win1'] = function (p) {
        if (p.action === 'setup') return status({ tests: [once] });
        if (p.action === 'results') {
            const fetches = e.sent.filter((x) => x.params.action === 'results').length;
            if (fetches >= 2) { done = true; return status({ tests: [Object.assign({}, once, { done: '2026-12-08T10:01:10.000Z' })], count: 1, more: false }) + '\n' + gz([{ t: '2026-12-08T10:01:10.000Z', id: 'oo', type: 'ookla', ok: true, down: 90 }]); }
            return status({ tests: [once], count: 0 });
        }
    };
    try {
        post(e, { api: 'stschedule', nodeids: 'node//win1', tests: JSON.stringify([{ type: 'ookla', interval: 'once' }]) });
        for (let i = 0; i < 200 && !done; i++) await new Promise((res) => realSetTimeout(res, 2));
        for (let i = 0; i < 20; i++) await new Promise((res) => realSetTimeout(res, 2));
    } finally { global.setTimeout = realSetTimeout; }
    assert.ok(done);
    assert.deepStrictEqual(e.sent.map((x) => x.params.action), ['setup', 'results', 'results'], 'fetched until it is done, then no more');
    assert.strictEqual(delays.filter((x) => x === 75000).length, 1, 'first try when Ookla should be done');
    const n = JSON.parse(get(e, { api: 'st' }).body).nodes.find((x) => x.id === 'node//win1');
    assert.strictEqual(n.cached, 1);
    assert.strictEqual(n.tests[0].done, '2026-12-08T10:01:10.000Z');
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

// a stored zip: local headers, central directory, end record
function makeZip(files) {
    const locals = [], central = []; let off = 0;
    for (const [n, data] of files) {
        const name = Buffer.from(n);
        const h = Buffer.alloc(30); h.writeUInt32LE(0x04034b50, 0); h.writeUInt32LE(data.length, 18); h.writeUInt32LE(data.length, 22); h.writeUInt16LE(name.length, 26);
        const c = Buffer.alloc(46); c.writeUInt32LE(0x02014b50, 0); c.writeUInt32LE(data.length, 20); c.writeUInt32LE(data.length, 24); c.writeUInt16LE(name.length, 28); c.writeUInt32LE(off, 42);
        locals.push(h, name, data); central.push(c, name);
        off += 30 + name.length + data.length;
    }
    const cd = Buffer.concat(central), end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(off, 16);
    return Buffer.concat(locals.concat([cd, end]));
}

test('speedtest: iperf3', async () => {
    const e = env();
    const { cleanTests, testLabel } = e.st._internal;
    const now = Date.parse('2026-12-08T10:00:00Z');
    const base = { type: 'iperf', interval: 15, days: 7, target: 'iperf.firma.hr', port: '5201', dur: '10', dir: 'both', proto: 'tcp', streams: '4' };
    let c = cleanTests([base, Object.assign({}, base, { proto: 'udp', bw: '50', dir: 'down', dur: '5' })], now);
    assert.ifError(c.error);
    assert.deepStrictEqual([c.tests[0].port, c.tests[0].streams, c.tests[0].bw, c.tests[0].sig], [5201, 4, undefined, 'iperf|iperf.firma.hr:5201|tcp|4P|both|10s']);
    assert.deepStrictEqual([c.tests[1].bw, c.tests[1].streams, c.tests[1].sig], [50, undefined, 'iperf|iperf.firma.hr:5201|udp|50M|down|5s'], 'TCP and UDP to the same server are two tests');
    // different configurations to the same server and port are different tests, the same one twice is not
    assert.ifError(cleanTests([base, Object.assign({}, base, { streams: '1' }), Object.assign({}, base, { dir: 'up' }), Object.assign({}, base, { dur: '30' })], now).error);
    assert.ok(cleanTests([base, Object.assign({}, base, { interval: 30 })], now).error, 'the same configuration twice');
    assert.strictEqual(cleanTests([Object.assign({}, base, { target: 'IPERF.firma.hr' })], now).tests[0].sig, c.tests[0].sig, 'domain case does not matter');
    assert.strictEqual(c.tests[0].oldSig, 'iperf|iperf.firma.hr:5201|tcp', 'replaces a test set up by 0.9.0');
    assert.ok(/\$n\.oldSig -and \(\[string\]\$t\.sig -eq \[string\]\$n\.oldSig\)/.test(require('../lib/speedtest-agent.js').CTL));
    assert.strictEqual(testLabel(c.tests[0]), 'iperf3 iperf.firma.hr (TCP, 4 veze, download + upload, 10 s)');
    assert.strictEqual(testLabel(Object.assign({}, c.tests[1], { port: 5202 })), 'iperf3 iperf.firma.hr:5202 (UDP 50 Mbit/s, download, 5 s)');
    assert.strictEqual(cleanTests([Object.assign({}, base, { target: '10.7.90.25', port: '' })], now).tests[0].port, 5201, 'default port');
    const bad = (x) => cleanTests([Object.assign({}, base, x)], now).error;
    for (const x of [{ target: '' }, { target: 'a b' }, { target: '1.1.1.1;calc' }, { port: '70000' }, { port: '0' }, { dur: '7' }, { dir: 'x' }, { streams: '3' }, { proto: 'udp', bw: '0' }, { proto: 'udp', bw: '5000' }]) assert.ok(bad(x), JSON.stringify(x));

    // the form remembers the last server
    e.webserver.wsagents['node//win1'] = {};
    e.agents['node//win1'] = () => status({});
    post(e, { api: 'stschedule', nodeids: 'node//win1', tests: JSON.stringify([Object.assign({}, base, { target: '10.7.90.25', port: '5202' })]), meshUrl: 'https://mesh.firma.hr/meshmaster-speedtest/' });
    await wait();
    const st = JSON.parse(get(e, { api: 'st' }).body);
    assert.deepStrictEqual(st.iperfLast, { target: '10.7.90.25', port: 5202 });
    assert.strictEqual(st.iperfTool, null);
    const setup = e.sent[0];
    assert.strictEqual(setup.params.iperfUrl, 'https://mesh.firma.hr/meshmaster-speedtest/iperf3?key=' + setup.params.key);
    assert.ok(/'iperf' \{ RunIperf \$t \$row \}/.test(require('../lib/speedtest-agent.js').RUNNER));
    assert.ok(/InstallIperf/.test(setup.script) && /ar51an\.iPerf3/.test(setup.script));

    // upload: exe or a zip with iperf3.exe (kept whole, the DLLs are needed), then served to the computers
    const routes = {};
    e.plugin.hook_setupHttpHandlers({ app: { get: (u, f) => { routes['GET ' + u] = f; }, post: (u, f) => { routes['POST ' + u] = f; } } });
    const { EventEmitter } = require('events');
    const upload = (buf, kind) => new Promise((resolve) => {
        const req = new EventEmitter(); const res = fakeRes();
        Object.assign(req, { query: kind ? { kind } : {}, headers: { 'x-meshmaster': '1' }, session: { userid: 'user//admin' }, destroy() { } });
        res.json = (o) => { res.body = o; resolve(res); };
        routes['POST /meshmaster-speedtest/tool'](req, res);
        req.emit('data', buf); req.emit('end');
    });
    const mz = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(100, 1)]);
    const zip = makeZip([['iperf-3.19.1-win64/iperf3.exe', mz], ['iperf-3.19.1-win64/cygwin1.dll', Buffer.alloc(50, 2)]]);
    assert.strictEqual(e.st._iperfKind(zip), 'zip');
    assert.strictEqual(e.st._iperfKind(makeZip([['speedtest.exe', mz]])), null);
    let r = await upload(Buffer.from('nesto'), 'iperf');
    assert.strictEqual(r.code, 400);
    r = await upload(zip, 'iperf');
    assert.deepStrictEqual(r.body, { ok: true, size: zip.length, kind: 'zip' });
    assert.strictEqual(JSON.parse(get(e, { api: 'st' }).body).iperfTool.kind, 'zip');
    assert.ok(!fs.existsSync(path.join(e.datapath, 'meshmaster-speedtest', 'speedtest.exe')), 'the Ookla tool is not touched');
    const key = setup.params.key;
    const dl = (k) => new Promise((resolve) => {
        const chunks = [], out = new (require('stream').Writable)({ write(c, enc, cb) { chunks.push(c); cb(); } });
        Object.assign(out, fakeRes());
        out.on('finish', () => resolve(Buffer.concat(chunks)));
        out.sendStatus = (c) => resolve(c);
        routes['GET /meshmaster-speedtest/iperf3']({ query: { key: k } }, out);
    });
    assert.strictEqual(await dl('wrong'), 403);
    assert.ok((await dl(key)).equals(zip));
    r = await upload(mz, 'iperf');
    assert.strictEqual(r.body.kind, 'exe');
    assert.ok((await dl(key)).equals(mz), 'a new upload replaces the zip');

    // results: CSV with retransmits, graph rows
    const rows = [{ t: '2026-12-08T10:00:00.000Z', id: c.tests[0].id, type: 'iperf', ok: true, down: 93.5, up: 41.2, retr: 17, srv: '10.7.90.25:5202' }];
    fs.writeFileSync(e.st._internal.cacheFile('node//win1'), rows.map((x) => JSON.stringify(x)).join('\n') + '\n');
    const lines = get(e, { api: 'stcsv', id: 'node//win1' }).body.split('\r\n');
    assert.ok(lines[0].includes(';TCP retransmisije;Oracle TCP spajanje (ms);'));
    assert.ok(lines[1].includes(';iperf3 10.7.90.25:5202;Da;93,5;41,2;') && lines[1].endsWith(';17;;;;;'), lines[1]);
    assert.strictEqual(JSON.parse(get(e, { api: 'strows', id: 'node//win1' }).body).rows[0][10], 17);
});

test('speedtest: traceroute', async () => {
    const e = env();
    const { cleanTests, testLabel, parseOutput } = e.st._internal;
    const now = Date.parse('2026-12-08T10:00:00Z');
    const c = cleanTests([{ type: 'trace', interval: 15, days: 3, target: '8.8.8.8' }, { type: 'trace', interval: 'once', target: 'erp.firma.hr' }, { type: 'ping', days: 1, target: '1.1.1.1' }, { type: 'ping', days: 1, target: '9.9.9.9', trace: false }], now);
    assert.ifError(c.error);
    assert.deepStrictEqual([c.tests[0].sig, c.tests[1].sig, c.tests[1].once], ['trace|8.8.8.8', 'once|trace|erp.firma.hr', true]);
    assert.deepStrictEqual([c.tests[2].trace, c.tests[3].trace], [true, false], 'traceroute at an outage is on unless switched off');
    assert.strictEqual(testLabel(c.tests[0]), 'Traceroute 8.8.8.8');
    assert.strictEqual(testLabel(c.tests[1]), 'Traceroute erp.firma.hr – jednokratno');
    assert.strictEqual(testLabel(c.tests[2]), 'Ping 1.1.1.1 (neprekidno, traceroute pri prekidu)');
    assert.strictEqual(testLabel(c.tests[3]), 'Ping 9.9.9.9 (neprekidno)');
    assert.ok(cleanTests([{ type: 'trace', interval: 15, days: 3, target: '8.8.8.8 & calc' }], now).error);
    const agent = require('../lib/speedtest-agent.js');
    assert.ok(/'trace' \{ .*TraceInto \$row/.test(agent.RUNNER) && /if \(\[string\]\$t\.type -eq 'trace'\) \{ WriteTrace \$row; return \}/.test(agent.RUNNER));
    assert.ok(/MMRT/.test(agent.CTL) && /sinceT/.test(agent.CTL));
    // PowerShell names ignore case: in the actions $p would overwrite $P (the parameters from the server)
    const results = agent.CTL.substring(agent.CTL.indexOf("'results' {"), agent.CTL.indexOf("'stop' {"));
    assert.ok(/\$traceL = NewLines \$TraceFile \(\[string\]\$P\.sinceT\) \(\[int\]\$P\.maxT\)/.test(results));
    assert.ok(!/^\s*\$p\s*=/im.test(results.replace(/\$P\b/g, '')), 'no $p in the results action');

    const hop = (n, ip, ms) => ({ n, ip, ms: ip ? ms : [null, null, null], lost: ip ? 0 : 3 });
    const tid = c.tests[0].id, pid = c.tests[2].id;
    const trows = [
        { t: '2026-12-08T10:00:05.000Z', id: tid, type: 'trace', reason: 'sched', ok: true, srv: '8.8.8.8', dst: '8.8.8.8', reached: true, ping: 11, hops: [hop(1, '192.168.1.1', [1, 1, 2]), Object.assign(hop(2, '10.0.0.1', [5, 6, 5]), { name: 'gw.isp.hr' }), hop(3, '8.8.8.8', [11, 11, 12])] },
        { t: '2026-12-08T10:15:05.000Z', id: tid, type: 'trace', reason: 'sched', ok: true, srv: '8.8.8.8', dst: '8.8.8.8', reached: true, ping: 14, hops: [hop(1, '192.168.1.1', [1, 1, 2]), hop(2, '10.0.0.9', [5, 6, 5]), hop(3, '8.8.8.8', [14, 14, 15])] },
        { t: '2026-12-08T10:20:09.000Z', id: pid, type: 'trace', reason: 'outage', outFrom: '2026-12-08T10:19:58.000Z', ok: false, srv: '1.1.1.1', dst: '1.1.1.1', reached: false, err: 'cilj nije dosegnut, zadnji odgovor: skok 1 (192.168.1.1)', hops: [hop(1, '192.168.1.1', [1, 2, 1]), hop(2, null), hop(3, null), hop(4, null), hop(5, null), hop(6, null)] }
    ];
    const out = 'MMRT ' + zlib.gzipSync(trows.map((r) => JSON.stringify(r)).join('\n')).toString('base64');
    assert.strictEqual(parseOutput(out).traceRows.length, 3);

    // fetched with the other results, in parts after "since"
    e.webserver.wsagents['node//win1'] = {};
    e.agents['node//win1'] = (p) => {
        if (p.action === 'results') {
            assert.strictEqual(p.maxT, 1000);
            const left = trows.filter((r) => !p.sinceT || r.t > p.sinceT);
            if (left.length === 0) return status({ tests: c.tests, traceCount: 3 });
            return status({ tests: c.tests, traceCount: 3, more: left.length > 2 }) + '\n' + 'MMRT ' + zlib.gzipSync(left.slice(0, 2).map((r) => JSON.stringify(r)).join('\n')).toString('base64');
        }
        return status({ tests: c.tests });
    };
    post(e, { api: 'stschedule', nodeids: 'node//win1', tests: JSON.stringify([{ type: 'trace', interval: 15, days: 3, target: '8.8.8.8' }]) });
    await wait();
    post(e, { api: 'strefresh', id: 'node//win1' });
    await wait(); await wait();
    const resultCalls = e.sent.filter((x) => x.params.action === 'results');
    assert.deepStrictEqual(resultCalls.map((x) => x.params.sinceT), ['', '2026-12-08T10:15:05.000Z']);
    const st = JSON.parse(get(e, { api: 'st' }).body).nodes[0];
    assert.deepStrictEqual([st.cachedTr, st.remoteTraceCount, st.traceLast.reason, st.traceLast.ok], [3, 3, 'outage', false]);

    // list: route change, the outage trace; one trace with its hops
    const g = JSON.parse(get(e, { api: 'strows', id: 'node//win1' }).body);
    assert.strictEqual(g.tr.length, 3);
    assert.deepStrictEqual(g.tr.map((x) => x[10]), [0, 1, 0], 'second route differs from the first');
    assert.deepStrictEqual([g.tr[2][3], g.tr[2][4], g.tr[2][8], g.tr[2][9], g.tr[2][12]], [0, 'outage', 1, '192.168.1.1', Date.parse('2026-12-08T10:19:58.000Z')]);
    const d = JSON.parse(get(e, { api: 'sttrace', id: 'node//win1', i: '1' }).body);
    assert.deepStrictEqual([d.hops.length, d.hops[1].ip, d.prev.ips[1]], [3, '10.0.0.9', '10.0.0.1']);
    assert.strictEqual(get(e, { api: 'sttrace', id: 'node//win1', i: '9' }).code, 404);

    // CSV: one row per hop
    const lines = get(e, { api: 'stcsv', id: 'node//win1', kind: 'trace' }).body.split('\r\n').filter((l) => l);
    assert.ok(lines[0].includes('Skok;IP adresa;Ime;RTT 1 (ms)'));
    assert.strictEqual(lines.length, 1 + 3 + 3 + 6);
    assert.ok(lines[2].includes(';10.0.0.1;gw.isp.hr;5;6;5;0;'), lines[2]);
    assert.ok(lines[12].includes('prekid veze') && lines[12].includes(';*;') && lines[12].includes('cilj nije dosegnut'), lines[12]);

    // deleting the results removes the traceroutes too
    e.agents['node//win1'] = () => status({});
    post(e, { api: 'ststop', id: 'node//win1', deleteData: '1' });
    assert.ok(!fs.existsSync(e.st._internal.cacheFile('node//win1', 'trace')));
});

test('the folder on the computer: ours only (not a link, owner SYSTEM / Administrators), deleted without following links', () => {
    const setup = ctlScript({ action: 'setup', tests: [] });
    assert.match(setup, /SecureDir \(Split-Path -Parent \$Dir\) \$false\s+SecureDir \$Dir \$true/);
    assert.match(CTL, /function SecureDir[\s\S]*IsLink \$item[\s\S]*\$TrustedSids -notcontains \$o/);
    assert.ok(!/icacls|Remove-Item -Recurse/.test(CTL), 'no tool that follows links');
    assert.match(CTL, /SafeDelete \$Dir/);
});
