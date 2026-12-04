"use strict";
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path'), vm = require('vm');
const printers = require('../tasks/printers.js');
const S = require('../modules_meshcore/meshmaster-snmp.js');
const fake = require('./fake-snmp.js');

test('range parsing', () => {
    assert.deepStrictEqual(S.parseRanges('192.168.1.0/30', 4096).list.map(S.intToIp), ['192.168.1.1', '192.168.1.2']);
    assert.strictEqual(S.parseRanges('10.0.0.0/24', 4096).list.length, 254);
    assert.deepStrictEqual(S.parseRanges('10.0.0.5-7, 10.0.0.6, 10.0.1.9', 4096).list.map(S.intToIp), ['10.0.0.5', '10.0.0.6', '10.0.0.7', '10.0.1.9']);
    assert.match(S.parseRanges('10.0.0.0/8', 4096).error, /\/16/);
    assert.match(S.parseRanges('10.0.0.0/20', 1000).error, /Previše/);
    assert.match(S.parseRanges('300.1.1.1', 4096).error, /Neispravna/);
    assert.match(S.parseRanges('10.0.0.9-3', 4096).error, /raspon/);
});

test('BER round trip', () => {
    const req = S.decodeMessage(S.encodeRequest(1, 'public', 0xA1, 1234567, ['1.3.6.1.2.1.43.11.1.1.6.1', '1.3.6.1.4.1.1347.43.5.1.1.28.1']));
    assert.strictEqual(req.version, 1);
    assert.strictEqual(req.reqId, 1234567);
    assert.strictEqual(req.pduType, 0xA1);
    assert.deepStrictEqual(req.varbinds.map((v) => v.oid), ['1.3.6.1.2.1.43.11.1.1.6.1', '1.3.6.1.4.1.1347.43.5.1.1.28.1']);
    for (const n of [0, 1, 127, 128, 255, 256, -1, -2, -3, -128, -129, 48213, 2147483647, -2147483648]) {
        const b = S.seq([S.encOid('1.3'), S.encInt(n)]);
        const msg = S.seq([S.encInt(0), S.encStr('x'), S.seq([S.encInt(1), S.encInt(0), S.encInt(0), S.seq([b])], 0xA2)]);
        assert.strictEqual(S.decodeMessage(msg).varbinds[0].value, n, 'int ' + n);
    }
});

test('options validation', () => {
    assert.deepStrictEqual(printers.validateOptions({}).options, { community: 'public', ranges: '' });
    assert.deepStrictEqual(printers.validateOptions({ community: 'tajna', ranges: ' 10.0.0.0/24 ' }).options, { community: 'tajna', ranges: '10.0.0.0/24' });
    assert.ok(printers.validateOptions({ ranges: '10.0.0.1; rm -rf /' }).error);
    assert.ok(printers.validateOptions({ community: 'a\nb' }).error);
});

test('manufacturer + parse', () => {
    const m = printers._internal.manufacturer;
    assert.strictEqual(m({ sysObjectID: '1.3.6.1.4.1.1347.41' }), 'Kyocera');
    assert.strictEqual(m({ sysObjectID: '1.3.6.1.4.1.99999.1', model: 'Canon iR-ADV C3530' }), 'Canon');
    const r = printers.parse('win32', JSON.stringify({ printers: [{ ip: '10.0.0.5', sysObjectID: '1.3.6.1.4.1.11.2.3.9.1', model: 'HP LaserJet', supplies: [{ name: 'Black', percent: 5 }, { name: 'Drum', level: -3, percent: null }] }] }));
    assert.strictEqual(r.printers[0].manufacturer, 'HP');
    assert.strictEqual(r.printers[0].suppliesText, 'Black 5%; Drum (ima)');
});

