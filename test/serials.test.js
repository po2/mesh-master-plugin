"use strict";
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path'), vm = require('vm');

const DETAILS = 0x00100000;
const NODES = [
    { _id: 'node//dell', name: 'PC-Racunovodstvo', meshid: 'mesh//ured', osdesc: 'Windows 11 Pro' },
    { _id: 'node//oem', name: 'pc-skladiste', meshid: 'mesh//ured', osdesc: 'Windows 10 Pro' },
    { _id: 'node//lin', name: 'server1', meshid: 'mesh//srv', osdesc: 'Ubuntu 24.04' },
    { _id: 'node//new', name: 'Novi', meshid: 'mesh//ured', osdesc: 'Windows 11' },
    { _id: 'node//gone', name: 'Obrisana grupa', meshid: 'mesh//deleted' }
];
const SYSINFO = [
    { _id: 'sinode//dell', time: 1764800000000, hardware: { identifiers: { bios_serial: '7XK2LM3', board_serial: '/7XK2LM3/CNFCW0012A00XX/', chassis_serial: '7XK2LM3', chassis_manufacturer: 'Dell Inc.', product_name: 'OptiPlex 7090', product_uuid: '4C4C4544-0058-4B10-8032-B7C04F4C4D33' } } },
    { _id: 'sinode//oem', time: 1764700000000, hardware: { identifiers: { bios_serial: 'To be filled by O.E.M.', board_serial: 'MB-1234 5678', chassis_serial: 'Default string', board_vendor: 'ASUSTeK COMPUTER INC.', board_name: 'PRIME B460M-A', product_name: 'System Product Name' } } },
    { _id: 'sinode//lin', time: 1764600000000, hardware: { linux: { product_serial: 'CZJ1234ABC', sys_vendor: 'HP', product_name: 'ProLiant DL380 Gen10' }, identifiers: {} } }
];

function env(rightsFor) {
    const datapath = fs.mkdtempSync(path.join(os.tmpdir(), 'mmserials-'));
    const webserver = {
        wsagents: { 'node//dell': {} },
        meshes: { 'mesh//ured': { name: 'Ured' }, 'mesh//srv': { name: 'Serveri' }, 'mesh//deleted': { name: 'X', deleted: true } },
        users: {},
        GetNodeRights: (user, meshid, nodeid) => rightsFor(user, meshid, nodeid)
    };
    const meshServer = { datapath, debug() { }, webserver, db: { GetAllTypeNoTypeField: (t, d, f) => f(null, t === 'node' ? NODES.map((n) => Object.assign({}, n)) : t === 'sysinfo' ? SYSINFO : []) } };
    const plugin = require('../meshmaster.js').meshmaster({ parent: meshServer });
    return plugin;
}
function fakeRes() {
    const r = { status: 200, headers: {}, body: null };
    r.set = (k, v) => { r.headers[k] = v; return r; };
    r.status = (c) => { r.code = c; return r; };
    r.sendStatus = (c) => { r.code = c; r.body = String(c); };
    r.send = (b) => { r.body = b; };
    return r;
}
const get = (plugin, query, user) => { const res = fakeRes(); plugin.handleAdminReq({ query: Object.assign({ pin: 'meshmaster' }, query) }, res, user); return res; };

