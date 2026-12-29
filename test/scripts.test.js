"use strict";
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path');
const { Readable } = require('stream');
const lib = require('../lib/scripts.js');

const ADMIN = { _id: 'user//admin', name: 'admin', domain: '', siteadmin: 0xFFFFFFFF };
const BOB = { _id: 'user//bob', name: 'bob', domain: '', siteadmin: 0 };

function env() {
    const datapath = fs.mkdtempSync(path.join(os.tmpdir(), 'mmscripts-'));
    const sent = {};
    const mkAgent = (id) => ({ dbNodeKey: id, send: (s) => { sent[id] = JSON.parse(s); } });
    const nodes = [
        { _id: 'node//a', name: 'PC-A', meshid: 'mesh//1', osdesc: 'Windows 11 Pro' },
        { _id: 'node//b', name: 'srv-b', meshid: 'mesh//1', osdesc: 'Ubuntu 24.04' },
        { _id: 'node//c', name: 'PC-Č', meshid: 'mesh//2', osdesc: 'Windows 10' },
        { _id: 'node//d', name: 'PC-D', meshid: 'mesh//3', osdesc: 'Windows 10' }   // no rights
    ];
    const webserver = {
        wsagents: { 'node//a': mkAgent('node//a'), 'node//b': mkAgent('node//b') },
        meshes: { 'mesh//1': { name: 'Ured', domain: '', mtype: 2 }, 'mesh//2': { name: 'Skladište', domain: '', mtype: 2 }, 'mesh//3': { name: 'Tuđa', domain: '', mtype: 2 } },
        users: { 'user//admin': ADMIN, 'user//bob': BOB },
        GetMeshRights: (u, m) => (m && m.name === 'Tuđa') ? 0 : 0xFFFFFFFF,
        GetNodeRights: (u, meshid) => (meshid === 'mesh//3') ? 0 : 0xFFFFFFFF,
        GetNodeWithRights: (d, u, id, f) => { const n = nodes.find((x) => x._id === id); f(n || null, 0xFFFFFFFF, n != null); }
    };
    const meshServer = { datapath, debug() { }, DispatchEvent() { }, webserver, config: { domains: { '': {} } }, db: { GetAllTypeNoTypeField: (t, d, f) => f(null, nodes) } };
    const plugin = require('../meshmaster.js').meshmaster({ parent: meshServer });
    plugin.server_startup();
    return { plugin, bulk: plugin.bulk, sc: plugin.scripts, webserver, sent, datapath };
}
function res() {
    const r = { headers: {}, code: 200 };
    r.status = (c) => { r.code = c; return r; }; r.set = (k, v) => { r.headers[k] = v; return r; };
    r.send = (b) => { r.body = b; }; r.json = (o) => { r.body = JSON.stringify(o); }; r.sendStatus = (c) => { r.code = c; };
    return r;
}
// raw upload as the browser sends it
function upload(t, query, body, user) {
    return new Promise((resolve) => {
        const req = Readable.from([Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8')]);
        req.query = query; req.headers = { 'x-meshmaster': '1' }; req.session = { userid: (user || ADMIN)._id };
        const r = res();
        r.send = (b) => { r.body = b; resolve(r); };
        r.sendStatus = (c) => { r.code = c; resolve(r); };
        t.sc.handleUpload(req, r);
    });
}
const get = (t, query, user) => { const r = res(); t.plugin.handleAdminReq({ query }, r, user || ADMIN); return r; };
const post = (t, body, user) => { const r = res(); t.plugin.handleAdminPostReq({ query: {}, headers: { 'x-meshmaster': '1' }, body }, r, user || ADMIN); return r; };
function cleanup(t) { for (const k in t.plugin.pending) clearTimeout(t.plugin.pending[k].timer); t.bulk.flush(); }

test('scripts: names, shells, text', () => {
    assert.strictEqual(lib.nameFromFile('C:\\fakepath\\Popis-softvera.v2.ps1'), 'Popis-softvera.v2');
    assert.deepStrictEqual(lib.shellOf('a.PS1', 'x'), { shell: 'powershell', os: 'win' });
    assert.deepStrictEqual(lib.shellOf('a.bat', 'x'), { shell: 'cmd', os: 'win' });
    assert.deepStrictEqual(lib.shellOf('a.cmd', 'x'), { shell: 'cmd', os: 'win' });
    assert.deepStrictEqual(lib.shellOf('a.sh', 'echo'), { shell: 'sh', os: 'unix' });
    assert.deepStrictEqual(lib.shellOf('a.sh', '#!/usr/bin/env bash\necho'), { shell: 'bash', os: 'unix' });
    assert.strictEqual(lib.shellOf('a.exe', 'x'), null);
    assert.strictEqual(lib.decode(Buffer.from('\ufeffWrite-Host "č"', 'utf8')), 'Write-Host "č"');
    assert.strictEqual(lib.decode(Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from('dir', 'utf16le')])), 'dir', 'UTF-16 from Windows PowerShell ISE');
    assert.strictEqual(lib.decode(Buffer.from([0x4d, 0x5a, 0, 0])), null, 'not text');
    assert.strictEqual(lib.nodeOs({ osdesc: 'Microsoft Windows 11' }), 'win');
    assert.strictEqual(lib.nodeOs({ osdesc: 'Debian 12' }), 'unix');
    assert.strictEqual(lib.nodeOs({}), null);
});

