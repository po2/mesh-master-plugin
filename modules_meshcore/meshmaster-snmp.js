/**
 * Mesh Master - minimal SNMP v1/v2c client + printer scanner.
 * Runs inside MeshAgent (Duktape, ES5) and in Node.js (tests). No dependencies besides 'dgram' and 'os'.
 *
 * scan(options, callback(result)):
 *   options: { community: 'public', ranges: '192.168.1.0/24, 10.0.0.5-10.0.0.50' (empty = local subnets),
 *              port: 161, timeout: 1500 (ms), retries: 1, concurrency: 64, maxHosts: 4096 }
 */

// ------------------------------------------------------------------ BER encoding

function encLen(n) {
    if (n < 0x80) return [n];
    var out = [];
    while (n > 0) { out.unshift(n & 0xFF); n = Math.floor(n / 256); }
    out.unshift(0x80 | out.length);
    return out;
}
function tlv(tag, content) { return [tag].concat(encLen(content.length), content); }
function encInt(v) {
    var out = [];
    if (v === 0) return tlv(0x02, [0]);
    var neg = v < 0, x = v;
    // two's complement, minimal length
    for (var i = 0; i < 8; i++) {
        out.unshift(((x % 256) + 256) % 256);
        x = Math.floor(x / 256);
        if ((!neg && x === 0 && (out[0] & 0x80) === 0) || (neg && x === -1 && (out[0] & 0x80) !== 0)) break;
    }
    return tlv(0x02, out);
}
function encStr(s) { var b = []; for (var i = 0; i < s.length; i++) b.push(s.charCodeAt(i) & 0xFF); return tlv(0x04, b); }
function encOid(oid) {
    var p = oid.replace(/^\./, '').split('.'), out = [40 * parseInt(p[0], 10) + parseInt(p[1], 10)];
    for (var i = 2; i < p.length; i++) {
        var n = parseInt(p[i], 10), part = [n & 0x7F];
        n = Math.floor(n / 128);
        while (n > 0) { part.unshift((n & 0x7F) | 0x80); n = Math.floor(n / 128); }
        out = out.concat(part);
    }
    return tlv(0x06, out);
}
function seq(items, tag) { var c = []; for (var i = 0; i < items.length; i++) c = c.concat(items[i]); return tlv(tag || 0x30, c); }

// pduType: 0xA0 get, 0xA1 getnext
function encodeRequest(version, community, pduType, reqId, oids) {
    var vbs = [];
    for (var i = 0; i < oids.length; i++) vbs.push(seq([encOid(oids[i]), [0x05, 0x00]]));
    return seq([encInt(version), encStr(community), seq([encInt(reqId), encInt(0), encInt(0), seq(vbs)], pduType)]);
}

// ------------------------------------------------------------------ BER decoding

function readTlv(b, pos) {
    var tag = b[pos], len = b[pos + 1], off = pos + 2;
    if (len & 0x80) {
        var n = len & 0x7F; len = 0;
        for (var i = 0; i < n; i++) len = len * 256 + b[off + i];
        off += n;
    }
    if (off + len > b.length) throw new Error('truncated');
    return { tag: tag, start: off, end: off + len, next: off + len };
}
function children(b, t) { var out = [], p = t.start; while (p < t.end) { var c = readTlv(b, p); out.push(c); p = c.next; } return out; }
function decInt(b, t) {
    var v = 0;
    for (var i = t.start; i < t.end; i++) v = v * 256 + b[i];
    if ((t.tag === 0x02) && (t.end > t.start) && (b[t.start] & 0x80)) v -= Math.pow(2, 8 * (t.end - t.start));
    return v;
}
function decOid(b, t) {
    var out = [], first = b[t.start];
    out.push(Math.floor(first / 40)); out.push(first % 40);
    var n = 0;
    for (var i = t.start + 1; i < t.end; i++) { n = n * 128 + (b[i] & 0x7F); if ((b[i] & 0x80) === 0) { out.push(n); n = 0; } }
    return out.join('.');
}
function decStr(b, t) {
    var bytes = [];
    for (var i = t.start; i < t.end; i++) bytes.push(b[i]);
    while (bytes.length && bytes[bytes.length - 1] === 0) bytes.pop();
    var printable = true;
    for (var j = 0; j < bytes.length; j++) { var c = bytes[j]; if ((c < 0x20 && c !== 0x0A && c !== 0x0D && c !== 0x09) || c === 0x7F) { printable = false; break; } }
    if (printable) {
        // Decode UTF-8 when valid, otherwise Latin-1
        var s = ''; for (var k = 0; k < bytes.length; k++) s += String.fromCharCode(bytes[k]);
        try { s = decodeURIComponent(escape(s)); } catch (ex) { }
        return { text: s.trim() };
    }
    var hex = []; for (var m = 0; m < bytes.length; m++) hex.push((bytes[m] < 16 ? '0' : '') + bytes[m].toString(16).toUpperCase());
    return { hex: hex.join(':') };
}
function decValue(b, t) {
    switch (t.tag) {
        case 0x02: case 0x41: case 0x42: case 0x43: case 0x46: return decInt(b, t);
        case 0x04: { var s = decStr(b, t); return (s.text !== undefined) ? s.text : s.hex; }
        case 0x06: return decOid(b, t);
        case 0x40: { var ip = []; for (var i = t.start; i < t.end; i++) ip.push(b[i]); return ip.join('.'); }
        default: return null; // NULL, noSuchObject (0x80), noSuchInstance (0x81), endOfMibView (0x82)
    }
}

