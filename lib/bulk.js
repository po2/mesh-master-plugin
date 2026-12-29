/**
 * Bulk jobs: run a task (or custom script) on every device of a group / all groups,
 * keep per-device results on the server and export them as CSV.
 *
 * Jobs are stored in meshcentral-data/meshmaster-jobs.json so they survive restarts.
 * With "runOffline" a job stays open and runs on offline devices when they connect.
 */
"use strict";

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { toCsv } = require('./csv.js');

const SITERIGHT_ADMIN = 0xFFFFFFFF;
const MAX_JOBS = 30;
const MAX_STORED_OUTPUT = 64 * 1024;

const STATUS_LABEL = { waiting: 'Čeka', running: 'Izvršava se', done: 'Gotovo', error: 'Greška', offline: 'Offline' };

module.exports = function (plugin, tasks, scripts) {
    const ms = plugin.meshServer;
    const b = { jobs: [] };
    const file = path.join(ms.datapath || '.', 'meshmaster-jobs.json');
    let saveTimer = null;

    function ws() { return ms.webserver; }
    function isSiteAdmin(user) { return (user != null) && (user.siteadmin === SITERIGHT_ADMIN); }
    function newId() { return crypto.randomBytes(8).toString('hex'); }

    // ---------------------------------------------------------------- persistence

    function load() {
        try {
            b.jobs = JSON.parse(fs.readFileSync(file, 'utf8'));
            for (const job of b.jobs) {
                for (const id in job.nodes) {
                    const n = job.nodes[id];
                    if (n.status === 'running' || n.status === 'waiting') {
                        if (job.runOffline && !job.stopped) { n.status = 'offline'; n.error = 'Čeka da se uređaj spoji'; }
                        else { n.status = 'error'; n.error = 'Server je ponovno pokrenut prije odgovora.'; }
                    }
                }
            }
        } catch (ex) { b.jobs = []; }
    }

    function save() {
        if (saveTimer) return;
        saveTimer = setTimeout(function () {
            saveTimer = null;
            try {
                fs.writeFileSync(file + '.tmp', JSON.stringify(b.jobs));
                fs.renameSync(file + '.tmp', file);
            } catch (ex) { console.log('meshmaster: cannot save jobs: ' + ex); }
        }, 1000);
    }
    b.flush = function () { if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; } try { fs.writeFileSync(file, JSON.stringify(b.jobs)); } catch (ex) { } };

    // ---------------------------------------------------------------- jobs

    function meshName(meshid) { const m = ws().meshes[meshid]; return m ? m.name : meshid; }

    b.listGroups = function (user) {
        const out = [];
        for (const id in ws().meshes) {
            const m = ws().meshes[id];
            if (m.deleted || (m.domain !== user.domain) || (m.mtype !== 2)) continue; // mtype 2 = agent groups
            const r = ws().GetMeshRights(user, m);
            if (plugin.canRun(r)) out.push({ id: id, name: m.name });
        }
        out.sort((a, c) => a.name.localeCompare(c.name));
        return out;
    };

    // "Ured · 5 računala" or "3 grupe · 12 računala"
    function pcs(n) { return n + ((n % 10 === 1 && n % 100 !== 11) ? ' računalo' : ' računala'); }
    function pickedName(job) {
        const groups = {}, ids = Object.keys(job.nodes);
        for (const id of ids) groups[job.nodes[id].mesh] = 1;
        const g = Object.keys(groups);
        return (g.length === 1 ? g[0] : g.length + (g.length % 10 >= 2 && g.length % 10 <= 4 && (g.length % 100 < 12 || g.length % 100 > 14) ? ' grupe' : ' grupa')) + ' · ' + pcs(ids.length);
    }

    // Devices for the picker: those the user may run commands on, with their operating system
    b.listNodes = function (user, cb) {
        ms.db.GetAllTypeNoTypeField('node', user.domain, function (err, nodes) {
            if (err) return cb([]);
            const out = [];
            for (const node of (nodes || [])) {
                const m = ws().meshes[node.meshid];
                if ((m == null) || m.deleted || (m.mtype !== 2)) continue;
                if (!plugin.canRun(ws().GetNodeRights(user, node.meshid, node._id))) continue;
                out.push({ id: node._id, name: node.name, meshid: node.meshid, mesh: m.name, os: node.osdesc || '', platform: scripts ? scripts.nodeOs(node) : null, online: ws().wsagents[node._id] != null });
            }
            out.sort((a, c) => (a.mesh + '\u0000' + a.name).localeCompare(c.mesh + '\u0000' + c.name, 'hr', { sensitivity: 'base' }));
            cb(out);
        });
    };

    function counts(job) {
        const c = { total: 0, waiting: 0, running: 0, done: 0, error: 0, offline: 0 };
        for (const id in job.nodes) { c.total++; c[job.nodes[id].status]++; }
        return c;
    }

    function isActive(job) {
        const c = counts(job);
        return (c.running + c.waiting > 0) || (job.runOffline && !job.stopped && c.offline > 0);
    }

    function runNode(job, nodeid) {
        const n = job.nodes[nodeid];
        if ((n == null) || (n.status === 'running') || (n.status === 'done')) return;
        const payload = job.payload || { scripts: job.scripts }; // jobs saved by 0.2.0 only have "scripts"
        const err = plugin.dispatch(nodeid, job.taskId, payload, job.timeout, function (r) {
            n.status = r.status;
            n.time = Date.now();
            n.platform = r.platform || n.platform || null;
            n.error = r.error || null;
            n.exitCode = (r.exitCode != null) ? r.exitCode : null;
            n.data = r.data || null;
            n.stdout = r.stdout ? r.stdout.substring(0, MAX_STORED_OUTPUT) : null;
            n.stderr = r.stderr ? r.stderr.substring(0, MAX_STORED_OUTPUT) : null;
            save();
        });
        if (err) {
            n.status = 'offline';
            n.error = job.runOffline ? 'Čeka da se uređaj spoji' : err;
        } else {
            n.status = 'running';
            n.error = null;
            n.started = Date.now();
            if (job.taskId === '_custom' || job.taskId === '_saved') {
                const user = ws().users[job.createdById];
                if (user) plugin.audit(user, { _id: nodeid, meshid: n.meshid, domain: user.domain }, (job.taskId === '_saved' ? 'spremljena skripta "' : 'skupna skripta "') + job.title + '"');
            }
        }
        save();
    }

    /**
     * params: { taskId: 'monitors'|'_custom'|'_saved', nodeids: [..] (or meshid: '*'|<meshid>), runOffline: bool,
     *           winShell, winScript, unixShell, unixScript, timeout, title, scriptId }
     * A saved script is copied into the job: changing or deleting it later does not change the job.
     */
    b.startJob = function (user, params, cb) {
        let payload, timeout, title, options = null;
        if (params.taskId === '_custom') {
            const c = plugin.customScripts({ shell: params.winShell, script: params.winScript }, { shell: params.unixShell, script: params.unixScript }, params.timeout);
            if (c.error) return cb(c.error);
            payload = { scripts: c.scripts }; timeout = c.timeout;
            title = (typeof params.title === 'string' && params.title.trim()) ? params.title.trim().substring(0, 100) : 'Prilagođena skripta';
        } else if (params.taskId === '_saved') {
            const sp = scripts ? scripts.payload(String(params.scriptId || '')) : { error: 'Spremljena skripta nije pronađena.' };
            if (sp.error) return cb(sp.error);
            payload = sp.payload; title = sp.meta.name; options = { scriptId: sp.meta.id, sha1: sp.meta.sha1 };
            timeout = Math.min(Math.max(parseInt(params.timeout, 10) || 120, 5), 3600);
        } else {
            const t = tasks[params.taskId];
            if (t == null) return cb('Nepoznat zadatak.');
            const tp = plugin.taskPayload(t, params.options);
            if (tp.error) return cb(tp.error);
            payload = tp.payload; timeout = tp.timeout; title = t.title; options = tp.options || null;
        }
        // the chosen devices, or (as before 0.13.0) every device of a group / of all groups
        let pick = null;
        if (params.nodeids != null) {
            pick = (Array.isArray(params.nodeids) ? params.nodeids : String(params.nodeids).split(',')).filter((x) => typeof x === 'string' && x.length > 0 && x.length <= 256);
            if (pick.length === 0) return cb('Odaberite barem jedno računalo.');
        }
        const meshid = (pick == null && typeof params.meshid === 'string') ? params.meshid : '*';
        if ((meshid !== '*') && (ws().meshes[meshid] == null)) return cb('Nepoznata grupa uređaja.');

        ms.db.GetAllTypeNoTypeField('node', user.domain, function (err, nodes) {
            if (err) return cb('Greška baze: ' + err);
            const job = {
                id: newId(), taskId: params.taskId, title: title, created: Date.now(),
                createdBy: user.name, createdById: user._id,
                meshid: meshid, meshName: (meshid === '*') ? 'Sve grupe' : meshName(meshid), picked: pick != null,
                runOffline: !!params.runOffline, stopped: false,
                payload: payload, options: options, timeout: timeout, nodes: {}
            };
            for (const node of (nodes || [])) {
                if ((pick != null) && (pick.indexOf(node._id) < 0)) continue;
                if ((meshid !== '*') && (node.meshid !== meshid)) continue;
                const m = ws().meshes[node.meshid];
                if ((m == null) || m.deleted || (m.mtype !== 2)) continue;
                if (!plugin.canRun(ws().GetNodeRights(user, node.meshid, node._id))) continue;
                job.nodes[node._id] = { name: node.name, meshid: node.meshid, mesh: m.name, os: node.osdesc || '', status: 'waiting' };
            }
            if (Object.keys(job.nodes).length === 0) return cb(pick ? 'Ni na jednom odabranom računalu ne smijete pokretati naredbe.' : 'U odabranoj grupi nema uređaja na kojima smijete pokretati naredbe.');
            if (pick) job.meshName = pickedName(job);
            b.jobs.unshift(job);
            while (b.jobs.length > MAX_JOBS) b.jobs.pop();
            for (const id in job.nodes) runNode(job, id);
            save();
            cb(null, job.id);
        });
    };

    b.agentConnected = function (nodeid) {
        for (const job of b.jobs) {
            if (!job.runOffline || job.stopped) continue;
            const n = job.nodes[nodeid];
            if ((n == null) || (n.status !== 'offline')) continue;
            // Re-check the creator's rights: they may have changed since the job was created.
            const user = ws().users[job.createdById];
            if ((user == null) || !plugin.canRun(ws().GetNodeRights(user, n.meshid, nodeid))) { n.status = 'error'; n.error = 'Autor posla više nema prava na uređaj.'; save(); continue; }
            runNode(job, nodeid);
        }
    };

    b.retryJob = function (job) {
        for (const id in job.nodes) {
            const n = job.nodes[id];
            if (n.status === 'offline' || n.status === 'error') { n.status = 'waiting'; runNode(job, id); }
        }
    };

    function summary(job) {
        return { id: job.id, title: job.title, taskId: job.taskId, created: job.created, createdBy: job.createdBy, meshName: job.meshName, runOffline: job.runOffline, stopped: job.stopped, active: isActive(job), counts: counts(job) };
    }

    // ---------------------------------------------------------------- CSV

    b.jobCsv = function (job) {
        const base = (n) => [n.name, n.mesh, n.os, STATUS_LABEL[n.status] || n.status, n.time ? new Date(n.time).toLocaleString('hr-HR') : ''];
        if (job.taskId === 'printers') return printersCsv(job);
        if (job.taskId === 'monitors') {
            const header = ['Uređaj', 'Grupa', 'OS', 'Status', 'Vrijeme', 'Br.', 'Monitor', 'Proizvođač', 'Kod proizvođača', 'Kod proizvoda', 'Serijski broj', 'Godina', 'Tjedan', 'Dijagonala (inch)', 'Širina (cm)', 'Visina (cm)', 'Priključak', 'Rezolucija', 'Aktivan', 'Napomena / greška'];
            const rows = [];
            for (const id in job.nodes) {
                const n = job.nodes[id];
                const mons = (n.data && n.data.monitors) || [];
                if (n.status !== 'done' || mons.length === 0) {
                    rows.push(base(n).concat(['', '', '', '', '', '', '', '', '', '', '', '', '', '', (n.status === 'done') ? ((n.data && n.data.warning) || 'Nije pronađen nijedan monitor') : (n.error || '')]));
                    continue;
                }
                mons.forEach(function (m, i) {
                    rows.push(base(n).concat([i + 1, m.name, m.manufacturer, m.manufacturerCode, m.productCode, m.serial, m.year, m.week, m.diagonalInch,
                        m.widthMm ? Math.round(m.widthMm / 10) : null, m.heightMm ? Math.round(m.heightMm / 10) : null, m.connection, m.resolution, m.active, m.note || '']));
                });
            }
            return toCsv(header, rows);
        }
        const header = ['Uređaj', 'Grupa', 'OS', 'Status', 'Vrijeme', 'Platforma', 'Izlazni kod', 'Izlaz (stdout)', 'Greške (stderr)', 'Greška'];
        const rows = [];
        for (const id in job.nodes) {
            const n = job.nodes[id];
            rows.push(base(n).concat([n.platform, n.exitCode, (n.stdout || '').trim(), (n.stderr || '').trim(), n.error || '']));
        }
        return toCsv(header, rows);
    };

    // One row per printer. The same printer seen by several devices (same LAN) is merged
    // by serial number, then MAC, then IP address.
    function printersCsv(job) {
        const fmt = (t) => t ? new Date(t).toLocaleString('hr-HR') : '';
        const printers = {}, order = [], notes = [];
        for (const id in job.nodes) {
            const n = job.nodes[id];
            if (n.status !== 'done') { notes.push([n.name, n.mesh, STATUS_LABEL[n.status] || n.status, n.error || '']); continue; }
            for (const p of ((n.data && n.data.printers) || [])) {
                const key = p.serial ? 'sn:' + p.serial : (p.mac ? 'mac:' + p.mac : 'ip:' + p.ip);
                let e = printers[key];
                if (e == null) { e = printers[key] = { p: p, time: n.time, foundBy: [], groups: [] }; order.push(key); }
                else if ((n.time || 0) > (e.time || 0)) { e.p = p; e.time = n.time; }
                if (e.foundBy.indexOf(n.name) < 0) e.foundBy.push(n.name);
                if (e.groups.indexOf(n.mesh) < 0) e.groups.push(n.mesh);
            }
        }
        const header = ['IP adresa', 'Proizvođač', 'Model', 'Serijski broj', 'Ukupno ispisa', 'Brojači po markerima', 'Toneri / potrošni materijal', 'Naziv (sysName)', 'Lokacija', 'MAC', 'SNMP', 'Pronašao uređaj', 'Grupa', 'Vrijeme', 'Napomena'];
        const rows = order.map(function (k) {
            const e = printers[k], p = e.p;
            return [p.ip, p.manufacturer, p.model, p.serial, p.pageCount, (p.markers || []).join(' / '), p.suppliesText || '', p.sysName, p.location, p.mac, p.snmpVersion, e.foundBy.join(', '), e.groups.join(', '), fmt(e.time), ''];
        });
        for (const x of notes) rows.push(['', '', '', '', null, '', '', '', '', '', '', x[0], x[1], '', 'Skeniranje: ' + x[2] + (x[3] ? ' – ' + x[3] : '')]);
        return toCsv(header, rows);
    }

    // ---------------------------------------------------------------- HTTP (admin page)

    function json(res, o, code) { res.status(code || 200); res.set('Content-Type', 'application/json'); res.send(JSON.stringify(o)); }
    function findJob(id) { return b.jobs.find((j) => j.id === id); }

    b.handleGet = function (req, res, user) {
        if (!isSiteAdmin(user)) { res.sendStatus(401); return; }
        const q = req.query;
        if (q.csv) {
            const job = findJob(q.csv);
            if (job == null) { res.sendStatus(404); return; }
            const name = 'meshmaster-' + job.taskId.replace('_', '') + '-' + new Date(job.created).toISOString().substring(0, 10) + '.csv';
            res.set('Content-Type', 'text/csv; charset=utf-8');
            res.set('Content-Disposition', 'attachment; filename="' + name + '"');
            res.send(b.jobCsv(job));
            return;
        }
        switch (q.api) {
            case undefined:
                res.set('Content-Type', 'text/html; charset=utf-8');
                res.send(fs.readFileSync(path.join(__dirname, '..', 'views', 'admin.html'), 'utf8'));
                return;
            case 'groups':
                return json(res, { groups: b.listGroups(user), tasks: Object.keys(tasks).map((k) => ({ id: k, title: tasks[k].title })) });
            case 'nodes':
                return b.listNodes(user, function (list) { json(res, { nodes: list }); });
            case 'jobs':
                return json(res, { jobs: b.jobs.map(summary) });
            case 'job': {
                const job = findJob(q.id);
                if (job == null) return json(res, { error: 'Posao nije pronađen.' }, 404);
                const nodes = Object.keys(job.nodes).map(function (id) {
                    const n = job.nodes[id];
                    return { id: id, name: n.name, mesh: n.mesh, os: n.os, status: n.status, time: n.time, platform: n.platform, error: n.error, exitCode: n.exitCode, data: n.data, stdout: n.stdout, stderr: n.stderr, online: ws().wsagents[id] != null };
                });
                return json(res, Object.assign(summary(job), { nodes: nodes }));
            }
            default:
                return json(res, { error: 'Nepoznat zahtjev.' }, 400);
        }
    };

    b.handlePost = function (req, res, user) {
        if (!isSiteAdmin(user)) { res.sendStatus(401); return; }
        // CSRF protection: a custom header cannot be sent by a cross-site form.
        if (req.headers['x-meshmaster'] !== '1') { res.sendStatus(403); return; }
        const p = req.body || {};
        switch (p.api) {
            case 'start':
                b.startJob(user, {
                    taskId: p.taskId, meshid: p.meshid, nodeids: (p.nodeids != null) ? p.nodeids : null, scriptId: p.scriptId, runOffline: p.runOffline === '1', title: p.title,
                    options: { community: p.community, ranges: p.ranges },
                    winShell: p.winShell, winScript: p.winScript, unixShell: p.unixShell, unixScript: p.unixScript, timeout: p.timeout
                }, function (err, id) { if (err) json(res, { error: err }, 400); else json(res, { id: id }); });
                return;
            case 'stop': {
                const job = findJob(p.id);
                if (job == null) return json(res, { error: 'Posao nije pronađen.' }, 404);
                job.stopped = true;
                for (const id in job.nodes) if (job.nodes[id].status === 'offline' || job.nodes[id].status === 'waiting') { job.nodes[id].status = 'offline'; job.nodes[id].error = 'Posao zaustavljen'; }
                save();
                return json(res, { ok: true });
            }
            case 'retry': {
                const job = findJob(p.id);
                if (job == null) return json(res, { error: 'Posao nije pronađen.' }, 404);
                job.stopped = false;
                b.retryJob(job);
                return json(res, { ok: true });
            }
            case 'delete':
                b.jobs = b.jobs.filter((j) => j.id !== p.id);
                save();
                return json(res, { ok: true });
            default:
                return json(res, { error: 'Nepoznat zahtjev.' }, 400);
        }
    };

    load();
    return b;
};
