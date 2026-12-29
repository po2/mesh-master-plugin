/**
 * The last monitors result of every computer, for the device's Details tab.
 *
 * Kept whenever the monitors task finishes on a computer (device page, bulk job or the Details tab's
 * own Refresh), in meshcentral-data/meshmaster-monitors.json: { nodeid: { time, platform, data } }.
 * Shown to users with the "Device Details" right on the device, as MeshCentral's own hardware data.
 */
"use strict";

const fs = require('fs');
const path = require('path');

const MESHRIGHT_DEVICEDETAILS = 0x00100000;
const FULL_RIGHTS = 0xFFFFFFFF;
const MAX_NODES = 50000;

// Only the fields the page shows: nothing else from the agent's output is kept
const MON_FIELDS = ['name', 'note', 'manufacturer', 'manufacturerCode', 'productCode', 'serial', 'year', 'week', 'diagonalInch', 'widthMm', 'heightMm', 'connection', 'connector', 'resolution', 'active'];
const AD_FIELDS = ['name', 'resolution', 'refresh', 'driver'];
function pick(o, fields) {
    const r = {};
    if (o == null || typeof o !== 'object') return r;
    for (const f of fields) {
        const v = o[f];
        if ((typeof v === 'string') || (typeof v === 'number') || (typeof v === 'boolean')) r[f] = (typeof v === 'string') ? v.substring(0, 300) : v;
    }
    return r;
}

module.exports = function (plugin) {
    const ms = plugin.meshServer;
    const m = { last: {} };
    const file = path.join(ms.datapath || '.', 'meshmaster-monitors.json');
    let saveTimer = null;

    try { const d = JSON.parse(fs.readFileSync(file, 'utf8')); if (d && typeof d === 'object') m.last = d; } catch (ex) { m.last = {}; }

    function save() {
        if (saveTimer) return;
        saveTimer = setTimeout(function () {
            saveTimer = null;
            try {
                fs.writeFileSync(file + '.tmp', JSON.stringify(m.last));
                fs.renameSync(file + '.tmp', file);
            } catch (ex) { console.log('meshmaster: cannot save monitors: ' + ex); }
        }, 1000);
        if (saveTimer.unref) saveTimer.unref();
    }
    m.flush = function () { if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; } try { fs.writeFileSync(file, JSON.stringify(m.last)); } catch (ex) { } };

    // A finished monitors task (result as buildResult() gives it)
    m.store = function (nodeid, result) {
        if ((typeof nodeid !== 'string') || (result == null) || (result.status !== 'done') || (result.data == null)) return;
        const d = result.data;
        if ((m.last[nodeid] == null) && (Object.keys(m.last).length >= MAX_NODES)) return;
        m.last[nodeid] = {
            time: Date.now(),
            platform: (typeof result.platform === 'string') ? result.platform.substring(0, 20) : '',
            data: {
                monitors: (Array.isArray(d.monitors) ? d.monitors : []).slice(0, 32).map((x) => pick(x, MON_FIELDS)),
                adapters: (Array.isArray(d.adapters) ? d.adapters : []).slice(0, 16).map((x) => pick(x, AD_FIELDS)),
                warning: (typeof d.warning === 'string') ? d.warning.substring(0, 500) : undefined
            }
        };
        save();
    };

    m.canSee = function (rights) { return (rights === FULL_RIGHTS) || ((rights & MESHRIGHT_DEVICEDETAILS) !== 0); };

    // Websocket request from the Details tab: { nodeid } -> method 'monitorsInfo' { nodeid, last, canRun, online }
    m.handleGet = function (command, user, webserver) {
        if ((user == null) || (user.ws == null) || (user.user == null)) return;
        const nodeid = command.nodeid;
        const send = (msg) => { msg.action = 'plugin'; msg.plugin = 'meshmaster'; msg.method = 'monitorsInfo'; msg.nodeid = nodeid; try { user.ws.send(JSON.stringify(msg)); } catch (ex) { } };
        if ((typeof nodeid !== 'string') || (nodeid.length > 256)) return;
        webserver.GetNodeWithRights(user.domain, user.user, nodeid, function (node, rights, visible) {
            if ((node == null) || !visible || !m.canSee(rights)) return send({ hidden: true });
            send({ last: m.last[nodeid] || null, canRun: plugin.canRun(rights), online: (ms.webserver.wsagents[nodeid] != null) });
        });
    };

    return m;
};
