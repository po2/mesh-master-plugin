/**
 * Fake SNMP devices for tests. Each device listens on its own 127.0.0.x address.
 * Usage: node test/fake-snmp.js <port>   (keeps running)  or require() and call start(port).
 */
"use strict";
const dgram = require('dgram');
const S = require('../modules_meshcore/meshmaster-snmp.js');

const str = (s) => S.tlv(0x04, Array.from(Buffer.from(s, 'utf8')));
const VAL = {
    str: str,
    hex: (h) => S.tlv(0x04, h.split(':').map((x) => parseInt(x, 16))),
    int: (n) => S.encInt(n),
    counter: (n) => { const e = S.encInt(n); e[0] = 0x41; return e; },
    oid: (o) => S.encOid(o)
};

const PRT = '1.3.6.1.2.1.43';
const DEVICES = {
    '127.0.0.2': { // modern HP, v2c + v1
        versions: [0, 1], oids: {
            '1.3.6.1.2.1.1.1.0': ['str', 'HP ETHERNET MULTI-ENVIRONMENT,ROM none,JETDIRECT,JD153'],
            '1.3.6.1.2.1.1.2.0': ['oid', '1.3.6.1.4.1.11.2.3.9.1'],
            '1.3.6.1.2.1.1.5.0': ['str', 'NPI8A1B2C'],
            '1.3.6.1.2.1.1.6.0': ['str', 'Računovodstvo, 2. kat'],
            '1.3.6.1.2.1.2.2.1.6.1': ['hex', '00:00:00:00:00:00'],
            '1.3.6.1.2.1.2.2.1.6.2': ['hex', 'A0:B1:C2:D3:E4:F5'],
            '1.3.6.1.2.1.25.3.2.1.2.1': ['oid', '1.3.6.1.2.1.25.3.1.5'],
            '1.3.6.1.2.1.25.3.2.1.3.1': ['str', 'HP LaserJet Pro M404dn'],
            [PRT + '.5.1.1.17.1']: ['str', 'PHBQK12345'],
            [PRT + '.10.2.1.4.1.1']: ['counter', 48213],
            [PRT + '.11.1.1.6.1.1']: ['str', 'Black Cartridge HP CF259A'],
            [PRT + '.11.1.1.8.1.1']: ['int', 100],
            [PRT + '.11.1.1.9.1.1']: ['int', 37],
            [PRT + '.11.1.1.6.1.2']: ['str', 'Imaging Drum'],
            [PRT + '.11.1.1.8.1.2']: ['int', -2],
            [PRT + '.11.1.1.9.1.2']: ['int', -3]
        }
    },
    '127.0.0.3': { // old printer, SNMP v1 only
        versions: [0], oids: {
            '1.3.6.1.2.1.1.1.0': ['str', 'Brother NC-6400h, Firmware Ver.1.01'],
            '1.3.6.1.2.1.1.2.0': ['oid', '1.3.6.1.4.1.2435.2.3.9.1'],
            '1.3.6.1.2.1.1.5.0': ['str', 'BRN001BA9'],
            '1.3.6.1.2.1.25.3.2.1.2.1': ['oid', '1.3.6.1.2.1.25.3.1.5'],
            '1.3.6.1.2.1.25.3.2.1.3.1': ['str', 'Brother HL-5250DN series'],
            [PRT + '.5.1.1.17.1']: ['str', 'L1234B5678'],
            [PRT + '.10.2.1.4.1.1']: ['counter', 120044]
        }
    },
    '127.0.0.4': { // Kyocera: serial only in the vendor MIB, colour: two markers
        versions: [0, 1], oids: {
            '1.3.6.1.2.1.1.1.0': ['str', 'KYOCERA Document Solutions Printing System'],
            '1.3.6.1.2.1.1.2.0': ['oid', '1.3.6.1.4.1.1347.41'],
            '1.3.6.1.2.1.1.5.0': ['str', 'KM5E1F2A'],
            '1.3.6.1.2.1.25.3.2.1.2.1': ['oid', '1.3.6.1.2.1.25.3.1.5'],
            '1.3.6.1.2.1.25.3.2.1.3.1': ['str', 'ECOSYS M5526cdw'],
            [PRT + '.10.2.1.4.1.1']: ['counter', 9876],
            [PRT + '.10.2.1.4.1.2']: ['counter', 4321],
            '1.3.6.1.4.1.1347.43.5.1.1.28.1': ['str', 'VCF8Z00123']
        }
    },
    '127.0.0.5': { // a switch, not a printer
        versions: [0, 1], oids: {
            '1.3.6.1.2.1.1.1.0': ['str', 'HPE OfficeConnect Switch 1820 24G'],
            '1.3.6.1.2.1.1.2.0': ['oid', '1.3.6.1.4.1.11.2.3.7.11.181'],
            '1.3.6.1.2.1.1.5.0': ['str', 'core-sw1']
        }
    }
};

function cmpOid(a, b) {
    const x = a.split('.').map(Number), y = b.split('.').map(Number);
    for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i] - y[i];
    return x.length - y.length;
}

function respond(dev, buf) {
    const req = S.decodeMessage(Array.from(buf));
    if (dev.versions.indexOf(req.version) < 0 || req.community !== 'public') return null;
    const keys = Object.keys(dev.oids).sort(cmpOid);
    let errorStatus = 0, errorIndex = 0;
    const vbs = req.varbinds.map((vb, i) => {
        let oid = vb.oid, val = null;
        if (req.pduType === 0xA1) { oid = keys.find((k) => cmpOid(k, vb.oid) > 0); if (oid) val = dev.oids[oid]; else { oid = vb.oid; } }
        else if (dev.oids[oid]) val = dev.oids[oid];
        let enc;
        if (val) enc = VAL[val[0]](val[1]);
        else if (req.version === 0) { if (!errorStatus) { errorStatus = 2; errorIndex = i + 1; } enc = [0x05, 0x00]; }
        else enc = (req.pduType === 0xA1) ? [0x82, 0x00] : [0x80, 0x00];
        return S.seq([S.encOid(oid), enc]);
    });
    if (req.version === 0 && errorStatus) { // v1 error: echo the request varbinds
        return Buffer.from(S.seq([S.encInt(0), str('public'), S.seq([S.encInt(req.reqId), S.encInt(errorStatus), S.encInt(errorIndex), S.seq(req.varbinds.map((vb) => S.seq([S.encOid(vb.oid), [0x05, 0x00]])))], 0xA2)]));
    }
    return Buffer.from(S.seq([S.encInt(req.version), str('public'), S.seq([S.encInt(req.reqId), S.encInt(0), S.encInt(0), S.seq(vbs)], 0xA2)]));
}

function start(port, cb) {
    const socks = [];
    let n = 0;
    for (const ip of Object.keys(DEVICES)) {
        const s = dgram.createSocket('udp4');
        s.on('message', (m, r) => { let out = null; try { out = respond(DEVICES[ip], m); } catch (ex) { } if (out) s.send(out, r.port, r.address); });
        s.bind(port, ip, () => { if (++n === Object.keys(DEVICES).length && cb) cb(); });
        socks.push(s);
    }
    return { close: () => socks.forEach((s) => s.close()) };
}

module.exports = { start, DEVICES };
if (require.main === module) start(parseInt(process.argv[2] || '16161', 10), () => console.log('fake SNMP devices ready'));
