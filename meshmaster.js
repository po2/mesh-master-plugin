/**
 * Mesh Master - MeshCentral plugin
 *
 * Runs scripts on remote devices through the MeshAgent and shows the results
 * in a "Mesh Master" tab on the device's Plugins page.
 *
 * Flow:
 *   browser  --{action:'plugin', pluginaction:'runTask'|'runCustom'}-->  server (serveraction, rights check)
 *   server   --{action:'plugin', pluginaction:'runScript'|'snmpScan'}-->  agent (modules_meshcore/meshmaster.js)
 *   agent    --{action:'plugin', pluginaction:'scriptResult'}-->         server (parse output)
 *   server   --{action:'plugin', method:'taskResult'}-->                 browser (pluginHandler.meshmaster.taskResult)
 */
"use strict";

const crypto = require('crypto');
const tasks = require('./tasks/index.js');

const MESHRIGHT_AGENTCONSOLE = 0x00000010;
const MESHRIGHT_REMOTECOMMAND = 0x00020000;
const SITERIGHT_ADMIN = 0xFFFFFFFF;
const CUSTOM_SHELLS = ['powershell', 'cmd', 'sh', 'bash'];

module.exports.meshmaster = function (parent) {
    const obj = {};
    obj.parent = parent;                 // pluginHandler
    obj.meshServer = parent.parent;      // MeshCentral server
    obj.pending = {};                    // reqId -> { nodeid, taskId, done, timer }
    obj.bulk = null;                     // lib/bulk.js, created in server_startup

    // Functions sent to the browser (they are serialized with toString(), so they
    // must not use anything from this file's scope).
    obj.exports = ['onWebUIStartupEnd', 'openMain', 'restore', 'goPageEnd', 'onDeviceRefreshEnd', 'taskResult', 'buildUi', 'fitHeight', 'runTask', 'runCustom', 'detailsWatch', 'detailsSection', 'monitorsInfo', 'refreshDetailsMonitors', 'scriptList', 'savedChanged', 'runSaved', 'loadSaved', 'render', 'renderMonitors', 'renderPrinters', 'scanPrinters', 'esc', 'copyJson', 'downloadCsv'];

    function log(msg) { try { obj.meshServer.debug('plugins', 'meshmaster: ' + msg); } catch (ex) { } }

    function sendToBrowser(ws, msg) {
        msg.action = 'plugin';
        msg.plugin = 'meshmaster';
        msg.method = 'taskResult';
        try { ws.send(JSON.stringify(msg)); } catch (ex) { }
    }

    function canRun(rights) {
        return (rights === SITERIGHT_ADMIN) || ((rights & MESHRIGHT_REMOTECOMMAND) !== 0) || ((rights & MESHRIGHT_AGENTCONSOLE) !== 0);
    }

    // Validates a custom script request. Returns { scripts, timeout } or { error }.
    // win: { shell: 'powershell'|'cmd', script }, unix: { shell: 'sh'|'bash', script } (either may be empty)
    function customScripts(win, unix, timeout) {
        const scripts = {};
        const ok = (d) => d && (typeof d.script === 'string') && (d.script.trim().length > 0);
        if (ok(win)) {
            if ((['powershell', 'cmd'].indexOf(win.shell) < 0) || (win.script.length > 65535)) return { error: 'Neispravna Windows skripta.' };
            scripts.win32 = { shell: win.shell, script: win.script };
        }
        if (ok(unix)) {
            if ((['sh', 'bash'].indexOf(unix.shell) < 0) || (unix.script.length > 65535)) return { error: 'Neispravna Linux/macOS skripta.' };
            scripts.linux = scripts.freebsd = scripts.darwin = { shell: unix.shell, script: unix.script };
        }
        if (Object.keys(scripts).length === 0) return { error: 'Skripta je prazna.' };
        return { scripts: scripts, timeout: Math.min(Math.max(parseInt(timeout, 10) || 60, 5), 3600) };
    }
    obj.customScripts = customScripts;

    // Turns the agent's reply into the result object shown in the UI / stored in jobs.
    function buildResult(taskId, command) {
        const r = { platform: command.platform, exitCode: command.exitCode, durationMs: command.durationMs, stdout: command.stdout || '', stderr: command.stderr || '' };
        if (command.error) { r.status = 'error'; r.error = String(command.error); }
        else if (taskId === '_custom' || taskId === '_saved') { r.status = 'done'; }
        else {
            try { r.data = tasks[taskId].parse(command.platform, r.stdout); r.status = 'done'; delete r.stdout; }
            catch (ex) { r.status = 'error'; r.error = 'Ne mogu obraditi izlaz skripte: ' + ex.message; }
        }
        return r;
    }

    /**
     * Sends a script to an online agent. done(result) is called exactly once with
     * the parsed result, or with { status: 'error' } on timeout.
     * Returns null on success or an error string (agent offline...).
     */
    // payload: { scripts } for script tasks, or { pluginaction: 'snmpScan', options } for agent actions
    obj.dispatch = function (nodeid, taskId, payload, timeout, done) {
        const agent = obj.meshServer.webserver.wsagents[nodeid];
        if (agent == null) return 'Agent nije spojen (uređaj je offline).';
        const reqId = crypto.randomBytes(12).toString('hex');
        obj.pending[reqId] = {
            nodeid: nodeid, taskId: taskId, done: done,
            timer: setTimeout(function () {
                if (obj.pending[reqId] == null) return;
                delete obj.pending[reqId];
                done({ status: 'error', error: 'Agent nije odgovorio. Ako je plugin tek instaliran, ponovno pokrenite MeshCentral server kako bi agenti dobili novi core.' });
            }, (timeout + 20) * 1000)
        };
        try {
            const msg = { action: 'plugin', plugin: 'meshmaster', pluginaction: payload.pluginaction || 'runScript', reqId: reqId, timeout: timeout };
            if (payload.scripts) msg.scripts = payload.scripts;
            if (payload.options) msg.options = payload.options;
            agent.send(JSON.stringify(msg));
        } catch (ex) {
            clearTimeout(obj.pending[reqId].timer);
            delete obj.pending[reqId];
            return 'Slanje agentu nije uspjelo: ' + ex;
        }
        return null;
    };

    // Payload sent to the agent for a predefined task, with validated options. Returns { payload, timeout } or { error }.
    obj.taskPayload = function (task, options) {
        if (typeof task.agentRequest === 'function') {
            const v = task.validateOptions ? task.validateOptions(options) : { options: {} };
            if (v.error) return { error: v.error };
            return { payload: task.agentRequest(v.options), timeout: task.timeout || 60, options: v.options };
        }
        return { payload: { scripts: task.scripts }, timeout: task.timeout || 60 };
    };

    function audit(user, node, msg) {
        try {
            obj.meshServer.DispatchEvent(['*', node.meshid, node._id, user._id], obj, { etype: 'node', userid: user._id, username: user.name, nodeid: node._id, domain: node.domain, action: 'runcommands', msg: 'Mesh Master: ' + msg });
        } catch (ex) { }
    }
    obj.audit = audit;

    // ------------------------------------------------------------------ server

    obj.server_startup = function () {
        log('started, tasks: ' + Object.keys(tasks).join(', '));
        getBulk();
        getSpeedtest();
    };

    // server_startup can run more than once (plugin re-init), so create the bulk manager lazily, once.
    function getBulk() {
        if (obj.bulk == null) obj.bulk = require('./lib/bulk.js')(obj, tasks, getScripts());
        return obj.bulk;
    }
    // Last monitors result of every computer, for the Details tab (lib/monitors.js)
    function getMonitors() {
        if (obj.monitors == null) obj.monitors = require('./lib/monitors.js')(obj);
        return obj.monitors;
    }
    obj.getMonitors = getMonitors;
    // Saved scripts (lib/scripts.js)
    function getScripts() {
        if (obj.scripts == null) obj.scripts = require('./lib/scripts.js')(obj);
        return obj.scripts;
    }

    obj.serveraction = function (command, myparent, grandparent) {
        switch (command.pluginaction) {
            case 'runTask':
            case 'runCustom':
            case 'runSaved':
                handleUserRequest(command, myparent, grandparent);
                break;
            case 'scriptList':
            case 'scriptGet':
                handleScriptRequest(command, myparent, grandparent);
                break;
            case 'scriptResult':
                handleAgentResult(command, myparent);
                break;
            case 'monitorsGet':
                getMonitors().handleGet(command, myparent, grandparent);
                break;
            default:
                log('unknown pluginaction ' + command.pluginaction);
        }
    };

    // An agent finished starting its core: run bulk jobs that were waiting for it.
    obj.hook_agentCoreIsStable = function (agent) {
        if (agent && agent.dbNodeKey) { getBulk().agentConnected(agent.dbNodeKey); getSpeedtest().agentConnected(agent.dbNodeKey); }
    };

    // Speedtest (lib/speedtest.js): its own HTTP endpoints for the computers (download/upload test, speedtest.exe)
    function getSpeedtest() {
        if (obj.speedtest == null) obj.speedtest = require('./lib/speedtest.js')(obj);
        return obj.speedtest;
    }
    obj.hook_setupHttpHandlers = function (webserver) {
        try { getSpeedtest().setupHttp(webserver); } catch (ex) { console.log('meshmaster: speedtest HTTP setup failed: ' + ex); }
        try { getScripts().setupHttp(webserver); } catch (ex) { console.log('meshmaster: scripts HTTP setup failed: ' + ex); }
    };

    // Admin page (My Server -> Plugins -> Mesh Master): bulk runs + CSV.
    // Serial number search is open to every logged-in user (lib/serials.js checks device rights);
    // everything else on this page is for site administrators (lib/bulk.js).
    function getSerials() {
        if (obj.serials == null) obj.serials = require('./lib/serials.js')(obj);
        return obj.serials;
    }
    obj.handleAdminReq = function (req, res, user) {
        if ((req.query.page === 'serials') || (req.query.api === 'serials')) { getSerials().handleGet(req, res, user); return; }
        if ((req.query.page === 'speedtest') || (/^st/.test(req.query.api || ''))) { getSpeedtest().handleGet(req, res, user); return; }
        if (getScripts().handleGet(req, res, user)) return;
        getBulk().handleGet(req, res, user);
    };
    obj.handleAdminPostReq = function (req, res, user) {
        if (getSpeedtest().handlePost(req, res, user)) return;
        if (getScripts().handlePost(req, res, user)) return;
        getBulk().handlePost(req, res, user);
    };

    function handleUserRequest(command, user, webserver) {
        // "user" is the meshuser.js session object: has .user, .domain, .ws
        if ((user == null) || (user.ws == null) || (user.user == null)) return;
        const ws = user.ws;
        const nodeid = command.nodeid;
        const taskId = (command.pluginaction === 'runTask') ? command.taskId : '_custom';   // a saved script shows its result where a custom one does
        const reply = (m) => { m.nodeid = nodeid; m.taskId = taskId; sendToBrowser(ws, m); };

        if ((typeof nodeid !== 'string') || (nodeid.length > 256)) return reply({ status: 'error', error: 'Neispravan uređaj.' });

        let payload = null, timeout = 60, saved = null;
        if (command.pluginaction === 'runTask') {
            const task = tasks[taskId];
            if (task == null) return reply({ status: 'error', error: 'Nepoznat zadatak: ' + taskId });
            const tp = obj.taskPayload(task, command.options);
            if (tp.error) return reply({ status: 'error', error: tp.error });
            payload = tp.payload;
            timeout = tp.timeout;
        } else if (command.pluginaction === 'runSaved') {
            if (user.user.siteadmin !== SITERIGHT_ADMIN) return reply({ status: 'error', error: 'Spremljene skripte smiju pokretati samo administratori servera.' });
            const sp = getScripts().payload(String(command.scriptId || ''));
            if (sp.error) return reply({ status: 'error', error: sp.error });
            saved = sp.meta;
            payload = sp.payload;
            timeout = Math.min(Math.max(parseInt(command.timeout, 10) || 60, 5), 3600);
        } else {
            // Arbitrary scripts: site administrators only.
            if (user.user.siteadmin !== SITERIGHT_ADMIN) return reply({ status: 'error', error: 'Prilagođene skripte smiju pokretati samo administratori servera.' });
            if (CUSTOM_SHELLS.indexOf(command.shell) < 0) return reply({ status: 'error', error: 'Neispravan shell.' });
            const d = { shell: command.shell, script: command.script };
            const c = (command.shell === 'powershell' || command.shell === 'cmd') ? customScripts(d, null, command.timeout) : customScripts(null, d, command.timeout);
            if (c.error) return reply({ status: 'error', error: c.error });
            payload = { scripts: c.scripts };
            timeout = c.timeout;
        }

        webserver.GetNodeWithRights(user.domain, user.user, nodeid, function (node, rights, visible) {
            if ((node == null) || !visible) return reply({ status: 'error', error: 'Uređaj nije pronađen.' });
            if (!canRun(rights)) return reply({ status: 'error', error: 'Nemate pravo pokretanja naredbi na ovom uređaju.' });

            if (saved) {
                const os = getScripts().nodeOs(node);
                if (os && os !== saved.os) return reply({ status: 'error', error: 'Skripta „' + saved.name + '“ je za ' + (saved.os === 'win' ? 'Windows' : 'Linux / macOS') + '.' });
            }
            const err = obj.dispatch(nodeid, taskId, payload, timeout, function (result) { reply(result); });
            if (err) return reply({ status: 'error', error: err });
            if (saved) audit(user.user, node, 'spremljena skripta "' + saved.name + '"');
            else if (taskId === '_custom') audit(user.user, node, 'prilagođena skripta (' + command.shell + ')');
            log('run ' + taskId + ' on ' + nodeid + ' by ' + user.user._id);
            reply({ status: 'running' });
        });
    }

    // Device page: the saved scripts for this device's operating system, and one script's text (site administrators only)
    function handleScriptRequest(command, user, webserver) {
        if ((user == null) || (user.ws == null) || (user.user == null)) return;
        const send = (m) => { m.action = 'plugin'; m.plugin = 'meshmaster'; m.method = 'scriptList'; m.nodeid = command.nodeid; m.request = command.pluginaction; try { user.ws.send(JSON.stringify(m)); } catch (ex) { } };
        if (user.user.siteadmin !== SITERIGHT_ADMIN) return send({ error: 'Samo administratori servera.' });
        if (command.pluginaction === 'scriptGet') {
            const s = getScripts().get(String(command.scriptId || ''));
            const text = s ? getScripts().text(s.id) : null;
            if (text == null) return send({ error: 'Skripta nije pronađena.' });
            return send({ script: { id: s.id, name: s.name, shell: s.shell, text: text } });
        }
        if ((typeof command.nodeid !== 'string') || (command.nodeid.length > 256)) return send({ error: 'Neispravan uređaj.' });
        webserver.GetNodeWithRights(user.domain, user.user, command.nodeid, function (node, rights, visible) {
            const os = (node && visible) ? getScripts().nodeOs(node) : null;
            send({ os: os, scripts: getScripts().list(os).map((s) => ({ id: s.id, name: s.name, desc: s.desc, shell: s.shell, shellLabel: s.shellLabel, size: s.size, updated: s.updated })) });
        });
    }

    function handleAgentResult(command, agent) {
        const p = obj.pending[command.reqId];
        if (p == null) return;
        // Only the agent we asked may answer.
        if ((agent == null) || (agent.dbNodeKey !== p.nodeid)) { log('result for ' + command.reqId + ' from wrong agent'); return; }
        clearTimeout(p.timer);
        delete obj.pending[command.reqId];
        const result = buildResult(p.taskId, command);
        if (p.taskId === 'monitors') getMonitors().store(p.nodeid, result);     // for the Details tab, however it was run
        p.done(result);
    }

    obj.canRun = canRun;

    // ------------------------------------------------------------------ browser
    // Everything below runs in the MeshCentral web UI (default.handlebars).

    // "Mesh Master" item in MeshCentral's left menu (for every user). Both web UIs have #page_leftbar:
    // the newer one (default3) a <nav> of Font Awesome links, the classic one 74px image tiles.
    obj.onWebUIStartupEnd = function () {
        var bar = document.getElementById('page_leftbar');
        if ((bar == null) || (document.getElementById('LeftMenuMeshMaster') != null)) return;
        var nav = bar.querySelector('nav');
        var item, sep = document.createElement('div');
        sep.id = 'LeftMenuMeshMasterSep';
        // Some space between MeshCentral's own menu and the plugin's item
        sep.setAttribute('style', 'height:24px');
        if (nav != null) {
            item = document.createElement('a');
            item.className = 'nav-link text-center text-white';
            item.href = '#';
            item.innerHTML = '<i class="fa-solid fa-clipboard-list me-2"></i>';
            nav.appendChild(sep);
            nav.appendChild(item);
        } else {
            // Classic UI: no Font Awesome there, so the same icon as inline SVG on the white tile
            item = document.createElement('div');
            item.className = 'lbbutton';
            item.innerHTML = '<div class="lbtg" style="display:flex;align-items:center;justify-content:center"><svg viewBox="0 0 384 512" width="40" height="40" fill="#1b4b9a"><path d="M192 0c-41.8 0-77.4 26.7-90.5 64L64 64C28.7 64 0 92.7 0 128L0 448c0 35.3 28.7 64 64 64l256 0c35.3 0 64-28.7 64-64l0-320c0-35.3-28.7-64-64-64l-37.5 0C269.4 26.7 233.8 0 192 0zm0 64a32 32 0 1 1 0 64 32 32 0 1 1 0-64zM72 272a24 24 0 1 1 48 0 24 24 0 1 1 -48 0zm104-16l128 0c8.8 0 16 7.2 16 16s-7.2 16-16 16l-128 0c-8.8 0-16-7.2-16-16s7.2-16 16-16zM72 368a24 24 0 1 1 48 0 24 24 0 1 1 -48 0zm88 0c0-8.8 7.2-16 16-16l128 0c8.8 0 16 7.2 16 16s-7.2 16-16 16l-128 0c-8.8 0-16-7.2-16-16z"/></svg></div>';
            bar.appendChild(sep);
            bar.appendChild(item);
        }
        item.id = 'LeftMenuMeshMaster';
        item.title = 'Mesh Master';
        item.tabIndex = 0;
        item.onclick = function (e) { if (e) e.preventDefault(); pluginHandler.meshmaster.openMain(); return false; };
        item.onkeypress = function (e) { if (e.key == 'Enter') pluginHandler.meshmaster.openMain(); };
        // Page reload while Mesh Master was open: besides goPageEnd, watch for the empty plugin panel
        // for a while, in case MeshCentral shows it without reporting the page change to the plugin.
        var tries = 0;
        var timer = setInterval(function () {
            tries++;
            var view = (typeof xxcurrentView != 'undefined') ? xxcurrentView : -1;
            if (pluginHandler.meshmaster.restore() || (tries > 60) || ((view != -1) && (view != 43))) clearInterval(timer);
        }, 500);
    };

    // Panel 43 shown with an empty iframe (MeshCentral keeps ?viewmode=43 in the URL, so a reload shows
    // it empty): if Mesh Master was open in this browser tab, open it again the same way. True if done.
    obj.restore = function () {
        var frame = document.getElementById('p43iframe');
        if ((frame == null) || ((frame.getAttribute('src') || '') != '')) return false;
        if ((typeof xxcurrentView != 'undefined') && (xxcurrentView != 43)) return false;
        var mode = null;
        try { mode = window.sessionStorage.getItem('meshmasterMode'); } catch (ex) { }
        if (mode == 'menu') { pluginHandler.meshmaster.openMain(); return true; }
        if ((mode == 'list') && (typeof goPlugin == 'function')) { goPlugin('meshmaster', 'Mesh Master'); return true; }
        return false;
    };

    // Opens Mesh Master in MeshCentral's plugin panel (43): admins get the tabs (bulk run + serial
    // numbers), other users the serial number search (the only part they can use).
    obj.openMain = function () {
        var isAdmin = (typeof userinfo != 'undefined') && (userinfo != null) && (userinfo.siteadmin == 0xFFFFFFFF);
        var tab = null;
        try { tab = window.sessionStorage.getItem('meshmasterTab'); } catch (ex) { }
        // Admins land on the tab they used last (the pages store it), other users on the serial numbers
        var url = '/pluginadmin.ashx?pin=meshmaster' + ((!isAdmin || (tab == 'serials')) ? '&page=serials' : ((tab == 'speedtest') ? '&page=speedtest' : ''));
        var frame = document.getElementById('p43iframe');
        if ((frame == null) || (typeof go != 'function')) { window.open(url); return; }
        window.meshmasterPanel = true;
        document.getElementById('p43title').innerHTML = isAdmin ? 'Mesh Master' : 'Serijski brojevi računala';
        frame.src = url;
        go(43);
        // go() does not report the page change when panel 43 is already shown (e.g. after a reload)
        pluginHandler.meshmaster.goPageEnd(43);
    };

    // After every page change: opened from the left menu, panel 43 is "Mesh Master" (own menu item
    // highlighted, no "My Server Plugins" title, server sub-menu or back button); otherwise MeshCentral's own.
    obj.goPageEnd = function (x) {
        var item = document.getElementById('LeftMenuMeshMaster');
        var frame = document.getElementById('p43iframe');
        var src = (frame && frame.getAttribute('src')) || '';
        var store = null;
        try { store = window.sessionStorage; } catch (ex) { }
        // Page reload: MeshCentral keeps ?viewmode=43 in the URL and shows panel 43 with an empty iframe.
        // If Mesh Master was open in this browser tab, open it again the same way.
        if ((x == 43) && (src == '') && store) {
            var mode = store.getItem('meshmasterMode');
            if ((mode == 'menu') || (mode == 'list')) { setTimeout(function () { pluginHandler.meshmaster.restore(); }, 0); return; }
        }
        if (x != 43) window.meshmasterPanel = false;
        var ours = (x == 43) && (window.meshmasterPanel === true);
        var h1 = document.querySelector('#p43 h1');
        if (h1 && h1.firstChild && (h1.firstChild.nodeType == 3)) {
            if (window.meshmasterH1 == null) window.meshmasterH1 = h1.firstChild.nodeValue;
            h1.firstChild.nodeValue = ours ? '' : window.meshmasterH1;
        }
        // in the newer UI the title looks like the one of My Devices, which is not a heading: without what themes give to headings
        var bar = document.getElementById('page_leftbar');
        var titleStyle = function (on) {
            if (!h1 || !bar || !bar.querySelector('nav')) return;
            ['fs-4', 'fw-bold'].forEach(function (c) { if (on) h1.classList.add(c); else h1.classList.remove(c); });
            h1.style.cssText = on ? 'margin:0;background:none;font-family:inherit;line-height:inherit;letter-spacing:inherit;text-transform:inherit;text-shadow:inherit' : '';
        };
        titleStyle(ours);
        // again after the other plugins' page-change hooks (another one may take the style off a title that is not its own)
        if (ours) setTimeout(function () { if (window.meshmasterPanel === true) titleStyle(true); }, 0);
        var back = document.getElementById('p43BackButton');
        if (back) back.style.display = ours ? 'none' : '';
        if (ours) {
            var sub = document.getElementById('ServerSubMenuSpan');
            if (sub) sub.style.display = 'none';
            // the newer UI marks the selected item also with "active" (Bootstrap): off the other items too
            var others = document.querySelectorAll('#page_leftbar .lbbuttonsel, #page_leftbar .lbbuttonsel2, #page_leftbar .active');
            for (var i = 0; i < others.length; i++) if (others[i] !== item) { others[i].classList.remove('lbbuttonsel'); others[i].classList.remove('lbbuttonsel2'); others[i].classList.remove('active'); }
        }
        if (store) {
            try {
                if ((x == 43) && (src.indexOf('pin=meshmaster') >= 0)) store.setItem('meshmasterMode', ours ? 'menu' : 'list');
                else if (x == 43) store.removeItem('meshmasterMode'); // another plugin's page
            } catch (ex) { }
        }
        if (item) {
            item.classList.remove('lbbuttonsel'); item.classList.remove('lbbuttonsel2'); item.classList.remove('active');
            if (ours) { item.classList.add('lbbuttonsel'); item.classList.add('active'); }
        }
    };

    obj.onDeviceRefreshEnd = function (nodeid) {
        pluginHandler.meshmaster.detailsWatch(nodeid);
        pluginHandler.registerPluginTab({ tabTitle: 'Mesh Master', tabId: 'pluginMeshMaster' });
        if (window.meshmasterState == null) window.meshmasterState = { node: null, results: {} };
        if ((window.meshmasterState.node !== nodeid) || (document.getElementById('mmRoot') == null)) {
            window.meshmasterState.node = nodeid;
            pluginHandler.meshmaster.buildUi();
        }
    };

    obj.buildUi = function () {
        var isAdmin = (typeof userinfo != 'undefined') && (userinfo != null) && (userinfo.siteadmin == 0xFFFFFFFF);
        var h = '<div id="mmRoot" style="padding:8px;font-size:13px">';
        h += '<style>'
            + '#mmRoot table{border-collapse:collapse;width:100%;margin:6px 0 14px}'
            + '#mmRoot th,#mmRoot td{border:1px solid #bbb;padding:4px 6px;text-align:left;vertical-align:top}'
            + '#mmRoot th{background:rgba(127,127,127,.15)}'
            + '#mmRoot pre{background:rgba(127,127,127,.12);padding:6px;max-height:400px;overflow:auto;white-space:pre-wrap;word-break:break-all}'
            + '#mmRoot .mmSec{border:1px solid #bbb;border-radius:4px;padding:8px;margin-bottom:12px}'
            + '#mmRoot .mmErr{color:#c00}#mmRoot .mmMuted{opacity:.7}'
            + '</style>';
        h += '<div class="mmSec"><b>Monitori</b> &nbsp; <input type="button" value="Dohvati monitore" onclick="pluginHandler.meshmaster.runTask(\'monitors\')" />';
        h += ' <span id="mmStatus_monitors" class="mmMuted"></span><div id="mmOut_monitors"></div></div>';
        h += '<div class="mmSec"><b>Pisači u mreži (SNMP)</b> &nbsp; Mreža: <input id="mmRanges" type="text" size="36" placeholder="prazno = lokalna mreža ovog računala" />';
        h += ' Community: <input id="mmCommunity" type="text" size="10" value="public" /> <input type="button" value="Skeniraj" onclick="pluginHandler.meshmaster.scanPrinters()" />';
        h += ' <span id="mmStatus_printers" class="mmMuted"></span><div id="mmOut_printers"></div></div>';
        if (isAdmin) {
            h += '<div class="mmSec"><b>Prilagođena skripta</b> <span class="mmMuted">(samo administratori)</span><br />';
            h += '<select id="mmShell"><option value="powershell">PowerShell (Windows)</option><option value="cmd">cmd (Windows)</option><option value="sh">sh (Linux/macOS)</option><option value="bash">bash (Linux/macOS)</option></select>';
            h += ' Timeout (s): <input id="mmTimeout" type="number" value="60" min="5" max="3600" style="width:60px" />';
            h += ' <input type="button" value="Pokreni" onclick="pluginHandler.meshmaster.runCustom()" /> <span id="mmStatus__custom" class="mmMuted"></span>';
            h += '<div style="margin-top:6px">Spremljena skripta: <select id="mmSaved" onchange="pluginHandler.meshmaster.savedChanged()"><option value="">učitavam...</option></select>'
                + ' <input type="button" value="Pokreni spremljenu" onclick="pluginHandler.meshmaster.runSaved()" />'
                + ' <a style="cursor:pointer;text-decoration:underline" onclick="pluginHandler.meshmaster.loadSaved()">učitaj u polje za izmjenu</a>'
                + '<div id="mmSavedDesc" class="mmMuted" style="white-space:pre-wrap"></div></div>';
            h += '<textarea id="mmScript" spellcheck="false" style="width:100%;height:120px;font-family:monospace;margin-top:6px" placeholder="Get-ComputerInfo | Select-Object CsName, OsName"></textarea>';
            h += '<div id="mmOut__custom"></div></div>';
        }
        h += '</div>';
        document.getElementById('pluginMeshMaster').innerHTML = h;
        // saved scripts for this device's operating system (lib/scripts.js), from the server
        if (isAdmin) meshserver.send({ action: 'plugin', plugin: 'meshmaster', pluginaction: 'scriptList', nodeid: window.meshmasterState.node });
        var res = window.meshmasterState.results[window.meshmasterState.node] || {};
        for (var k in res) { pluginHandler.meshmaster.render(res[k]); }
        // MeshCentral's page column (#column_l) has overflow:hidden, so the tab gets its own scroll area.
        // Its height depends on where the tab is on screen: refit when shown, resized or hovered.
        var fit = function () { setTimeout(function () { pluginHandler.meshmaster.fitHeight(); }, 50); };
        if (!window.meshmasterFitHooked) {
            window.meshmasterFitHooked = true;
            window.addEventListener('resize', fit);
            var tabBtn = document.getElementById('MainDevPlugins');
            if (tabBtn) tabBtn.addEventListener('click', fit);
        }
        document.getElementById('mmRoot').addEventListener('mouseenter', function () { pluginHandler.meshmaster.fitHeight(); });
        fit();
    };

    obj.fitHeight = function () {
        var r = document.getElementById('mmRoot');
        if (r == null || r.offsetParent == null) return; // tab not visible
        var top = r.getBoundingClientRect().top, bottom = window.innerHeight;
        var col = document.getElementById('column_l');
        if (col) { var cb = col.getBoundingClientRect().bottom; if ((cb > top + 150) && (cb < bottom)) bottom = cb; }
        r.style.maxHeight = Math.max(250, Math.floor(bottom - top - 6)) + 'px';
        r.style.overflow = 'auto';
        r.style.boxSizing = 'border-box';
    };

    obj.esc = function (s) {
        if (s == null) return '';
        return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    };

    // ---- Details tab of the device: a "Monitori" section after MeshCentral's own (Operating System, BIOS...)
    // MeshCentral has no hook for that tab: it fills #p17info2 again whenever the data changes, so the section is
    // added each time the content is replaced. The data is the last monitors result the server keeps (lib/monitors.js).
    obj.detailsWatch = function (nodeid) {
        if (window.meshmasterDetails == null) window.meshmasterDetails = { node: null, info: {}, status: {} };
        var det = window.meshmasterDetails;
        if (det.node !== nodeid) {
            det.node = nodeid;
            meshserver.send({ action: 'plugin', plugin: 'meshmaster', pluginaction: 'monitorsGet', nodeid: nodeid });
        }
        var box = document.getElementById('p17info2');
        if ((box == null) || (typeof MutationObserver == 'undefined')) return;
        if (det.box !== box) {
            det.box = box;
            new MutationObserver(function () { pluginHandler.meshmaster.detailsSection(); }).observe(box, { childList: true });
        }
        pluginHandler.meshmaster.detailsSection();
    };

    // Adds (or redraws) the section at the end of the Details tab
    obj.detailsSection = function () {
        var det = window.meshmasterDetails, box = document.getElementById('p17info2');
        if ((det == null) || (box == null)) return;
        var info = det.info[det.node], old = document.getElementById('mmDetMon');
        // nothing yet from the server, no right to see it, or MeshCentral has not filled the tab yet
        if ((info == null) || info.hidden || (box.childNodes.length == 0) || ((typeof currentNode != 'undefined') && currentNode && (currentNode._id != det.node))) { if (old) old.remove(); return; }
        var e = pluginHandler.meshmaster.esc, st = det.status[det.node] || null;
        var item = function (t, v) {
            if ((v == null) || (v === '')) return '';
            if (typeof addDetailItem == 'function') return addDetailItem(e(t), v, {});
            return '<div style="display:flex;justify-content:space-between;gap:12px"><span>' + e(t) + '</span><span style="text-align:right">' + v + '</span></div>';
        };
        var x = '', last = info.last, d = last && last.data;
        if (d) {
            var mons = d.monitors || [];
            for (var i = 0; i < mons.length; i++) {
                var m = mons[i];
                var made = m.year ? (m.year + (m.week ? ' / tj. ' + m.week : '')) : '';
                var size = m.diagonalInch ? (m.diagonalInch + '"' + (m.widthMm ? ' (' + Math.round(m.widthMm / 10) + ' × ' + Math.round(m.heightMm / 10) + ' cm)' : '')) : '';
                x += '<tr><td><div class=style10 style=border-radius:5px;padding:8px>';
                x += '<div style=margin-bottom:3px><b>' + e(m.name || ('Monitor ' + (i + 1))) + '</b>' + (m.active === false ? ' <span style="opacity:.7">(neaktivan)</span>' : '') + '</div>';
                x += item('Proizvođač', e(m.manufacturer || m.manufacturerCode || ''));
                x += item('Kod proizvoda', e(m.productCode));
                x += item('Serijski broj', e(m.serial));
                x += item('Proizveden', e(made));
                x += item('Veličina', e(size));
                x += item('Priključak', e(m.connection));
                x += item('Rezolucija', e(m.resolution));
                if (m.note) x += '<div style="opacity:.7">' + e(m.note) + '</div>';
                x += '</div></td></tr>';
            }
            if (mons.length == 0) x += '<tr><td>Nije pronađen nijedan monitor.' + (d.warning ? ' <span style="opacity:.7">' + e(d.warning) + '</span>' : '') + '</td></tr>';
            var ad = d.adapters || [];
            if (ad.length) {
                x += '<tr><td><div class=style10 style=border-radius:5px;padding:8px><div style=margin-bottom:3px><b>Grafički adapteri</b></div>';
                for (var j = 0; j < ad.length; j++) x += item(ad[j].name || 'Adapter', e((ad[j].resolution || '') + (ad[j].refresh ? ' · ' + ad[j].refresh + ' Hz' : '')));
                x += '</div></td></tr>';
            }
        } else {
            x += '<tr><td style="opacity:.7">Podaci o monitorima još nisu dohvaćeni s ovog računala.</td></tr>';
        }
        // when, and Refresh (only with the right to run commands, and with the agent connected)
        var foot = last ? 'Podaci od ' + e(new Date(last.time).toLocaleString()) : '';
        if (info.canRun) {
            if (st && (st.status == 'running')) foot += (foot ? ' · ' : '') + 'dohvaćam s računala...';
            else if (info.online) foot += (foot ? ' · ' : '') + '<a href="#" onclick="pluginHandler.meshmaster.refreshDetailsMonitors(); return false" style="cursor:pointer">' + (last ? 'Osvježi' : 'Dohvati') + '</a>';
            else foot += (foot ? ' · ' : '') + '<span style="opacity:.7">računalo je offline</span>';
        }
        if (st && (st.status == 'error')) foot += '<div style="color:#dc3545">Greška: ' + e(st.error) + '</div>';
        if (foot) x += '<tr><td style="padding-top:4px;font-size:90%">' + foot + '</td></tr>';
        // as MeshCentral's own sections: 64px picture, title, rows
        var img = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#5aa0e6"/><stop offset="1" stop-color="#1b4b9a"/></linearGradient></defs><rect x="4" y="8" width="56" height="36" rx="3" fill="#3a3f47"/><rect x="7" y="11" width="50" height="30" rx="1" fill="url(#g)"/><path d="M26 44h12l2 8H24z" fill="#8a9099"/><rect x="18" y="52" width="28" height="4" rx="2" fill="#6b717a"/></svg>');
        var h = '<table style=width:100%><tr><td style=width:64px;vertical-align:top><img src="' + img + '" border=0 width=64 alt="" /></td>'
            + '<td><div class=DevSt style=margin-bottom:3px;margin-left:16px><b>Monitori</b> <span style="font-weight:normal;opacity:.6;font-size:85%">Mesh Master</span></div>'
            + '<div style=margin-bottom:10px;margin-left:16px><table style=width:100%>' + x + '</table></div></td></tr></table>';
        if (old) { if (old.getAttribute('data-html') !== h) { old.innerHTML = h; old.setAttribute('data-html', h); } if (old !== box.lastChild) box.appendChild(old); return; }
        var div = document.createElement('div');
        div.id = 'mmDetMon';
        div.innerHTML = h;
        div.setAttribute('data-html', h);
        box.appendChild(div);
    };

    // Called by the web UI for { method: 'monitorsInfo' }: the server's last result for the Details tab
    obj.monitorsInfo = function (server, msg) {
        if (window.meshmasterDetails == null) window.meshmasterDetails = { node: null, info: {}, status: {} };
        window.meshmasterDetails.info[msg.nodeid] = msg;
        if (msg.nodeid == window.meshmasterDetails.node) pluginHandler.meshmaster.detailsSection();
    };

    obj.refreshDetailsMonitors = function () {
        var det = window.meshmasterDetails;
        if ((det == null) || (det.node == null)) return;
        det.status[det.node] = { status: 'running' };
        pluginHandler.meshmaster.detailsSection();
        meshserver.send({ action: 'plugin', plugin: 'meshmaster', pluginaction: 'runTask', taskId: 'monitors', nodeid: det.node, options: {} });
    };

    obj.runTask = function (taskId, options) {
        var st = document.getElementById('mmStatus_' + taskId);
        if (st) st.innerHTML = 'Šaljem zahtjev...';
        meshserver.send({ action: 'plugin', plugin: 'meshmaster', pluginaction: 'runTask', taskId: taskId, nodeid: window.meshmasterState.node, options: options || {} });
    };

    obj.scanPrinters = function () {
        pluginHandler.meshmaster.runTask('printers', { ranges: document.getElementById('mmRanges').value, community: document.getElementById('mmCommunity').value });
    };

    obj.runCustom = function () {
        var script = document.getElementById('mmScript').value;
        if (script.trim() == '') return;
        document.getElementById('mmStatus__custom').innerHTML = 'Šaljem zahtjev...';
        meshserver.send({ action: 'plugin', plugin: 'meshmaster', pluginaction: 'runCustom', nodeid: window.meshmasterState.node, shell: document.getElementById('mmShell').value, script: script, timeout: parseInt(document.getElementById('mmTimeout').value) });
    };

    // Called by the web UI for { method: 'scriptList' }: the list of saved scripts, or the text of one ("učitaj u polje")
    obj.scriptList = function (server, msg) {
        var mm = pluginHandler.meshmaster, e = mm.esc, st = window.meshmasterState;
        if (st == null) return;
        if (msg.request == 'scriptGet') {
            var t = document.getElementById('mmScript');
            if (msg.error || !msg.script) { document.getElementById('mmSavedDesc').innerHTML = '<span class="mmErr">' + e(msg.error || 'Greška') + '</span>'; return; }
            if (t == null) return;
            if (msg.script.text.length > 65535) { document.getElementById('mmSavedDesc').innerHTML = '<span class="mmErr">Skripta je prevelika za izmjenu u polju (više od 64 KB) – pokrenite je gumbom „Pokreni spremljenu“.</span>'; return; }
            t.value = msg.script.text;
            document.getElementById('mmShell').value = msg.script.shell;
            document.getElementById('mmSavedDesc').innerHTML = 'Učitano u polje: ' + e(msg.script.name) + ' – izmjene se ne spremaju na server; pokreće se gumbom „Pokreni“ gore.';
            return;
        }
        if (msg.nodeid != st.node) return;
        var sel = document.getElementById('mmSaved');
        if (sel == null) return;
        st.scripts = msg.scripts || [];
        if (msg.error) { sel.innerHTML = '<option value="">' + e(msg.error) + '</option>'; return; }
        var h = '<option value="">' + (st.scripts.length ? '– odaberite –' : (msg.os ? 'nema spremljenih skripti za ' + (msg.os == 'win' ? 'Windows' : 'Linux / macOS') : 'nema spremljenih skripti')) + '</option>';
        for (var i = 0; i < st.scripts.length; i++) h += '<option value="' + e(st.scripts[i].id) + '">' + e(st.scripts[i].name) + ' (' + e(st.scripts[i].shellLabel) + ')</option>';
        sel.innerHTML = h;
        mm.savedChanged();
    };

    obj.savedChanged = function () {
        var st = window.meshmasterState, sel = document.getElementById('mmSaved'), d = document.getElementById('mmSavedDesc');
        if (sel == null || d == null) return;
        var s = null;
        for (var i = 0; i < (st.scripts || []).length; i++) if (st.scripts[i].id == sel.value) s = st.scripts[i];
        d.innerHTML = s ? pluginHandler.meshmaster.esc((s.desc ? s.desc + '\n' : '') + s.shellLabel + ' · ' + (s.size < 1024 ? s.size + ' B' : Math.round(s.size / 1024) + ' KB') + ' · spremljeno ' + new Date(s.updated).toLocaleString()) : '';
    };

    obj.runSaved = function () {
        var sel = document.getElementById('mmSaved');
        if (sel == null || !sel.value) { document.getElementById('mmSavedDesc').innerHTML = '<span class="mmErr">Odaberite spremljenu skriptu.</span>'; return; }
        document.getElementById('mmStatus__custom').innerHTML = 'Šaljem zahtjev...';
        meshserver.send({ action: 'plugin', plugin: 'meshmaster', pluginaction: 'runSaved', nodeid: window.meshmasterState.node, scriptId: sel.value, timeout: parseInt(document.getElementById('mmTimeout').value) });
    };

    obj.loadSaved = function () {
        var sel = document.getElementById('mmSaved');
        if (sel == null || !sel.value) { document.getElementById('mmSavedDesc').innerHTML = '<span class="mmErr">Odaberite spremljenu skriptu.</span>'; return; }
        meshserver.send({ action: 'plugin', plugin: 'meshmaster', pluginaction: 'scriptGet', nodeid: window.meshmasterState.node, scriptId: sel.value });
    };

    // Called by the web UI for { action: 'plugin', plugin: 'meshmaster', method: 'taskResult' }
    obj.taskResult = function (server, msg) {
        if (window.meshmasterState == null) window.meshmasterState = { node: null, results: {} };
        var all = window.meshmasterState.results;
        if (all[msg.nodeid] == null) all[msg.nodeid] = {};
        msg.time = new Date();
        all[msg.nodeid][msg.taskId] = msg;
        if (msg.nodeid == window.meshmasterState.node) pluginHandler.meshmaster.render(msg);
        // the Details tab's section too, however the monitors were fetched
        if (msg.taskId == 'monitors') {
            if (window.meshmasterDetails == null) window.meshmasterDetails = { node: null, info: {}, status: {} };
            var det = window.meshmasterDetails;
            det.status[msg.nodeid] = (msg.status == 'done') ? null : { status: msg.status, error: msg.error };
            if ((msg.status == 'done') && msg.data && det.info[msg.nodeid]) det.info[msg.nodeid].last = { time: Date.now(), platform: msg.platform, data: msg.data };
            if (msg.nodeid == det.node) pluginHandler.meshmaster.detailsSection();
        }
    };

    obj.render = function (msg) {
        var mm = pluginHandler.meshmaster, e = mm.esc;
        var st = document.getElementById('mmStatus_' + msg.taskId), out = document.getElementById('mmOut_' + msg.taskId);
        if (st == null || out == null) return;
        if (msg.status == 'running') { st.innerHTML = (msg.taskId == 'printers') ? 'Skeniram mrežu (može potrajati do minute)...' : 'Izvršavam na uređaju...'; return; }
        var info = msg.time ? msg.time.toLocaleString() : '';
        if (msg.platform) info += ' · ' + e(msg.platform);
        if (msg.durationMs != null) info += ' · ' + (msg.durationMs / 1000).toFixed(1) + ' s';
        if (msg.exitCode != null) info += ' · izlazni kod ' + e(msg.exitCode);
        st.innerHTML = info;
        var h = '';
        if (msg.status == 'error') h += '<div class="mmErr"><b>Greška:</b> ' + e(msg.error) + '</div>';
        if (msg.data && msg.taskId == 'monitors') h += mm.renderMonitors(msg.data);
        if (msg.data && msg.taskId == 'printers') h += mm.renderPrinters(msg.data);
        if (msg.stdout) h += '<div><b>Izlaz:</b></div><pre>' + e(msg.stdout) + '</pre>';
        if (msg.stderr) h += '<details><summary>stderr</summary><pre>' + e(msg.stderr) + '</pre></details>';
        out.innerHTML = h;
        mm.fitHeight();
    };

    obj.renderMonitors = function (d) {
        var e = pluginHandler.meshmaster.esc, h = '';
        if (d.warning) h += '<div class="mmMuted">' + e(d.warning) + '</div>';
        var mons = d.monitors || [];
        if (mons.length == 0) {
            h += '<p>Nije pronađen nijedan monitor.</p>';
        } else {
            h += '<table><tr><th>#</th><th>Naziv</th><th>Proizvođač</th><th>Kod proizvoda</th><th>Serijski broj</th><th>Proizveden</th><th>Veličina</th><th>Priključak</th><th>Rezolucija</th><th>Status</th></tr>';
            for (var i = 0; i < mons.length; i++) {
                var m = mons[i];
                var mfg = e(m.manufacturer || m.manufacturerCode || '') + ((m.manufacturer && m.manufacturerCode && m.manufacturerCode != m.manufacturer) ? ' <span class="mmMuted">(' + e(m.manufacturerCode) + ')</span>' : '');
                var made = m.year ? (m.year + (m.week ? ' / tj. ' + m.week : '')) : '';
                var size = m.diagonalInch ? (m.diagonalInch + '"' + (m.widthMm ? ' <span class="mmMuted">(' + Math.round(m.widthMm / 10) + '×' + Math.round(m.heightMm / 10) + ' cm)</span>' : '')) : '';
                h += '<tr><td>' + (i + 1) + '</td><td>' + e(m.name || '—') + (m.note ? '<br /><span class="mmMuted">' + e(m.note) + '</span>' : '') + '</td>'
                    + '<td>' + mfg + '</td>'
                    + '<td>' + e(m.productCode) + '</td><td>' + e(m.serial) + '</td><td>' + e(made) + '</td><td>' + size + '</td>'
                    + '<td>' + e(m.connection) + (m.connector ? '<br /><span class="mmMuted" style="font-size:11px">' + e(m.connector) + '</span>' : '') + '</td>'
                    + '<td>' + e(m.resolution) + '</td><td>' + (m.active ? 'Aktivan' : 'Neaktivan') + '</td></tr>';
            }
            h += '</table>';
        }
        var ad = d.adapters || [];
        if (ad.length > 0) {
            h += '<b>Grafički adapteri</b><table><tr><th>Naziv</th><th>Trenutna rezolucija</th><th>Osvježavanje</th><th>Driver</th></tr>';
            for (var j = 0; j < ad.length; j++) {
                h += '<tr><td>' + e(ad[j].name) + '</td><td>' + e(ad[j].resolution) + '</td><td>' + (ad[j].refresh ? e(ad[j].refresh) + ' Hz' : '') + '</td><td>' + e(ad[j].driver) + '</td></tr>';
            }
            h += '</table>';
        }
        h += '<input type="button" value="Kopiraj JSON" onclick="pluginHandler.meshmaster.copyJson(\'monitors\')" />';
        return h;
    };

    obj.renderPrinters = function (d) {
        var e = pluginHandler.meshmaster.esc, h = '';
        h += '<div class="mmMuted">Skenirano ' + (d.scanned || 0) + ' adresa (' + e((d.ranges || []).join(', ')) + ')' + (d.notes && d.notes.length ? ' · ' + e(d.notes.join('; ')) : '') + '</div>';
        var ps = d.printers || [];
        if (d.stats) h += '<div class="mmMuted">' + (d.stats.transport ? 'UDP: ' + e(d.stats.transport) + (d.stats.transport == 'powershell' ? (d.stats.relay ? ' (primio ' + d.stats.relay.lines + ', poslao ' + d.stats.relay.sent + ', greške ' + d.stats.relay.errors + ', odgovora ' + d.stats.relay.received + ')' : ' (bez izvještaja)') : '') + ' · ' : '') + 'SNMP upita: ' + d.stats.sent + ', odgovora: ' + d.stats.received + (d.stats.decodeErrors ? ', neispravnih: ' + d.stats.decodeErrors : '') + (d.stats.sendErrors ? ', greške slanja: ' + d.stats.sendErrors : '') + ((d.stats.socketErrors && d.stats.socketErrors.length) ? ' · ' + e(d.stats.socketErrors.join('; ')) : '') + '</div>';
        if (ps.length == 0) {
            h += '<p>Nije pronađen nijedan pisač.</p>';
            var st = d.stats;
            if (st) {
                if (st.received == 0) {
                    h += '<p>Nijedna adresa nije odgovorila na SNMP (poslano ' + st.sent + ' upita, primljeno 0 odgovora). Najčešći uzroci:</p><ul>'
                        + '<li>SNMP v1/v2c nije uključen na pisaču (na novijim pisačima je ponekad uključen samo SNMPv3) &ndash; provjerite u web sučelju pisača.</li>'
                        + '<li>Community nije <i>public</i> &ndash; pisač tada šuti; upišite pravi community.</li>'
                        + '<li>Firewall na ovom računalu ili na mreži blokira UDP 161 (odgovori dolaze na nasumični UDP port).</li>'
                        + '<li>Pisač je u drugom VLAN-u ili je dopušten pristup SNMP-u samo s određenih adresa.</li></ul>';
                } else {
                    h += '<div class="mmMuted">SNMP je odgovorilo ' + st.responderCount + ' uređaja: ' + e((st.responders || []).join(', ')) + '</div>';
                }
            }
        } else {
            h += '<table><tr><th>IP</th><th>Proizvođač</th><th>Model</th><th>Serijski broj</th><th>Ukupno ispisa</th><th>Toneri / potrošni</th><th>Naziv</th><th>Lokacija</th><th>MAC</th></tr>';
            for (var i = 0; i < ps.length; i++) {
                var p = ps[i], sup = '';
                for (var j = 0; j < (p.supplies || []).length; j++) {
                    var s = p.supplies[j], pct = s.percent;
                    sup += (j ? '<br />' : '') + e(s.name) + ': ' + (pct != null ? '<b style="color:' + (pct <= 10 ? '#c00' : (pct <= 25 ? '#c80' : 'inherit')) + '">' + pct + '%</b>' : (s.level == -3 ? 'ima' : '<span class="mmMuted">nepoznato</span>'));
                }
                h += '<tr><td><a href="http://' + e(p.ip) + '/" target="_blank" rel="noopener">' + e(p.ip) + '</a></td><td>' + e(p.manufacturer) + '</td><td>' + e(p.model) + '</td><td>' + e(p.serial) + '</td>'
                    + '<td style="text-align:right">' + (p.pageCount != null ? e(p.pageCount) : '') + (p.markers ? '<br /><span class="mmMuted" style="font-size:11px">' + e(p.markers.join(' / ')) + '</span>' : '') + '</td>'
                    + '<td style="font-size:12px">' + sup + '</td><td>' + e(p.sysName) + '</td><td>' + e(p.location) + '</td><td style="font-size:12px">' + e(p.mac) + '</td></tr>';
            }
            h += '</table>';
        }
        if (d.others && d.others.length) {
            h += '<details><summary>Drugi SNMP uređaji (' + d.others.length + ')</summary><table><tr><th>IP</th><th>Naziv</th><th>Opis</th></tr>';
            for (var k = 0; k < d.others.length; k++) h += '<tr><td>' + e(d.others[k].ip) + '</td><td>' + e(d.others[k].sysName) + '</td><td>' + e(d.others[k].sysDescr) + '</td></tr>';
            h += '</table></details>';
        }
        if (ps.length) h += '<input type="button" value="Preuzmi CSV" onclick="pluginHandler.meshmaster.downloadCsv(\'printers\')" /> ';
        h += '<input type="button" value="Kopiraj JSON" onclick="pluginHandler.meshmaster.copyJson(\'printers\')" />';
        return h;
    };

    // CSV of the printers found by this device (built in the browser, Excel format: ';' + BOM)
    obj.downloadCsv = function (taskId) {
        var r = (window.meshmasterState.results[window.meshmasterState.node] || {})[taskId];
        if (r == null || r.data == null) return;
        var cell = function (v) { if (v == null) return ''; var s = String(v); if (/^[=+\-@]/.test(s)) s = "'" + s; return /[;"\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
        var lines = [['IP adresa', 'Proizvođač', 'Model', 'Serijski broj', 'Ukupno ispisa', 'Brojači po markerima', 'Toneri / potrošni materijal', 'Naziv (sysName)', 'Lokacija', 'MAC', 'SNMP'].join(';')];
        var ps = r.data.printers || [];
        for (var i = 0; i < ps.length; i++) {
            var p = ps[i];
            lines.push([p.ip, p.manufacturer, p.model, p.serial, p.pageCount, (p.markers || []).join(' / '), p.suppliesText, p.sysName, p.location, p.mac, p.snmpVersion].map(cell).join(';'));
        }
        var blob = new Blob(['\ufeff' + lines.join('\r\n') + '\r\n'], { type: 'text/csv;charset=utf-8' });
        var a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = 'pisaci-' + new Date().toISOString().substring(0, 10) + '.csv';
        document.body.appendChild(a); a.click(); document.body.removeChild(a);
    };

    obj.copyJson = function (taskId) {
        var r = (window.meshmasterState.results[window.meshmasterState.node] || {})[taskId];
        if (r == null || r.data == null) return;
        var txt = JSON.stringify(r.data, null, 2);
        if (navigator.clipboard) { navigator.clipboard.writeText(txt); } else { prompt('JSON', txt); }
    };

    return obj;
};
