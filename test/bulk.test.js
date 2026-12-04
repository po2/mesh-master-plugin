"use strict";
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path');

const ADMIN = { _id: 'user//admin', name: 'admin', domain: '', siteadmin: 0xFFFFFFFF };

function env() {
    const datapath = fs.mkdtempSync(path.join(os.tmpdir(), 'mmtest-'));
    const sent = {};
    const mkAgent = (id) => ({ dbNodeKey: id, send: (s) => { sent[id] = JSON.parse(s); } });
    const nodes = [
        { _id: 'node//a', name: 'PC-A', meshid: 'mesh//1', osdesc: 'Windows 11' },
        { _id: 'node//b', name: 'PC-B', meshid: 'mesh//1', osdesc: 'Ubuntu' },
        { _id: 'node//c', name: 'PC-C', meshid: 'mesh//2', osdesc: 'Windows 10' },
        { _id: 'node//d', name: 'PC-D', meshid: 'mesh//3', osdesc: 'Windows 10' } // no rights
    ];
    const webserver = {
        wsagents: { 'node//a': mkAgent('node//a'), 'node//c': mkAgent('node//c') }, // b is offline
        meshes: { 'mesh//1': { name: 'Ured', domain: '', mtype: 2 }, 'mesh//2': { name: 'Skladište', domain: '', mtype: 2 }, 'mesh//3': { name: 'Tuđa', domain: '', mtype: 2 } },
        users: { 'user//admin': ADMIN },
        GetMeshRights: (u, m) => (m === 'mesh//3' || (m && m.name === 'Tuđa')) ? 0 : 0xFFFFFFFF,
        GetNodeRights: (u, meshid) => (meshid === 'mesh//3') ? 0 : 0xFFFFFFFF
    };
    const meshServer = { datapath, debug() { }, DispatchEvent() { }, webserver, db: { GetAllTypeNoTypeField: (t, d, f) => f(null, nodes) } };
    const plugin = require('../meshmaster.js').meshmaster({ parent: meshServer });
    plugin.server_startup();
    return { plugin, bulk: plugin.bulk, webserver, sent, mkAgent, datapath, meshServer };
}

function reply(t, nodeid, extra) {
    const cmd = t.sent[nodeid];
    t.plugin.serveraction(Object.assign({ pluginaction: 'scriptResult', reqId: cmd.reqId }, extra), t.webserver.wsagents[nodeid]);
}

function cleanup(t) { for (const k in t.plugin.pending) clearTimeout(t.plugin.pending[k].timer); t.bulk.flush(); }

test('monitors job across all groups, offline device runs on connect, CSV', async () => {
    const t = env();
    assert.deepStrictEqual(t.bulk.listGroups(ADMIN).map((g) => g.name), ['Skladište', 'Ured']);
    const id = await new Promise((res, rej) => t.bulk.startJob(ADMIN, { taskId: 'monitors', meshid: '*', runOffline: true }, (e, id) => e ? rej(e) : res(id)));
    const job = t.bulk.jobs[0];
    assert.strictEqual(job.id, id);
    assert.deepStrictEqual(Object.keys(job.nodes).sort(), ['node//a', 'node//b', 'node//c']); // no rights on d
    assert.strictEqual(job.nodes['node//b'].status, 'offline');
    assert.strictEqual(job.nodes['node//a'].status, 'running');

    reply(t, 'node//a', { platform: 'win32', exitCode: 0, stdout: JSON.stringify({ monitors: [{ name: 'DELL P2422H', manufacturerCode: 'DEL', productCode: 'A0F1', serial: 'CN0ABC', year: 2022, week: 3, widthCm: 53, heightCm: 30, videoOutput: 10, active: true }, { name: 'DELL P2422H', manufacturerCode: 'DEL', serial: 'CN0XYZ', active: true }], adapters: [] }) });
    reply(t, 'node//c', { error: 'Isteklo vrijeme (60 s)', platform: 'win32' });
    assert.strictEqual(job.nodes['node//a'].status, 'done');
    assert.strictEqual(job.nodes['node//a'].data.monitors.length, 2);
    assert.strictEqual(job.nodes['node//c'].status, 'error');

    // b comes online
    t.webserver.wsagents['node//b'] = t.mkAgent('node//b');
    t.plugin.hook_agentCoreIsStable(t.webserver.wsagents['node//b']);
    assert.strictEqual(job.nodes['node//b'].status, 'running');
    reply(t, 'node//b', { platform: 'linux', exitCode: 0, stdout: 'NODRM\n' });
    assert.strictEqual(job.nodes['node//b'].status, 'done');

    const csv = t.bulk.jobCsv(job);
    assert.ok(csv.startsWith('﻿Uređaj;Grupa;OS;Status'));
    const lines = csv.trim().split('\r\n');
    assert.strictEqual(lines.length, 1 + 2 + 1 + 1); // header + 2 monitors on A + B + C
    assert.ok(lines.some((l) => l.startsWith('PC-A;Ured;Windows 11;Gotovo;') && l.includes(';DELL P2422H;Dell;DEL;A0F1;CN0ABC;2022;3;24;53;30;DisplayPort;')));
    assert.ok(lines.some((l) => l.startsWith('PC-C;Skladište;Windows 10;Greška;') && l.endsWith('Isteklo vrijeme (60 s)')));
    assert.ok(lines.some((l) => l.startsWith('PC-B;') && l.includes('Nema /sys/class/drm')));

    // persisted and reloaded after a "restart"
    t.bulk.flush();
    const saved = JSON.parse(fs.readFileSync(path.join(t.datapath, 'meshmaster-jobs.json'), 'utf8'));
    assert.strictEqual(saved[0].nodes['node//a'].data.monitors[0].serial, 'CN0ABC');
    cleanup(t);
});

