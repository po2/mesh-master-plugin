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

    // cb(err, rows): every device the user may see the details of, sorted by name
    s.list = function (user, cb) {
        const domain = (typeof user.domain === 'string') ? user.domain : '';
        ms.db.GetAllTypeNoTypeField('node', domain, function (err, nodes) {
            if (err) return cb(err);
            const visible = [];
            for (const node of (nodes || [])) {
                const mesh = ws().meshes[node.meshid];
                if ((mesh == null) || mesh.deleted) continue;
                if (!canSee(ws().GetNodeRights(user, node.meshid, node._id))) continue;
                visible.push({ node: node, mesh: mesh });
            }
            if (visible.length === 0) return cb(null, []);
            ms.db.GetAllTypeNoTypeField('sysinfo', domain, function (err2, docs) {
                if (err2) return cb(err2);
                const byNode = {};
                for (const d of (docs || [])) if (d && typeof d._id === 'string') byNode[d._id.substring(2)] = d;
                const rows = visible.map((v) => row(v.node, byNode[v.node._id], v.mesh.name, ws().wsagents[v.node._id] != null));
                rows.sort((a, b) => a.name.localeCompare(b.name, 'hr', { sensitivity: 'base' }));
                cb(null, rows);
            });
        });
    };

    // GET pluginadmin.ashx?pin=meshmaster&page=serials (page) / &api=serials (JSON)
    s.handleGet = function (req, res, user) {
        if (req.query.api === 'serials') {
            s.list(user, function (err, rows) {
                res.set('Content-Type', 'application/json; charset=utf-8');
                res.set('Cache-Control', 'no-store');
                if (err) { res.status(500).send(JSON.stringify({ error: 'Greška pri čitanju baze: ' + err })); return; }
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
