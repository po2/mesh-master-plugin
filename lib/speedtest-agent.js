/**
 * Speedtest - the PowerShell side (Windows only).
 *
 * Files on the computer (C:\ProgramData\MeshMaster\speedtest, only SYSTEM and Administrators may access it):
 *   runner.ps1     run every 5 minutes by the scheduled task "MeshMaster Speedtest" (as SYSTEM): runs the tests
 *                  that are due, one after another, and appends one JSON line per measurement to results.jsonl
 *   config.json    { key, meshUrl, tests: [ { id, type, interval, until, next, ...params } ] }
 *   results.jsonl  {"t":"2026-12-08T10:00:00.000Z","id":"...","type":"ookla","ok":true,"down":93.1,...}
 *   runner.log     errors of the runner itself
 *   bin\speedtest.exe  Ookla Speedtest CLI (winget, else downloaded from the MeshCentral server)
 *
 * ctlScript(params) builds the script the plugin runs through the agent (setup / status / results / stop).
 * It prints one line "MMST <json>" and, for "results", "MMRS <gzip+base64 of the result lines>".
 *
 * Note: the PowerShell code is inside JS template literals, so it must not contain backticks or "${".
 */
"use strict";

const TASKFUNCS = String.raw`
# --- scheduled task: only "\MeshMaster Speedtest" (root folder) that runs this runner.ps1 is ours ---
# Native programs run with ErrorActionPreference Continue: in Windows PowerShell 5.1 "Stop" turns any
# stderr line of a redirected native command into a terminating error.
function Native($block) { $ErrorActionPreference = 'Continue'; & $block }
function TaskActionText($t) { return ((@($t.Actions) | ForEach-Object { [string]$_.Execute + ' ' + [string]$_.Arguments }) -join ' | ') }
function IsOurs([string]$text) { return ($text.IndexOf($Runner, [StringComparison]::OrdinalIgnoreCase) -ge 0) }
# $null = no task with that name in the root folder, else @{ ours; action; task }
function FindTask {
    if (Get-Command Get-ScheduledTask -ErrorAction SilentlyContinue) {
        $t = @(Get-ScheduledTask -TaskName $TaskName -TaskPath '\' -ErrorAction SilentlyContinue) | Select-Object -First 1
        if ($t -eq $null) { return $null }
        $a = TaskActionText $t
        return @{ ours = (IsOurs $a); action = $a; task = $t }
    }
    $xml = Native { schtasks.exe /Query /TN ('\' + $TaskName) /XML 2>$null }
    if (($LASTEXITCODE -ne 0) -or (-not $xml)) { return $null }
    $x = [xml]((@($xml) | ForEach-Object { [string]$_ }) -join [string][char]10)
    $a = (@($x.Task.Actions.Exec) | ForEach-Object { [string]$_.Command + ' ' + [string]$_.Arguments }) -join ' | '
    return @{ ours = (IsOurs $a); action = $a; task = $null }
}
function ForeignMsg($f) { return ('U Task Scheduleru postoji zadatak "' + $TaskName + '" koji nije od Mesh Mastera (pokreće: ' + $f.action + '). Nisam ga dirao.') }
# Deletes the task only if it is ours. Returns $null, or a message when another task has the name.
function RemoveTask {
    $f = FindTask
    if ($f -eq $null) { return $null }
    if (-not $f.ours) { return (ForeignMsg $f) }
    if ($f.task -ne $null) { Unregister-ScheduledTask -InputObject $f.task -Confirm:$false -ErrorAction Stop }
    else { Native { schtasks.exe /Delete /TN ('\' + $TaskName) /F 2>&1 } | Out-Null }
    return $null
}
`;