// Returns { version, community, pduType, reqId, errorStatus, errorIndex, varbinds: [{ oid, tag, value }] }
function decodeMessage(b) {
    var msg = readTlv(b, 0), parts = children(b, msg);
    var pdu = parts[2], pp = children(b, pdu), vbs = children(b, pp[3]), out = [];
    for (var i = 0; i < vbs.length; i++) {
        var vb = children(b, vbs[i]);
        var item = { oid: decOid(b, vb[0]), tag: vb[1].tag, value: decValue(b, vb[1]) };
        if (vb[1].tag === 0x04) { var hx = []; for (var h = vb[1].start; h < vb[1].end; h++) hx.push((b[h] < 16 ? '0' : '') + b[h].toString(16).toUpperCase()); item.hex = hx.join(':'); }
        out.push(item);
    }
    var cs = decStr(b, parts[1]);
    return { version: decInt(b, parts[0]), community: (cs.text !== undefined) ? cs.text : cs.hex, pduType: pdu.tag, reqId: decInt(b, pp[0]), errorStatus: decInt(b, pp[1]), errorIndex: decInt(b, pp[2]), varbinds: out };
}

// ------------------------------------------------------------------ IP ranges

function ipToInt(ip) { var p = ip.split('.'); if (p.length !== 4) return null; var n = 0; for (var i = 0; i < 4; i++) { var x = parseInt(p[i], 10); if (isNaN(x) || x < 0 || x > 255 || !/^\d+$/.test(p[i])) return null; n = n * 256 + x; } return n; }
function intToIp(n) { return [Math.floor(n / 16777216) % 256, Math.floor(n / 65536) % 256, Math.floor(n / 256) % 256, n % 256].join('.'); }
function maskBits(mask) { var n = ipToInt(mask), bits = 0; if (n === null) return 24; while (n > 0) { bits += n % 2; n = Math.floor(n / 2); } return bits; }

// "192.168.1.0/24, 10.0.0.5-10.0.0.50, 10.0.1.1-20, 172.16.0.9" -> { list: [ints], ranges: [text], error }
function parseRanges(text, maxHosts) {
    var items = String(text || '').split(/[\s,;]+/), list = [], seen = {}, ranges = [];
    var add = function (from, to, label) {
        for (var n = from; n <= to; n++) { if (!seen[n]) { seen[n] = true; list.push(n); if (list.length > maxHosts) return false; } }
        ranges.push(label); return true;
    };
    for (var i = 0; i < items.length; i++) {
        var it = items[i]; if (!it) continue;
        var m;
        if ((m = /^([\d.]+)\/(\d+)$/.exec(it))) {
            var base = ipToInt(m[1]), bits = parseInt(m[2], 10);
            if (base === null || bits < 16 || bits > 32) return { error: 'Neispravna mreža: ' + it + ' (dopušteno /16 do /32)' };
            var size = Math.pow(2, 32 - bits), net = base - (base % size);
            var first = (bits >= 31) ? net : net + 1, last = (bits >= 31) ? net + size - 1 : net + size - 2;
            if (!add(first, last, intToIp(net) + '/' + bits)) return { error: 'Previše adresa (najviše ' + maxHosts + ')' };
        } else if ((m = /^([\d.]+)-([\d.]+)$/.exec(it))) {
            var a = ipToInt(m[1]), b = (m[2].indexOf('.') >= 0) ? ipToInt(m[2]) : ((a === null) ? null : (a - (a % 256) + parseInt(m[2], 10)));
            if (a === null || b === null || b < a || (m[2].indexOf('.') < 0 && parseInt(m[2], 10) > 255)) return { error: 'Neispravan raspon: ' + it };
            if (!add(a, b, intToIp(a) + '-' + intToIp(b))) return { error: 'Previše adresa (najviše ' + maxHosts + ')' };
        } else {
            var one = ipToInt(it);
            if (one === null) return { error: 'Neispravna adresa: ' + it };
            add(one, one, it);
        }
    }
    return { list: list, ranges: ranges };
}