test('scripts: upload, the same name, list, view, edit, delete', async () => {
    const t = env();
    let r = await upload(t, { file: 'Popis softvera.ps1', name: '', desc: 'Instalirani programi\nza inventuru' }, '\ufeffGet-Package | Select Name');
    assert.strictEqual(r.code, 200, r.body);
    const s = JSON.parse(r.body).script;
    assert.deepStrictEqual([s.name, s.shell, s.os, s.desc, s.createdBy, s.file], ['Popis softvera', 'powershell', 'win', 'Instalirani programi\nza inventuru', 'admin', 'Popis softvera.ps1']);
    assert.strictEqual(fs.readFileSync(path.join(t.datapath, 'meshmaster-scripts', s.id + '.txt'), 'utf8'), 'Get-Package | Select Name', 'saved without the BOM');

    // the same name (any case): asks first, then replaces and keeps the id and the description
    r = await upload(t, { file: 'popis SOFTVERA.ps1' }, 'Get-Package');
    assert.strictEqual(r.code, 409);
    assert.strictEqual(JSON.parse(r.body).exists.id, s.id);
    r = await upload(t, { file: 'popis SOFTVERA.ps1', replace: '1', desc: '' }, 'Get-Package | Measure');
    const s2 = JSON.parse(r.body);
    assert.deepStrictEqual([s2.replaced, s2.script.id, s2.script.desc, s2.script.name], [true, s.id, 'Instalirani programi\nza inventuru', 'popis SOFTVERA']);

    // errors
    assert.strictEqual((await upload(t, { file: 'x.exe' }, 'MZ')).code, 400);
    assert.match(JSON.parse((await upload(t, { file: 'x.txt' }, 'dir')).body).error, /\.ps1/);
    assert.strictEqual((await upload(t, { file: 'x.ps1' }, '   ')).code, 400);
    assert.strictEqual((await upload(t, { file: 'x.ps1' }, Buffer.from([1, 0, 2]))).code, 400);
    assert.strictEqual((await upload(t, { file: 'big.sh' }, Buffer.alloc(1024 * 1024 + 10, 0x61))).code, 413);
    assert.strictEqual((await upload(t, { file: 'x.ps1' }, 'dir', BOB)).code, 401, 'site administrators only');

    await upload(t, { file: 'disk.sh', desc: '' }, '#!/bin/bash\ndf -h');
    r = get(t, { api: 'scripts' });
    assert.deepStrictEqual(JSON.parse(r.body).scripts.map((x) => [x.name, x.shellLabel, x.osLabel]), [['disk', 'bash', 'Linux / macOS'], ['popis SOFTVERA', 'PowerShell', 'Windows']]);
    assert.strictEqual(get(t, { api: 'scripts' }, BOB).code, 401);
    r = get(t, { api: 'script', id: s.id });
    assert.strictEqual(JSON.parse(r.body).text, 'Get-Package | Measure');
    r = get(t, { api: 'scriptdl', id: s.id });
    assert.match(r.headers['Content-Disposition'], /filename="popis SOFTVERA\.ps1"/);
    assert.strictEqual(r.body, 'Get-Package | Measure');

    // edit, rename (not to a name that is taken), delete
    assert.strictEqual(post(t, { api: 'scriptdesc', id: s.id, desc: 'novi opis' }).code, 200);
    const disk = t.sc.list().find((x) => x.name === 'disk');
    assert.strictEqual(post(t, { api: 'scriptrename', id: disk.id, name: 'Popis softvera' }).code, 409);
    assert.strictEqual(post(t, { api: 'scriptrename', id: disk.id, name: 'Zauzeće diska' }).code, 200);
    assert.deepStrictEqual(t.sc.list().map((x) => [x.name, x.desc]), [['popis SOFTVERA', 'novi opis'], ['Zauzeće diska', '']]);
    let r2 = res(); t.plugin.handleAdminPostReq({ query: {}, headers: {}, body: { api: 'scriptdel', id: s.id } }, r2, ADMIN);
    assert.strictEqual(r2.code, 403, 'CSRF header');
    assert.strictEqual(post(t, { api: 'scriptdel', id: s.id }).code, 200);
    assert.ok(!fs.existsSync(path.join(t.datapath, 'meshmaster-scripts', s.id + '.txt')));
    assert.deepStrictEqual(t.sc.list().map((x) => x.name), ['Zauzeće diska']);

    // kept after a restart of the server
    const again = require('../lib/scripts.js')(t.plugin);
    assert.deepStrictEqual(again.list().map((x) => x.name), ['Zauzeće diska']);
    cleanup(t);
});

