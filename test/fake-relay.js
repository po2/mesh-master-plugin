// Stand-in for the Windows PowerShell UDP relay (same protocol), used by tests on Linux:
// stdout "READY <tcpPort>", requests arrive as lines over a loopback TCP connection.
"use strict";
const dgram = require('dgram'), net = require('net');
const sock = dgram.createSocket('udp4');
let buf = '', nIn = 0, nSent = 0, nRecv = 0;
const stat = () => process.stdout.write('STAT ' + nIn + ' ' + nSent + ' 0 ' + nRecv + '\r\n');
sock.on('message', (m, r) => { nRecv++; process.stdout.write('PKT ' + r.address + ' ' + m.toString('base64') + '\r\n'); stat(); });
sock.on('error', () => { });
const quit = () => { try { sock.close(); } catch (e) { } process.exit(0); };
sock.bind(0, () => {
    const srv = net.createServer((c) => {
        srv.close();
        c.on('data', (d) => {
            buf += d.toString();
            let nl;
            while ((nl = buf.indexOf('\n')) >= 0) {
                const line = buf.substring(0, nl).trim(); buf = buf.substring(nl + 1);
                if (line === 'QUIT') return quit();
                nIn++;
                const p = line.split(' ');
                if (p.length === 3) { sock.send(Buffer.from(p[2], 'base64'), +p[1], p[0]); nSent++; stat(); }
                else process.stdout.write('ERR bad line\r\n');
            }
        });
        c.on('end', quit); c.on('error', quit);
    });
    srv.listen(0, '127.0.0.1', () => process.stdout.write('READY ' + srv.address().port + '\r\n'));
    setTimeout(() => { if (nIn === 0) quit(); }, 20000).unref();
});