// Local IPv4 subnets of this machine; networks larger than /24 are limited to the /24 around our own address.
function localRanges() {
    var out = [], notes = [], ni = {};
    try { ni = require('os').networkInterfaces(); } catch (ex) { }
    for (var name in ni) {
        var arr = ni[name] || [];
        for (var i = 0; i < arr.length; i++) {
            var a = arr[i];
            if (!a || !a.address || (a.family !== 'IPv4' && a.family !== 4) || a.internal) continue;
            if (/^(127\.|169\.254\.)/.test(a.address)) continue;
            var bits = a.netmask ? maskBits(a.netmask) : 24;
            if (bits < 24) { notes.push(name + ' ' + a.address + '/' + bits + ': skeniram samo /24'); bits = 24; }
            if (bits > 30) continue;
            var ip = ipToInt(a.address), size = Math.pow(2, 32 - bits);
            out.push(intToIp(ip - (ip % size)) + '/' + bits);
        }
    }
    return { text: out.join(','), notes: notes };
}

// ------------------------------------------------------------------ SNMP session

var O = {
    sysDescr: '1.3.6.1.2.1.1.1.0', sysObjectID: '1.3.6.1.2.1.1.2.0', sysName: '1.3.6.1.2.1.1.5.0', sysLocation: '1.3.6.1.2.1.1.6.0', sysContact: '1.3.6.1.2.1.1.4.0',
    hrDeviceType: '1.3.6.1.2.1.25.3.2.1.2.1', hrDeviceDescr: '1.3.6.1.2.1.25.3.2.1.3.1',
    prtSerial: '1.3.6.1.2.1.43.5.1.1.17.1', prtLifeCount: '1.3.6.1.2.1.43.10.2.1.4.1.1',
    colLifeCount: '1.3.6.1.2.1.43.10.2.1.4.1', colSupplyDescr: '1.3.6.1.2.1.43.11.1.1.6.1', colSupplyMax: '1.3.6.1.2.1.43.11.1.1.8.1', colSupplyLevel: '1.3.6.1.2.1.43.11.1.1.9.1',
    colIfPhys: '1.3.6.1.2.1.2.2.1.6'
};
var HR_PRINTER = '1.3.6.1.2.1.25.3.1.5';
// Vendor serial numbers, used when Printer-MIB prtGeneralSerialNumber is empty
var VENDOR_SERIALS = [
    '1.3.6.1.4.1.11.2.3.9.4.2.1.1.3.3.0',      // HP
    '1.3.6.1.4.1.1347.43.5.1.1.28.1',           // Kyocera
    '1.3.6.1.4.1.2435.2.3.9.4.2.1.5.5.1.0',     // Brother
    '1.3.6.1.4.1.367.3.2.1.2.1.4.0',            // Ricoh
    '1.3.6.1.4.1.253.8.53.3.2.1.3.1',           // Xerox
    '1.3.6.1.4.1.641.2.1.2.1.6.1'               // Lexmark
];

// MeshAgent (Duktape) garbage-collects sockets, child processes and timers nothing global refers to,
// so every active session is kept here until its scan finishes.
var activeSessions = {}, sessionCounter = 0, closingRelays = {}, relayCounter = 0;

// ------------------------------------------------------------------ base64 (no Buffer tricks: MeshAgent's Buffer differs from Node's)

var B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function b64enc(bytes) {
    var out = '', i;
    for (i = 0; i + 2 < bytes.length; i += 3) { var n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2]; out += B64.charAt(n >> 18) + B64.charAt((n >> 12) & 63) + B64.charAt((n >> 6) & 63) + B64.charAt(n & 63); }
    var rest = bytes.length - i;
    if (rest === 1) { var a = bytes[i] << 16; out += B64.charAt(a >> 18) + B64.charAt((a >> 12) & 63) + '=='; }
    else if (rest === 2) { var c = (bytes[i] << 16) | (bytes[i + 1] << 8); out += B64.charAt(c >> 18) + B64.charAt((c >> 12) & 63) + B64.charAt((c >> 6) & 63) + '='; }
    return out;
}
function b64dec(s) {
    var out = [], bits = 0, acc = 0;
    for (var i = 0; i < s.length; i++) {
        var v = B64.indexOf(s.charAt(i));
        if (v < 0) continue;
        acc = (acc << 6) | v; bits += 6;
        if (bits >= 8) { bits -= 8; out.push((acc >> bits) & 255); }
    }
    return out;
}
// ------------------------------------------------------------------ transports
// A transport sends SNMP packets (byte arrays) and calls onPacket(bytes, fromIp) / onError(text).

