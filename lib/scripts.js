/**
 * Saved scripts: uploaded by site administrators, kept on the server, run on many devices
 * (lib/bulk.js, task "_saved") or on one device (device page -> Plugins -> Mesh Master).
 *
 * meshcentral-data/meshmaster-scripts/index.json   list (name, description, shell, who / when)
 * meshcentral-data/meshmaster-scripts/<id>.txt      the script itself (UTF-8, without BOM)
 *
 * The upload is a raw POST to <domain>/meshmaster-scripts/upload (MeshCentral's form parser takes only 100 kB).
 */
"use strict";

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SITERIGHT_ADMIN = 0xFFFFFFFF;
const MAX_SIZE = 1024 * 1024;
const MAX_SCRIPTS = 500;
// extension -> shell and the operating system it is for
const EXT = { ps1: { shell: 'powershell', os: 'win' }, bat: { shell: 'cmd', os: 'win' }, cmd: { shell: 'cmd', os: 'win' }, sh: { shell: 'sh', os: 'unix' } };
const SHELL_EXT = { powershell: 'ps1', cmd: 'cmd', sh: 'sh', bash: 'sh' };
const SHELL_LABEL = { powershell: 'PowerShell', cmd: 'cmd', sh: 'sh', bash: 'bash' };
const OS_LABEL = { win: 'Windows', unix: 'Linux / macOS' };

