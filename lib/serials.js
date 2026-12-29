/**
 * Serial number search: the computers' serial numbers (BIOS, motherboard, chassis), manufacturer and model.
 *
 * Read from the system information MeshCentral already keeps for every device (database documents
 * "si<nodeid>", the same data as the device's Details tab), so nothing runs on the agents and offline
 * devices are included with their last known data. Open to every user: each one sees only the devices
 * they have the "Device Details" right on.
 */
"use strict";

const fs = require('fs');
const path = require('path');

const MESHRIGHT_DEVICEDETAILS = 0x00100000;
const FULL_RIGHTS = 0xFFFFFFFF;
const CACHE_MS = 10000;

// Placeholder values firmware puts where a serial number should be
const JUNK = /^(to be filled by o\.?e\.?m\.?|default string|system serial number|chassis serial number|base ?board serial number|serial number|not specified|not applicable|not available|none|null|n\/?a|invalid|unknown|empty|o\.?e\.?m\.?|0+|1234567890|0123456789|123456789|x+|\.+|-+|_+|\*+)$/i;

function text(v) {
    if (v == null) return '';
    return String(v).replace(/[\x00-\x1f]/g, ' ').trim();
}
function serial(v) {
    const s = text(v);
    return JUNK.test(s) ? '' : s;
}
function value(v) {
    const s = text(v);
    return /^(to be filled by o\.?e\.?m\.?|default string|system manufacturer|system product name|not specified|none|unknown|o\.?e\.?m\.?)$/i.test(s) ? '' : s;
}
function first() { for (let i = 0; i < arguments.length; i++) if (arguments[i]) return arguments[i]; return ''; }

// node + its sysinfo document -> table row
function row(node, si, meshName, online) {
    const hw = (si && si.hardware) || {}, id = hw.identifiers || {}, lin = hw.linux || {};
    return {
        id: node._id,
        name: node.name || '',
        group: meshName || '',
        online: !!online,
        icon: (Number.isInteger(node.icon) && (node.icon > 0)) ? node.icon : 1,      // MeshCentral's device icon (desktop, laptop, server...)
        os: node.osdesc || '',
        manufacturer: first(value(id.chassis_manufacturer), value(lin.sys_vendor), value(id.board_vendor)),
        model: first(value(id.product_name), value(lin.product_name), value(id.board_name)),
        serial: first(serial(id.bios_serial), serial(lin.product_serial)),
        boardSerial: first(serial(id.board_serial), serial(lin.board_serial)),
        chassisSerial: serial(id.chassis_serial),
        assetTag: serial(id.chassis_assettag),
        uuid: text(id.product_uuid || lin.product_uuid),
        time: (si && si.time) || null,
        noInfo: !si
    };
}

module.exports = function (plugin) {
    const ms = plugin.meshServer;
    const s = {};
    const ws = () => ms.webserver;

    function canSee(rights) {
        return (rights === FULL_RIGHTS) || ((rights & MESHRIGHT_DEVICEDETAILS) !== 0);
    }

    // Devices and their hardware data, per domain, read from the database at most once every CACHE_MS however
    // many requests come in. Only the fields row() needs are kept, and no user's rights: those are checked in list().
    const cache = {};      // domain -> { time, data }
    const waiting = {};    // domain -> callbacks of the read in progress
    function read(domain, cb) {
        const hit = cache[domain];
        if (hit && ((Date.now() - hit.time) < CACHE_MS)) return cb(null, hit.data);
        if (waiting[domain]) { waiting[domain].push(cb); return; }
        waiting[domain] = [cb];
        const done = function (err, data) {
            const cbs = waiting[domain];
            delete waiting[domain];
            if (err) delete cache[domain]; else cache[domain] = { time: Date.now(), data: data };
            for (const f of cbs) f(err, data);
        };
        ms.db.GetAllTypeNoTypeField('node', domain, function (err, nodes) {
            if (err) return done(err);
            ms.db.GetAllTypeNoTypeField('sysinfo', domain, function (err2, docs) {
                if (err2) return done(err2);
                const byNode = {};
                for (const d of (docs || [])) {
                    if (!d || (typeof d._id !== 'string')) continue;
                    const hw = d.hardware || {};
                    byNode[d._id.substring(2)] = { time: d.time, hardware: { identifiers: hw.identifiers, linux: hw.linux } };
                }
                done(null, {
                    nodes: (nodes || []).map((n) => ({ _id: n._id, meshid: n.meshid, name: n.name, icon: n.icon, osdesc: n.osdesc })),
                    sysinfo: byNode
                });
            });
        });
    }

    // cb(err, rows): every device the user may see the details of, sorted by name
    s.list = function (user, cb) {
        const domain = (typeof user.domain === 'string') ? user.domain : '';
        read(domain, function (err, data) {
            if (err) return cb(err);
            const rows = [];
            for (const node of data.nodes) {
                const mesh = ws().meshes[node.meshid];
                if ((mesh == null) || mesh.deleted) continue;
                if (!canSee(ws().GetNodeRights(user, node.meshid, node._id))) continue;
                rows.push(row(node, data.sysinfo[node._id], mesh.name, ws().wsagents[node._id] != null));
            }
            rows.sort((a, b) => a.name.localeCompare(b.name, 'hr', { sensitivity: 'base' }));
            cb(null, rows);
        });
    };

    // GET pluginadmin.ashx?pin=meshmaster&page=serials (page) / &api=serials (JSON)
    s.handleGet = function (req, res, user) {
        if (req.query.api === 'serials') {
            s.list(user, function (err, rows) {
                res.set('Content-Type', 'application/json; charset=utf-8');
                res.set('Cache-Control', 'no-store');
                if (err) {
                    // the details only in the server's own output, not to the user
                    console.error('meshmaster: serial numbers, database read failed:', err);
                    res.status(500).send(JSON.stringify({ error: 'Podaci se ne mogu pročitati. Pokušajte ponovno ili se obratite administratoru.' }));
                    return;
                }
                res.send(JSON.stringify({ rows: rows, isAdmin: user.siteadmin === FULL_RIGHTS }));
            });
            return;
        }
        let html = fs.readFileSync(path.join(__dirname, '..', 'views', 'serials.html'), 'utf8');
        // Admins get the tabs in the page itself (not after the data has loaded)
        if (user.siteadmin === FULL_RIGHTS) html = html.replace('<body>', '<body class="admin">');
        res.set('Content-Type', 'text/html; charset=utf-8');
        res.send(html);
    };

    s._internal = { row: row, serial: serial, canSee: canSee };
    return s;
};