// MeshAgent's / Node's own UDP socket
function NativeTransport(onPacket, onError) {
    var self = this;
    self.name = 'native';
    self.sock = require('dgram').createSocket({ type: 'udp4' });
    self.sock.on('message', function (msg, rinfo) {
        var b = []; for (var i = 0; i < msg.length; i++) b.push(msg[i]);
        onPacket(b, rinfo && rinfo.address);
    });
    self.sock.on('error', function (e) { onError(String(e)); });
    self.sock.on('close', function () { if (!self.closing) onError('socket agenta je zatvoren'); });
    self.start = function (cb) {
        try { self.sock.bind({ port: 0, address: '0.0.0.0' }, function () { cb(null); }); }
        catch (ex) { onError('bind: ' + ex); cb(null); }
    };
    self.send = function (bytes, port, ip) {
        // Buffer.from(array) returns an empty buffer in MeshAgent (Duktape): fill an allocated one instead.
        var packet = Buffer.alloc(bytes.length);
        for (var i = 0; i < bytes.length; i++) packet[i] = bytes[i];
        self.sock.send(packet, port, ip);
    };
    self.close = function () { self.closing = true; try { self.sock.close(); } catch (ex) { } };
}

// Windows: a small PowerShell process does the UDP I/O. The agent's own UDP socket does not work there
// (it is reported as closed), and a Windows UDP socket turns ICMP "port unreachable" from scanned hosts
// into receive errors (WSAECONNRESET); the relay turns that off (SIO_UDP_CONNRESET).
// Requests reach the relay over a loopback TCP connection (the relay's stdin is not read reliably on Windows):
//   stdout: "READY <tcpPort>", then "PKT <ip> <base64>", "STAT <lines> <sent> <errors> <received>", "ERR <text>"
//   TCP in: "<ip> <port> <base64>" lines, "QUIT"
var RELAY_PS = [
    "$ErrorActionPreference = 'Stop'",
    "$out = [Console]::Out",
    "$socks = @{}; $nIn = 0; $nSent = 0; $nErr = 0; $nRecv = 0",
    "$ep = New-Object System.Net.IPEndPoint([System.Net.IPAddress]::Any, 0)",
    "function Quit($code) { foreach ($x in $socks.Values) { try { $x.Close() } catch { } }; exit $code }",
    "$lis = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Loopback, 0)",
    "$lis.Start()",
    "$out.WriteLine('READY ' + $lis.LocalEndpoint.Port); $out.Flush()",
    "$until = [DateTime]::Now.AddSeconds(20)",
    "while (-not $lis.Pending()) { if ([DateTime]::Now -gt $until) { exit 2 }; Start-Sleep -Milliseconds 10 }",
    "$c = $lis.AcceptTcpClient(); $lis.Stop()",
    "$ns = $c.GetStream(); $acc = ''; $rb = New-Object byte[] 65536",
    "while ($true) {",
    "  $busy = $false",
    "  if ($c.Available -gt 0) {",
    "    $n = $ns.Read($rb, 0, $rb.Length); $acc += [System.Text.Encoding]::ASCII.GetString($rb, 0, $n); $busy = $true",
    "    while (($i = $acc.IndexOf([char]10)) -ge 0) {",
    "      $l = $acc.Substring(0, $i).Trim(); $acc = $acc.Substring($i + 1)",
    "      if ($l -eq 'QUIT') { Quit 0 }",
    "      $nIn++",
    "      $p = $l.Split(' ')",
    "      if ($p.Length -ne 3) { continue }",
    "      try {",
    // One socket per target, connected to it (like UdpClient.Connect in a manual test): some firewalls
    // only pass replies to a connected socket.
    "        $key = $p[0] + ':' + $p[1]; $x = $socks[$key]",
    "        if ($x -eq $null) {",
    "          $x = New-Object System.Net.Sockets.UdpClient",
    "          try { [void]$x.Client.IOControl(-1744830452, [byte[]](0,0,0,0), $null) } catch { }",
    "          $x.Connect($p[0], [int]$p[1]); $socks[$key] = $x",
    "        }",
    "        $b = [Convert]::FromBase64String($p[2]); [void]$x.Send($b, $b.Length); $nSent++",
    "      } catch { $nErr++; $out.WriteLine('ERR ' + $p[0] + ': ' + $_.Exception.Message) }",
    "    }",
    "  } elseif ($c.Client.Poll(0, [System.Net.Sockets.SelectMode]::SelectRead) -and ($c.Available -eq 0)) { Quit 0 }",
    "  foreach ($x in @($socks.Values)) {",
    "    while ($x.Available -gt 0) {",
    "      try { $r = $x.Receive([ref]$ep); $nRecv++; $out.WriteLine('PKT ' + $ep.Address.ToString() + ' ' + [Convert]::ToBase64String($r)) } catch { break }",
    "      $busy = $true",
    "    }",
    "  }",
    "  if ($busy) { $out.WriteLine('STAT ' + $nIn + ' ' + $nSent + ' ' + $nErr + ' ' + $nRecv); $out.Flush() } else { Start-Sleep -Milliseconds 5 }",
    "}"
].join('\r\n');