// Name from a file name: without the folder and the extension
function nameFromFile(file) {
    const base = String(file || '').split(/[\\/]/).pop();
    return base.replace(/\.[^.]*$/, '');
}
function cleanName(v) { return String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().substring(0, 100); }
function cleanDesc(v) { return String(v == null ? '' : v).replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ').trim().substring(0, 1000); }

// Text of an uploaded file: UTF-8 (or UTF-16 with BOM), without BOM; null if it is not text
function decode(buf) {
    let s;
    if (buf.length >= 2 && buf[0] === 0xFF && buf[1] === 0xFE) s = buf.slice(2).toString('utf16le');
    else if (buf.length >= 2 && buf[0] === 0xFE && buf[1] === 0xFF) { const b = Buffer.from(buf.slice(2)); b.swap16(); s = b.toString('utf16le'); }
    else s = buf.toString('utf8');
    if (s.charCodeAt(0) === 0xFEFF) s = s.substring(1);
    if (s.indexOf('\u0000') >= 0) return null;
    return s;
}

// Shell of a file: from the extension; a .sh file whose first line names bash runs in bash
function shellOf(file, text) {
    const m = /\.([A-Za-z0-9]+)$/.exec(String(file || ''));
    const e = m ? EXT[m[1].toLowerCase()] : null;
    if (e == null) return null;
    let shell = e.shell;
    if (shell === 'sh' && /^#![^\n]*\bbash\b/.test(text)) shell = 'bash';
    return { shell: shell, os: e.os };
}

// Operating system of a device as MeshCentral knows it: 'win', 'unix' or null
function nodeOs(node) {
    if (node == null) return null;
    if (/windows/i.test(node.osdesc || '') || (node.agent && [1, 2, 3, 4, 21, 22, 34].indexOf(node.agent.id) >= 0)) return 'win';
    if (node.osdesc || (node.agent && node.agent.id)) return 'unix';
    return null;
}

// Payload for the agent (the same as for a custom script)
function payloadOf(meta, text) {
    const d = { shell: meta.shell, script: text };
    if (meta.os === 'win') return { scripts: { win32: d } };
    return { scripts: { linux: d, freebsd: d, darwin: d } };
}

module.exports = function (plugin) {
    const ms = plugin.meshServer;
    const sc = {};
    const dir = path.join(ms.datapath || '.', 'meshmaster-scripts');
    const indexFile = path.join(dir, 'index.json');
    let list = [];

    function ws() { return ms.webserver; }
    function isSiteAdmin(user) { return (user != null) && (user.siteadmin === SITERIGHT_ADMIN); }
    function log(m) { try { ms.debug('plugins', 'meshmaster scripts: ' + m); } catch (ex) { } }
    function file(id) { return path.join(dir, id + '.txt'); }

    function load() {
        try { list = JSON.parse(fs.readFileSync(indexFile, 'utf8')); if (!Array.isArray(list)) list = []; } catch (ex) { list = []; }
        list = list.filter((s) => s && /^[0-9a-f]{16}$/.test(s.id));
    }
    function save() {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(indexFile + '.tmp', JSON.stringify(list, null, 1));
        fs.renameSync(indexFile + '.tmp', indexFile);
    }
    function sorted() { return list.slice().sort((a, b) => a.name.localeCompare(b.name, 'hr', { sensitivity: 'base' })); }
    function byName(name) { const k = name.toLocaleLowerCase('hr'); return list.find((s) => s.name.toLocaleLowerCase('hr') === k); }
    function info(s) { return Object.assign({}, s, { shellLabel: SHELL_LABEL[s.shell] || s.shell, osLabel: OS_LABEL[s.os] || s.os }); }

    sc.get = function (id) { return list.find((s) => s.id === id) || null; };
    sc.list = function (os) { return sorted().filter((s) => !os || s.os === os).map(info); };
    sc.text = function (id) { try { return fs.readFileSync(file(id), 'utf8'); } catch (ex) { return null; } };
    // { meta, payload } of a saved script, or { error }
    sc.payload = function (id) {
        const meta = sc.get(id);
        if (meta == null) return { error: 'Spremljena skripta nije pronađena.' };
        const text = sc.text(id);
        if (text == null || text.trim() === '') return { error: 'Datoteka skripte „' + meta.name + '“ nije pronađena na serveru.' };
        return { meta: meta, payload: payloadOf(meta, text) };
    };
    sc.nodeOs = nodeOs;

    /**
     * Saves a script. o: { name, desc, file (for the shell), text, replace, user }
     * Returns { script } | { error } | { exists: script } (the same name is there and replace is not set)
     */
    sc.save = function (o) {
        const text = o.text;
        if (typeof text !== 'string' || text.trim() === '') return { error: 'Skripta je prazna.' };
        if (Buffer.byteLength(text, 'utf8') > MAX_SIZE) return { error: 'Skripta je veća od 1 MB.' };
        const sh = shellOf(o.file, text);
        if (sh == null) return { error: 'Podržane su datoteke .ps1 (PowerShell), .bat i .cmd (cmd) te .sh (sh / bash).' };
        const name = cleanName(o.name) || cleanName(nameFromFile(o.file));
        if (!name) return { error: 'Upišite naziv skripte.' };
        let s = byName(name);
        if (s && !o.replace) return { exists: info(s) };
        if (!s && list.length >= MAX_SCRIPTS) return { error: 'Na serveru je već ' + MAX_SCRIPTS + ' skripti.' };
        const now = Date.now(), who = (o.user && (o.user.name || o.user._id)) || '';
        const isNew = (s == null);
        if (isNew) s = { id: crypto.randomBytes(8).toString('hex'), created: now, createdBy: who };
        // a new version without a description keeps the old one
        Object.assign(s, { name: name, desc: cleanDesc(o.desc) || s.desc || '', file: String(o.file || '').split(/[\\/]/).pop().substring(0, 200), shell: sh.shell, os: sh.os,
            size: Buffer.byteLength(text, 'utf8'), lines: text.split('\n').length, sha1: crypto.createHash('sha1').update(text, 'utf8').digest('hex'), updated: now, updatedBy: who });
        try {
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(file(s.id) + '.tmp', text, 'utf8');
            fs.renameSync(file(s.id) + '.tmp', file(s.id));
            if (isNew) list.push(s);
            save();
        } catch (ex) { return { error: 'Ne mogu spremiti skriptu: ' + ex.message }; }
        log((isNew ? 'saved ' : 'replaced ') + s.name + ' by ' + who);
        return { script: info(s), replaced: !isNew };
    };

    // ---------------------------------------------------------------- HTTP

    function json(res, o, code) { res.status(code || 200); res.set('Content-Type', 'application/json'); res.set('Cache-Control', 'no-store'); res.send(JSON.stringify(o)); }

    // POST <domain>/meshmaster-scripts/upload?file=&name=&desc=&replace=1, body = the file
    sc.handleUpload = function (req, res) {
        const user = (req.session && req.session.userid) ? ws().users[req.session.userid] : null;
        if (!isSiteAdmin(user)) { res.sendStatus(401); return; }
        if (req.headers['x-meshmaster'] !== '1') { res.sendStatus(403); return; }
        const chunks = []; let size = 0, failed = false;
        req.on('data', function (c) {
            size += c.length;
            if (size > MAX_SIZE + 4) { failed = true; json(res, { error: 'Skripta je veća od 1 MB.' }, 413); req.destroy(); return; }
            chunks.push(c);
        });
        req.on('end', function () {
            if (failed) return;
            const q = req.query || {};
            const text = decode(Buffer.concat(chunks));
            if (text == null) return json(res, { error: 'To nije tekstna datoteka.' }, 400);
            const r = sc.save({ name: q.name, desc: q.desc, file: q.file, text: text, replace: q.replace === '1', user: user });
            if (r.error) return json(res, { error: r.error }, 400);
            if (r.exists) return json(res, { exists: r.exists }, 409);
            json(res, r);
        });
    };

    sc.setupHttp = function (webserver) {
        const domains = ms.config.domains || { '': {} };
        const urls = [];
        for (const id in domains) {
            const d = domains[id];
            if ((d == null) || (d.dns != null) || (d.share != null)) continue;
            const u = (typeof d.url === 'string') ? d.url : '/';
            if (urls.indexOf(u) < 0) urls.push(u);
        }
        if (urls.length === 0) urls.push('/');
        for (const u of urls) webserver.app.post(u + 'meshmaster-scripts/upload', sc.handleUpload);
    };

    // GET (pluginadmin.ashx, site administrators): scripts, script, scriptdl. Returns false if not a scripts request.
    sc.handleGet = function (req, res, user) {
        const q = req.query;
        if (['scripts', 'script', 'scriptdl'].indexOf(q.api) < 0) return false;
        if (!isSiteAdmin(user)) { res.sendStatus(401); return true; }
        if (q.api === 'scripts') { json(res, { scripts: sc.list(), max: MAX_SIZE }); return true; }
        const s = sc.get(q.id);
        if (s == null) { json(res, { error: 'Skripta nije pronađena.' }, 404); return true; }
        const text = sc.text(s.id);
        if (text == null) { json(res, { error: 'Datoteka skripte nije pronađena na serveru.' }, 404); return true; }
        if (q.api === 'script') { json(res, Object.assign(info(s), { text: text })); return true; }
        const name = (s.file && /\.[A-Za-z0-9]+$/.test(s.file)) ? s.file : s.name.replace(/[^\w\-. ]+/g, '_') + '.' + SHELL_EXT[s.shell];
        res.set('Content-Type', 'text/plain; charset=utf-8');
        res.set('Content-Disposition', 'attachment; filename="' + name.replace(/[^\w\-. ]+/g, '_') + '"; filename*=UTF-8\'\'' + encodeURIComponent(name));
        res.send(text);
        return true;
    };

    // POST (pluginadmin.ashx, form fields): scriptdesc, scriptdel. Returns false if not a scripts request.
    sc.handlePost = function (req, res, user) {
        const p = req.body || {};
        if (['scriptdesc', 'scriptdel', 'scriptrename'].indexOf(p.api) < 0) return false;
        if (!isSiteAdmin(user)) { res.sendStatus(401); return true; }
        if (req.headers['x-meshmaster'] !== '1') { res.sendStatus(403); return true; }
        const s = sc.get(p.id);
        if (s == null) { json(res, { error: 'Skripta nije pronađena.' }, 404); return true; }
        try {
            if (p.api === 'scriptdel') {
                list = list.filter((x) => x.id !== s.id);
                save();
                try { fs.unlinkSync(file(s.id)); } catch (ex) { }
                log('deleted ' + s.name + ' by ' + user._id);
            } else if (p.api === 'scriptrename') {
                const name = cleanName(p.name);
                if (!name) { json(res, { error: 'Upišite naziv skripte.' }, 400); return true; }
                const other = byName(name);
                if (other && other.id !== s.id) { json(res, { error: 'Skripta s nazivom „' + other.name + '“ već postoji.' }, 409); return true; }
                s.name = name; s.updated = Date.now(); s.updatedBy = user.name || user._id;
                save();
            } else {
                s.desc = cleanDesc(p.desc); s.updated = Date.now(); s.updatedBy = user.name || user._id;
                save();
            }
        } catch (ex) { json(res, { error: 'Ne mogu spremiti: ' + ex.message }, 500); return true; }
        json(res, { ok: true });
        return true;
    };

    load();
    return sc;
};
module.exports.nameFromFile = nameFromFile;
module.exports.shellOf = shellOf;
module.exports.decode = decode;
module.exports.nodeOs = nodeOs;