test('custom bulk script, group filter, validation, retry', async () => {
    const t = env();
    const start = (p) => new Promise((res) => t.bulk.startJob(ADMIN, p, (e, id) => res({ e, id })));
    assert.match((await start({ taskId: '_custom', meshid: 'mesh//1' })).e, /prazna/);
    assert.match((await start({ taskId: '_custom', meshid: 'mesh//3', unixShell: 'sh', unixScript: 'id' })).e, /nema uređaja/);
    const r = await start({ taskId: '_custom', meshid: 'mesh//1', title: 'Hostname', winShell: 'powershell', winScript: 'hostname', unixShell: 'bash', unixScript: 'hostname', timeout: '30' });
    assert.ifError(r.e);
    const job = t.bulk.jobs[0];
    assert.deepStrictEqual(Object.keys(job.nodes), ['node//a', 'node//b']);
    assert.strictEqual(job.nodes['node//b'].error, 'Agent nije spojen (uređaj je offline).'); // runOffline off
    assert.strictEqual(t.sent['node//a'].timeout, 30);
    assert.strictEqual(t.sent['node//a'].scripts.win32.script, 'hostname');
    reply(t, 'node//a', { platform: 'win32', exitCode: 0, stdout: '=PC-A\r\n', stderr: '' });
    const csv = t.bulk.jobCsv(job);
    assert.ok(csv.includes(";'=PC-A;"), 'formula injection guarded'); // starts with '=' -> prefixed

    // retry: b now online
    t.webserver.wsagents['node//b'] = t.mkAgent('node//b');
    t.bulk.retryJob(job);
    assert.strictEqual(job.nodes['node//b'].status, 'running');
    cleanup(t);
});

test('HTTP endpoints: admin only, CSRF header, CSV download', async () => {
    const t = env();
    const res = () => { const r = { headers: {}, code: 200 }; r.status = (c) => { r.code = c; return r; }; r.set = (k, v) => { r.headers[k] = v; }; r.send = (b) => { r.body = b; }; r.sendStatus = (c) => { r.code = c; }; return r; };
    let r = res(); t.plugin.handleAdminReq({ query: { pin: 'meshmaster' } }, r, { siteadmin: 0 }); assert.strictEqual(r.code, 401);
    r = res(); t.plugin.handleAdminReq({ query: { pin: 'meshmaster' } }, r, ADMIN); assert.match(r.body, /Mesh Master/);
    r = res(); t.plugin.handleAdminPostReq({ query: {}, headers: {}, body: { api: 'start', taskId: 'monitors', meshid: '*' } }, r, ADMIN); assert.strictEqual(r.code, 403);
    r = res(); t.plugin.handleAdminPostReq({ query: {}, headers: { 'x-meshmaster': '1' }, body: { api: 'start', taskId: 'monitors', meshid: 'mesh//2' } }, r, ADMIN);
    const id = JSON.parse(r.body).id; assert.ok(id);
    r = res(); t.plugin.handleAdminReq({ query: { api: 'job', id } }, r, ADMIN);
    assert.strictEqual(JSON.parse(r.body).nodes[0].name, 'PC-C');
    r = res(); t.plugin.handleAdminReq({ query: { csv: id } }, r, ADMIN);
    assert.match(r.headers['Content-Disposition'], /attachment; filename="meshmaster-monitors-/);
    cleanup(t);
});