// The relay script goes to a temp .ps1 file (-EncodedCommand over ~4 KB gets cut off by the agent's command line).
// Returns [ executable, argv, tempFile ]
function relayCommand() {
    var windir = process.env['windir'] || process.env['SystemRoot'] || 'C:\\Windows';
    var file = windir + '\\Temp\\meshmaster_udp_' + Math.random().toString(36).substring(2) + '.ps1';
    require('fs').writeFileSync(file, RELAY_PS);
    return [windir + '\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', ['powershell', '-NoProfile', '-NoLogo', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], file];
}
function removeFile(f) { if (f) { try { require('fs').unlinkSync(f); } catch (ex) { } } }

// cmd: [ executable, argv including argv[0] ] (MeshAgent's execFile wants argv[0])
function RelayTransport(cmd, onPacket, onError) {
    var self = this;
    self.name = 'powershell';
    self.buf = '';
    self.start = function (cb) {
        var called = false;
        var finish = function (err) { if (called) return; called = true; self.ready = !err; if (err) self.close(); cb(err); };
        if (typeof cmd === 'function') { try { cmd = cmd(); } catch (ex) { return finish('ne mogu zapisati privremenu skriptu: ' + ex); } }
        self.tempFile = cmd[2];
        try { self.child = require('child_process').execFile(cmd[0], cmd[1], {}); }
        catch (ex) { return finish('ne mogu pokrenuti PowerShell: ' + ex); }
        var connect = function (port) {
            if (!(port > 0)) return finish('relay nije javio TCP port');
            try {
                self.conn = require('net').createConnection({ port: port, host: '127.0.0.1' }, function () { finish(null); });
                self.conn.on('error', function (e) { if (!called) finish('TCP veza s relayem: ' + e); else onError('TCP veza s relayem: ' + e); });
            } catch (ex) { finish('TCP veza s relayem: ' + ex); }
        };
        // PowerShell errors: part of the start failure message, or reported in the diagnostics once running
        self.child.stderr.on('data', function (c) { if (!self.ready) self.stderr = ((self.stderr || '') + c.toString()).substring(0, 300); else onError('PowerShell: ' + c.toString().substring(0, 300)); });
        self.child.stdout.on('data', function (c) {
            self.buf += c.toString();
            var nl;
            while ((nl = self.buf.indexOf('\n')) >= 0) {
                var line = self.buf.substring(0, nl).replace(/\r$/, '');
                self.buf = self.buf.substring(nl + 1);
                if (line.indexOf('READY') === 0) { connect(parseInt(line.substring(6), 10)); continue; }
                if (line.indexOf('PKT ') === 0) { var sp = line.indexOf(' ', 4); if (sp > 0) onPacket(b64dec(line.substring(sp + 1)), line.substring(4, sp)); continue; }
                if (line.indexOf('STAT ') === 0) { var n = line.substring(5).split(' '); self.relayStats = { lines: +n[0], sent: +n[1], errors: +n[2], received: +n[3] }; continue; }
                if (line.indexOf('ERR ') === 0) onError(line.substring(4));
            }
        });
        self.child.on('exit', function (code) {
            self.exited = true;
            removeFile(self.tempFile);
            if (called && !self.closed) onError('PowerShell UDP relay je završio usred skeniranja (kod ' + code + ')');
            finish('PowerShell je završio (kod ' + code + ')' + (self.stderr ? ': ' + self.stderr : ''));
        });
        // No READY within 15 s: give up (the session falls back to the native socket)
        self.startTimer = setTimeout(function () { self.startTimerFired = true; finish('PowerShell se nije pokrenuo na vrijeme'); }, 15000);
    };
    self.send = function (bytes, port, ip) { self.conn.write(ip + ' ' + port + ' ' + b64enc(bytes) + '\n'); };
    self.close = function () {
        if (self.closed) return;
        self.closed = true;
        if (self.startTimer && !self.startTimerFired) { try { clearTimeout(self.startTimer); } catch (ex) { } }
        if (!self.child || self.exited) removeFile(self.tempFile);
        if (self.child && !self.exited) {
            if (self.conn) { try { self.conn.write('QUIT\n'); } catch (ex) { } try { self.conn.end(); } catch (ex) { } }
            // Kept in closingRelays until the timer fires (MeshAgent GCs unreferenced timers)
            var child = self.child, key = ++relayCounter;
            var tf = self.tempFile;
            closingRelays[key] = setTimeout(function () { delete closingRelays[key]; try { child.kill(); } catch (ex) { } removeFile(tf); }, 2000);
        }
    };
}