test('scripts: run on picked computers, a copy kept in the job', async () => {
    const t = env();
    const s = JSON.parse((await upload(t, { file: 'Hostname.ps1', desc: 'ime' }, 'hostname')).body).script;
    // the picker: computers with rights, with their OS
    const nodes = JSON.parse(get(t, { api: 'nodes' }).body).nodes;
    assert.deepStrictEqual(nodes.map((n) => [n.name, n.platform, n.online]), [['PC-Č', 'win', false], ['PC-A', 'win', true], ['srv-b', 'unix', true]]);

    const start = (p) => new Promise((resolve) => t.bulk.startJob(ADMIN, p, (e, id) => resolve({ e, id })));
    assert.match((await start({ taskId: '_saved', scriptId: 'nema', nodeids: 'node//a' })).e, /nije pronađena/);
    assert.match((await start({ taskId: '_saved', scriptId: s.id, nodeids: '' })).e, /Odaberite/);
    assert.match((await start({ taskId: '_saved', scriptId: s.id, nodeids: 'node//d' })).e, /Ni na jednom/);
    let r = post(t, { api: 'start', taskId: '_saved', scriptId: s.id, nodeids: 'node//a,node//c,node//d', runOffline: '1', timeout: '45' });
    const id = JSON.parse(r.body).id;
    assert.ok(id, r.body);
    const job = t.bulk.jobs[0];
    assert.deepStrictEqual([job.title, job.meshName, job.timeout, Object.keys(job.nodes).sort()], ['Hostname', '2 grupe · 2 računala', 45, ['node//a', 'node//c']]);
    assert.deepStrictEqual(t.sent['node//a'].scripts, { win32: { shell: 'powershell', script: 'hostname' } });
    assert.strictEqual(job.nodes['node//c'].status, 'offline');

    // the script is changed and deleted: the job keeps what it started with
    await upload(t, { file: 'Hostname.ps1', replace: '1' }, 'Remove-Item C:\\x');
    post(t, { api: 'scriptdel', id: s.id });
    t.webserver.wsagents['node//c'] = { dbNodeKey: 'node//c', send: (x) => { t.sent['node//c'] = JSON.parse(x); } };
    t.plugin.hook_agentCoreIsStable(t.webserver.wsagents['node//c']);
    assert.strictEqual(t.sent['node//c'].scripts.win32.script, 'hostname');
    t.plugin.serveraction({ pluginaction: 'scriptResult', reqId: t.sent['node//a'].reqId, platform: 'win32', exitCode: 0, stdout: 'PC-A\r\n' }, t.webserver.wsagents['node//a']);
    assert.deepStrictEqual([job.nodes['node//a'].status, job.nodes['node//a'].stdout], ['done', 'PC-A\r\n']);
    assert.match(t.bulk.jobCsv(job), /PC-A;Ured;Windows 11 Pro;Gotovo/);

    // one group: its name
    const s3 = JSON.parse((await upload(t, { file: 'up.sh' }, 'uptime')).body).script;
    await start({ taskId: '_saved', scriptId: s3.id, nodeids: ['node//b'] });
    assert.strictEqual(t.bulk.jobs[0].meshName, 'Ured · 1 računalo');
    assert.deepStrictEqual(Object.keys(t.sent['node//b'].scripts).sort(), ['darwin', 'freebsd', 'linux']);
    // the old way (a whole group) still works
    assert.ifError((await start({ taskId: 'monitors', meshid: 'mesh//1' })).e);
    assert.strictEqual(t.bulk.jobs[0].meshName, 'Ured');
    cleanup(t);
});

