/**
 * Speedtest (Windows): scheduled speed tests that run on the computers themselves.
 *
 * The plugin sets up a scheduled task on each chosen computer (lib/speedtest-agent.js) that runs the
 * tests every X minutes for Y days and keeps the results in a file on that computer. "Osvježi" copies
 * the new results to the server (meshcentral-data/meshmaster-speedtest/<node>.jsonl) for the table,
 * the graph and the CSV; results are deleted only when the user deletes them.
 *
 * Test types:
 *   ookla     Ookla Speedtest CLI (speedtest.net), installed with winget or from the MeshCentral server
 *   mesh      download / upload to this MeshCentral server (endpoints below, protected by a key)
 *   ping      continuous: one ping per second for the whole period (per minute: sent, lost, avg/min/max,
 *             jitter; and every outage = 3 or more lost pings in a row, with its start, end and length)
 *   httpdown  download speed from a URL
 *   httpup    upload speed to a URL (POST)
 *   oracle    Oracle listener: TCP connect time to host:port (5 tries) and/or tnsping (Oracle client on the computer)
 *   iperf     iperf3 client to your own iperf3 server (TCP with 1-8 streams or UDP at a set rate; download,
 *             upload or both), iperf3 installed with winget or from the MeshCentral server
 *
 * HTTP endpoints added to MeshCentral (for the computers, with ?key=):
 *   GET  <domain>/meshmaster-speedtest/ping | down?size=MB | speedtest.exe | iperf3     POST .../up
 * and for site administrators (logged-in session): POST .../tool  (speedtest.exe or the Ookla zip;
 * with ?kind=iperf: iperf3.exe or a zip with iperf3.exe and its DLLs)
 */
"use strict";

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { toCsv } = require('./csv.js');
const { ctlScript } = require('./speedtest-agent.js');

const SITERIGHT_ADMIN = 0xFFFFFFFF;
const TYPES = ['ookla', 'mesh', 'ping', 'httpdown', 'httpup', 'iperf', 'oracle', 'trace'];
const IPERF_DUR = [5, 10, 30];
const IPERF_STREAMS = [1, 4, 8];
const IPERF_DIR = ['down', 'up', 'both'];
const ONCE_TYPES = ['ookla', 'iperf', 'trace'];
const FETCH_TRACES = 1000;             // traceroutes per agent request (a few kB each)
const ONCE_WAIT_DAYS = 7;
const HOST_RE = /^[A-Za-z0-9][A-Za-z0-9.\-:]{0,252}$/;
const UP_SIZES = [1, 5, 10, 25];
const DOWN_SIZES = [1, 5, 10, 25, 50, 100];
const MAX_TESTS = 10;
const FETCH_ROWS = 5000;                 // result lines per agent request (gzip, well under the agent's output limit)
const MAX_MESH_PARALLEL = 4;             // "Mesh server" tests the server serves at once
const MAX_TOOL = 30 * 1024 * 1024;
const TIMEOUT = { setup: 420, status: 90, results: 180, stop: 200 };
const OP_LABEL = { setup: 'Postavljanje', status: 'Provjera', results: 'Preuzimanje rezultata', stop: 'Zaustavljanje', delete: 'Brisanje' };

function iso(t) { return new Date(t).toISOString(); }
function num(v) { const n = Number(v); return (v === null || v === undefined || v === '' || isNaN(n)) ? null : n; }