const RUNNER = String.raw`
# Mesh Master speedtest runner - started by the scheduled task "MeshMaster Speedtest" every 5 minutes.
$ErrorActionPreference = 'Stop'
$Dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$CfgFile = Join-Path $Dir 'config.json'
$ResFile = Join-Path $Dir 'results.jsonl'
$LogFile = Join-Path $Dir 'runner.log'
$TaskName = 'MeshMaster Speedtest'
$Runner = Join-Path $Dir 'runner.ps1'
$Utf8 = New-Object System.Text.UTF8Encoding($false)
$NL = [string][char]10

function Log($m) {
    try {
        if ((Test-Path $LogFile) -and ((Get-Item $LogFile).Length -gt 1MB)) { Move-Item $LogFile ($LogFile + '.1') -Force }
        [IO.File]::AppendAllText($LogFile, (Get-Date).ToString('s') + ' ' + $m + $NL, $Utf8)
    } catch { }
}
function Iso([DateTime]$d) { return $d.ToUniversalTime().ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", [Globalization.CultureInfo]::InvariantCulture) }
function ParseIso($s) {
    if ($s -is [DateTime]) { return $s.ToUniversalTime() }
    return [DateTime]::Parse([string]$s, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::RoundtripKind).ToUniversalTime()
}
function R2($v) { if ($v -eq $null) { return $null }; return [Math]::Round([double]$v, 2) }

function TrustAll($req) {
    # MeshCentral often has a self-signed certificate: accepted for the "Mesh server" test only
    if (-not ('MMSpeedTrust' -as [type])) {
        Add-Type -TypeDefinition 'using System.Net; using System.Net.Security; using System.Security.Cryptography.X509Certificates; public static class MMSpeedTrust { static bool Ok(object s, X509Certificate c, X509Chain ch, SslPolicyErrors e) { return true; } public static void Set(HttpWebRequest r) { r.ServerCertificateValidationCallback = Ok; } }'
    }
    [MMSpeedTrust]::Set($req)
}

function NewReq($url, $insecure) {
    $req = [Net.HttpWebRequest]::Create($url)
    $req.Timeout = 60000
    $req.ReadWriteTimeout = 60000
    $req.UserAgent = 'MeshMaster-Speedtest'
    $req.KeepAlive = $false
    if ($insecure) { TrustAll $req }
    return $req
}

function HttpError($e) {
    $x = $e.Exception
    while ($x.InnerException -ne $null -and -not ($x -is [Net.WebException])) { $x = $x.InnerException }
    if ($x -is [Net.WebException] -and $x.Response -ne $null) {
        $code = [int]$x.Response.StatusCode
        if ($code -eq 503) { return 'BUSY' }
        return 'HTTP ' + $code + ' ' + $x.Response.StatusDescription
    }
    return $x.Message
}

function HttpDown($url, [long]$maxBytes, $insecure) {
    $req = NewReq $url $insecure
    $sw = [Diagnostics.Stopwatch]::StartNew()
    $resp = $req.GetResponse()
    $ttfb = $sw.Elapsed.TotalMilliseconds
    $s = $resp.GetResponseStream()
    $buf = New-Object byte[] 65536
    [long]$total = 0
    $t0 = $sw.Elapsed.TotalSeconds
    while ($true) {
        $n = $s.Read($buf, 0, $buf.Length)
        if ($n -le 0) { break }
        $total += $n
        if (($maxBytes -gt 0) -and ($total -ge $maxBytes)) { break }
    }
    $sec = $sw.Elapsed.TotalSeconds - $t0
    try { $resp.Close() } catch { }
    if ($total -le 0) { throw 'Server nije poslao podatke' }
    return @{ bytes = $total; mbps = ($total * 8 / [Math]::Max($sec, 0.001) / 1000000); ttfb = $ttfb }
}

function HttpUp($url, [long]$bytes, $insecure) {
    $req = NewReq $url $insecure
    $req.Method = 'POST'
    $req.ContentType = 'application/octet-stream'
    $req.ContentLength = $bytes
    $req.AllowWriteStreamBuffering = $false
    $buf = New-Object byte[] 65536
    (New-Object Random).NextBytes($buf)
    $sw = [Diagnostics.Stopwatch]::StartNew()
    $s = $req.GetRequestStream()
    [long]$left = $bytes
    while ($left -gt 0) {
        $n = [int][Math]::Min($left, $buf.Length)
        $s.Write($buf, 0, $n)
        $left -= $n
    }
    $s.Close()
    $resp = $req.GetResponse()
    $sec = $sw.Elapsed.TotalSeconds
    try { $resp.Close() } catch { }
    return @{ bytes = $bytes; mbps = ($bytes * 8 / [Math]::Max($sec, 0.001) / 1000000) }
}

function PingStats($target, [int]$count) {
    $pg = New-Object Net.NetworkInformation.Ping
    $times = @(); $lost = 0
    for ($i = 0; $i -lt $count; $i++) {
        try { $r = $pg.Send($target, 2000); if ($r.Status -eq 'Success') { $times += [double]$r.RoundtripTime } else { $lost++ } } catch { $lost++ }
        Start-Sleep -Milliseconds 200
    }
    $o = @{ loss = (100.0 * $lost / $count); ping = $null; jit = $null }
    if ($times.Count -gt 0) {
        $o.ping = ($times | Measure-Object -Average).Average
        if ($times.Count -gt 1) { $d = 0.0; for ($i = 1; $i -lt $times.Count; $i++) { $d += [Math]::Abs($times[$i] - $times[$i - 1]) }; $o.jit = $d / ($times.Count - 1) } else { $o.jit = 0 }
    }
    return $o
}

function NetInfo {
    $r = @{ net = $null; ip = $null; ssid = $null; sig = $null }
    try {
        $route = Get-NetRoute -DestinationPrefix '0.0.0.0/0' -ErrorAction Stop | Sort-Object { $_.RouteMetric + $_.InterfaceMetric } | Select-Object -First 1
        $ad = Get-NetAdapter -InterfaceIndex $route.ifIndex -ErrorAction Stop
        $pm = [string]$ad.PhysicalMediaType
        if ($pm -match '802\.11|Wireless|WiFi|Wi-Fi') { $r.net = 'wifi' } elseif ($pm -match '802\.3') { $r.net = 'lan' } elseif ($pm) { $r.net = $pm } else { $r.net = [string]$ad.InterfaceDescription }
        $ipa = Get-NetIPAddress -InterfaceIndex $route.ifIndex -AddressFamily IPv4 -ErrorAction Stop | Select-Object -First 1
        $r.ip = [string]$ipa.IPAddress
    } catch { }
    if ($r.net -eq 'wifi') {
        try {
            foreach ($l in (netsh.exe wlan show interfaces)) {
                if ($l -match '^\s*SSID\s*:\s*(.+)$') { $r.ssid = $Matches[1].Trim() }
                elseif ($l -match '^\s*Sign\w*\s*:\s*(\d+)\s*%') { $r.sig = [int]$Matches[1] }
            }
        } catch { }
    }
    return $r
}

function OoklaExe {
    $p = Join-Path $Dir 'bin\speedtest.exe'
    if (Test-Path $p) { return $p }
    $p = Join-Path $env:ProgramFiles 'WinGet\Links\speedtest.exe'
    if (Test-Path $p) { return $p }
    return $null
}

function RunOokla($t, $row) {
    $exe = OoklaExe
    if ($exe -eq $null) { throw 'Ookla speedtest.exe nije instaliran' }
    $psi = New-Object Diagnostics.ProcessStartInfo
    $psi.FileName = $exe
    $a = '--accept-license --accept-gdpr --format=json --progress=no'
    if ($t.serverId) { $a += ' --server-id=' + [int]$t.serverId }
    $psi.Arguments = $a
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.CreateNoWindow = $true
    $p = [Diagnostics.Process]::Start($psi)
    $outT = $p.StandardOutput.ReadToEndAsync()
    $errT = $p.StandardError.ReadToEndAsync()
    if (-not $p.WaitForExit(180000)) { try { $p.Kill() } catch { }; throw 'Ookla: isteklo vrijeme (180 s)' }
    $res = $null; $msgs = @()
    foreach ($l in (($outT.Result + $NL + $errT.Result) -split '\r?\n')) {
        $l = $l.Trim()
        if (-not $l.StartsWith('{')) { if ($l) { $msgs += $l }; continue }
        try { $j = ConvertFrom-Json $l } catch { continue }
        if ($j.type -eq 'result') { $res = $j } elseif ($j.message) { $msgs += [string]$j.message }
    }
    if ($res -eq $null) { if ($msgs.Count -gt 0) { throw ('Ookla: ' + ($msgs -join ' | ')) }; throw ('Ookla: nema rezultata (izlazni kod ' + $p.ExitCode + ')') }
    $row.down = R2 ($res.download.bandwidth * 8 / 1000000)
    $row.up = R2 ($res.upload.bandwidth * 8 / 1000000)
    $row.ping = R2 $res.ping.latency
    $row.jit = R2 $res.ping.jitter
    if ($res.packetLoss -ne $null) { $row.loss = R2 $res.packetLoss }
    $row.srv = ([string]$res.server.name + ' (' + [string]$res.server.location + ')')
    $row.isp = [string]$res.isp
    if ($res.result.url) { $row.url = [string]$res.result.url }
}

function MeshUrl($cfg, $what) {
    $u = [string]$cfg.meshUrl
    if (-not $u.EndsWith('/')) { $u += '/' }
    return $u + $what + '?key=' + [Uri]::EscapeDataString([string]$cfg.key)
}

# Mesh server: busy (too many tests at once) -> one more try after a short pause
function MeshTry($f) {
    for ($i = 0; $i -lt 3; $i++) {
        try { return (& $f) } catch { $m = HttpError $_; if ($m -ne 'BUSY' -or $i -eq 2) { if ($m -eq 'BUSY') { $m = 'Mesh server je zauzet (previše istovremenih testova)' }; throw $m } }
        Start-Sleep -Seconds (10 + (Get-Random -Maximum 20))
    }
}

function RunMesh($t, $cfg, $row) {
    $mb = [int]$t.size
    $best = $null
    for ($i = 0; $i -lt 3; $i++) {
        $u = MeshUrl $cfg 'ping'
        $sw = [Diagnostics.Stopwatch]::StartNew()
        MeshTry { $r = NewReq $u $true; $x = $r.GetResponse(); $x.Close() } | Out-Null
        $ms = $sw.Elapsed.TotalMilliseconds
        if ($best -eq $null -or $ms -lt $best) { $best = $ms }
    }
    $row.ping = R2 $best
    $u = (MeshUrl $cfg 'down') + '&size=' + $mb
    $d = MeshTry { HttpDown $u 0 $true }
    $row.down = R2 $d.mbps
    $u = MeshUrl $cfg 'up'
    $up = MeshTry { HttpUp $u ([long]$mb * 1MB) $true }
    $row.up = R2 $up.mbps
    $row.srv = [string]$cfg.meshUrl
}

function RunTest($t, $cfg) {
    $row = [ordered]@{ t = (Iso ([DateTime]::UtcNow)); id = [string]$t.id; type = [string]$t.type; ok = $true }
    $sw = [Diagnostics.Stopwatch]::StartNew()
    try {
        switch ([string]$t.type) {
            'ookla' { RunOokla $t $row }
            'mesh' { RunMesh $t $cfg $row }
            'ping' { $p = PingStats ([string]$t.target) ([int]$t.count); $row.ping = R2 $p.ping; $row.jit = R2 $p.jit; $row.loss = R2 $p.loss; $row.srv = [string]$t.target; if ($p.ping -eq $null) { $row.ok = $false; $row.err = 'Nema odgovora na ping' } }
            'httpdown' { try { $d = HttpDown ([string]$t.url) ([long]$t.size * 1MB) $false } catch { throw (HttpError $_) }; $row.down = R2 $d.mbps; $row.ping = R2 $d.ttfb; $row.srv = [string]$t.url }
            'httpup' { try { $d = HttpUp ([string]$t.url) ([long]$t.size * 1MB) $false } catch { throw (HttpError $_) }; $row.up = R2 $d.mbps; $row.srv = [string]$t.url }
            default { throw ('Nepoznata vrsta testa ' + $t.type) }
        }
    } catch {
        $row.ok = $false
        $m = [string]$_
        if ($_.Exception -ne $null -and $_.Exception.Message) { $m = $_.Exception.Message }
        $row.err = $m
    }
    $row.sec = R2 $sw.Elapsed.TotalSeconds
    $n = NetInfo
    foreach ($k in @('net', 'ip', 'ssid', 'sig')) { if ($n[$k] -ne $null) { $row[$k] = $n[$k] } }
    [IO.File]::AppendAllText($ResFile, (ConvertTo-Json -InputObject $row -Compress) + $NL, $Utf8)
}

__TASKFUNCS__
# --------------------------------------------------------------------------- main
$mutex = New-Object Threading.Mutex($false, 'Global\MeshMasterSpeedtest')
$got = $false
try { $got = $mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $got = $true }
if (-not $got) { Log 'Prethodno pokretanje još traje, preskačem.'; exit 0 }
try {
    try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor 3072 } catch { }
    if (-not (Test-Path $CfgFile)) { Log 'Nema config.json, uklanjam zadatak.'; $m = RemoveTask; if ($m) { Log $m }; exit 0 }
    $cfg = [IO.File]::ReadAllText($CfgFile) | ConvertFrom-Json
    $now = [DateTime]::UtcNow
    $active = @(@($cfg.tests) | Where-Object { $_ -ne $null -and (ParseIso $_.until) -gt $now })
    if ($active.Count -eq 0) { Log 'Svi testovi su istekli, uklanjam zadatak.'; $m = RemoveTask; if ($m) { Log $m }; exit 0 }
    $first = $true
    foreach ($t in $active) {
        if ((ParseIso $t.next) -gt [DateTime]::UtcNow.AddSeconds(60)) { continue }
        if ((ParseIso $t.until) -le [DateTime]::UtcNow) { continue }
        if (-not $first) { Start-Sleep -Seconds 5 }   # small gap between tests
        $first = $false
        try { RunTest $t $cfg } catch { Log ('Test ' + $t.id + ': ' + $_) }
        $n = ParseIso $t.next
        while ($n -le [DateTime]::UtcNow) { $n = $n.AddMinutes([int]$t.interval) }
        $t.next = Iso $n
        [IO.File]::WriteAllText($CfgFile, (ConvertTo-Json -InputObject $cfg -Depth 6), $Utf8)
    }
} catch {
    Log ('Greška: ' + $_)
} finally {
    try { $mutex.ReleaseMutex() } catch { }
}
`.split('__TASKFUNCS__').join(TASKFUNCS);

