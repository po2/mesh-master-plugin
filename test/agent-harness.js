/**
 * Runs modules_meshcore/meshmaster.js inside a real MeshAgent binary (Duktape runtime).
 * Usage: node test/agent-harness.js /path/to/meshagent
 */
"use strict";
const fs = require('fs'), path = require('path'), os = require('os'), cp = require('child_process');
const agent = process.argv[2];
if (!agent) { console.log('usage: node test/agent-harness.js /path/to/meshagent'); process.exit(2); }
const monitors = require('../tasks/monitors.js');

const snmpMod = fs.readFileSync(path.join(__dirname, '..', 'modules_meshcore', 'meshmaster-snmp.js'), 'utf8');
// In the real core the module is added with addModule(); here it is inlined.
const mod = 'var __snmp = (function () { var module = { exports: {} };\n' + snmpMod + '\nreturn module.exports; })();\n' +
    fs.readFileSync(path.join(__dirname, '..', 'modules_meshcore', 'meshmaster.js'), 'utf8').replace("require('meshmaster-snmp')", '__snmp');
const jobs = [
    { reqId: 'ok', timeout: 10, scripts: { linux: { shell: 'sh', script: 'echo hi; echo err 1>&2; exit 3' } } },
    { reqId: 'bash', timeout: 10, scripts: { linux: { shell: 'bash', script: 'echo "bash ${BASH_VERSION%%.*}"' } } },
    { reqId: 'timeout', timeout: 1, scripts: { linux: { shell: 'sh', script: 'echo before; sleep 5' } } },
    { reqId: 'noplatform', timeout: 5, scripts: { win32: { shell: 'powershell', script: 'x' } } },
    { reqId: 'monitors', timeout: 20, scripts: monitors.scripts },
    { reqId: 'snmp', pluginaction: 'snmpScan', timeout: 20, options: { ranges: '127.0.0.1-127.0.0.6', port: 16161, timeout: 400 } },
    { reqId: 'snmprelay', pluginaction: 'snmpScan', timeout: 20, options: { ranges: '127.0.0.1-127.0.0.6', port: 16161, timeout: 400, relayCommand: [process.execPath, ['node', path.join(__dirname, 'fake-relay.js')]] } },
    { reqId: 'snmpbad', pluginaction: 'snmpScan', timeout: 20, options: { ranges: '10.0.0.0/8' } }
];
const src = 'var module = { exports: {} };\n' + mod + '\n' +
    'var parentMock = { SendCommand: function (m) { console.log("REPLY " + JSON.stringify(m)); } };\n' +
    'var jobs = ' + JSON.stringify(jobs) + ';\n' +
    'for (var i = 0; i < jobs.length; i++) { jobs[i].pluginaction = jobs[i].pluginaction || "runScript"; module.exports.consoleaction(jobs[i], null, null, parentMock); }\n' +
    'var endTimer = setTimeout(function () { process.exit(0); }, 6000);\n';
const file = path.join(os.tmpdir(), 'mm-agent-test.js');
fs.writeFileSync(file, src);
const out = cp.execFileSync(process.execPath, ['-e', `
    const f = require(${JSON.stringify(path.join(__dirname, 'fake-snmp.js'))});
    const s = f.start(16161, () => {
        // async: spawnSync would block this process, and with it the fake SNMP devices
        const c = require('child_process').spawn(${JSON.stringify(agent)}, [${JSON.stringify(file)}]);
        c.stdout.pipe(process.stdout); c.stderr.pipe(process.stderr);
        c.on('exit', () => s.close());
    });`], { encoding: 'utf8', timeout: 40000 });
const replies = {};
for (const line of out.split('\n')) if (line.startsWith('REPLY ')) { const r = JSON.parse(line.substring(6)); replies[r.reqId] = r; }
let fail = 0;
const check = (name, cond, info) => { console.log((cond ? 'ok   ' : 'FAIL ') + name + (cond ? '' : ' ' + JSON.stringify(info))); if (!cond) fail++; };
check('sh exit code + stdout + stderr', replies.ok && replies.ok.exitCode === 3 && replies.ok.stdout === 'hi\n' && replies.ok.stderr === 'err\n', replies.ok);
check('bash', replies.bash && /^bash \d+\n$/.test(replies.bash.stdout), replies.bash);
check('timeout', replies.timeout && /Isteklo/.test(replies.timeout.error) && replies.timeout.stdout === 'before\n', replies.timeout);
check('no script for platform', replies.noplatform && /Nema skripte/.test(replies.noplatform.error), replies.noplatform);
check('monitors script runs', replies.monitors && replies.monitors.exitCode === 0, replies.monitors);
if (replies.monitors) console.log('monitors parsed:', JSON.stringify(monitors.parse(replies.monitors.platform, replies.monitors.stdout)));
const printers = require('../tasks/printers.js');
check('snmp scan in agent runtime', replies.snmp && replies.snmp.exitCode === 0, replies.snmp);
if (replies.snmp) {
    const r = printers.parse(replies.snmp.platform, replies.snmp.stdout);
    console.log('snmp parsed:', JSON.stringify(r.printers.map((p) => [p.ip, p.manufacturer, p.model, p.serial, p.pageCount, p.mac, p.snmpVersion])));
    check('3 printers + 1 other', r.printers.length === 3 && r.others.length === 1, r);
    check('HP details', r.printers[0].serial === 'PHBQK12345' && r.printers[0].pageCount === 48213 && r.printers[0].mac === 'A0:B1:C2:D3:E4:F5' && r.printers[0].location === 'Računovodstvo, 2. kat' && r.printers[0].supplies[0].percent === 37, r.printers[0]);
    check('v1-only printer', r.printers[1].snmpVersion === 'v1' && r.printers[1].pageCount === 120044, r.printers[1]);
    check('vendor serial fallback', r.printers[2].serial === 'VCF8Z00123', r.printers[2]);
}
if (replies.snmprelay) {
    const r = printers.parse(replies.snmprelay.platform, replies.snmprelay.stdout);
    check('snmp via relay process in agent runtime', r.stats.transport === 'powershell' && r.printers.length === 3 && r.printers[2].serial === 'VCF8Z00123', r.stats);
} else check('snmp via relay process in agent runtime', false, 'no reply');
check('snmp range validation', replies.snmpbad && /\/16/.test(replies.snmpbad.error), replies.snmpbad);
check('temp files cleaned', fs.readdirSync('/tmp').filter((f) => f.startsWith('meshmaster_')).length === 0);
process.exit(fail ? 1 : 0);