test('scripts: the device page lists the scripts for its OS and runs one', async () => {
    const t = env();
    const win = JSON.parse((await upload(t, { file: 'Win.ps1', desc: 'w' }, 'hostname')).body).script;
    await upload(t, { file: 'Lin.sh' }, 'uname -a');
    const toBrowser = [];
    const session = (u) => ({ user: u, domain: { id: '' }, ws: { send: (x) => toBrowser.push(JSON.parse(x)) } });
    t.plugin.serveraction({ pluginaction: 'scriptList', nodeid: 'node//a' }, session(ADMIN), t.webserver);
    let m = toBrowser.pop();
    assert.deepStrictEqual([m.method, m.os, m.scripts.map((x) => x.name)], ['scriptList', 'win', ['Win']]);
    t.plugin.serveraction({ pluginaction: 'scriptList', nodeid: 'node//b' }, session(ADMIN), t.webserver);
    assert.deepStrictEqual(toBrowser.pop().scripts.map((x) => x.name), ['Lin']);
    t.plugin.serveraction({ pluginaction: 'scriptList', nodeid: 'node//a' }, session(BOB), t.webserver);
    assert.match(toBrowser.pop().error, /administrator/);
    t.plugin.serveraction({ pluginaction: 'scriptGet', scriptId: win.id, nodeid: 'node//a' }, session(ADMIN), t.webserver);
    assert.deepStrictEqual(toBrowser.pop().script.text, 'hostname');

    // run: the result comes back where a custom script's does
    t.plugin.serveraction({ pluginaction: 'runSaved', scriptId: win.id, nodeid: 'node//a', timeout: 20 }, session(ADMIN), t.webserver);
    m = toBrowser.pop();
    assert.deepStrictEqual([m.method, m.taskId, m.status], ['taskResult', '_custom', 'running']);
    assert.deepStrictEqual([t.sent['node//a'].timeout, t.sent['node//a'].scripts.win32.script], [20, 'hostname']);
    t.plugin.serveraction({ pluginaction: 'scriptResult', reqId: t.sent['node//a'].reqId, platform: 'win32', exitCode: 0, stdout: 'PC-A' }, t.webserver.wsagents['node//a']);
    m = toBrowser.pop();
    assert.deepStrictEqual([m.status, m.stdout], ['done', 'PC-A']);
    // a Windows script on Linux, and not an administrator
    t.plugin.serveraction({ pluginaction: 'runSaved', scriptId: win.id, nodeid: 'node//b' }, session(ADMIN), t.webserver);
    assert.match(toBrowser.pop().error, /za Windows/);
    t.plugin.serveraction({ pluginaction: 'runSaved', scriptId: win.id, nodeid: 'node//a' }, session(BOB), t.webserver);
    assert.match(toBrowser.pop().error, /administratori/);

    // the browser code: the select is filled and the run sends the chosen script
    const sentWs = [];
    const el = {};
    const doc = { getElementById: (id) => el[id] || (el[id] = { innerHTML: '', value: '', style: {} }) };
    global.document = doc; global.window = { meshmasterState: { node: 'node//a', results: {} } };
    global.meshserver = { send: (x) => sentWs.push(x) };
    global.pluginHandler = { meshmaster: {} };
    for (const k of t.plugin.exports) global.pluginHandler.meshmaster[k] = t.plugin[k];
    t.plugin.serveraction({ pluginaction: 'scriptList', nodeid: 'node//a' }, session(ADMIN), t.webserver);
    t.plugin.scriptList(null, toBrowser.pop());
    assert.match(el.mmSaved.innerHTML, /Win \(PowerShell\)/);
    doc.getElementById('mmSaved').value = win.id; doc.getElementById('mmTimeout').value = '30';
    t.plugin.savedChanged();
    assert.match(el.mmSavedDesc.innerHTML, /^w\nPowerShell · 8 B · spremljeno /);
    t.plugin.runSaved();
    assert.deepStrictEqual([sentWs[0].pluginaction, sentWs[0].scriptId, sentWs[0].timeout], ['runSaved', win.id, 30]);
    t.plugin.loadSaved();
    t.plugin.serveraction(sentWs[1], session(ADMIN), t.webserver);
    t.plugin.scriptList(null, toBrowser.pop());
    assert.deepStrictEqual([el.mmScript.value, el.mmShell.value], ['hostname', 'powershell']);
    delete global.document; delete global.window; delete global.meshserver; delete global.pluginHandler;
    cleanup(t);
});
