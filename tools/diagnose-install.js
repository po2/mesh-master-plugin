#!/usr/bin/env node
/**
 * Checks, step by step, what MeshCentral does when you click Install / Upgrade
 * for this plugin, and reports which step fails. No dependencies, changes nothing
 * except a temporary test file in the plugins folder (deleted at the end).
 *
 * Run on the MeshCentral server, as the same user MeshCentral runs as:
 *   node diagnose-install.js /path/to/meshcentral-data
 */
"use strict";
const fs = require('fs'), path = require('path'), os = require('os'), https = require('https'), http = require('http'), net = require('net'), tls = require('tls');

const CONFIG_URL = 'https://raw.githubusercontent.com/po2/mesh-master-plugin/main/config.json';
const cp = require('child_process');
let mcProc = null; // { pid, uid, gid, user }

// Finds meshcentral-data: argument, then common install locations, then the running MeshCentral process.
function findDataPath() {
    const arg = process.argv[2];
    if (arg && fs.existsSync(path.join(arg, 'config.json'))) return arg;
    if (arg) console.log('Mapa "' + arg + '" ne sadrži config.json, tražim meshcentral-data...');
    const candidates = [
        path.join(process.cwd(), 'meshcentral-data'), process.cwd(),
        '/opt/meshcentral/meshcentral-data', '/opt/meshcentral-data', '/meshcentral/meshcentral-data', '/root/meshcentral-data',
        '/home/meshcentral/meshcentral-data', '/usr/local/meshcentral/meshcentral-data', '/var/lib/meshcentral/meshcentral-data',
        'C:\\Program Files\\Open Source\\MeshCentral\\meshcentral-data', 'C:\\MeshCentral\\meshcentral-data'
    ];
    try { for (const d of fs.readdirSync('/home')) candidates.push(path.join('/home', d, 'meshcentral-data')); } catch (ex) { }
    // Working directory of a running MeshCentral process (Linux)
    try {
        for (const pid of fs.readdirSync('/proc')) {
            if (!/^\d+$/.test(pid)) continue;
            let cmd = ''; try { cmd = fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').replace(/\0/g, ' '); } catch (ex) { continue; }
            if (!/meshcentral/i.test(cmd) || /diagnose-install/.test(cmd)) continue;
            let cwd = null; try { cwd = fs.readlinkSync('/proc/' + pid + '/cwd'); } catch (ex) { }
            let user = ''; try { const st = fs.statSync('/proc/' + pid); user = 'uid ' + st.uid; try { user = cp.execSync('id -nu ' + st.uid).toString().trim(); } catch (ex) { } } catch (ex) { }
            if ((mcProc == null) || (mcProc.uid === 0)) { try { const st = fs.statSync('/proc/' + pid); mcProc = { pid: pid, uid: st.uid, gid: st.gid, user: user }; } catch (ex) { } }
            console.log('Pronađen MeshCentral proces ' + pid + ' (korisnik: ' + user + '): ' + cmd.trim().substring(0, 150));
            if (cwd) { candidates.unshift(path.join(cwd, 'meshcentral-data'), path.join(cwd, '..', 'meshcentral-data'), path.join(cwd, '..', '..', 'meshcentral-data')); }
        }
    } catch (ex) { }
    for (const c of candidates) { if (fs.existsSync(path.join(c, 'config.json'))) return path.resolve(c); }
    return arg || path.join(process.cwd(), 'meshcentral-data');
}
const dataPath = findDataPath();
let failures = 0;
const ok = (m) => console.log('  OK    ' + m);
const bad = (m) => { failures++; console.log('  GREŠKA ' + m); };
const info = (m) => console.log('        ' + m);

function proxyFromConfig() {
    try {
        const c = JSON.parse(fs.readFileSync(path.join(dataPath, 'config.json'), 'utf8').replace(/^﻿/, ''));
        const s = c.settings || c.Settings || {};
        const p = s.plugins || s.Plugins || {};
        return { plugins: p, proxy: (typeof p.proxy === 'string') ? p.proxy : null };
    } catch (ex) { return { error: ex.message, plugins: null, proxy: null }; }
}

// GET with optional HTTP CONNECT proxy, returns { status, headers, body(Buffer) }
function get(url, proxy) {
    return new Promise(function (resolve, reject) {
        const u = new URL(url);
        const done = function (socket) {
            const req = https.request({ host: u.hostname, path: u.pathname + u.search, method: 'GET', headers: { 'User-Agent': 'MeshCentral' }, createConnection: socket ? () => tls.connect({ socket, servername: u.hostname }) : undefined, timeout: 30000 }, function (res) {
                const chunks = []; res.on('data', (c) => chunks.push(c)); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
            });
            req.on('timeout', () => req.destroy(new Error('timeout 30 s')));
            req.on('error', reject); req.end();
        };
        if (!proxy) return done(null);
        const p = new URL(proxy);
        const headers = { Host: u.hostname + ':443' };
        if (p.username) headers['Proxy-Authorization'] = 'Basic ' + Buffer.from(decodeURIComponent(p.username) + ':' + decodeURIComponent(p.password)).toString('base64');
        const creq = (p.protocol === 'https:' ? https : http).request({ host: p.hostname, port: p.port || (p.protocol === 'https:' ? 443 : 80), method: 'CONNECT', path: u.hostname + ':443', headers, timeout: 15000 });
        creq.on('connect', (res, socket) => res.statusCode === 200 ? done(socket) : reject(new Error('proxy CONNECT HTTP ' + res.statusCode)));
        creq.on('timeout', () => creq.destroy(new Error('proxy timeout')));
        creq.on('error', reject); creq.end();
    });
}

(async function () {
    console.log('Mesh Master – dijagnostika instalacije');
    console.log('Node ' + process.version + ', ' + process.platform + ', korisnik: ' + (os.userInfo().username) + ', meshcentral-data: ' + dataPath + '\n');

    console.log('1) Postavke');
    const cfg = proxyFromConfig();
    if (cfg.error) bad('Ne mogu pročitati ' + path.join(dataPath, 'config.json') + ': ' + cfg.error + ' (je li putanja do meshcentral-data točna?)');
    else if (!cfg.plugins || cfg.plugins.enabled !== true) bad('settings.plugins.enabled nije true');
    else ok('plugins.enabled = true' + (cfg.plugins.list ? ', ali je zadan "list": ' + JSON.stringify(cfg.plugins.list) + ' – tada se pluginovi učitavaju iz mape, a ne iz baze' : ''));
    if (cfg.plugins && cfg.plugins.list) info('UPOZORENJE: s "list" instalacija/nadogradnja kroz sučelje ne utječe na to što se učitava. Ili maknite "list", ili nadogradite ručno.');
    const envProxy = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy;
    if (envProxy && !cfg.proxy) bad('Proxy je zadan samo kroz varijablu okruženja (' + envProxy + '). MeshCentral 1.3.x tada pada pri instalaciji ("Invalid URL"). Dodajte "proxy": "' + envProxy + '" u settings.plugins.');
    else if (cfg.proxy) ok('proxy iz config.json: ' + cfg.proxy);
    else ok('bez proxyja');
    const proxy = cfg.proxy || envProxy || null;

    console.log('\n2) Dohvat config.json plugina');
    let conf = null;
    try {
        const r = await get(CONFIG_URL, proxy);
        if (r.status !== 200) bad(CONFIG_URL + ' -> HTTP ' + r.status);
        else { conf = JSON.parse(r.body.toString('utf8')); ok('verzija na GitHubu: ' + conf.version); }
    } catch (ex) { bad('Ne mogu dohvatiti ' + CONFIG_URL + ': ' + ex.message); }

    console.log('\n3) Preuzimanje ZIP-a (kao MeshCentral, s preusmjeravanjima)');
    let zip = null;
    if (conf) {
        let url = conf.downloadUrl;
        try {
            for (let i = 0; i < 5; i++) {
                const r = await get(url, proxy);
                if (r.headers.location) { info('preusmjereno na ' + r.headers.location); url = new URL(r.headers.location, url).href; continue; }
                if (r.status !== 200) { bad(url + ' -> HTTP ' + r.status); break; }
                zip = r.body;
                if (zip.slice(0, 2).toString() !== 'PK') bad('preuzeto ' + zip.length + ' B, ali to nije ZIP (možda stranica proxyja/firewalla)');
                else ok('ZIP preuzet, ' + zip.length + ' B');
                break;
            }
        } catch (ex) { bad('Preuzimanje nije uspjelo: ' + ex.message + ' (provjerite pristup github.com i codeload.github.com)'); }
    }

    console.log('\n4) Pisanje na disk');
    const pluginsDir = path.join(dataPath, 'plugins');
    for (const dir of [os.tmpdir(), pluginsDir, path.join(pluginsDir, 'meshmaster')]) {
        if (!fs.existsSync(dir)) { info(dir + ' ne postoji (MeshCentral će je stvoriti ako može pisati u nadređenu mapu)'); continue; }
        const f = path.join(dir, '.meshmaster-test-' + process.pid);
        try { fs.writeFileSync(f, 'x'); fs.unlinkSync(f); ok('može se pisati u ' + dir); }
        catch (ex) { bad('NE može se pisati u ' + dir + ': ' + ex.code + ' – pokrenite MeshCentral kao korisnik koji ima pravo pisanja, ili popravite vlasništvo mape'); }
    }
    // When run as root, the checks above always pass: check again for MeshCentral's own user.
    if (mcProc && (typeof process.getuid === 'function') && (process.getuid() !== mcProc.uid)) {
        console.log('\n5) Prava za korisnika pod kojim radi MeshCentral: ' + mcProc.user + ' (uid ' + mcProc.uid + ')');
        let groups = [mcProc.gid];
        try { groups = cp.execSync('id -G ' + mcProc.uid).toString().trim().split(/\s+/).map(Number); } catch (ex) { }
        const canWrite = (st) => (mcProc.uid === 0) || ((st.uid === mcProc.uid) && (st.mode & 0o200)) || ((groups.indexOf(st.gid) >= 0) && (st.mode & 0o020)) || (st.mode & 0o002);
        const owner = (st) => { let u = String(st.uid); try { u = cp.execSync('id -nu ' + st.uid + ' 2>/dev/null').toString().trim() || u; } catch (ex) { } return u; };
        const bads = [];
        const walk = (p) => {
            let st; try { st = fs.statSync(p); } catch (ex) { return; }
            if (!canWrite(st)) bads.push(p + ' (vlasnik: ' + owner(st) + ', prava: ' + (st.mode & 0o777).toString(8) + ')');
            if (st.isDirectory()) { for (const f of fs.readdirSync(p)) walk(path.join(p, f)); }
        };
        if (fs.existsSync(pluginsDir)) { try { if (!canWrite(fs.statSync(pluginsDir))) bads.push(pluginsDir); } catch (ex) { } }
        walk(path.join(pluginsDir, 'meshmaster'));
        if (bads.length) {
            bad(mcProc.user + ' NE može pisati u ' + bads.length + ' mapa/datoteka, npr.:');
            for (const x of bads.slice(0, 8)) info(x);
            info('Popravak:  sudo chown -R ' + mcProc.user + ': ' + pluginsDir);
        } else ok(mcProc.user + ' može pisati u mapu plugina i sve njegove datoteke');
    } else if (!mcProc) {
        info('MeshCentral proces nije pronađen (ne radi, ili je u Dockeru) – prava su provjerena samo za trenutnog korisnika.');
    }

    const installed = path.join(pluginsDir, 'meshmaster', 'config.json');
    if (fs.existsSync(installed)) { try { info('trenutno instalirana verzija (u mapi): ' + JSON.parse(fs.readFileSync(installed, 'utf8')).version); } catch (ex) { } }

    console.log('\n' + (failures ? 'Pronađeno problema: ' + failures + '. Pošaljite ovaj ispis.' : 'Sve provjere su prošle. Ako Upgrade i dalje ne radi, pošaljite ispis konzole MeshCentrala nakon klika na Upgrade.'));
})();
