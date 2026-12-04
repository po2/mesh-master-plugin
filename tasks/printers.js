/**
 * Task: scan the device's local network for SNMP printers (model, serial number, page count, toner).
 * The scan itself runs in the agent (modules_meshcore/meshmaster-snmp.js), not as a script.
 */
"use strict";

// IANA enterprise numbers (from sysObjectID) -> manufacturer
const ENTERPRISES = {
    11: 'HP', 2: 'IBM', 23: 'Novell', 236: 'Samsung', 253: 'Xerox', 367: 'Ricoh', 641: 'Lexmark', 674: 'Dell', 1129: 'Toshiba', 1248: 'Epson',
    1347: 'Kyocera', 1602: 'Canon', 2001: 'OKI', 2385: 'Sharp', 2435: 'Brother', 18334: 'Konica Minolta', 1552: 'Panasonic', 3369: 'Zebra',
    10642: 'Sindoh', 26696: 'Pantum', 40463: 'Lenovo Image', 39165: 'HP (Samsung)', 11248: 'Konica Minolta', 4322: 'Utax'
};
const MODEL_VENDORS = ['HP', 'Hewlett-Packard', 'Kyocera', 'Brother', 'Canon', 'Epson', 'Ricoh', 'Xerox', 'Lexmark', 'Samsung', 'Konica Minolta', 'Sharp', 'OKI', 'Toshiba', 'Dell', 'Develop', 'Utax', 'Triumph-Adler', 'Pantum', 'Zebra', 'Olivetti', 'Gestetner', 'Lanier', 'Nashuatec', 'Savin', 'Infotec'];

function manufacturer(p) {
    const m = /^1\.3\.6\.1\.4\.1\.(\d+)/.exec(p.sysObjectID || '');
    if (m && ENTERPRISES[m[1]]) return ENTERPRISES[m[1]];
    const text = ((p.model || '') + ' ' + (p.sysDescr || '')).toLowerCase();
    for (const v of MODEL_VENDORS) if (text.indexOf(v.toLowerCase()) >= 0) return (v === 'Hewlett-Packard') ? 'HP' : v;
    return null;
}

function validateOptions(o) {
    o = o || {};
    const community = (typeof o.community === 'string' && o.community.length) ? o.community : 'public';
    if (community.length > 64 || /[\x00-\x1f]/.test(community)) return { error: 'Neispravan SNMP community.' };
    const ranges = (typeof o.ranges === 'string') ? o.ranges.trim() : '';
    if (ranges.length > 1000 || !/^[0-9./,;\s-]*$/.test(ranges)) return { error: 'Neispravan raspon adresa. Primjer: 192.168.1.0/24, 10.0.0.10-10.0.0.50' };
    return { options: { community: community, ranges: ranges } };
}

function supplyText(s) {
    if (s.percent != null) return s.name + ' ' + s.percent + '%';
    if (s.level === -3) return s.name + ' (ima)';
    return s.name;
}

module.exports = {
    id: 'printers',
    title: 'Pisači u mreži (SNMP)',
    timeout: 300,
    validateOptions: validateOptions,
    // What is sent to the agent instead of a script
    agentRequest: function (options) { return { pluginaction: 'snmpScan', options: options }; },
    parse: function (platform, stdout) {
        const r = JSON.parse(stdout);
        r.printers = (r.printers || []).map(function (p) {
            p.manufacturer = manufacturer(p);
            if (!p.model) p.model = p.sysDescr;
            p.suppliesText = (p.supplies || []).map(supplyText).join('; ');
            return p;
        });
        r.others = r.others || [];
        return r;
    },
    supplyText: supplyText,
    _internal: { manufacturer, validateOptions }
};