test('scanner against fake devices (Node)', async () => {
    const f = await new Promise((res) => { const x = fake.start(16170, () => res(x)); });
    const r = await new Promise((res) => S.scan({ ranges: '127.0.0.1-127.0.0.6', port: 16170, timeout: 300 }, res));
    f.close();
    assert.deepStrictEqual(r.printers.map((p) => p.ip), ['127.0.0.2', '127.0.0.3', '127.0.0.4']);
    assert.deepStrictEqual(r.others.map((p) => p.ip), ['127.0.0.5']);
    assert.strictEqual(r.printers[0].mac, 'A0:B1:C2:D3:E4:F5');
    assert.strictEqual(r.printers[1].snmpVersion, 'v1');
    assert.strictEqual(r.printers[2].serial, 'VCF8Z00123');
    assert.deepStrictEqual(r.printers[2].markers, [9876, 4321]);
    const wrong = await new Promise((res) => { const x = fake.start(16171, () => S.scan({ ranges: '127.0.0.2', port: 16171, timeout: 200, community: 'krivi' }, (r) => { x.close(); res(r); })); });
    assert.strictEqual(wrong.printers.length, 0);
    assert.strictEqual(wrong.stats.received, 0, 'wrong community: device stays silent');
    assert.ok(wrong.stats.sent >= 2);
    assert.strictEqual(r.stats.responderCount, 4);
    assert.deepStrictEqual(r.stats.responders, ['127.0.0.2', '127.0.0.3', '127.0.0.4', '127.0.0.5']);
});

test('base64 + relay script', () => {
    for (let n = 0; n < 40; n++) {
        const bytes = Array.from({ length: n }, (_, i) => (i * 37 + n) & 255);
        assert.strictEqual(S.b64enc(bytes), Buffer.from(bytes).toString('base64'));
        assert.deepStrictEqual(S.b64dec(Buffer.from(bytes).toString('base64')), bytes);
    }
    assert.ok(/^[\x09\x0a\x0d\x20-\x7e]*$/.test(S.RELAY_PS), 'relay script is plain ASCII (written to a .ps1 without BOM)');
    assert.ok(S.RELAY_PS.includes('-1744830452') && S.RELAY_PS.includes('.Connect(') && S.RELAY_PS.includes('TcpListener') && !/ReadLine|Console]::In|OpenStandardInput/.test(S.RELAY_PS), 'connected UDP sockets, SIO_UDP_CONNRESET off, input over TCP not stdin');
});

test('scanner through the UDP relay process (Windows path)', async () => {
    const f = await new Promise((res) => { const x = fake.start(16172, () => res(x)); });
    const relay = [process.execPath, ['node', path.join(__dirname, 'fake-relay.js')]];
    // Node's execFile takes argv without argv[0]; MeshAgent's includes it -> tests pass a Node-style shim
    const cp = require('child_process'), orig = cp.execFile;
    cp.execFile = (file, args, o) => orig(file, args.slice(1), o);
    try {
        const r = await new Promise((res) => S.scan({ ranges: '127.0.0.1-127.0.0.6', port: 16172, timeout: 300, relayCommand: relay }, res));
        assert.strictEqual(r.stats.transport, 'powershell');
        assert.ok(r.stats.relay.sent > 0 && r.stats.relay.sent === r.stats.relay.lines && r.stats.relay.received > 0, JSON.stringify(r.stats));
        assert.deepStrictEqual(r.printers.map((p) => [p.ip, p.serial]), [['127.0.0.2', 'PHBQK12345'], ['127.0.0.3', 'L1234B5678'], ['127.0.0.4', 'VCF8Z00123']]);
        // relay started from a temp script file (as on Windows): the file is removed afterwards
        const tmp = path.join(os.tmpdir(), 'mm-relay-' + Date.now() + '.js');
        const r3 = await new Promise((res) => S.scan({ ranges: '127.0.0.2', port: 16172, timeout: 300, relayCommand: () => { fs.copyFileSync(path.join(__dirname, 'fake-relay.js'), tmp); return [process.execPath, ['node', tmp], tmp]; } }, res));
        assert.strictEqual(r3.stats.transport, 'powershell');
        assert.strictEqual(r3.printers.length, 1);
        await new Promise((res) => setTimeout(res, 2500));
        assert.ok(!fs.existsSync(tmp), 'temp relay script removed');
        // relay that cannot start -> falls back to the native socket
        const r2 = await new Promise((res) => S.scan({ ranges: '127.0.0.2', port: 16172, timeout: 300, relayCommand: ['/nonexistent/powershell', ['powershell']] }, res));
        assert.strictEqual(r2.stats.transport, 'native');
        assert.strictEqual(r2.printers.length, 1);
        assert.match(r2.stats.socketErrors.join(' '), /relay/);
    } finally { cp.execFile = orig; f.close(); }
});