// ------------------------------------------------------------------ SNMP session

function Session(opts) {
    var self = this;
    self.opts = opts;
    self.pending = {};       // reqId -> { cb, deadline, tries, bytes, ip }
    self.nextId = Math.floor(Math.random() * 1000000) + 1;
    // Diagnostics returned with the result, so "nothing found" can be told apart from "nothing answered"
    self.stats = { transport: null, sent: 0, sendErrors: 0, received: 0, decodeErrors: 0, unmatched: 0, socketErrors: [], responders: {} };
    self.onPacket = function (b) {
        var st = self.stats;
        st.received++;
        var m; try { m = decodeMessage(b); } catch (ex) { st.decodeErrors++; return; }
        // Matched by request id only: the reply address format (rinfo) is not the same on every agent platform
        var p = self.pending[m.reqId];
        if (p == null) { st.unmatched++; return; }
        if (!st.responders[p.ip]) st.responders[p.ip] = 0;
        st.responders[p.ip]++;
        delete self.pending[m.reqId];
        safe(function () { p.cb(null, m); });
    };
    self.onError = function (e) { if (self.stats.socketErrors.length < 5) self.stats.socketErrors.push(e); };
    // One ticker per session instead of a timer per request: in MeshAgent clearTimeout() on a fired
    // timer throws, and an exception inside a timer callback makes other timers get lost.
    self.ticker = setInterval(function () {
        if (!self.transport) return;
        var now = Date.now();
        for (var id in self.pending) {
            var p = self.pending[id];
            if (p.deadline > now) continue;
            if (p.tries <= self.opts.retries) { self.send(p); continue; }
            delete self.pending[id];
            (function (p) { safe(function () { p.cb('timeout'); }); })(p);
        }
    }, 100);
}
function safe(f) { try { f(); } catch (ex) { try { console.log('meshmaster-snmp: ' + ex); } catch (e2) { } } }
// Opens the transport: opts.transport 'native' | 'powershell' | 'auto' (PowerShell on Windows, native elsewhere);
// opts.relayCommand overrides the relay process (tests). Falls back to native if the relay does not start.
Session.prototype.bind = function (cb) {
    var self = this, mode = self.opts.transport || 'auto';
    var useRelay = (mode === 'powershell') || (mode === 'auto' && (process.platform === 'win32' || self.opts.relayCommand));
    var native = function (note) {
        if (note) self.onError(note);
        self.transport = new NativeTransport(self.onPacket, self.onError);
        self.stats.transport = 'native';
        self.transport.start(function () { cb(); });
    };
    if (!useRelay) return native();
    var t = new RelayTransport(self.opts.relayCommand || relayCommand, self.onPacket, self.onError);
    self.relay = t;
    t.start(function (err) {
        if (self.closed) return;
        if (err) return native('PowerShell UDP relay: ' + err + ' (koristi se socket agenta)');
        self.transport = t;
        self.stats.transport = 'powershell';
        cb();
    });
};
Session.prototype.close = function () {
    if (this.closed) return;
    this.closed = true;
    try { clearInterval(this.ticker); } catch (ex) { }
    if (this.transport) this.transport.close();
    else if (this.relay) this.relay.close();
    this.pending = {};
};
Session.prototype.send = function (p) {
    p.tries++;
    p.deadline = Date.now() + this.opts.timeout;
    this.stats.sent++;
    try { this.transport.send(p.bytes, this.opts.port, p.ip); } catch (ex) { this.stats.sendErrors++; this.onError(String(ex)); }
};
Session.prototype.request = function (ip, version, pduType, oids, cb) {
    var self = this, id = self.nextId++;
    if (self.nextId > 2000000000) self.nextId = 1;
    var p = { cb: cb, tries: 0, ip: ip, bytes: encodeRequest(version, self.opts.community, pduType, id, oids) };
    self.pending[id] = p;
    self.send(p);
};
// GET returning { oid: value } (missing OIDs are left out)
Session.prototype.get = function (ip, version, oids, cb) {
    this.request(ip, version, 0xA0, oids, function (err, m) {
        if (err) return cb(err);
        if (m.errorStatus !== 0) return cb('snmp error ' + m.errorStatus, m);
        var out = {};
        for (var i = 0; i < m.varbinds.length; i++) if (m.varbinds[i].value !== null && m.varbinds[i].value !== '') out[m.varbinds[i].oid] = m.varbinds[i].value;
        cb(null, out);
    });
};
// v1-safe: GET OIDs one by one (v1 fails the whole request if one OID is missing)
Session.prototype.getEach = function (ip, version, oids, cb) {
    var self = this, out = {}, i = 0;
    var next = function () {
        if (i >= oids.length) return cb(null, out);
        var oid = oids[i++];
        self.get(ip, version, [oid], function (err, r) { if (!err) for (var k in r) out[k] = r[k]; if (err === 'timeout') return cb(null, out); next(); });
    };
    next();
};
// Walk one column with GETNEXT: returns [{ oid, index, value }]
Session.prototype.walk = function (ip, version, column, max, cb) {
    var self = this, out = [], cur = column;
    var step = function () {
        if (out.length >= max) return cb(out);
        self.request(ip, version, 0xA1, [cur], function (err, m) {
            if (err || m.errorStatus !== 0 || !m.varbinds.length) return cb(out);
            var vb = m.varbinds[0];
            if (vb.oid.indexOf(column + '.') !== 0 || vb.tag === 0x82) return cb(out);
            out.push({ oid: vb.oid, index: vb.oid.substring(column.length + 1), value: vb.value, hex: vb.hex });
            cur = vb.oid;
            step();
        });
    };
    step();
};