test('rows: serials, placeholders, fallbacks', () => {
    const plugin = env(() => 0xFFFFFFFF);
    const res = get(plugin, { api: 'serials' }, { _id: 'user//admin', domain: '', siteadmin: 0xFFFFFFFF });
    const rows = JSON.parse(res.body).rows;
    assert.strictEqual(JSON.parse(res.body).isAdmin, true, 'admins get the tabs');
    assert.deepStrictEqual(rows.map((r) => r.name), ['Novi', 'PC-Racunovodstvo', 'pc-skladiste', 'server1'], 'deleted group left out, sorted by name');
    const dell = rows[1];
    assert.strictEqual(dell.serial, '7XK2LM3');
    assert.strictEqual(dell.manufacturer, 'Dell Inc.');
    assert.strictEqual(dell.model, 'OptiPlex 7090');
    assert.strictEqual(dell.online, true);
    assert.strictEqual(dell.group, 'Ured');
    const oem = rows[2];
    assert.strictEqual(oem.serial, '', 'O.E.M. placeholder is not a serial');
    assert.strictEqual(oem.chassisSerial, '');
    assert.strictEqual(oem.boardSerial, 'MB-1234 5678');
    assert.strictEqual(oem.manufacturer, 'ASUSTeK COMPUTER INC.');
    assert.strictEqual(oem.model, 'PRIME B460M-A', '"System Product Name" placeholder -> board name');
    assert.strictEqual(rows[3].serial, 'CZJ1234ABC');
    assert.strictEqual(rows[3].manufacturer, 'HP');
    assert.strictEqual(rows[0].noInfo, true);
    assert.strictEqual(rows[0].online, false);
});

test('rights: every user sees only devices with the Device Details right', () => {
    const plugin = env((user, meshid) => {
        if (user._id === 'user//ana') return meshid === 'mesh//ured' ? (DETAILS | 8) : 0;        // details on "Ured" only
        if (user._id === 'user//ivo') return meshid === 'mesh//ured' ? 8 : 0;                    // remote control without details
        return 0;
    });
    const ana = JSON.parse(get(plugin, { api: 'serials' }, { _id: 'user//ana', domain: '', siteadmin: 0 }).body).rows;
    assert.deepStrictEqual(ana.map((r) => r.id).sort(), ['node//dell', 'node//new', 'node//oem']);
    const ivo = JSON.parse(get(plugin, { api: 'serials' }, { _id: 'user//ivo', domain: '', siteadmin: 0 }).body).rows;
    assert.deepStrictEqual(ivo, []);
    assert.strictEqual(JSON.parse(get(plugin, { api: 'serials' }, { _id: 'user//ana', domain: '', siteadmin: 0 }).body).isAdmin, false);
});

test('database: read once for many requests, rights still checked for each one', (t) => {
    let now = 1000000;
    t.mock.method(Date, 'now', () => now);
    let allowed = true, reads = 0;
    const plugin = env((user) => (allowed && user._id === 'user//ana') ? DETAILS : 0);
    const db = plugin.meshServer.db, orig = db.GetAllTypeNoTypeField, pending = [];
    db.GetAllTypeNoTypeField = (type, d, f) => { reads++; pending.push(() => orig(type, d, f)); };
    const flush = () => { while (pending.length) pending.shift()(); };
    const ana = { _id: 'user//ana', domain: '' }, ivo = { _id: 'user//ivo', domain: '' };
    const rows = (res) => JSON.parse(res.body).rows.length;

    const a = get(plugin, { api: 'serials' }, ana), b = get(plugin, { api: 'serials' }, ivo);   // at the same time
    flush();
    assert.strictEqual(reads, 2, 'one read of the devices and one of sysinfo');
    assert.deepStrictEqual([rows(a), rows(b)], [4, 0], "another user's rows are never shared");

    allowed = false;
    assert.strictEqual(rows(get(plugin, { api: 'serials' }, ana)), 0, 'rights taken away: applies to kept data too');
    assert.strictEqual(reads, 2);

    get(plugin, { api: 'serials' }, { _id: 'user/other/x', domain: 'other' }); flush();
    assert.strictEqual(reads, 4, 'another domain has its own data');

    now += 10000;
    get(plugin, { api: 'serials' }, ana); flush();
    assert.strictEqual(reads, 6, 'read again after 10 seconds');
});