// params (from the server): { action, key, meshUrl, toolUrl, tests, testIds, deleteData, since, max }
// The parameters go in as base64 JSON, so nothing in them can break the script.
const CTL = String.raw`
$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }
$P = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('__PARAMS__')) | ConvertFrom-Json
$Dir = Join-Path $env:ProgramData 'MeshMaster\speedtest'
$CfgFile = Join-Path $Dir 'config.json'
$ResFile = Join-Path $Dir 'results.jsonl'
$Runner = Join-Path $Dir 'runner.ps1'
$TaskName = 'MeshMaster Speedtest'
$Utf8 = New-Object System.Text.UTF8Encoding($false)
$out = [ordered]@{ ok = $true; warnings = @() }

function Iso([DateTime]$d) { return $d.ToUniversalTime().ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", [Globalization.CultureInfo]::InvariantCulture) }
function ParseIso($s) {
    if ($s -is [DateTime]) { return $s.ToUniversalTime() }
    return [DateTime]::Parse([string]$s, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::RoundtripKind).ToUniversalTime()
}
function Emit { Write-Output ('MMST ' + (ConvertTo-Json -InputObject $out -Compress -Depth 6)) }
function ReadCfg { if (Test-Path $CfgFile) { return ([IO.File]::ReadAllText($CfgFile) | ConvertFrom-Json) }; return $null }
function SaveCfg($c) { [IO.File]::WriteAllText($CfgFile, (ConvertTo-Json -InputObject $c -Depth 6), $Utf8) }

function Lock {
    $script:mutex = New-Object Threading.Mutex($false, 'Global\MeshMasterSpeedtest')
    try { if (-not $script:mutex.WaitOne(150000)) { throw 'Test upravo traje predugo, pokušajte ponovno za nekoliko minuta.' } } catch [Threading.AbandonedMutexException] { }
}
function Unlock { try { $script:mutex.ReleaseMutex() } catch { } }

__TASKFUNCS__
function RegisterTask([DateTime]$untilUtc) {
    $f = FindTask
    if (($f -ne $null) -and (-not $f.ours)) { throw (ForeignMsg $f) }
    $ps = Join-Path $env:windir 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $arg = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $Runner + '"'
    try {
        $start = (Get-Date).AddMinutes(1)
        $dur = $untilUtc - [DateTime]::UtcNow + (New-TimeSpan -Days 1)
        $trigger = New-ScheduledTaskTrigger -Once -At $start -RepetitionInterval (New-TimeSpan -Minutes 5) -RepetitionDuration $dur
        $action = New-ScheduledTaskAction -Execute $ps -Argument $arg
        $principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
        $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Hours 1)
        Register-ScheduledTask -TaskName $TaskName -TaskPath '\' -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Description 'Mesh Master: mjerenje brzine veze (MeshCentral plugin)' -Force | Out-Null
    } catch {
        $e1 = [string]$_
        # older Windows without the ScheduledTasks module (the paths have no spaces, so no quotes are needed)
        $tr = $ps + ' -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File ' + $Runner
        $r = Native { schtasks.exe /Create /TN ('\' + $TaskName) /SC MINUTE /MO 5 /RU SYSTEM /RL HIGHEST /F /TR $tr 2>&1 }
        if ($LASTEXITCODE -ne 0) { throw ('Ne mogu napraviti zakazani zadatak: ' + $e1 + ' / ' + ($r -join ' ')) }
    }
}

function TaskInfo {
    $o = [ordered]@{ exists = $false }
    $f = $null
    try { $f = FindTask } catch { }
    if ($f -eq $null) { return $o }
    $o.exists = $true
    $o.ours = [bool]$f.ours
    if (-not $f.ours) { $o.foreign = $f.action; return $o }
    if ($f.task -ne $null) {
        $o.state = [string]$f.task.State
        try {
            $i = Get-ScheduledTaskInfo -InputObject $f.task -ErrorAction Stop
            if ($i.LastRunTime -and $i.LastRunTime.Year -gt 2000) { $o.lastRun = Iso $i.LastRunTime }
            if ($i.NextRunTime -and $i.NextRunTime.Year -gt 2000) { $o.nextRun = Iso $i.NextRunTime }
            $o.lastResult = $i.LastTaskResult
        } catch { }
    }
    return $o
}

function FindOokla {
    $p = Join-Path $Dir 'bin\speedtest.exe'
    if (Test-Path $p) { return $p }
    return $null
}

# Ookla Speedtest CLI: winget first (as SYSTEM winget is not on the PATH), else from the MeshCentral server
function InstallOokla {
    $bin = Join-Path $Dir 'bin'
    New-Item -ItemType Directory -Force -Path $bin | Out-Null
    $dest = Join-Path $bin 'speedtest.exe'
    $errs = @()
    try {
        $wg = Get-ChildItem (Join-Path $env:ProgramFiles 'WindowsApps') -Filter 'Microsoft.DesktopAppInstaller_*_x64__8wekyb3d8bbwe' -Directory -ErrorAction Stop | Sort-Object Name -Descending | ForEach-Object { Join-Path $_.FullName 'winget.exe' } | Where-Object { Test-Path $_ } | Select-Object -First 1
        if (-not $wg) { $c = Get-Command winget.exe -ErrorAction SilentlyContinue; if ($c) { $wg = $c.Source } }
        if (-not $wg) { throw 'winget nije pronađen' }
        $r = Native { & $wg install --id Ookla.Speedtest.CLI --exact --scope machine --silent --accept-package-agreements --accept-source-agreements 2>&1 }
        $found = @(@((Join-Path $env:ProgramFiles 'WinGet\Links\speedtest.exe')) | Where-Object { Test-Path $_ })
        if ($found.Count -eq 0) { $found = @(Get-ChildItem (Join-Path $env:ProgramFiles 'WinGet\Packages') -Filter speedtest.exe -Recurse -ErrorAction SilentlyContinue | ForEach-Object { $_.FullName }) }
        if ($found.Count -eq 0) { throw ('winget instalacija nije uspjela (kod ' + $LASTEXITCODE + '): ' + ((@($r) | Select-Object -Last 3) -join ' ')) }
        $src = (Get-Item $found[0]).FullName
        try { $tgt = (Get-Item $src).Target; if ($tgt) { $src = @($tgt)[0] } } catch { }
        Copy-Item $src $dest -Force
        return 'winget'
    } catch { $errs += ('winget: ' + $_) }
    try {
        if (-not $P.toolUrl) { throw 'nije zadan' }
        try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor 3072 } catch { }
        if (-not ('MMSpeedTrust' -as [type])) {
            Add-Type -TypeDefinition 'using System.Net; using System.Net.Security; using System.Security.Cryptography.X509Certificates; public static class MMSpeedTrust { static bool Ok(object s, X509Certificate c, X509Chain ch, SslPolicyErrors e) { return true; } public static void Set(HttpWebRequest r) { r.ServerCertificateValidationCallback = Ok; } }'
        }
        $req = [Net.HttpWebRequest]::Create([string]$P.toolUrl)
        [MMSpeedTrust]::Set($req)
        $req.Timeout = 120000
        $resp = $req.GetResponse()
        $fs = [IO.File]::Create($dest + '.tmp')
        try { $resp.GetResponseStream().CopyTo($fs) } finally { $fs.Close(); $resp.Close() }
        Move-Item ($dest + '.tmp') $dest -Force
        return 'server'
    } catch {
        $m = [string]$_
        if ($m -match '\(404\)') { $m = 'speedtest.exe nije postavljen na MeshCentral server (tab Speedtest)' }
        $errs += ('MeshCentral server: ' + $m)
    }
    throw ($errs -join '; ')
}

function Status {
    $cfg = ReadCfg
    $out.tests = @()
    if ($cfg -ne $null) { $out.tests = @(@($cfg.tests) | Where-Object { $_ -ne $null }) }
    $out.task = TaskInfo
    $out.ookla = [bool](FindOokla)
    $out.count = 0
    if (Test-Path $ResFile) {
        $n = 0; $lastLine = $null
        foreach ($l in [IO.File]::ReadLines($ResFile)) { if ($l.StartsWith('{')) { $n++; $lastLine = $l } }
        $out.count = $n
        if ($lastLine) { $out.last = $lastLine }
        $out.bytes = (Get-Item $ResFile).Length
    }
    $out.now = Iso ([DateTime]::UtcNow)
}

function Gz([string]$s) {
    $ms = New-Object IO.MemoryStream
    $gz = New-Object IO.Compression.GZipStream($ms, [IO.Compression.CompressionMode]::Compress)
    $b = $Utf8.GetBytes($s)
    $gz.Write($b, 0, $b.Length)
    $gz.Close()
    return [Convert]::ToBase64String($ms.ToArray())
}

try {
    if ($PSVersionTable.PSVersion.Major -lt 3) { throw 'Potreban je PowerShell 3.0 ili noviji (Windows 8 / Server 2012 ili noviji, ili WMF 3+).' }
    switch ([string]$P.action) {
        'setup' {
            New-Item -ItemType Directory -Force -Path $Dir | Out-Null
            # The runner runs as SYSTEM: only SYSTEM and Administrators may change these files
            Native { & icacls.exe $Dir /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' 2>&1 } | Out-Null
            if ($LASTEXITCODE -ne 0) { throw ('Ne mogu postaviti prava na mapu ' + $Dir) }
            Lock
            try {
                $f = FindTask
                if (($f -ne $null) -and (-not $f.ours)) { throw (ForeignMsg $f) }
                [IO.File]::WriteAllText($Runner, [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('__RUNNER__')), (New-Object System.Text.UTF8Encoding($true)))
                $cfg = ReadCfg
                if ($cfg -eq $null) { $cfg = [pscustomobject]@{ key = ''; meshUrl = ''; tests = @() } }
                $cfg.key = [string]$P.key
                $cfg.meshUrl = [string]$P.meshUrl
                $tests = New-Object System.Collections.ArrayList
                foreach ($t in @($cfg.tests)) { if ($t -ne $null) { [void]$tests.Add($t) } }
                $needOokla = $false
                foreach ($n in @($P.tests)) { if ($n.type -eq 'ookla') { $needOokla = $true } }
                $skipOokla = $false
                if ($needOokla -and -not (FindOokla)) {
                    try { $out.ooklaInstalled = InstallOokla } catch { $skipOokla = $true; $out.warnings += ('Ookla speedtest nije postavljen: ' + $_) }
                }
                $rnd = New-Object Random
                foreach ($n in @($P.tests)) {
                    if ($skipOokla -and $n.type -eq 'ookla') { continue }
                    # the same test again (same type and target): new interval / duration
                    $old = $null
                    foreach ($t in $tests) { if ([string]$t.sig -eq [string]$n.sig) { $old = $t } }
                    $next = Iso ([DateTime]::UtcNow.AddMinutes($rnd.Next(1, [int]$n.interval + 1)))
                    if ($old -ne $null) {
                        $n | Add-Member -NotePropertyName id -NotePropertyValue ([string]$old.id) -Force
                        [void]$tests.Remove($old)
                    }
                    $n | Add-Member -NotePropertyName next -NotePropertyValue $next -Force
                    [void]$tests.Add($n)
                }
                $cfg.tests = @($tests.ToArray())
                SaveCfg $cfg
                $active = @($cfg.tests | Where-Object { (ParseIso $_.until) -gt [DateTime]::UtcNow })
                if ($active.Count -gt 0) {
                    $max = ($active | ForEach-Object { ParseIso $_.until } | Sort-Object -Descending | Select-Object -First 1)
                    RegisterTask $max
                }
            } finally { Unlock }
            Status
        }
        'status' { Status }
        'results' {
            $since = [string]$P.since
            $max = [int]$P.max
            $lines = New-Object System.Collections.ArrayList
            $more = $false
            if (Test-Path $ResFile) {
                foreach ($l in [IO.File]::ReadLines($ResFile)) {
                    if (-not $l.StartsWith('{"t":"') -or $l.Length -lt 30) { continue }
                    if ($since -and ([string]::CompareOrdinal($l.Substring(6, 24), $since) -le 0)) { continue }
                    if ($lines.Count -ge $max) { $more = $true; break }
                    [void]$lines.Add($l)
                }
            }
            $out.rows = $lines.Count
            $out.more = $more
            Status
            Emit
            if ($lines.Count -gt 0) { Write-Output ('MMRS ' + (Gz (($lines.ToArray()) -join [string][char]10))) }
            exit 0
        }
        'stop' {
            if (Test-Path $Dir) {
                Lock
                try {
                    $cfg = ReadCfg
                    $ids = @($P.testIds | Where-Object { $_ })
                    if ($cfg -ne $null) {
                        if ($ids.Count -gt 0) { $cfg.tests = @(@($cfg.tests) | Where-Object { $_ -ne $null -and ($ids -notcontains [string]$_.id) }) } else { $cfg.tests = @() }
                        SaveCfg $cfg
                    }
                    $active = @(); if ($cfg -ne $null) { $active = @(@($cfg.tests) | Where-Object { $_ -ne $null -and (ParseIso $_.until) -gt [DateTime]::UtcNow }) }
                    if ($active.Count -eq 0) { $m = RemoveTask; if ($m) { $out.warnings += $m } }
                } finally { Unlock }
                if ($P.deleteData) {
                    $m = RemoveTask
                    if ($m) { $out.warnings += $m }
                    Remove-Item -Recurse -Force $Dir
                    $parent = Split-Path -Parent $Dir
                    if ((Test-Path $parent) -and -not (Get-ChildItem $parent -Force)) { Remove-Item -Force $parent }
                    $out.deleted = $true
                }
            }
            Status
        }
        default { throw ('Nepoznata akcija ' + $P.action) }
    }
} catch {
    $out.ok = $false
    $out.error = [string]$_
}
Emit
`.split('__TASKFUNCS__').join(TASKFUNCS);

function ctlScript(params) {
    const b64 = Buffer.from(JSON.stringify(params), 'utf8').toString('base64');
    let s = CTL.split('__PARAMS__').join(b64);
    s = s.split('__RUNNER__').join(params.action === 'setup' ? Buffer.from(RUNNER, 'utf8').toString('base64') : '');
    return s;
}

module.exports = { ctlScript, RUNNER, CTL, TASKFUNCS };