function env() {
    const datapath = fs.mkdtempSync(path.join(os.tmpdir(), 'mmtest-'));
    const sent = {};
    const mk = (id) => ({ dbNodeKey: id, send: (s) => { sent[id] = JSON.parse(s); } });
    const nodes = [{ _id: 'node//a', name: 'PC-A', meshid: 'mesh//1', osdesc: 'Windows 11' }, { _id: 'node//b', name: 'PC-B', meshid: 'mesh//1', osdesc: 'Windows 10' }, { _id: 'node//c', name: 'PC-C', meshid: 'mesh//1', osdesc: 'Windows 10' }];
    const webserver = { wsagents: { 'node//a': mk('node//a'), 'node//b': mk('node//b') }, meshes: { 'mesh//1': { name: 'Ured', domain: '', mtype: 2 } }, users: {}, GetMeshRights: () => 0xFFFFFFFF, GetNodeRights: () => 0xFFFFFFFF, GetNodeWithRights: (d, u, n, f) => f({ _id: n, meshid: 'mesh//1' }, 0xFFFFFFFF, true) };
    const meshServer = { datapath, debug() { }, DispatchEvent() { }, webserver, db: { GetAllTypeNoTypeField: (t, d, f) => f(null, nodes) } };
    const plugin = require('../meshmaster.js').meshmaster({ parent: meshServer });
    plugin.server_startup();
    return { plugin, webserver, sent };
}

test('device tab request -> agent snmpScan -> parsed result', () => {
    const t = env(), toBrowser = [];
    const session = { user: { _id: 'user//x', siteadmin: 0 }, domain: { id: '' }, ws: { send: (s) => toBrowser.push(JSON.parse(s)) } };
    t.plugin.serveraction({ pluginaction: 'runTask', taskId: 'printers', nodeid: 'node//a', options: { ranges: '10.0.0.0/24', community: 'public' } }, session, t.webserver);
    const cmd = t.sent['node//a'];
    assert.strictEqual(cmd.pluginaction, 'snmpScan');
    assert.deepStrictEqual(cmd.options, { community: 'public', ranges: '10.0.0.0/24' });
    assert.strictEqual(cmd.scripts, undefined);
    t.plugin.serveraction({ pluginaction: 'scriptResult', reqId: cmd.reqId, platform: 'win32', exitCode: 0, stdout: JSON.stringify({ printers: [{ ip: '10.0.0.9', sysObjectID: '1.3.6.1.4.1.2435.2', model: 'HL-L2350DW', serial: 'E7', pageCount: 5 }], others: [] }) }, t.webserver.wsagents['node//a']);
    assert.strictEqual(toBrowser[1].data.printers[0].manufacturer, 'Brother');
    // invalid options rejected before anything is sent
    t.plugin.serveraction({ pluginaction: 'runTask', taskId: 'printers', nodeid: 'node//b', options: { ranges: '$(reboot)' } }, session, t.webserver);
    assert.strictEqual(t.sent['node//b'], undefined);
    assert.strictEqual(toBrowser[2].status, 'error');
    for (const k in t.plugin.pending) clearTimeout(t.plugin.pending[k].timer);
});