test('database error: general message for the user, details only on the server, not kept', (t) => {
    const log = t.mock.method(console, 'error', () => { });
    const plugin = env(() => DETAILS);
    const db = plugin.meshServer.db, orig = db.GetAllTypeNoTypeField;
    const user = { _id: 'user//ana', domain: '' };
    for (const failing of ['node', 'sysinfo']) {
        db.GetAllTypeNoTypeField = (type, d, f) => (type === failing) ? f(new Error('connect db-host:27017')) : orig(type, d, f);
        const res = get(plugin, { api: 'serials' }, user);
        assert.strictEqual(res.code, 500);
        assert.ok(JSON.parse(res.body).error && !res.body.includes('db-host'));
    }
    assert.strictEqual(log.mock.callCount(), 2);
    assert.ok(String(log.mock.calls[0].arguments[1]).includes('db-host'));
    db.GetAllTypeNoTypeField = orig;
    assert.strictEqual(JSON.parse(get(plugin, { api: 'serials' }, user).body).rows.length, 4);
});

test('routing: serial page open to all users, bulk page still admin only', () => {
    const plugin = env(() => 0);
    const user = { _id: 'user//ana', domain: '', siteadmin: 0 };
    const page = get(plugin, { page: 'serials' }, user);
    assert.ok(/Serijski brojevi računala/.test(page.body));
    assert.ok(!page.body.includes('<body class="admin">'), 'no tabs for other users');
    assert.ok(get(plugin, { page: 'serials' }, { _id: 'user//admin', domain: '', siteadmin: 0xFFFFFFFF }).body.includes('<body class="admin">'), 'tabs in the page for admins');
    assert.strictEqual(get(plugin, {}, user).code, 401);
    assert.strictEqual(get(plugin, { api: 'jobs' }, user).code, 401);
});

// Minimal DOM for the left menu code
function fakeDom(modern) {
    const els = {};
    const mk = (tag) => {
        const cls = new Set();
        const e = { tagName: tag, children: [], style: {}, innerHTML: '', classList: { add: (c) => cls.add(c), remove: (c) => cls.delete(c), contains: (c) => cls.has(c) } };
        Object.defineProperty(e, 'className', { get: () => [...cls].join(' '), set: (v) => { cls.clear(); v.split(' ').filter(Boolean).forEach((c) => cls.add(c)); } });
        Object.defineProperty(e, 'id', { get: () => e._id, set: (v) => { e._id = v; els[v] = e; } });
        e.appendChild = (c) => { e.children.push(c); };
        e.setAttribute = (k, v) => { e['attr_' + k] = v; };
        e.getAttribute = (k) => (k === 'src') ? (e.src || null) : (e['attr_' + k] || null);
        return e;
    };
    const nav = mk('nav'), bar = mk('div'), server = mk('a'), h1 = mk('h1'), back = mk('div'), sub = mk('span'), frame = mk('iframe'), title = mk('span');
    bar.querySelector = (q) => (q === 'nav' && modern) ? nav : null;
    server.className = 'nav-link active lbbuttonsel';
    h1.firstChild = { nodeType: 3, nodeValue: 'My Server Plugins - ' };
    Object.assign(els, { page_leftbar: bar, LeftMenuMyServer: server, p43BackButton: back, ServerSubMenuSpan: sub, p43iframe: frame, p43title: title });
    const document = {
        getElementById: (id) => els[id] || null,
        createElement: mk,
        querySelector: (q) => (q === '#p43 h1') ? h1 : null,
        querySelectorAll: () => [server].filter((x) => x.classList.contains('lbbuttonsel') || x.classList.contains('lbbuttonsel2') || x.classList.contains('active'))
    };
    return { document, els, nav, bar, server, h1, back, sub, frame, title };
}