// ------------------------------------------------------------------ printer scan

function scanHost(s, ipInt, done) {
    var ip = intToIp(ipInt);
    var probe = [O.sysDescr, O.sysObjectID, O.sysName, O.sysLocation, O.hrDeviceType, O.hrDeviceDescr, O.prtSerial, O.prtLifeCount];
    var answered = 0, v2 = null, v1 = null, v2err = false, finished = false;
    // Probe with v2c (all OIDs) and v1 (sysDescr only) at the same time; prefer v2c.
    var check = function () {
        if (finished || answered < 2) return;
        finished = true;
        if (v2) return details(s, ip, 1, v2, done);
        if (v1) return s.getEach(ip, 0, probe.slice(1), function (err, r) { for (var k in r) v1[k] = r[k]; details(s, ip, 0, v1, done); });
        // v2c answered with an error (some devices reject a multi-OID request): ask one OID at a time
        if (v2err) return s.getEach(ip, 1, probe, function (err, r) { var n = 0; for (var k in r) n++; if (!n) return done(null); details(s, ip, 1, r, done); });
        done(null);
    };
    s.get(ip, 1, probe, function (err, r) { answered++; if (!err) v2 = r; else if (err !== 'timeout') v2err = true; check(); });
    s.get(ip, 0, [O.sysDescr], function (err, r) { answered++; if (!err) v1 = r; check(); });
}