// Checks the tests from the form. Returns { tests } or { error }.
function cleanTests(list, now) {
    if (!Array.isArray(list) || list.length === 0) return { error: 'Dodajte barem jedan test.' };
    if (list.length > MAX_TESTS) return { error: 'Najviše ' + MAX_TESTS + ' testova odjednom.' };
    const out = [];
    for (const t of list) {
        if ((t == null) || (TYPES.indexOf(t.type) < 0)) return { error: 'Nepoznata vrsta testa.' };
        // one-off ("once"): measured once, right away; an offline computer gets it when it connects (up to ONCE_WAIT_DAYS)
        const once = (t.interval === 'once' || t.once === true);
        if (once && ONCE_TYPES.indexOf(t.type) < 0) return { error: 'Jednokratno mjerenje je moguće samo za Ookla, iperf3 i traceroute.' };
        const interval = (t.type === 'ping') ? null : (once ? 0 : parseInt(t.interval, 10)), days = once ? ONCE_WAIT_DAYS : parseInt(t.days, 10);
        if ((t.type !== 'ping') && !once && !(interval >= 5 && interval <= 60 && interval % 5 === 0)) return { error: 'Interval mora biti 5 – 60 minuta (u koracima od 5).' };
        if (!(days >= 1 && days <= 30)) return { error: 'Trajanje mora biti 1 – 30 dana.' };
        const c = { id: crypto.randomBytes(4).toString('hex'), type: t.type, interval: interval, days: days, created: iso(now), until: iso(now + days * 86400000) };
        if (once) c.once = true;
        let target = '';
        switch (t.type) {
            case 'ookla': {
                const s = String(t.serverId || '').trim();
                if (s !== '') { if (!/^\d{1,7}$/.test(s)) return { error: 'ID Ookla servera mora biti broj.' }; c.serverId = parseInt(s, 10); target = s; }
                break;
            }
            case 'mesh':
                c.size = parseInt(t.size, 10);
                if (UP_SIZES.indexOf(c.size) < 0) return { error: 'Neispravna veličina testa.' };
                break;
            case 'ping': {
                c.target = String(t.target || '').trim();
                if (!HOST_RE.test(c.target)) return { error: 'Upišite ispravnu adresu za ping (npr. 8.8.8.8).' };
                // traceroute to the same address when the connection breaks (on unless switched off)
                c.trace = !(t.trace === false || t.trace === '0' || t.trace === 'false' || t.trace === '');   // '' = checkbox off
                target = c.target.toLowerCase();
                break;
            }
            case 'trace': {
                c.target = String(t.target || '').trim();
                if (!HOST_RE.test(c.target)) return { error: 'Upišite IP adresu ili domenu za traceroute (npr. 8.8.8.8).' };
                target = c.target.toLowerCase();
                break;
            }
            case 'iperf': {
                c.target = String(t.target || '').trim();
                if (!HOST_RE.test(c.target)) return { error: 'Upišite IP adresu ili domenu iperf3 servera.' };
                c.port = parseInt(t.port || 5201, 10);
                if (!(c.port >= 1 && c.port <= 65535)) return { error: 'Port iperf3 servera mora biti 1 – 65535.' };
                c.dur = parseInt(t.dur, 10);
                if (IPERF_DUR.indexOf(c.dur) < 0) return { error: 'Trajanje iperf3 mjerenja mora biti 5, 10 ili 30 s.' };
                c.dir = String(t.dir || '');
                if (IPERF_DIR.indexOf(c.dir) < 0) return { error: 'Neispravan smjer iperf3 mjerenja.' };
                c.proto = (t.proto === 'udp') ? 'udp' : 'tcp';
                if (c.proto === 'tcp') {
                    c.streams = parseInt(t.streams || 1, 10);
                    if (IPERF_STREAMS.indexOf(c.streams) < 0) return { error: 'Broj paralelnih veza mora biti 1, 4 ili 8.' };
                } else {
                    c.bw = parseInt(t.bw, 10);
                    if (!(c.bw >= 1 && c.bw <= 1000)) return { error: 'Brzina UDP mjerenja mora biti 1 – 1000 Mbit/s.' };
                }
                // the whole configuration: several iperf3 tests to the same server can run side by side
                target = c.target.toLowerCase() + ':' + c.port + '|' + c.proto + '|' + (c.proto === 'udp' ? c.bw + 'M' : c.streams + 'P') + '|' + c.dir + '|' + c.dur + 's';
                c.oldSig = 'iperf|' + c.target.toLowerCase() + ':' + c.port + '|' + c.proto;   // as 0.9.0 wrote it: replaces that test
                break;
            }
            case 'oracle': {
                c.target = String(t.target || '').trim();
                if (!HOST_RE.test(c.target)) return { error: 'Upišite IP adresu ili domenu Oracle servera.' };
                c.port = parseInt(t.port || 1521, 10);
                if (!(c.port >= 1 && c.port <= 65535)) return { error: 'Port Oracle listenera mora biti 1 – 65535.' };
                c.tcp = (t.tcp === true || t.tcp === '1' || t.tcp === 'true');
                c.tns = (t.tns === true || t.tns === '1' || t.tns === 'true');
                if (!c.tcp && !c.tns) return { error: 'Za Oracle test odaberite TCP spajanje, tnsping ili oboje.' };
                if (c.tns) {
                    c.tnsTarget = String(t.tnsTarget || '').trim();
                    if (c.tnsTarget !== '' && !/^[A-Za-z0-9_.\-:\/]{1,200}$/.test(c.tnsTarget)) return { error: 'TNS alias ili host:port/servis smije imati samo slova, brojke i znakove . _ - : /' };
                }
                target = c.target.toLowerCase() + ':' + c.port + '|' + (c.tcp ? 'T' : '') + (c.tns ? 'N' : '') + '|' + (c.tnsTarget || '').toLowerCase();
                break;
            }
            case 'httpdown':
            case 'httpup': {
                c.url = String(t.url || '').trim();
                if (!/^https?:\/\/[^\s"'<>]{3,1000}$/.test(c.url)) return { error: 'Upišite ispravan URL (http:// ili https://).' };
                c.size = parseInt(t.size, 10);
                if ((t.type === 'httpdown' ? DOWN_SIZES : UP_SIZES).indexOf(c.size) < 0) return { error: 'Neispravna veličina testa.' };
                target = c.url;
                break;
            }
        }
        // The same test again on a computer (same type and target) replaces the old one
        c.sig = (once ? 'once|' : '') + c.type + '|' + target;
        if (once) delete c.oldSig;   // a one-off never replaces a test with an interval
        if (out.some((x) => x.sig === c.sig)) return { error: 'Isti test je dodan dvaput.' };
        out.push(c);
    }
    return { tests: out };
}

// Address of the server as the computers see it: https://server[:port][/path]/meshmaster-speedtest/
// ("https://mesh.firma.hr" is completed with the plugin's path). null = not a valid address.
function cleanMeshUrl(v) {
    let u = String(v || '').trim();
    if (!/^https?:\/\/[^\s"'<>\/?#]+(\/[^\s"'<>?#]*)?$/i.test(u)) return null;
    if (!/\/meshmaster-speedtest\/?$/.test(u)) u = u.replace(/\/*$/, '') + '/meshmaster-speedtest/';
    if (!u.endsWith('/')) u += '/';
    return u;
}

// Agent script output -> { status, rows }
function parseOutput(stdout) {
    const r = { status: null, rows: [], pingRows: [], traceRows: [] };
    for (const line of String(stdout || '').split(/\r?\n/)) {
        if (line.startsWith('MMST ')) { try { r.status = JSON.parse(line.substring(5)); } catch (ex) { } }
        else if (line.startsWith('MMRS ') || line.startsWith('MMRP ') || line.startsWith('MMRT ')) {
            const list = { MMRS: r.rows, MMRP: r.pingRows, MMRT: r.traceRows }[line.substring(0, 4)];
            const text = zlib.gunzipSync(Buffer.from(line.substring(5).trim(), 'base64')).toString('utf8');
            for (const l of text.split('\n')) { if (l.startsWith('{')) { try { list.push(JSON.parse(l)); } catch (ex) { } } }
        }
    }
    return r;
}

// One test as kept on the server (from the computer's config.json)
function normTest(t) {
    if (t == null) return null;
    const o = { id: String(t.id || ''), type: String(t.type || ''), interval: num(t.interval), until: t.until ? String(t.until) : null, next: t.next ? String(t.next) : null, created: t.created ? String(t.created) : null };
    for (const k of ['serverId', 'size', 'target', 'count', 'url', 'port', 'dur', 'dir', 'proto', 'streams', 'bw', 'tcp', 'tns', 'tnsTarget', 'trace', 'once', 'done', 'sig']) if (t[k] !== undefined && t[k] !== null) o[k] = t[k];
    return o;
}

function testLabel(t) {
    return baseLabel(t) + (t.once ? ' – jednokratno' : '');
}
function baseLabel(t) {
    switch (t.type) {
        case 'ookla': return 'Ookla speedtest.net' + (t.serverId ? ' (server ' + t.serverId + ')' : '');
        case 'mesh': return 'Mesh server (' + t.size + ' MB)';
        case 'ping': return 'Ping ' + t.target + ' (neprekidno' + (t.trace ? ', traceroute pri prekidu' : '') + ')';
        case 'trace': return 'Traceroute ' + t.target;
        case 'httpdown': return 'HTTP download ' + t.url;
        case 'httpup': return 'HTTP upload ' + t.url;
        case 'iperf': return iperfLabel(t);
        case 'oracle': return 'Oracle ' + t.target + ':' + t.port + ' (' + [t.tcp ? 'TCP' : null, t.tns ? 'tnsping' + (t.tnsTarget ? ' ' + t.tnsTarget : '') : null].filter((x) => x).join(' + ') + ')';
        default: return t.type || '?';
    }
}

function iperfLabel(t) {
    const dir = { down: 'download', up: 'upload', both: 'download + upload' }[t.dir] || t.dir;
    const how = (t.proto === 'udp') ? 'UDP ' + t.bw + ' Mbit/s' : 'TCP' + (t.streams > 1 ? ', ' + t.streams + ' veze' : '');
    return 'iperf3 ' + t.target + (t.port && t.port != 5201 ? ':' + t.port : '') + ' (' + how + ', ' + dir + ', ' + t.dur + ' s)';
}

// Traceroute row (as the computer wrote it) -> summary for the list on the page
const TRACE_REASON = { once: 'jednokratno', sched: 'po rasporedu', outage: 'prekid veze' };
function traceRoute(r) { return (Array.isArray(r.hops) ? r.hops : []).map((h) => (h && h.ip) || '*').join(' '); }
function traceSummaries(rows) {
    const prev = {}, out = [];
    rows.forEach(function (r, i) {
        const hops = Array.isArray(r.hops) ? r.hops : [];
        let last = null;
        for (const h of hops) if (h && h.ip) last = h;
        const key = String(r.srv || '').toLowerCase(), route = traceRoute(r);
        const complete = !!r.reached && hops.every((h) => h && h.ip);   // without "*" hops: comparable
        let changed = 0;
        if (complete && prev[key] != null && prev[key] !== route) changed = 1;
        if (complete) prev[key] = route;
        // [i, time, test id, ok, reason, target, address, hops, last hop no, last hop ip, route changed, error, outage start, ms to target]
        out.push([i, Date.parse(r.t), r.id, r.ok === false ? 0 : 1, r.reason || '', r.srv || '', r.dst || '', hops.length, last ? last.n : null, last ? last.ip : null, changed, r.err || null, r.outFrom ? Date.parse(r.outFrom) : null, num(r.ping)]);
    });
    return out;
}

module.exports = function (plugin) {
    const ms = plugin.meshServer;
    const st = {};
    const dataDir = ms.datapath || '.';
    const stateFile = path.join(dataDir, 'meshmaster-speedtest.json');
    const cacheDir = path.join(dataDir, 'meshmaster-speedtest');
    const toolFile = path.join(cacheDir, 'speedtest.exe');
    const iperfFiles = { exe: path.join(cacheDir, 'iperf3.exe'), zip: path.join(cacheDir, 'iperf3.zip') };
    function iperfFile() { for (const k of ['zip', 'exe']) if (fs.existsSync(iperfFiles[k])) return iperfFiles[k]; return null; }
    let state = { key: null, meshUrl: '', nodes: {} };
    let saveTimer = null;
    let meshActive = 0;
    const randomBlock = crypto.randomBytes(1024 * 1024);

    function ws() { return ms.webserver; }
    function isSiteAdmin(user) { return (user != null) && (user.siteadmin === SITERIGHT_ADMIN); }
    function log(m) { try { ms.debug('plugins', 'meshmaster speedtest: ' + m); } catch (ex) { } }

    // ---------------------------------------------------------------- persistence

    function load() {
        try { state = Object.assign(state, JSON.parse(fs.readFileSync(stateFile, 'utf8'))); } catch (ex) { }
        if (typeof state.key !== 'string' || state.key.length < 32) state.key = crypto.randomBytes(24).toString('hex');
        if (state.nodes == null) state.nodes = {};
        for (const id in state.nodes) {
            const n = state.nodes[id];
            if (n.op && n.op.status === 'running') { n.op.status = 'error'; n.op.error = 'Server je ponovno pokrenut prije odgovora.'; }
            if (n.cachedP > 0 && n.pingSum == null) { n.pingSum = emptyPingSum(); addPingSum(n.pingSum, readRows(id, true)); }   // results from before 0.7.2
        }
        st.flush();   // the key must be on disk before any computer gets it
    }
    function save() {
        if (saveTimer) return;
        saveTimer = setTimeout(function () {
            saveTimer = null;
            try { fs.writeFileSync(stateFile + '.tmp', JSON.stringify(state)); fs.renameSync(stateFile + '.tmp', stateFile); }
            catch (ex) { console.log('meshmaster: cannot save speedtest state: ' + ex); }
        }, 500);
    }
    st.flush = function () { if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; } try { fs.writeFileSync(stateFile, JSON.stringify(state)); } catch (ex) { } };

    // Summary of the continuous ping on the server: pings and lost pings (all tests), outages, and per test its last minute and seconds watched
    function emptyPingSum() { return { secs: 0, lost: 0, outages: 0, last: {} }; }
    function addPingSum(sum, rows) {
        for (const r of rows) {
            if (r.type === 'pingm') {
                sum.secs += num(r.n) || 0; sum.lost += num(r.lost) || 0;
                const l = sum.last[r.id], secs = ((l && l.secs) || 0) + (num(r.n) || 0);
                if (!l || r.m > l.m) sum.last[r.id] = { m: r.m, avg: num(r.avg), n: num(r.n), lost: num(r.lost), secs: secs };
                else l.secs = secs;
            } else if (r.type === 'outage') sum.outages++;
        }
    }

    // <node>.jsonl: speed tests, <node>.ping.jsonl: continuous ping (minutes and outages), <node>.trace.jsonl: traceroutes
    // kind: false = speed, true = ping, 'trace'
    function cacheFile(nodeid, kind) { return path.join(cacheDir, crypto.createHash('sha1').update(nodeid).digest('hex') + (kind === 'trace' ? '.trace' : kind ? '.ping' : '') + '.jsonl'); }
    function readRows(nodeid, ping) {
        let text = '';
        try { text = fs.readFileSync(cacheFile(nodeid, ping), 'utf8'); } catch (ex) { return []; }
        const rows = [];
        for (const l of text.split('\n')) { if (l.startsWith('{')) { try { rows.push(JSON.parse(l)); } catch (ex) { } } }
        return rows;
    }
    function appendRows(nodeid, rows, ping) {
        if (rows.length === 0) return;
        try { fs.mkdirSync(cacheDir, { recursive: true }); } catch (ex) { }
        fs.appendFileSync(cacheFile(nodeid, ping), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
    }

    // ---------------------------------------------------------------- operations on the computers

    function nodeEntry(nodeid, node) {
        let n = state.nodes[nodeid];
        if (n == null) n = state.nodes[nodeid] = { tests: [], queue: [], cached: 0, lastT: '' };
        if (node) {
            n.name = node.name; n.meshid = node.meshid;
            const m = ws().meshes[node.meshid];
            n.mesh = m ? m.name : '';
        }
        if (!Array.isArray(n.queue)) n.queue = [];
        return n;
    }

    function applyStatus(n, s) {
        if (s == null) return;
        if (Array.isArray(s.tests)) n.tests = s.tests.map(normTest).filter((t) => t);
        if (s.task) n.task = s.task;
        if (s.pingTask) n.pingTask = s.pingTask;
        n.pinger = s.pinger || null;
        n.pingerAge = (s.pinger && s.pinger.t && s.now) ? Math.round((Date.parse(s.now) - Date.parse(s.pinger.t)) / 1000) : null;
        n.remotePingCount = num(s.pingCount);
        n.remoteTraceCount = num(s.traceCount);
        n.ookla = !!s.ookla;
        n.remoteCount = num(s.count);
        n.remoteBytes = num(s.bytes);
        if (s.last) { try { n.remoteLast = JSON.parse(s.last); } catch (ex) { } }
        n.statusTime = Date.now();
    }

    // Runs one action on the computer. done(err, parsedOutput)
    function run(nodeid, params, done) {
        const timeout = TIMEOUT[params.action] || 120;
        const p = Object.assign({ key: state.key, meshUrl: state.meshUrl, toolUrl: state.meshUrl ? state.meshUrl + 'speedtest.exe?key=' + state.key : '', iperfUrl: state.meshUrl ? state.meshUrl + 'iperf3?key=' + state.key : '' }, params);
        const script = ctlScript(p);
        return plugin.dispatch(nodeid, '_custom', { scripts: { win32: { shell: 'powershell', script: script } } }, timeout, function (r) {
            if (r.status !== 'done') return done(r.error || 'Greška', null);
            if ((r.platform != null) && (r.platform !== 'win32')) return done('Speedtest je podržan samo na Windowsima.', null);
            let out;
            try { out = parseOutput(r.stdout); } catch (ex) { return done('Ne mogu obraditi odgovor računala: ' + ex.message, null); }
            if (out.status == null) return done('Računalo nije vratilo rezultat. ' + String(r.stderr || r.stdout || '').trim().substring(0, 500), null);
            if (out.status.ok === false) return done(out.status.error || 'Greška na računalu', out);
            done(null, out);
        });
    }

    function setOp(n, action, status, error, warnings) {
        n.op = { action: action, label: OP_LABEL[action] || action, status: status, error: error || null, warnings: warnings || [], time: Date.now() };
        save();
    }

    // op: { action: 'setup'|'stop'|'results', tests, testIds, deleteData }
    function startOp(nodeid, op, queueIfOffline) {
        const n = state.nodes[nodeid];
        if (n == null) return 'Nepoznato računalo.';
        if (n.op && n.op.status === 'running') return 'Na računalu je u tijeku: ' + n.op.label.toLowerCase() + '.';
        const label = op.deleteData ? 'delete' : op.action;
        if (op.action === 'results') return fetchResults(nodeid, op.round || 0, op.cb);
        const err = run(nodeid, { action: op.action, tests: op.tests, testIds: op.testIds, deleteData: !!op.deleteData, offset: op.offset || 0 }, function (e, out) {
            if (out) applyStatus(n, out.status);
            if (e) { setOp(n, label, 'error', e); return; }
            if (op.deleteData) { delete state.nodes[nodeid]; save(); log('deleted on ' + nodeid); return; }
            setOp(n, label, 'done', null, (out.status && out.status.warnings) || []);
            // a one-off: its result is fetched by itself once it should be ready
            if (op.action === 'setup' && (op.tests || []).some((t) => t.once)) onceFetch(nodeid, op.tests.filter((t) => t.once), 0);
        });
        if (err) {
            if (queueIfOffline) {
                n.queue.push(op);
                setOp(n, label, 'queued', 'Računalo je offline – izvršit će se kad se spoji.');
                return null;
            }
            return err;
        }
        setOp(n, label, 'running');
        return null;
    }

    // Seconds until a one-off measurement should be done
    function onceSeconds(t) {
        if (t.type === 'trace') return 100;   // at most 30 hops of 3 x 1 s and the names
        if (t.type === 'iperf') return (t.dir === 'both' ? 2 : 1) * (t.dur || 10) + 25;
        return 75;
    }
    // After the setup of a one-off: fetch the results when it should be done, again every 30 s until it is (about 5 min)
    function onceFetch(nodeid, tests, tries) {
        const sigs = tests.map((t) => t.sig);
        const wait = (tries === 0) ? Math.max.apply(null, tests.map(onceSeconds)) : 30;
        setTimeout(function () {
            const n = state.nodes[nodeid];
            if (n == null || tries > 10) return;
            if ((n.op && n.op.status === 'running') || ws().wsagents[nodeid] == null) { onceFetch(nodeid, tests, tries + 1); return; }
            const e = fetchResults(nodeid, 0, function () {
                const mine = (n.tests || []).filter((t) => sigs.indexOf(t.sig) >= 0);
                if (mine.length > 0 && mine.every((t) => t.done)) { log('one-off done on ' + nodeid); return; }
                onceFetch(nodeid, tests, tries + 1);
            });
            if (e) onceFetch(nodeid, tests, tries + 1);
        }, wait * 1000);
    }

    // Copies the new results from the computer, FETCH_ROWS at a time
    function fetchResults(nodeid, round, cb) {
        const n = state.nodes[nodeid];
        const err = run(nodeid, { action: 'results', since: n.lastT || '', sinceP: n.lastP || '', sinceT: n.lastTr || '', max: FETCH_ROWS, maxT: FETCH_TRACES }, function (e, out) {
            if (out) applyStatus(n, out.status);
            if (e) { setOp(n, 'results', 'error', e); if (cb) cb(e); return; }
            const rows = out.rows.filter((r) => typeof r.t === 'string' && (!n.lastT || r.t > n.lastT));
            const prows = out.pingRows.filter((r) => typeof r.t === 'string' && (!n.lastP || r.t > n.lastP));
            const trows = out.traceRows.filter((r) => typeof r.t === 'string' && (!n.lastTr || r.t > n.lastTr));
            try { appendRows(nodeid, rows, false); appendRows(nodeid, prows, true); appendRows(nodeid, trows, 'trace'); } catch (ex) { setOp(n, 'results', 'error', 'Ne mogu spremiti rezultate na server: ' + ex.message); if (cb) cb(ex); return; }
            if (rows.length > 0) { n.lastT = rows[rows.length - 1].t; n.cached = (n.cached || 0) + rows.length; n.cachedLast = rows[rows.length - 1]; }
            if (prows.length > 0) { n.lastP = prows[prows.length - 1].t; n.cachedP = (n.cachedP || 0) + prows.length; addPingSum(n.pingSum || (n.pingSum = emptyPingSum()), prows); }
            if (trows.length > 0) {
                const l = trows[trows.length - 1];
                n.lastTr = l.t; n.cachedTr = (n.cachedTr || 0) + trows.length;
                n.traceLast = { t: l.t, srv: l.srv || '', ok: l.ok !== false, reason: l.reason || '', err: l.err || null };
            }
            n.fetched = Date.now();
            if (out.status.more && (rows.length + prows.length + trows.length) > 0 && round < 100) { save(); fetchResults(nodeid, round + 1, cb); return; }
            setOp(n, 'results', 'done');
            if (cb) cb(null);
        });
        if (err) return err;
        setOp(n, 'results', 'running');
        return null;
    }

    // An agent came online: run what was waiting for it
    st.agentConnected = function (nodeid) {
        const n = state.nodes[nodeid];
        if ((n == null) || (n.queue.length === 0) || (n.op && n.op.status === 'running')) return;
        const op = n.queue.shift();
        save();
        const err = startOp(nodeid, op, false);
        if (err) { n.queue.unshift(op); save(); return; }
        // the rest of the queue after this one finishes
        if (n.queue.length > 0) {
            const t = setInterval(function () {
                const x = state.nodes[nodeid];
                if ((x == null) || (x.op && x.op.status === 'running')) return;
                clearInterval(t);
                st.agentConnected(nodeid);
            }, 2000);
        }
    };

    function schedule(user, nodeids, tests, cb) {
        ms.db.GetAllTypeNoTypeField('node', user.domain, function (err, nodes) {
            if (err) return cb('Greška baze: ' + err);
            const byId = {};
            for (const node of (nodes || [])) byId[node._id] = node;
            const res = { started: 0, queued: 0, errors: [] };
            let k = 0;   // with several computers: the first measurement one minute apart
            for (const id of nodeids) {
                const node = byId[id];
                if (node == null) { res.errors.push(id + ': nije pronađeno'); continue; }
                if (!plugin.canRun(ws().GetNodeRights(user, node.meshid, node._id))) { res.errors.push(node.name + ': nemate pravo pokretanja naredbi'); continue; }
                const n = nodeEntry(id, node);
                const e = startOp(id, { action: 'setup', tests: tests, offset: k++ }, true);
                if (e) res.errors.push(node.name + ': ' + e);
                else if (n.op.status === 'queued') res.queued++;
                else res.started++;
                plugin.audit(user, node, 'speedtest zakazan (' + tests.map(testLabel).join(', ') + ')');
            }
            save();
            cb(null, res);
        });
    }

    // ---------------------------------------------------------------- HTTP: endpoints for the computers

    function keyOk(req) {
        const k = String((req.query && req.query.key) || '');
        if (k.length !== state.key.length) return false;
        return crypto.timingSafeEqual(Buffer.from(k), Buffer.from(state.key));
    }

    function busy(res) { res.status(503).set('Retry-After', '20').send('busy'); }

    st.handlePing = function (req, res) {
        if (!keyOk(req)) { res.sendStatus(403); return; }
        res.set('Cache-Control', 'no-store'); res.send('ok');
    };

    st.handleDown = function (req, res) {
        if (!keyOk(req)) { res.sendStatus(403); return; }
        const mb = parseInt(req.query.size, 10);
        if (UP_SIZES.indexOf(mb) < 0) { res.sendStatus(400); return; }
        if (meshActive >= MAX_MESH_PARALLEL) return busy(res);
        meshActive++;
        let done = false;
        const end = () => { if (!done) { done = true; meshActive--; } };
        res.on('finish', end); res.on('close', end);
        res.status(200);
        res.set({ 'Content-Type': 'application/octet-stream', 'Content-Length': String(mb * randomBlock.length), 'Cache-Control': 'no-store' });
        let left = mb;
        const write = () => {
            while (left > 0) {
                left--;
                if (!res.write(randomBlock)) { res.once('drain', write); return; }
            }
            res.end();
        };
        write();
    };

    st.handleUp = function (req, res) {
        if (!keyOk(req)) { res.sendStatus(403); return; }
        if (meshActive >= MAX_MESH_PARALLEL) { req.resume(); return busy(res); }
        meshActive++;
        let bytes = 0, done = false;
        const end = () => { if (!done) { done = true; meshActive--; } };
        req.on('data', function (c) {
            bytes += c.length;
            if (bytes > 30 * 1024 * 1024) { end(); res.status(413).end(); req.destroy(); }
        });
        req.on('end', function () { end(); if (!res.headersSent) res.json({ bytes: bytes }); });
        req.on('error', end);
        req.on('close', end);
    };

    st.handleToolDownload = function (req, res) {
        if (!keyOk(req)) { res.sendStatus(403); return; }
        if (!fs.existsSync(toolFile)) { res.sendStatus(404); return; }
        res.set('Content-Type', 'application/octet-stream');
        fs.createReadStream(toolFile).pipe(res);
    };

    // iperf3: the uploaded file as it is (an .exe, or a .zip with iperf3.exe and its DLLs); the computer tells them apart
    st.handleIperfDownload = function (req, res) {
        if (!keyOk(req)) { res.sendStatus(403); return; }
        const f = iperfFile();
        if (f == null) { res.sendStatus(404); return; }
        res.set('Content-Type', 'application/octet-stream');
        fs.createReadStream(f).pipe(res);
    };

    // Names of the files in a zip (from its central directory)
    function zipNames(buf) {
        const names = [];
        const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
        if (eocd < 0 || eocd + 22 > buf.length) return null;
        let off = buf.readUInt32LE(eocd + 16), n = buf.readUInt16LE(eocd + 10);
        while (n-- > 0 && off + 46 <= buf.length && buf.readUInt32LE(off) === 0x02014b50) {
            const nlen = buf.readUInt16LE(off + 28), xlen = buf.readUInt16LE(off + 30), clen = buf.readUInt16LE(off + 32);
            names.push(buf.slice(off + 46, off + 46 + nlen).toString('utf8'));
            off += 46 + nlen + xlen + clen;
        }
        return names;
    }
    // -> 'exe' | 'zip' | null
    function iperfKind(buf) {
        if (buf.length > 2 && buf[0] === 0x4D && buf[1] === 0x5A) return 'exe';
        if (buf.length > 4 && buf.readUInt32LE(0) === 0x04034b50) {
            const names = zipNames(buf);
            if (names && names.some((x) => /(^|\/)iperf3\.exe$/i.test(x))) return 'zip';
        }
        return null;
    }
    st._iperfKind = iperfKind;

    // speedtest.exe, or the zip from Ookla's web site (speedtest.exe is taken out of it)
    function exeFrom(buf) {
        if (buf.length > 2 && buf[0] === 0x4D && buf[1] === 0x5A) return buf;   // "MZ"
        if (buf.length > 4 && buf.readUInt32LE(0) === 0x04034b50) {             // "PK\3\4"
            let off = 0;
            while (off + 30 <= buf.length && buf.readUInt32LE(off) === 0x04034b50) {
                const method = buf.readUInt16LE(off + 8), flags = buf.readUInt16LE(off + 6);
                let csize = buf.readUInt32LE(off + 18);
                const nlen = buf.readUInt16LE(off + 26), xlen = buf.readUInt16LE(off + 28);
                const name = buf.slice(off + 30, off + 30 + nlen).toString('utf8');
                const start = off + 30 + nlen + xlen;
                if (flags & 8) {
                    // sizes after the data: take them from the central directory
                    const cd = buf.lastIndexOf(Buffer.from(name), buf.length);
                    if (cd > 46 && buf.readUInt32LE(cd - 46) === 0x02014b50) csize = buf.readUInt32LE(cd - 46 + 20);
                }
                if (/(^|\/)speedtest\.exe$/i.test(name)) {
                    const data = buf.slice(start, start + csize);
                    const exe = (method === 0) ? data : (method === 8 ? zlib.inflateRawSync(data) : null);
                    if (exe && exe[0] === 0x4D && exe[1] === 0x5A) return exe;
                    return null;
                }
                off = start + csize + ((flags & 8) ? 16 : 0);
            }
        }
        return null;
    }
    st._exeFrom = exeFrom;

    st.handleToolUpload = function (req, res) {
        const user = (req.session && req.session.userid) ? ws().users[req.session.userid] : null;
        if (!isSiteAdmin(user)) { res.sendStatus(401); return; }
        if (req.headers['x-meshmaster'] !== '1') { res.sendStatus(403); return; }
        const chunks = []; let size = 0, failed = false;
        req.on('data', function (c) {
            size += c.length;
            if (size > MAX_TOOL) { failed = true; res.status(413).json({ error: 'Datoteka je prevelika.' }); req.destroy(); return; }
            chunks.push(c);
        });
        req.on('end', function () {
            if (failed) return;
            if (req.query && req.query.kind === 'iperf') {
                const buf = Buffer.concat(chunks), kind = iperfKind(buf);
                if (kind == null) { res.status(400).json({ error: 'To nije iperf3.exe ni .zip s iperf3.exe.' }); return; }
                try {
                    fs.mkdirSync(cacheDir, { recursive: true });
                    fs.writeFileSync(iperfFiles[kind] + '.tmp', buf);
                    fs.renameSync(iperfFiles[kind] + '.tmp', iperfFiles[kind]);
                    try { fs.unlinkSync(iperfFiles[kind === 'zip' ? 'exe' : 'zip']); } catch (ex) { }
                } catch (ex) { res.status(500).json({ error: 'Ne mogu spremiti: ' + ex.message }); return; }
                log('iperf3 ' + kind + ' uploaded by ' + user._id + ' (' + buf.length + ' B)');
                res.json({ ok: true, size: buf.length, kind: kind });
                return;
            }
            let exe = null;
            try { exe = exeFrom(Buffer.concat(chunks)); } catch (ex) { }
            if (exe == null) { res.status(400).json({ error: 'To nije speedtest.exe ni Ooklin .zip sa speedtest.exe.' }); return; }
            try {
                fs.mkdirSync(cacheDir, { recursive: true });
                fs.writeFileSync(toolFile + '.tmp', exe);
                fs.renameSync(toolFile + '.tmp', toolFile);
            } catch (ex) { res.status(500).json({ error: 'Ne mogu spremiti: ' + ex.message }); return; }
            log('speedtest.exe uploaded by ' + user._id + ' (' + exe.length + ' B)');
            res.json({ ok: true, size: exe.length });
        });
    };

    st.setupHttp = function (webserver) {
        const domains = ms.config.domains || { '': {} };
        const urls = [];
        for (const id in domains) {
            const d = domains[id];
            if ((d == null) || (d.dns != null) || (d.share != null)) continue;
            const u = (typeof d.url === 'string') ? d.url : '/';
            if (urls.indexOf(u) < 0) urls.push(u);
        }
        if (urls.length === 0) urls.push('/');
        for (const u of urls) {
            const base = u + 'meshmaster-speedtest/';
            webserver.app.get(base + 'ping', st.handlePing);
            webserver.app.get(base + 'down', st.handleDown);
            webserver.app.post(base + 'up', st.handleUp);
            webserver.app.get(base + 'speedtest.exe', st.handleToolDownload);
            webserver.app.get(base + 'iperf3', st.handleIperfDownload);
            webserver.app.post(base + 'tool', st.handleToolUpload);
        }
        log('HTTP endpoints at ' + urls.map((u) => u + 'meshmaster-speedtest/').join(', '));
    };

    // ---------------------------------------------------------------- HTTP: admin page

    function json(res, o, code) { res.status(code || 200); res.set('Content-Type', 'application/json'); res.set('Cache-Control', 'no-store'); res.send(JSON.stringify(o)); }

    function nodeSummary(id) {
        const n = state.nodes[id];
        const online = ws().wsagents[id] != null;
        return {
            id: id, name: n.name, mesh: n.mesh, online: online, tests: n.tests || [], task: n.task || null, pingTask: n.pingTask || null, ookla: !!n.ookla,
            pinger: n.pinger || null, pingerAge: n.pingerAge, statusAge: n.statusTime ? Math.round((Date.now() - n.statusTime) / 1000) : null,
            cachedP: n.cachedP || 0, remotePingCount: n.remotePingCount, pingSum: n.pingSum || null,
            cachedTr: n.cachedTr || 0, remoteTraceCount: n.remoteTraceCount, traceLast: n.traceLast || null,
            cached: n.cached || 0, lastT: n.lastT || null, cachedLast: n.cachedLast || null, remoteCount: n.remoteCount, remoteLast: n.remoteLast || null,
            fetched: n.fetched || null, statusTime: n.statusTime || null, op: n.op || null, queued: n.queue.length
        };
    }

    function windowsNodes(user, cb) {
        ms.db.GetAllTypeNoTypeField('node', user.domain, function (err, nodes) {
            if (err) return cb([]);
            const list = [];
            for (const node of (nodes || [])) {
                const m = ws().meshes[node.meshid];
                if ((m == null) || m.deleted || (m.mtype !== 2)) continue;
                const win = /windows/i.test(node.osdesc || '') || (node.agent && [1, 2, 3, 4, 21, 22, 34].indexOf(node.agent.id) >= 0);
                if (!win) continue;
                if (!plugin.canRun(ws().GetNodeRights(user, node.meshid, node._id))) continue;
                list.push({ id: node._id, name: node.name, meshid: node.meshid, mesh: m.name, online: ws().wsagents[node._id] != null });
            }
            list.sort((a, b) => (a.mesh + '\u0000' + a.name).localeCompare(b.mesh + '\u0000' + b.name, 'hr', { sensitivity: 'base' }));
            cb(list);
        });
    }

    const CSV_HEADER = ['Računalo', 'Grupa', 'Vrijeme', 'Test', 'Uspjelo', 'Download (Mbit/s)', 'Upload (Mbit/s)', 'Ping (ms)', 'Jitter (ms)', 'Gubitak paketa (%)',
        'Server / cilj', 'ISP', 'Veza', 'Wi-Fi mreža', 'Wi-Fi signal (%)', 'IP adresa', 'Trajanje (s)', 'Rezultat (speedtest.net)', 'TCP retransmisije', 'Oracle TCP spajanje (ms)', 'Oracle TCP min (ms)', 'Oracle TCP max (ms)', 'tnsping (ms)', 'Greška'];
    function csvRows(nodeid) {
        const n = state.nodes[nodeid];
        const labels = {};
        for (const t of (n.tests || [])) labels[t.id] = testLabel(t);
        const net = { wifi: 'Wi-Fi', lan: 'Žična' };
        return readRows(nodeid, false).map((r) => [n.name, n.mesh, new Date(r.t).toLocaleString('hr-HR'), labels[r.id] || (r.type === 'iperf' ? 'iperf3 ' + (r.srv || '') : r.type === 'oracle' ? 'Oracle ' + (r.srv || '') : null) || testLabel(r.type === 'ping' ? { type: 'ping', target: r.srv } : { type: r.type, size: '?', url: r.srv }),
            r.ok !== false, num(r.down), num(r.up), num(r.ping), num(r.jit), num(r.loss), r.srv || '', r.isp || '', net[r.net] || r.net || '', r.ssid || '', num(r.sig), r.ip || '', num(r.sec), r.url || '', num(r.retr), num(r.tcp), num(r.tcpMin), num(r.tcpMax), num(r.tns), r.err || '']);
    }
    function pingTargets(n) { const m = {}; for (const t of (n.tests || [])) if (t.type === 'ping') m[t.id] = t.target; return m; }
    const PING_HEADER = ['Računalo', 'Grupa', 'Adresa', 'Minuta', 'Poslano', 'Izgubljeno', 'Gubitak (%)', 'Prosjek (ms)', 'Min (ms)', 'Max (ms)', 'Jitter (ms)', 'Za vrijeme testa brzine'];
    function pingCsvRows(nodeid) {
        const n = state.nodes[nodeid], tg = pingTargets(n);
        return readRows(nodeid, true).filter((r) => r.type === 'pingm').map((r) => [n.name, n.mesh, tg[r.id] || r.id, new Date(r.m).toLocaleString('hr-HR'), num(r.n), num(r.lost),
            r.n ? Math.round(1000 * r.lost / r.n) / 10 : null, num(r.avg), num(r.min), num(r.max), num(r.jit), r.load ? 'da' : '']);
    }
    const OUTAGE_HEADER = ['Računalo', 'Grupa', 'Adresa', 'Početak prekida', 'Kraj prekida', 'Trajanje (s)', 'Napomena'];
    function outageCsvRows(nodeid) {
        const n = state.nodes[nodeid], tg = pingTargets(n);
        return readRows(nodeid, true).filter((r) => r.type === 'outage').map((r) => [n.name, n.mesh, tg[r.id] || r.id, new Date(r.from).toLocaleString('hr-HR'), new Date(r.to).toLocaleString('hr-HR'),
            num(r.dur), r.open ? 'ping je zaustavljen dok veze nije bilo' : '']);
    }

    const TRACE_HEADER = ['Računalo', 'Grupa', 'Vrijeme', 'Cilj', 'Adresa cilja', 'Povod', 'Cilj dosegnut', 'Skok', 'IP adresa', 'Ime', 'RTT 1 (ms)', 'RTT 2 (ms)', 'RTT 3 (ms)', 'Izgubljeno', 'Greška'];
    function traceCsvRows(nodeid) {
        const n = state.nodes[nodeid], out = [];
        for (const r of readRows(nodeid, 'trace')) {
            const base = [n.name, n.mesh, new Date(r.t).toLocaleString('hr-HR'), r.srv || '', r.dst || '', TRACE_REASON[r.reason] || r.reason || '', r.reached ? 'da' : 'ne'];
            const hops = Array.isArray(r.hops) ? r.hops : [];
            if (hops.length === 0) { out.push(base.concat([null, '', '', null, null, null, null, r.err || ''])); continue; }
            hops.forEach(function (h, i) {
                const m = Array.isArray(h.ms) ? h.ms : [];
                out.push(base.concat([num(h.n), h.ip || '*', h.name || '', num(m[0]), num(m[1]), num(m[2]), num(h.lost), (i === hops.length - 1) ? (r.err || '') : '']));
            });
        }
        return out;
    }

    st.handleGet = function (req, res, user) {
        if (!isSiteAdmin(user)) { res.sendStatus(401); return; }
        const q = req.query;
        if (q.page === 'speedtest') {
            res.set('Content-Type', 'text/html; charset=utf-8');
            res.send(fs.readFileSync(path.join(__dirname, '..', 'views', 'speedtest.html'), 'utf8'));
            return;
        }
        switch (q.api) {
            case 'st': {
                let tool = null;
                try { const s = fs.statSync(toolFile); tool = { size: s.size, time: s.mtimeMs }; } catch (ex) { }
                let iperf = null;
                const f = iperfFile();
                if (f) { try { const s = fs.statSync(f); iperf = { size: s.size, time: s.mtimeMs, kind: path.extname(f).substring(1) }; } catch (ex) { } }
                return json(res, { meshUrl: state.meshUrl || '', tool: tool, iperfTool: iperf, iperfLast: state.iperfLast || null, nodes: Object.keys(state.nodes).map(nodeSummary) });
            }
            case 'stnodes':
                return windowsNodes(user, function (list) { json(res, { nodes: list }); });
            case 'strows': {
                if (state.nodes[q.id] == null) return json(res, { error: 'Računalo nije na popisu.' }, 404);
                const n = state.nodes[q.id];
                const rows = readRows(q.id, false).map((r) => [Date.parse(r.t), r.id, r.ok === false ? 0 : 1, num(r.down), num(r.up), num(r.ping), num(r.jit), num(r.loss), r.err || null, r.type, num(r.retr), num(r.tcp), num(r.tns), num(r.tcpMin), num(r.tcpMax)]);
                const pm = [], out = [];
                for (const r of readRows(q.id, true)) {
                    if (r.type === 'pingm') pm.push([Date.parse(r.m), r.id, num(r.n), num(r.lost), num(r.avg), num(r.min), num(r.max), num(r.jit), r.load ? 1 : 0]);
                    else if (r.type === 'outage') out.push([Date.parse(r.from), Date.parse(r.to), r.id, num(r.dur), r.open ? 1 : 0]);
                }
                return json(res, { name: n.name, tests: (n.tests || []).map((t) => Object.assign({ label: testLabel(t) }, t)), rows: rows, pm: pm, out: out, tr: traceSummaries(readRows(q.id, 'trace')), pinger: n.pinger || null });
            }
            case 'sttrace': {
                // the hops of one traceroute (i = its place in the list from strows)
                if (state.nodes[q.id] == null) return json(res, { error: 'Računalo nije na popisu.' }, 404);
                const list = readRows(q.id, 'trace'), i = parseInt(q.i, 10);
                if (!(i >= 0 && i < list.length)) return json(res, { error: 'Traceroute nije pronađen.' }, 404);
                const r = list[i];
                // the previous complete route to the same target, to show which hops differ
                let prev = null;
                for (let k = i - 1; k >= 0; k--) {
                    const x = list[k];
                    if (String(x.srv || '').toLowerCase() === String(r.srv || '').toLowerCase() && x.reached && (x.hops || []).every((h) => h && h.ip)) { prev = x; break; }
                }
                return json(res, { t: r.t, srv: r.srv || '', dst: r.dst || '', ok: r.ok !== false, reached: !!r.reached, reason: r.reason || '', err: r.err || null, outFrom: r.outFrom || null, sec: num(r.sec),
                    hops: (Array.isArray(r.hops) ? r.hops : []).map((h) => ({ n: num(h.n), ip: h.ip || null, name: h.name || null, ms: (Array.isArray(h.ms) ? h.ms : []).map(num), lost: num(h.lost) })),
                    prev: prev ? { t: prev.t, ips: prev.hops.map((h) => h.ip) } : null });
            }
            case 'stcsv': {
                // kind: speed (default) | ping (per minute) | outages
                const kind = (q.kind === 'ping' || q.kind === 'outages' || q.kind === 'trace') ? q.kind : 'speed';
                const ids = (q.id === 'all') ? Object.keys(state.nodes) : [q.id];
                const rows = [], fn = { speed: csvRows, ping: pingCsvRows, outages: outageCsvRows, trace: traceCsvRows }[kind];
                for (const id of ids) if (state.nodes[id]) rows.push.apply(rows, fn(id));
                const name = 'meshmaster-' + { speed: 'speedtest', ping: 'ping', outages: 'prekidi', trace: 'traceroute' }[kind] + '-' + ((q.id === 'all' || !state.nodes[q.id]) ? 'sva-racunala' : String(state.nodes[q.id].name || 'racunalo').replace(/[^\w\-]+/g, '_')) + '-' + new Date().toISOString().substring(0, 10) + '.csv';
                res.set('Content-Type', 'text/csv; charset=utf-8');
                res.set('Content-Disposition', 'attachment; filename="' + name + '"');
                res.send(toCsv({ speed: CSV_HEADER, ping: PING_HEADER, outages: OUTAGE_HEADER, trace: TRACE_HEADER }[kind], rows));
                return;
            }
            default:
                return json(res, { error: 'Nepoznat zahtjev.' }, 400);
        }
    };

    // POST (pluginadmin.ashx, form fields). Returns false if the request is not a speedtest one.
    st.handlePost = function (req, res, user) {
        const p = req.body || {};
        if (['stschedule', 'strefresh', 'ststop', 'stmeshurl'].indexOf(p.api) < 0) return false;
        if (!isSiteAdmin(user)) { res.sendStatus(401); return true; }
        if (req.headers['x-meshmaster'] !== '1') { res.sendStatus(403); return true; }
        switch (p.api) {
            case 'stmeshurl': {
                const u = cleanMeshUrl(p.meshUrl);
                if (u == null) { json(res, { error: 'Adresa mora biti oblika https://server/meshmaster-speedtest/' }, 400); return true; }
                state.meshUrl = u; st.flush();   // "Spremi": on disk at once
                json(res, { ok: true, meshUrl: u });
                return true;
            }
            case 'stschedule': {
                let list, ids;
                try { list = JSON.parse(p.tests || '[]'); } catch (ex) { list = null; }
                ids = String(p.nodeids || '').split(',').filter((x) => x);
                if (ids.length === 0) { json(res, { error: 'Odaberite barem jedno računalo.' }, 400); return true; }
                const c = cleanTests(list, Date.now());
                if (c.error) { json(res, { error: c.error }, 400); return true; }
                const mu = cleanMeshUrl(p.meshUrl);
                if (mu != null && mu !== state.meshUrl) { state.meshUrl = mu; save(); }
                if (c.tests.some((t) => t.once) && ids.length > 1) { json(res, { error: 'Jednokratno mjerenje može se pokrenuti samo na jednom računalu.' }, 400); return true; }
                if (c.tests.some((t) => t.type === 'mesh') && !state.meshUrl) { json(res, { error: 'Upišite adresu MeshCentral servera za test „Mesh server“.' }, 400); return true; }
                const ip = c.tests.find((t) => t.type === 'iperf');
                if (ip) { state.iperfLast = { target: ip.target, port: ip.port }; save(); }
                schedule(user, ids, c.tests, function (err, r) { if (err) json(res, { error: err }, 500); else json(res, r); });
                return true;
            }
            case 'strefresh': {
                const ids = (p.id === 'all') ? Object.keys(state.nodes).filter((id) => ws().wsagents[id] != null) : [p.id];
                const errors = [];
                let started = 0;
                for (const id of ids) {
                    if (state.nodes[id] == null) continue;
                    const e = startOp(id, { action: 'results' }, false);
                    if (e) errors.push((state.nodes[id].name || id) + ': ' + e); else started++;
                }
                json(res, { started: started, errors: errors });
                return true;
            }
            case 'ststop': {
                const n = state.nodes[p.id];
                if (n == null) { json(res, { error: 'Računalo nije na popisu.' }, 404); return true; }
                const deleteData = p.deleteData === '1';
                const testIds = String(p.testIds || '').split(',').filter((x) => x);
                if (deleteData) {
                    // the copy on the server goes now, the files on the computer now or when it comes online
                    try { fs.unlinkSync(cacheFile(p.id, false)); } catch (ex) { }
                    try { fs.unlinkSync(cacheFile(p.id, true)); } catch (ex) { }
                    try { fs.unlinkSync(cacheFile(p.id, 'trace')); } catch (ex) { }
                    n.cached = 0; n.lastT = ''; n.cachedLast = null; n.cachedP = 0; n.lastP = ''; n.pingSum = null; n.cachedTr = 0; n.lastTr = ''; n.traceLast = null;
                    n.queue = n.queue.filter((o) => o.action !== 'setup');
                }
                const e = startOp(p.id, { action: 'stop', testIds: testIds, deleteData: deleteData }, true);
                if (e) { json(res, { error: e }, 409); return true; }
                save();
                json(res, { ok: true, queued: n.op && n.op.status === 'queued' });
                return true;
            }
        }
        return true;
    };

    st._internal = { cleanTests, cleanMeshUrl, parseOutput, testLabel, normTest, traceSummaries, state: () => state, cacheFile, readRows };
    load();
    return st;
};