test('browser: left menu item + Mesh Master panel', () => {
    const plugin = require('../meshmaster.js').meshmaster({ parent: { debug() { } } });
    for (const f of ['onWebUIStartupEnd', 'openMain', 'goPageEnd']) assert.ok(plugin.exports.includes(f), f);
    assert.ok(!plugin.exports.includes('openSerials'), 'toolbar button removed');
    const load = (dom, extra) => {
        const ctx = vm.createContext(Object.assign({ document: dom.document, window: {}, setInterval: () => 1, clearInterval: () => { }, setTimeout: () => { } }, extra || {}));
        ctx.window = ctx;
        let src = 'var pluginHandler = { meshmaster: {} };\n';
        for (const f of plugin.exports) src += 'pluginHandler.meshmaster.' + f + ' = ' + plugin[f].toString() + ';\n';
        vm.runInContext(src, ctx);
        return ctx;
    };

    // newer UI: Font Awesome link in the <nav>, added once
    const d = fakeDom(true), pages = [];
    const ctx = load(d, { userinfo: { siteadmin: 0xFFFFFFFF }, go: (x) => { pages.push(x); vm.runInContext('pluginHandler.meshmaster.goPageEnd(' + x + ')', ctx); } });
    vm.runInContext('pluginHandler.meshmaster.onWebUIStartupEnd(); pluginHandler.meshmaster.onWebUIStartupEnd();', ctx);
    assert.strictEqual(d.nav.children.length, 2, 'separator line + item');
    assert.strictEqual(d.nav.children[0].id, 'LeftMenuMeshMasterSep');
    const item = d.nav.children[1];
    assert.ok(item.innerHTML.includes('fa-clipboard-list'));
    assert.strictEqual(item.id, 'LeftMenuMeshMaster');
    assert.ok(/fa-solid fa-[a-z-]+/.test(item.innerHTML));

    // click: admin -> tabs page, panel without "My Server Plugins" / back button / server sub-menu
    item.onclick();
    assert.deepStrictEqual(pages, [43]);
    assert.strictEqual(d.frame.src, '/pluginadmin.ashx?pin=meshmaster');
    assert.strictEqual(d.title.innerHTML, 'Mesh Master');
    assert.strictEqual(d.h1.firstChild.nodeValue, '');
    assert.strictEqual(d.back.style.display, 'none');
    assert.strictEqual(d.sub.style.display, 'none');
    assert.ok(d.h1.classList.contains('fs-4') && d.h1.classList.contains('fw-bold') && d.h1.style.cssText.includes('margin:0'), 'title as in My Devices');
    assert.ok(item.classList.contains('lbbuttonsel') && !d.server.classList.contains('lbbuttonsel'), 'own item highlighted, not My Server');
    assert.ok(item.classList.contains('active') && !d.server.classList.contains('active'), 'no other item marked "active" (newer UI)');

    // elsewhere, then the plugin list's link (goPlugin -> page 43): MeshCentral's own panel again
    vm.runInContext('pluginHandler.meshmaster.goPageEnd(42); pluginHandler.meshmaster.goPageEnd(43);', ctx);
    assert.strictEqual(d.h1.firstChild.nodeValue, 'My Server Plugins - ');
    assert.ok(!d.h1.classList.contains('fs-4') && (d.h1.style.cssText === ''), "MeshCentral's own title style again");
    assert.strictEqual(d.back.style.display, '');
    assert.ok(!item.classList.contains('lbbuttonsel'));

    // page reload with ?viewmode=43: MeshCentral shows panel 43 with an empty iframe -> reopened
    const store = {};
    const session = { getItem: (k) => (k in store) ? store[k] : null, setItem: (k, v) => { store[k] = String(v); }, removeItem: (k) => { delete store[k]; } };
    const d4 = fakeDom(true), pages4 = [], timers = [];
    const ctx4 = load(d4, { sessionStorage: session, setTimeout: (f) => timers.push(f), userinfo: { siteadmin: 0xFFFFFFFF }, go: (x) => { pages4.push(x); vm.runInContext('pluginHandler.meshmaster.goPageEnd(' + x + ')', ctx4); } });
    vm.runInContext('pluginHandler.meshmaster.onWebUIStartupEnd(); pluginHandler.meshmaster.openMain();', ctx4);
    assert.strictEqual(store.meshmasterMode, 'menu');
    timers.length = 0;                                      // the title style set again after the other plugins
    store.meshmasterTab = 'serials';                        // set by the serials page
    d4.frame.src = '';                                      // reload: new page, empty iframe
    vm.runInContext('window.meshmasterPanel = false; pluginHandler.meshmaster.goPageEnd(43);', ctx4);
    assert.strictEqual(timers.length, 1);
    timers.shift()();
    assert.strictEqual(d4.frame.src, '/pluginadmin.ashx?pin=meshmaster&page=serials', 'same tab again');
    assert.strictEqual(d4.h1.firstChild.nodeValue, '');
    // another plugin's page in panel 43 forgets Mesh Master
    d4.frame.src = '/pluginadmin.ashx?pin=scripttask';
    vm.runInContext('pluginHandler.meshmaster.goPageEnd(42); pluginHandler.meshmaster.goPageEnd(43);', ctx4);
    assert.strictEqual(store.meshmasterMode, undefined);

    // reload without the page-change hook reaching the plugin: the watch started at startup reopens it
    const store5 = { meshmasterMode: 'menu' }, ticks = [];
    const session5 = { getItem: (k) => (k in store5) ? store5[k] : null, setItem: (k, v) => { store5[k] = String(v); }, removeItem: (k) => { delete store5[k]; } };
    const d5 = fakeDom(true);
    let stopped = false;
    const ctx5 = load(d5, { sessionStorage: session5, userinfo: null, xxcurrentView: -1, setInterval: (f) => { ticks.push(f); return 7; }, clearInterval: (id) => { stopped = (id === 7); }, go: (x) => { vm.runInContext('xxcurrentView = ' + x, ctx5); } });
    vm.runInContext('pluginHandler.meshmaster.onWebUIStartupEnd();', ctx5);
    assert.strictEqual(ticks.length, 1);
    ticks[0]();                                              // still loading: nothing yet
    assert.ok(!d5.frame.src && !stopped);
    vm.runInContext('xxcurrentView = 43;', ctx5);            // MeshCentral shows the empty panel 43
    vm.runInContext('userinfo = { siteadmin: 0xFFFFFFFF };', ctx5);
    ticks[0]();
    assert.strictEqual(d5.frame.src, '/pluginadmin.ashx?pin=meshmaster');
    assert.ok(stopped, 'watch stops once reopened');
    // userinfo not loaded yet does not break opening (serial number page)
    const d6 = fakeDom(true);
    const ctx6 = load(d6, { userinfo: null, go: () => { } });
    vm.runInContext('pluginHandler.meshmaster.openMain();', ctx6);
    assert.strictEqual(d6.frame.src, '/pluginadmin.ashx?pin=meshmaster&page=serials');

    // other users: serial number search
    const d2 = fakeDom(true);
    const ctx2 = load(d2, { userinfo: { siteadmin: 0 }, go: () => { } });
    vm.runInContext('pluginHandler.meshmaster.onWebUIStartupEnd(); pluginHandler.meshmaster.openMain();', ctx2);
    assert.strictEqual(d2.frame.src, '/pluginadmin.ashx?pin=meshmaster&page=serials');

    // classic UI: SVG tile appended to the bar
    const d3 = fakeDom(false);
    vm.runInContext('pluginHandler.meshmaster.onWebUIStartupEnd();', load(d3, { userinfo: {}, go: () => { } }));
    assert.strictEqual(d3.bar.children.length, 2);
    assert.strictEqual(d3.bar.children[1].className, 'lbbutton');
    assert.ok(d3.bar.children[1].innerHTML.includes('<svg viewBox="0 0 384 512"'));
});