function details(s, ip, version, r, done) {
    var dev = { ip: ip, snmpVersion: version === 1 ? 'v2c' : 'v1', sysDescr: r[O.sysDescr] || null, sysObjectID: r[O.sysObjectID] || null, sysName: r[O.sysName] || null, location: r[O.sysLocation] || null };
    var isPrinter = (r[O.hrDeviceType] === HR_PRINTER) || (r[O.prtLifeCount] != null) || (r[O.prtSerial] != null);
    if (!isPrinter) { done(dev); return; }
    dev.printer = true;
    dev.model = r[O.hrDeviceDescr] || null;
    dev.serial = r[O.prtSerial] || null;
    dev.pageCount = (typeof r[O.prtLifeCount] === 'number') ? r[O.prtLifeCount] : null;
    var steps = [
        function (next) { s.walk(ip, version, O.colLifeCount, 8, function (rows) { if (rows.length > 1) dev.markers = rows.map(function (x) { return x.value; }); if (dev.pageCount == null && rows.length) dev.pageCount = rows[0].value; next(); }); },
        function (next) {
            s.walk(ip, version, O.colSupplyDescr, 16, function (d) {
                if (!d.length) return next();
                s.walk(ip, version, O.colSupplyMax, 16, function (mx) {
                    s.walk(ip, version, O.colSupplyLevel, 16, function (lv) {
                        var byIdx = function (rows) { var o = {}; for (var i = 0; i < rows.length; i++) o[rows[i].index] = rows[i].value; return o; };
                        var mo = byIdx(mx), lo = byIdx(lv);
                        dev.supplies = d.map(function (x) {
                            var max = mo[x.index], lvl = lo[x.index], pct = null;
                            if (typeof max === 'number' && typeof lvl === 'number' && max > 0 && lvl >= 0) pct = Math.round(lvl * 100 / max);
                            return { name: x.value, level: (typeof lvl === 'number') ? lvl : null, max: (typeof max === 'number') ? max : null, percent: pct };
                        });
                        next();
                    });
                });
            });
        },
        function (next) { s.walk(ip, version, O.colIfPhys, 4, function (rows) { for (var i = 0; i < rows.length; i++) { var h = rows[i].hex; if (h && /^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(h) && h !== '00:00:00:00:00:00') { dev.mac = h; break; } } next(); }); },
        function (next) {
            if (dev.serial || version !== 1) return next();
            s.get(ip, 1, VENDOR_SERIALS, function (err, v) { if (!err) for (var i = 0; i < VENDOR_SERIALS.length; i++) if (v[VENDOR_SERIALS[i]]) { dev.serial = v[VENDOR_SERIALS[i]]; break; } next(); });
        }
    ];
    var i = 0;
    var run = function () { if (i >= steps.length) return done(dev); steps[i++](run); };
    run();
}

function scan(options, callback) {
    var opts = {
        community: (options && options.community) || 'public',
        port: (options && options.port) || 161,
        timeout: (options && options.timeout) || 1500,
        retries: (options && options.retries != null) ? options.retries : 1,
        concurrency: (options && options.concurrency) || 64,
        maxHosts: (options && options.maxHosts) || 4096,
        transport: (options && options.transport) || 'auto',
        relayCommand: (options && options.relayCommand) || null
    };
    var result = { started: Date.now(), printers: [], others: [], notes: [] };
    var rangeText = options && options.ranges ? String(options.ranges).trim() : '';
    if (!rangeText) { var lr = localRanges(); rangeText = lr.text; result.notes = result.notes.concat(lr.notes); result.auto = true; }
    if (!rangeText) { result.error = 'Nije pronađena lokalna IPv4 mreža; zadajte raspon ručno.'; return callback(result); }
    var pr = parseRanges(rangeText, opts.maxHosts);
    if (pr.error) { result.error = pr.error; return callback(result); }
    result.ranges = pr.ranges;
    result.scanned = pr.list.length;

    var s = new Session(opts), sid = ++sessionCounter;
    activeSessions[sid] = { session: s, result: result };
    s.bind(function () {
        var idx = 0, active = 0, doneCount = 0;
        var pump = function () {
            while (active < opts.concurrency && idx < pr.list.length) {
                active++;
                scanHost(s, pr.list[idx++], function (dev) {
                    active--; doneCount++;
                    if (dev) { if (dev.printer) { delete dev.printer; result.printers.push(dev); } else if (result.others.length < 200) result.others.push({ ip: dev.ip, sysName: dev.sysName, sysDescr: dev.sysDescr }); }
                    if (doneCount >= pr.list.length) {
                        var st = s.stats, resp = [];
                        for (var rip in st.responders) resp.push(rip);
                        resp.sort(function (a, b) { return ipToInt(a) - ipToInt(b); });
                        result.stats = { relay: (s.transport && s.transport.relayStats) || null, transport: st.transport, sent: st.sent, sendErrors: st.sendErrors, received: st.received, decodeErrors: st.decodeErrors, unmatched: st.unmatched, socketErrors: st.socketErrors, responders: resp.slice(0, 100), responderCount: resp.length };
                        s.close();
                        delete activeSessions[sid];
                        result.durationMs = Date.now() - result.started;
                        result.printers.sort(function (a, b) { return ipToInt(a.ip) - ipToInt(b.ip); });
                        callback(result);
                    } else pump();
                });
            }
        };
        if (pr.list.length === 0) { s.close(); delete activeSessions[sid]; return callback(result); }
        pump();
    });
}

module.exports = { b64enc: b64enc, b64dec: b64dec, RELAY_PS: RELAY_PS, scan: scan, parseRanges: parseRanges, localRanges: localRanges, encodeRequest: encodeRequest, decodeMessage: decodeMessage, encOid: encOid, encInt: encInt, encStr: encStr, seq: seq, tlv: tlv, intToIp: intToIp, ipToInt: ipToInt, OIDS: O };
