// Stand-in for the Windows PowerShell UDP relay (same stdin/stdout protocol), used by tests on Linux.
"use strict";
const dgram = require('dgram');
const sock = dgram.createSocket('udp4');
let buf = '';
let nIn = 0, nSent = 0, nRecv = 0;
const stat = () => process.stdout.write('STAT ' + nIn + ' ' + nSent + ' 0 ' + nRecv + '\r\n');
sock.on('message', (m, r) => { nRecv++; process.stdout.write('PKT ' + r.address + ' ' + m.toString('base64') + '\r\n'); stat(); });
sock.on('error', () => { });
sock.bind(0, () => {
    process.stdout.write('READY\r\n');
    process.stdin.on('data', (c) => {
        buf += c.toString();
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
            const line = buf.substring(0, nl).trim(); buf = buf.substring(nl + 1);
            if (line === 'QUIT') { sock.close(); process.exit(0); }
            const p = line.split(' ');
            nIn++;
            if (p.length === 3) { sock.send(Buffer.from(p[2], 'base64'), +p[1], p[0]); nSent++; stat(); }
            else process.stdout.write('ERR bad line\r\n');
        }
    });
    process.stdin.on('end', () => process.exit(0));
});