test('bulk printers job: CSV merges the same printer seen by several devices', async () => {
    const t = env();
    const ADMIN = { _id: 'user//admin', name: 'admin', domain: '', siteadmin: 0xFFFFFFFF };
    await new Promise((res, rej) => t.plugin.bulk.startJob(ADMIN, { taskId: 'printers', meshid: '*', options: { community: 'public' } }, (e) => e ? rej(e) : res()));
    const job = t.plugin.bulk.jobs[0];
    assert.strictEqual(t.sent['node//a'].pluginaction, 'snmpScan');
    const hp = { ip: '10.0.0.5', sysObjectID: '1.3.6.1.4.1.11.2', model: 'HP LaserJet M404', serial: 'PHB1', pageCount: 100, mac: 'AA:BB:CC:DD:EE:01', supplies: [{ name: 'Black', percent: 40 }] };
    const res = (id, list) => t.plugin.serveraction({ pluginaction: 'scriptResult', reqId: t.sent[id].reqId, platform: 'win32', exitCode: 0, stdout: JSON.stringify({ printers: list, others: [], ranges: ['10.0.0.0/24'], scanned: 254 }) }, t.webserver.wsagents[id]);
    res('node//a', [hp, { ip: '10.0.0.7', model: 'Kyocera ECOSYS', sysObjectID: '1.3.6.1.4.1.1347.41', pageCount: 7 }]);
    res('node//b', [Object.assign({}, hp, { pageCount: 101 })]);
    const csv = t.plugin.bulk.jobCsv(job);
    assert.ok(csv.startsWith('﻿IP adresa;'), 'UTF-8 BOM for Excel');
    const lines = csv.trim().split('\r\n'); // note: trim() also removes the BOM
    assert.strictEqual(lines.length, 1 + 2 + 1); // HP once, Kyocera, PC-C offline note
    assert.ok(lines[1].startsWith('10.0.0.5;HP;HP LaserJet M404;PHB1;'));
    assert.ok(lines[1].includes(';Black 40%;') && lines[1].includes(';PC-A, PC-B;Ured;'));
    assert.ok(/;10[01];/.test(lines[1]));
    assert.ok(lines[2].startsWith('10.0.0.7;Kyocera;'));
    assert.ok(lines[3].includes(';PC-C;Ured;') && lines[3].includes('Skeniranje: Offline'));
    for (const k in t.plugin.pending) clearTimeout(t.plugin.pending[k].timer);
    t.plugin.bulk.flush();
});

test('device tab renders printers (browser code)', () => {
    const plugin = require('../meshmaster.js').meshmaster({ parent: { debug() { } } });
    let src = '(function(){ var obj = {}; obj.meshmaster = {};\n';
    for (const f of plugin.exports) src += 'obj.meshmaster.' + f + ' = ' + plugin[f].toString() + '\n';
    src += 'return obj; })()';
    const ctx = vm.createContext({});
    const ph = vm.runInContext(src, ctx);
    ctx.pluginHandler = ph;
    const html = ph.meshmaster.renderPrinters({ scanned: 254, ranges: ['10.0.0.0/24'], printers: [{ ip: '10.0.0.5', manufacturer: 'HP', model: '<b>x</b>', serial: 'S1', pageCount: 5, supplies: [{ name: 'Black', percent: 8 }, { name: 'Drum', level: -3, percent: null }] }], others: [{ ip: '10.0.0.1', sysName: 'sw' }] });
    assert.ok(html.includes('&lt;b&gt;x&lt;/b&gt;'));
    assert.ok(html.includes('color:#c00">8%'));
    assert.ok(html.includes('Drum: ima'));
    assert.ok(html.includes('Drugi SNMP uređaji (1)'));
    const none = ph.meshmaster.renderPrinters({ scanned: 254, ranges: ['10.80.11.0/24'], printers: [], others: [], stats: { sent: 508, received: 0, responderCount: 0, responders: [] } });
    assert.ok(none.includes('Nijedna adresa nije odgovorila') && none.includes('SNMPv3'));
});
