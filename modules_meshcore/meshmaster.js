/**
 * Mesh Master - agent side module (runs inside MeshAgent / Duktape, ES5 only).
 *
 * The server sends:
 *   { action: 'plugin', plugin: 'meshmaster', pluginaction: 'runScript',
 *     reqId: '...', timeout: 60, scripts: { win32: { shell: 'powershell', script: '...' }, linux: {...}, darwin: {...} } }
 *
 * The agent picks the script for its own platform, runs it and replies with:
 *   { action: 'plugin', plugin: 'meshmaster', pluginaction: 'scriptResult',
 *     reqId, platform, shell, exitCode, stdout, stderr, error, durationMs }
 */

var MAX_OUTPUT = 512 * 1024; // Max chars of stdout / stderr sent back to the server

// MeshAgent garbage-collects child process objects nothing refers to (and their events
// never fire), so every running child is kept here until it finishes.
var running = {};

function sendToServer(parent, msg) {
    msg.action = 'plugin';
    msg.plugin = 'meshmaster';
    try { require('MeshAgent').SendCommand(msg); }
    catch (ex) { try { parent.SendCommand(msg); } catch (ex2) { } }
}

function tempDir() {
    if (process.platform == 'win32') { return (process.env['windir'] || 'C:\\Windows') + '\\Temp\\'; }
    return '/tmp/';
}

function scriptExtension(shell) {
    switch (shell) {
        case 'powershell': return '.ps1';
        case 'cmd': return '.bat';
        default: return '.sh';
    }
}

// Returns [ executablePath, argv ] -- MeshAgent's execFile expects argv[0] to be included.
function commandLine(shell, path) {
    var windir = process.env['windir'] || process.env['SystemRoot'] || 'C:\\Windows';
    switch (shell) {
        case 'powershell':
            return [windir + '\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', ['powershell', '-NoProfile', '-NoLogo', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path]];
        case 'cmd':
            return [windir + '\\System32\\cmd.exe', ['cmd', '/c', path]];
        case 'bash':
            return ['/bin/bash', ['bash', path]];
        default:
            return ['/bin/sh', ['sh', path]];
    }
}

function truncate(s) {
    if (s.length > MAX_OUTPUT) { return s.substring(0, MAX_OUTPUT) + '\n...[output truncated]'; }
    return s;
}

function runScript(args, parent) {
    var reqId = args.reqId;
    var started = Date.now();
    var reply = function (r) {
        r.pluginaction = 'scriptResult';
        r.reqId = reqId;
        r.platform = process.platform;
        r.durationMs = Date.now() - started;
        sendToServer(parent, r);
    };

    var def = (args.scripts != null) ? args.scripts[process.platform] : null;
    if (def == null) { reply({ error: 'Nema skripte za platformu ' + process.platform }); return; }
    if ((process.platform == 'win32') && (def.shell != 'powershell') && (def.shell != 'cmd')) { reply({ error: 'Shell ' + def.shell + ' nije podržan na Windowsima' }); return; }
    if ((process.platform != 'win32') && ((def.shell == 'powershell') || (def.shell == 'cmd'))) { reply({ error: 'Shell ' + def.shell + ' nije podržan na ' + process.platform }); return; }

    var fs = require('fs');
    var path = tempDir() + 'meshmaster_' + Math.random().toString(36).substring(2) + scriptExtension(def.shell);
    var content = def.script;
    if (def.shell == 'cmd') { content = '@echo off\r\n' + content.split('\r\n').join('\n').split('\n').join('\r\n'); }
    if (def.shell == 'powershell') { content = '\ufeff' + content; } // UTF-8 BOM so Windows PowerShell 5 reads the file as UTF-8

    try { fs.writeFileSync(path, content); }
    catch (ex) { reply({ error: 'Ne mogu zapisati privremenu skriptu: ' + ex }); return; }

    var cl = commandLine(def.shell, path);
    var child;
    try { child = require('child_process').execFile(cl[0], cl[1], {}); }
    catch (ex) { try { fs.unlinkSync(path); } catch (e) { } reply({ error: 'Ne mogu pokrenuti ' + cl[0] + ': ' + ex }); return; }

    // Keep child + timers referenced in "running" (MeshAgent GCs unreferenced objects).
    var job = { child: child, finished: false, timer: null, flush: null };
    running[reqId] = job;
    child.stdout.str = '';
    child.stderr.str = '';
    child.stdout.on('data', function (c) { this.str += c.toString(); });
    child.stderr.on('data', function (c) { this.str += c.toString(); });

    var timeoutSec = (typeof args.timeout == 'number') ? args.timeout : 60;
    job.timer = setTimeout(function () {
        if (job.finished) return;
        job.finished = true;
        delete running[reqId];
        try { child.kill(); } catch (ex) { }
        try { fs.unlinkSync(path); } catch (ex) { }
        reply({ shell: def.shell, error: 'Isteklo vrijeme (' + timeoutSec + ' s)', stdout: truncate(child.stdout.str), stderr: truncate(child.stderr.str) });
    }, timeoutSec * 1000);

    child.on('exit', function (code) {
        if (job.finished) return;
        job.finished = true;
        try { clearTimeout(job.timer); } catch (ex) { }
        // Give the pipes a moment to deliver the last data chunks
        job.flush = setTimeout(function () {
            delete running[reqId];
            try { fs.unlinkSync(path); } catch (ex) { }
            reply({ shell: def.shell, exitCode: code, stdout: truncate(child.stdout.str), stderr: truncate(child.stderr.str) });
        }, 100);
    });
}

// Scans the local network (or given ranges) for SNMP printers. Result goes back as JSON in stdout.
function snmpScan(args, parent) {
    var reqId = args.reqId, started = Date.now();
    var job = { finished: false, timer: null };
    running[reqId] = job;
    var reply = function (r) {
        if (job.finished) return;
        job.finished = true;
        if (!job.timerFired) { try { clearTimeout(job.timer); } catch (ex) { } } // clearing a fired timer throws in MeshAgent
        delete running[reqId];
        r.pluginaction = 'scriptResult'; r.reqId = reqId; r.platform = process.platform; r.durationMs = Date.now() - started;
        sendToServer(parent, r);
    };
    var timeoutSec = (typeof args.timeout == 'number') ? args.timeout : 300;
    job.timer = setTimeout(function () { job.timerFired = true; reply({ error: 'Isteklo vrijeme skeniranja (' + timeoutSec + ' s)' }); }, timeoutSec * 1000);
    try {
        job.scanner = require('meshmaster-snmp');
        job.scanner.scan(args.options || {}, function (result) {
            if (result.error) reply({ error: result.error });
            else reply({ exitCode: 0, stdout: JSON.stringify(result) });
        });
    } catch (ex) { reply({ error: 'SNMP skeniranje nije uspjelo: ' + ex }); }
}

function consoleaction(args, rights, sessionid, parent) {
    // Invoked from the server ('plugin' action) -> args is the JSON command.
    // Invoked from the agent console ("plugin meshmaster ...") -> args._ holds the words.
    var action = args.pluginaction;
    if ((action == null) && (args['_'] != null)) { action = args['_'][1]; }

    switch (action) {
        case 'runScript':
            runScript(args, parent);
            return;
        case 'snmpScan':
            snmpScan(args, parent);
            return;
        case 'ping':
        case undefined:
            return 'meshmaster agent module OK (' + process.platform + ')';
        default:
            return 'meshmaster: nepoznata akcija ' + action;
    }
}

module.exports = { consoleaction: consoleaction };