test('browser: serial number search page logic', () => {
    // search + highlight in views/serials.html: matching ignores spaces/dashes
    const html = fs.readFileSync(path.join(__dirname, '..', 'views', 'serials.html'), 'utf8');
    const script = /<body>[\s\S]*<script>([\s\S]*)<\/script>/.exec(html)[1].replace(/\nload\(\);\s*$/, '\n');
    const c2 = vm.createContext({ document: { body: { className: '', classList: { contains: () => false, add() { } } }, addEventListener() { } }, window: { addEventListener() { } } });
    vm.runInContext(script, c2);
    const r = { name: 'PC-1', serial: 'MB-1234 5678', model: 'X' };
    assert.ok(vm.runInContext('matches', c2)(r, vm.runInContext('norm', c2)('12345 678')));
    assert.ok(!vm.runInContext('matches', c2)(r, 'zzz'));
    assert.strictEqual(vm.runInContext('hl', c2)('MB-1234 5678', '345'), 'MB-12<mark>34 5</mark>678');
    assert.strictEqual(vm.runInContext('hl', c2)('<b>', 'b'), '&lt;<mark>b</mark>&gt;');
    assert.strictEqual(vm.runInContext('cell', c2)('=cmd'), "'=cmd");
});

test('browser: choice of columns', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'views', 'serials.html'), 'utf8');
    const script = /<body>[\s\S]*<script>([\s\S]*)<\/script>/.exec(html)[1].replace(/\nload\(\);\s*$/, '\n');
    const store = {};
    const open = () => {
        const els = {};
        const document = { getElementById: (id) => els[id] || (els[id] = { value: '', focus() { }, setAttribute() { } }), documentElement: { hasAttribute: () => true }, body: { classList: { add() { }, contains: () => false } }, addEventListener() { } };
        const c = vm.createContext({ document, localStorage: { getItem: (k) => (k in store) ? store[k] : null, setItem: (k, v) => { store[k] = v; } } });
        c.window = { top: null, addEventListener() { } }; c.window.top = c.window;
        vm.runInContext(script, c);
        vm.runInContext('rows = [{ id: "n", name: "PC-1", group: "G", serial: "S1", uuid: "U-1", assetTag: "A1" }]; render();', c);
        return { run: (s) => vm.runInContext(s, c), heads: () => [...els.out.innerHTML.matchAll(/<th [^>]*>([^<]*)/g)].map((m) => m[1].replace(/ [▲▼]/, '')), cells: () => els.out.innerHTML.split('<td').length - 1, els };
    };
    let p = open();
    assert.deepStrictEqual(p.heads(), ['Računalo', 'OS', 'Grupa', 'Proizvođač', 'Model', 'Serijski broj', 'Serijski broj kućišta', 'Serijski broj ploče', 'Podaci od']);
    assert.ok(p.els.out.innerHTML.includes('class="pcicon j1 gray"'), 'offline icon');
    p.run('rows[0].online = true; rows[0].icon = 3; render();');
    assert.ok(p.els.out.innerHTML.includes('class="pcicon j3"'), 'online icon');
    p.run('rows = [{ id: "a", name: "A", os: "Ubuntu 24.04" }, { id: "b", name: "B", os: "Microsoft Windows 11 Pro" }, { id: "c", name: "C", os: "Debian" }]; sortBy("os");');
    assert.deepStrictEqual([...p.els.out.innerHTML.matchAll(/<td class="os" title="([^"]*)">([^<]*)/g)].map((m) => m[2]), ['Debian', 'Ubuntu 24.04', 'Windows 11 Pro'], 'sorted as shown');
    assert.ok(p.els.out.innerHTML.includes('title="Microsoft Windows 11 Pro"'));
    p.run('rows = rows.slice(0, 1); setColumn("uuid", true); sortBy("group"); setColumn("group", false); setColumn("name", false);');
    const want = ['Računalo', 'OS', 'Proizvođač', 'Model', 'Serijski broj', 'Serijski broj kućišta', 'Serijski broj ploče', 'UUID', 'Podaci od'];
    assert.deepStrictEqual(p.heads(), want, 'the name always stays');
    assert.strictEqual(p.cells(), want.length);
    assert.strictEqual(p.run('sortKey'), 'name', 'not sorted by a hidden column');
    p = open();
    assert.deepStrictEqual(p.heads(), want, 'remembered');
    p.run('resetColumns()');
    assert.strictEqual(p.heads().length, 9);
    for (const bad of ['{broken', 'null', '5']) { store.meshmasterSerialColumns = bad; assert.strictEqual(open().heads().length, 9, bad); }
});
