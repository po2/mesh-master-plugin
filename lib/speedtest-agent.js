/**
 * Speedtest - the PowerShell side (Windows only).
 *
 * Files on the computer (C:\ProgramData\MeshMaster\speedtest, only SYSTEM and Administrators may access it):
 *   runner.ps1     run every 5 minutes by the scheduled task "\MeshMaster Speedtest" (as SYSTEM): runs the speed
 *                  tests that are due, one after another, and appends one JSON line per measurement to results.jsonl
 *   pinger.ps1     continuous ping (scheduled task "\MeshMaster Ping": at startup and every 5 minutes, one
 *                  instance): one ping per second to every ping target for the whole period; writes to ping.jsonl
 *                  one line per minute ("pingm": sent, lost, avg/min/max, jitter) and one per outage (3 or more
 *                  lost pings in a row: from, to, seconds), and ping-state.json every 10 s
 *   config.json    { key, meshUrl, tests: [ { id, type, interval, until, next, ...params } ] }
 *   results.jsonl  {"t":"2026-12-08T10:00:00.000Z","id":"...","type":"ookla","ok":true,"down":93.1,...}
 *   ping.jsonl     {"t":"<written>","id":"...","type":"pingm","m":"<minute>","n":60,"lost":0,"avg":14.2,...}
 *                  {"t":"<written>","id":"...","type":"outage","from":"...","to":"...","dur":12.0}
 *   speedtest.busy exists while a speed test runs (the minutes of the ping are marked "load")
 *   runner.log, ping.log   errors of the scripts themselves
 *   bin\speedtest.exe  Ookla Speedtest CLI (winget, else downloaded from the MeshCentral server)
 * In both .jsonl files "t" is the time the line was written, so the files are in order of "t".
 *
 * ctlScript(params) builds the script the plugin runs through the agent (setup / status / results / stop).
 * It prints one line "MMST <json>" and, for "results", "MMRS <gzip+base64 of results.jsonl lines>" and
 * "MMRP <gzip+base64 of ping.jsonl lines>".
 *
 * Note: the PowerShell code is inside JS template literals, so it must not contain backticks or "${".
 */
"use strict";

const TASKFUNCS = String.raw`
# --- scheduled tasks: only "\<name>" (root folder) that runs our own script is ours ---
# Native programs run with ErrorActionPreference Continue: in Windows PowerShell 5.1 "Stop" turns any
# stderr line of a redirected native command into a terminating error.
function Native($block) { $ErrorActionPreference = 'Continue'; & $block }
function TaskActionText($t) { return ((@($t.Actions) | ForEach-Object { [string]$_.Execute + ' ' + [string]$_.Arguments }) -join ' | ') }
function IsOurs([string]$text, [string]$script) { return ($text.IndexOf($script, [StringComparison]::OrdinalIgnoreCase) -ge 0) }
# $null = no task with that name in the root folder, else @{ ours; action; task }
function FindTask([string]$name, [string]$script) {
    if (Get-Command Get-ScheduledTask -ErrorAction SilentlyContinue) {
        $t = @(Get-ScheduledTask -TaskName $name -TaskPath '\' -ErrorAction SilentlyContinue) | Select-Object -First 1
        if ($t -eq $null) { return $null }
        $a = TaskActionText $t
        return @{ ours = (IsOurs $a $script); action = $a; task = $t }
    }
    $xml = Native { schtasks.exe /Query /TN ('\' + $name) /XML 2>$null }
    if (($LASTEXITCODE -ne 0) -or (-not $xml)) { return $null }
    $x = [xml]((@($xml) | ForEach-Object { [string]$_ }) -join [string][char]10)
    $a = (@($x.Task.Actions.Exec) | ForEach-Object { [string]$_.Command + ' ' + [string]$_.Arguments }) -join ' | '
    return @{ ours = (IsOurs $a $script); action = $a; task = $null }
}
function ForeignMsg([string]$name, $f) { return ('U Task Scheduleru postoji zadatak "' + $name + '" koji nije od Mesh Mastera (pokreće: ' + $f.action + '). Nisam ga dirao.') }
# Deletes the task only if it is ours ($stop: also end its running instance - never from the task itself).
# Returns $null, or a message when another task has the name.
function RemoveTask([string]$name, [string]$script, [bool]$stop) {
    $f = FindTask $name $script
    if ($f -eq $null) { return $null }
    if (-not $f.ours) { return (ForeignMsg $name $f) }
    if ($f.task -ne $null) {
        if ($stop) { try { Stop-ScheduledTask -InputObject $f.task -ErrorAction Stop } catch { } }
        Unregister-ScheduledTask -InputObject $f.task -Confirm:$false -ErrorAction Stop
    } else {
        if ($stop) { Native { schtasks.exe /End /TN ('\' + $name) 2>&1 } | Out-Null }
        Native { schtasks.exe /Delete /TN ('\' + $name) /F 2>&1 } | Out-Null
    }
    return $null
}
`;

// Helpers used by the runner, the pinger and the control script
const COMMON = String.raw`
$Utf8 = New-Object System.Text.UTF8Encoding($false)
$NL = [string][char]10
$SpeedTask = 'MeshMaster Speedtest'
$PingTask = 'MeshMaster Ping'
$Runner = Join-Path $Dir 'runner.ps1'
$Pinger = Join-Path $Dir 'pinger.ps1'
$CfgFile = Join-Path $Dir 'config.json'
$ResFile = Join-Path $Dir 'results.jsonl'
$PingFile = Join-Path $Dir 'ping.jsonl'
$PingState = Join-Path $Dir 'ping-state.json'
$BusyFile = Join-Path $Dir 'speedtest.busy'
$Tracer = Join-Path $Dir 'tracer.ps1'
$TraceFile = Join-Path $Dir 'trace.jsonl'
function Iso([DateTime]$d) { return $d.ToUniversalTime().ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", [Globalization.CultureInfo]::InvariantCulture) }
function ParseIso($s) {
    if ($s -is [DateTime]) { return $s.ToUniversalTime() }
    return [DateTime]::Parse([string]$s, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::RoundtripKind).ToUniversalTime()
}
function R2($v) { if ($v -eq $null) { return $null }; return [Math]::Round([double]$v, 2) }
function IsActive($t, [DateTime]$now) { return (($t -ne $null) -and ((ParseIso $t.until) -gt $now)) }

# Traceroute with pings of TTL 1, 2, 3 ... (not tracert.exe: its output depends on the language of Windows).
# 3 tries per hop, 1 s each, at most 30 hops; ends at the target, at "unreachable" or after 5 silent hops in a row.
function TraceRoute([string]$target) {
    try { $addrs = @([Net.Dns]::GetHostAddresses($target)) } catch { throw ('ne mogu pronaći adresu ' + $target) }
    $ip = @($addrs | Where-Object { $_.AddressFamily -eq 'InterNetwork' }) + @($addrs | Where-Object { $_.AddressFamily -ne 'InterNetwork' }) | Select-Object -First 1
    if ($ip -eq $null) { throw ('ne mogu pronaći adresu ' + $target) }
    $pg = New-Object Net.NetworkInformation.Ping
    $buf = New-Object byte[] 32
    $hops = New-Object System.Collections.ArrayList
    $reached = $false; $unreach = $null; $silent = 0
    try {
        for ($ttl = 1; $ttl -le 30; $ttl++) {
            $opt = New-Object Net.NetworkInformation.PingOptions($ttl, $true)
            $ms = @(); $addr = $null; $lost = 0; $end = $false
            for ($i = 0; $i -lt 3; $i++) {
                $r = $null
                $sw = [Diagnostics.Stopwatch]::StartNew()
                try { $r = $pg.Send($ip, 1000, $buf, $opt) } catch { }
                $el = $sw.Elapsed.TotalMilliseconds
                $st = ''
                if ($r -ne $null) { $st = [string]$r.Status }
                if ($st -eq 'Success' -or $st -eq 'TtlExpired') {
                    $addr = [string]$r.Address
                    $ms += (R2 $el)
                    if ($st -eq 'Success') { $end = $true }
                } elseif (($st -match 'Unreachable') -and ($r.Address -ne $null) -and ([string]$r.Address -ne '0.0.0.0')) {
                    $addr = [string]$r.Address; $ms += (R2 $el); $end = $true; $unreach = $st
                } else { $lost++; $ms += $null }
            }
            [void]$hops.Add([ordered]@{ n = $ttl; ip = $addr; ms = $ms; lost = $lost })
            if ($end) { if ($unreach -eq $null) { $reached = $true }; break }
            if ($lost -eq 3) { $silent++ } else { $silent = 0 }
            if ($silent -ge 5) { break }
        }
    } finally { $pg.Dispose() }
    # names of the hops (reverse DNS), all at once, at most 3 s
    $look = @{}
    foreach ($h in $hops) { if ($h.ip -and -not $look.ContainsKey($h.ip)) { try { $look[$h.ip] = [Net.Dns]::BeginGetHostEntry($h.ip, $null, $null) } catch { } } }
    $deadline = [DateTime]::UtcNow.AddSeconds(3)
    foreach ($h in $hops) {
        if (-not $h.ip -or -not $look.ContainsKey($h.ip)) { continue }
        $ar = $look[$h.ip]
        $left = [int]($deadline - [DateTime]::UtcNow).TotalMilliseconds
        if ($left -gt 0 -and $ar.AsyncWaitHandle.WaitOne($left)) {
            try { $e = [Net.Dns]::EndGetHostEntry($ar); if ($e.HostName -and $e.HostName -ne $h.ip) { $h.name = [string]$e.HostName } } catch { }
        }
    }
    return @{ dst = [string]$ip; hops = $hops; reached = $reached; unreach = $unreach }
}

# Puts a traceroute into a result row; not reaching the target counts as a failed measurement
function TraceInto($row, [string]$target) {
    $row.srv = $target
    $tr = TraceRoute $target
    $row.dst = $tr.dst
    $row.hops = $tr.hops
    $row.reached = $tr.reached
    $last = $null
    foreach ($h in $tr.hops) { if ($h.ip) { $last = $h } }
    if ($tr.reached -and $last -ne $null) {
        $v = @($last.ms | Where-Object { $_ -ne $null })
        if ($v.Count -gt 0) { $row.ping = R2 (($v | Measure-Object -Average).Average) }
        $row.n = $last.n
    }
    if (-not $tr.reached) {
        if ($last -eq $null) { throw ('nijedan skok ne odgovara (' + $tr.dst + ')') }
        $why = 'cilj nije dosegnut'
        if ($tr.unreach) { $why = 'cilj je nedostupan (' + $tr.unreach + ')' }
        throw ($why + ', zadnji odgovor: skok ' + $last.n + ' (' + $last.ip + ')')
    }
}

# trace.jsonl: written by the runner and by tracer.ps1 (started by the ping at an outage), one at a time
function WriteTrace($row) {
    $m = New-Object Threading.Mutex($false, 'Global\MeshMasterTrace')
    $got = $false
    try { $got = $m.WaitOne(30000) } catch [Threading.AbandonedMutexException] { $got = $true }
    try {
        $row.t = Iso ([DateTime]::UtcNow)   # the file is in order of "t"
        [IO.File]::AppendAllText($TraceFile, (ConvertTo-Json -InputObject $row -Compress -Depth 6) + $NL, $Utf8)
    } finally { if ($got) { try { $m.ReleaseMutex() } catch { } } }
}
__TASKFUNCS__
`.split('__TASKFUNCS__').join(TASKFUNCS);

const RUNNER = String.raw`
# Mesh Master speedtest runner - started by the scheduled task "MeshMaster Speedtest" every 5 minutes.
$ErrorActionPreference = 'Stop'
$Dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$LogFile = Join-Path $Dir 'runner.log'
__COMMON__

function Log($m) {
    try {
        if ((Test-Path $LogFile) -and ((Get-Item $LogFile).Length -gt 1MB)) { Move-Item $LogFile ($LogFile + '.1') -Force }
        [IO.File]::AppendAllText($LogFile, (Get-Date).ToString('s') + ' ' + $m + $NL, $Utf8)
    } catch { }
}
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

# iperf3: bin\iperf3\iperf3.exe (with its DLLs)
function IperfExe {
    $p = Join-Path $Dir 'bin\iperf3\iperf3.exe'
    if (Test-Path $p) { return $p }
    return $null
}

# One iperf3 run; the server takes one test at a time: when busy, again after 10 - 60 s (5 tries)
function IperfRun($t, [bool]$reverse) {
    $exe = IperfExe
    if ($exe -eq $null) { throw 'iperf3 nije instaliran' }
    $a = '-c "' + [string]$t.target + '" -p ' + [int]$t.port + ' -t ' + [int]$t.dur + ' -J'
    if ([string]$t.proto -eq 'udp') { $a += ' -u -b ' + [int]$t.bw + 'M' } elseif ([int]$t.streams -gt 1) { $a += ' -P ' + [int]$t.streams }
    if ($reverse) { $a += ' -R' }
    for ($try = 1; $try -le 5; $try++) {
        $psi = New-Object Diagnostics.ProcessStartInfo
        $psi.FileName = $exe
        $psi.Arguments = $a
        $psi.WorkingDirectory = Split-Path -Parent $exe
        $psi.UseShellExecute = $false
        $psi.RedirectStandardOutput = $true
        $psi.RedirectStandardError = $true
        $psi.CreateNoWindow = $true
        $p = [Diagnostics.Process]::Start($psi)
        $outT = $p.StandardOutput.ReadToEndAsync()
        $errT = $p.StandardError.ReadToEndAsync()
        $wait = ([int]$t.dur + 40) * 1000
        if (-not $p.WaitForExit($wait)) { try { $p.Kill() } catch { }; throw ('iperf3: isteklo vrijeme (' + ($wait / 1000) + ' s)') }
        $j = $null
        $txt = $outT.Result
        if ($txt -and $txt.TrimStart().StartsWith('{')) { try { $j = ConvertFrom-Json $txt } catch { } }
        $msg = ''
        if ($j -ne $null -and $j.error) { $msg = [string]$j.error }
        elseif ($j -eq $null) { $msg = (($txt + ' ' + $errT.Result) -replace '\s+', ' ').Trim(); if (-not $msg) { $msg = 'nema rezultata (izlazni kod ' + $p.ExitCode + ')' } }
        if (-not $msg) { return $j }
        if (($msg -match 'busy') -and ($try -lt 5)) { Log ('iperf3 server je zauzet, ponovo za koju sekundu (' + $try + '/5)'); Start-Sleep -Seconds (10 + (Get-Random -Maximum 50)); continue }
        if ($msg -match 'busy') { $msg = 'server je zauzet drugim mjerenjem (5 pokušaja)' }
        throw ('iperf3: ' + $msg)
    }
}

# Mbit/s, and for UDP jitter / loss, for TCP retransmits (as the sender saw them)
function IperfResult($j, $t) {
    $r = @{ mbps = $null; jit = $null; loss = $null; retr = $null }
    $e = $j.end
    if ([string]$t.proto -eq 'udp') {
        $s = $e.sum_received
        if ($s -eq $null -or $s.bits_per_second -eq $null) { $s = $e.sum }
        $r.mbps = R2 ($s.bits_per_second / 1000000)
        if ($s.jitter_ms -ne $null) { $r.jit = R2 $s.jitter_ms }
        if ($s.lost_percent -ne $null) { $r.loss = R2 $s.lost_percent }
    } else {
        $r.mbps = R2 ($e.sum_received.bits_per_second / 1000000)
        if ($e.sum_sent.retransmits -ne $null) { $r.retr = [int]$e.sum_sent.retransmits }
    }
    return $r
}

function RunIperf($t, $row) {
    $row.srv = [string]$t.target + ':' + [int]$t.port
    $parts = @()
    if ([string]$t.dir -ne 'down') { $parts += 'up' }
    if ([string]$t.dir -ne 'up') { $parts += 'down' }
    $first = $true
    foreach ($d in $parts) {
        if (-not $first) { Start-Sleep -Seconds 3 }
        $first = $false
        $res = IperfResult (IperfRun $t ($d -eq 'down')) $t
        $row[$d] = $res.mbps
        # jitter / loss: from the download if there is one (that is what the computer receives)
        if ($res.jit -ne $null) { $row.jit = $res.jit }
        if ($res.loss -ne $null) { $row.loss = $res.loss }
        if ($res.retr -ne $null) { if ($row.Contains('retr')) { $row.retr = $row.retr + $res.retr } else { $row.retr = $res.retr } }
    }
}

# Oracle: TCP connect time to the listener and / or tnsping
function TnspingExe {
    $c = Get-Command tnsping.exe -ErrorAction SilentlyContinue
    if ($c) { return $c.Source }
    $homes = @()
    if ($env:ORACLE_HOME) { $homes += $env:ORACLE_HOME }
    foreach ($k in @('HKLM:\SOFTWARE\ORACLE', 'HKLM:\SOFTWARE\WOW6432Node\ORACLE')) {
        foreach ($sub in @(Get-ChildItem $k -ErrorAction SilentlyContinue)) {
            try { $h = (Get-ItemProperty $sub.PSPath -ErrorAction Stop).ORACLE_HOME; if ($h) { $homes += [string]$h } } catch { }
        }
        try { $h = (Get-ItemProperty $k -ErrorAction Stop).ORACLE_HOME; if ($h) { $homes += [string]$h } } catch { }
    }
    foreach ($h in $homes) { $p = Join-Path $h 'bin\tnsping.exe'; if (Test-Path $p) { return $p } }
    return $null
}

function OracleTcp($t, $row) {
    try { $addrs = @([Net.Dns]::GetHostAddresses([string]$t.target)) } catch { throw ('ne mogu pronaći adresu ' + $t.target) }
    $ip = @($addrs | Where-Object { $_.AddressFamily -eq 'InterNetwork' }) + @($addrs | Where-Object { $_.AddressFamily -ne 'InterNetwork' }) | Select-Object -First 1
    if ($ip -eq $null) { throw ('ne mogu pronaći adresu ' + $t.target) }
    $times = @(); $fail = 0; $last = ''
    for ($i = 0; $i -lt 5; $i++) {
        if ($i -gt 0) { Start-Sleep -Milliseconds 300 }
        $c = New-Object Net.Sockets.TcpClient($ip.AddressFamily)
        try {
            $sw = [Diagnostics.Stopwatch]::StartNew()
            $ar = $c.BeginConnect($ip, [int]$t.port, $null, $null)
            if ($ar.AsyncWaitHandle.WaitOne(3000)) { $c.EndConnect($ar); $times += $sw.Elapsed.TotalMilliseconds }
            else { $fail++; $last = 'isteklo vrijeme (3 s)' }
        } catch {
            $fail++
            $e = $_.Exception; while ($e.InnerException -ne $null) { $e = $e.InnerException }
            $last = $e.Message
        } finally { $c.Close() }
    }
    $row.loss = R2 (100 * $fail / 5)
    if ($times.Count -gt 0) {
        $m = $times | Measure-Object -Average -Minimum -Maximum
        $row.tcp = R2 $m.Average; $row.tcpMin = R2 $m.Minimum; $row.tcpMax = R2 $m.Maximum
    }
    if ($times.Count -eq 0) { throw ([string]$ip + ':' + [int]$t.port + ' se ne odaziva: ' + $last) }
    if ($fail -gt 0) { throw ([string]$fail + ' od 5 spajanja nije uspjelo: ' + $last) }
}

function OracleTns($t, $row) {
    $exe = TnspingExe
    if ($exe -eq $null) { throw 'Oracle klijent (tnsping.exe) nije pronađen na računalu' }
    $target = [string]$t.tnsTarget
    if (-not $target) { $target = [string]$t.target + ':' + [int]$t.port }
    $psi = New-Object Diagnostics.ProcessStartInfo
    $psi.FileName = $exe
    $psi.Arguments = '"' + $target + '" 3'
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.CreateNoWindow = $true
    $p = [Diagnostics.Process]::Start($psi)
    $outT = $p.StandardOutput.ReadToEndAsync()
    $errT = $p.StandardError.ReadToEndAsync()
    if (-not $p.WaitForExit(90000)) { try { $p.Kill() } catch { }; throw 'isteklo vrijeme (90 s)' }
    $ms = @(); $tnsErr = $null
    foreach ($l in (($outT.Result + $NL + $errT.Result) -split '\r?\n')) {
        if ($l -match 'OK\s*\((\d+)\s*m?sec\)') { $ms += [double]$Matches[1] }
        elseif (($tnsErr -eq $null) -and ($l -match '(TNS-\d+:.*)$')) { $tnsErr = $Matches[1].Trim() }
    }
    if ($ms.Count -gt 0) { $row.tns = R2 (($ms | Measure-Object -Average).Average) }
    if ($tnsErr) { throw $tnsErr }
    if ($ms.Count -eq 0) { throw ('nema odgovora (izlazni kod ' + $p.ExitCode + ')') }
}

function RunOracle($t, $row) {
    $row.srv = [string]$t.target + ':' + [int]$t.port
    $errs = @()
    if ($t.tcp) { try { OracleTcp $t $row } catch { $errs += ('TCP: ' + $_) } }
    if ($t.tns) { try { OracleTns $t $row } catch { $errs += ('tnsping: ' + $_) } }
    if ($errs.Count -gt 0) { throw ($errs -join '; ') }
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
            'httpdown' { try { $d = HttpDown ([string]$t.url) ([long]$t.size * 1MB) $false } catch { throw (HttpError $_) }; $row.down = R2 $d.mbps; $row.ping = R2 $d.ttfb; $row.srv = [string]$t.url }
            'iperf' { RunIperf $t $row }
            'oracle' { RunOracle $t $row }
            'trace' { $row.reason = $(if ($t.once) { 'once' } else { 'sched' }); TraceInto $row ([string]$t.target) }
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
    if ([string]$t.type -eq 'trace') { WriteTrace $row; return }
    [IO.File]::AppendAllText($ResFile, (ConvertTo-Json -InputObject $row -Compress) + $NL, $Utf8)
}

# --------------------------------------------------------------------------- main
# The task starts this every 5 minutes. A test due before the next start is waited for here (without holding
# the lock, so the plugin can change the settings meanwhile), so tests run at their minute.
$mutex = New-Object Threading.Mutex($false, 'Global\MeshMasterSpeedtest')
function Take([int]$ms) { try { return $mutex.WaitOne($ms) } catch [Threading.AbandonedMutexException] { return $true } }
if (-not (Take 0)) { Log 'Prethodno pokretanje još traje, preskačem.'; exit 0 }
$held = $true
$endAt = [DateTime]::UtcNow.AddSeconds(290)
try {
    try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor 3072 } catch { }
    for ($round = 0; $round -lt 30; $round++) {
        if (-not (Test-Path $CfgFile)) { Log 'Nema config.json, uklanjam zadatak.'; $m = RemoveTask $SpeedTask $Runner $false; if ($m) { Log $m }; break }
        $cfg = [IO.File]::ReadAllText($CfgFile) | ConvertFrom-Json
        $now = [DateTime]::UtcNow
        # the ping runs continuously in pinger.ps1, not here
        $active = @(@($cfg.tests) | Where-Object { (IsActive $_ $now) -and ([string]$_.type -ne 'ping') })
        if ($active.Count -eq 0) { Log 'Svi testovi brzine su istekli, uklanjam zadatak.'; $m = RemoveTask $SpeedTask $Runner $false; if ($m) { Log $m }; break }
        $first = $true
        foreach ($t in @($active | Sort-Object { ParseIso $_.next })) {
            if ((ParseIso $t.next) -gt [DateTime]::UtcNow.AddSeconds(60)) { continue }
            if ((ParseIso $t.until) -le [DateTime]::UtcNow) { continue }
            if (-not $first) { Start-Sleep -Seconds 5 }   # small gap between tests
            $first = $false
            # tells the continuous ping that the line is loaded right now (not for a traceroute: a few small pings)
            if ([string]$t.type -ne 'trace') { try { [IO.File]::WriteAllText($BusyFile, (Iso ([DateTime]::UtcNow))) } catch { } }
            try { RunTest $t $cfg } catch { Log ('Test ' + $t.id + ': ' + $_) }
            try { if (Test-Path $BusyFile) { Remove-Item -Force $BusyFile } } catch { }
            if ($t.once) {
                # one-off: done
                $t.until = Iso ([DateTime]::UtcNow)
                $t | Add-Member -NotePropertyName done -NotePropertyValue (Iso ([DateTime]::UtcNow)) -Force
            } else {
                $n = ParseIso $t.next
                while ($n -le [DateTime]::UtcNow) { $n = $n.AddMinutes([int]$t.interval) }
                $t.next = Iso $n
            }
            [IO.File]::WriteAllText($CfgFile, (ConvertTo-Json -InputObject $cfg -Depth 6), $Utf8)
        }
        # the next test due before the task starts again
        $now = [DateTime]::UtcNow
        $soon = $null
        foreach ($t in @($cfg.tests)) {
            if ((IsActive $t $now) -and ([string]$t.type -ne 'ping')) { $x = ParseIso $t.next; if (($x -lt $endAt) -and (($soon -eq $null) -or ($x -lt $soon))) { $soon = $x } }
        }
        if ($soon -eq $null) { break }
        $mutex.ReleaseMutex(); $held = $false
        $w = [int](($soon - [DateTime]::UtcNow).TotalSeconds - 30)   # due = within 60 s
        if ($w -gt 0) { Start-Sleep -Seconds $w }
        if (-not (Take 600000)) { break }
        $held = $true
    }
} catch {
    Log ('Greška: ' + $_)
} finally {
    try { if (Test-Path $BusyFile) { Remove-Item -Force $BusyFile } } catch { }
    if ($held) { try { $mutex.ReleaseMutex() } catch { } }
}
`.split('__COMMON__').join(COMMON);

// Continuous ping: one ping per second to every active ping target, until the end of its period.
const PINGER = String.raw`
# Mesh Master continuous ping - started by the scheduled task "MeshMaster Ping" (at startup and every 5 minutes;
# only one instance runs, the others exit at once).
$ErrorActionPreference = 'Stop'
$Dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$LogFile = Join-Path $Dir 'ping.log'
__COMMON__
$OUTAGE = 3          # lost pings in a row = outage
$TIMEOUT = 2000      # ms to wait for a reply

function Log($m) {
    try {
        if ((Test-Path $LogFile) -and ((Get-Item $LogFile).Length -gt 1MB)) { Move-Item $LogFile ($LogFile + '.1') -Force }
        [IO.File]::AppendAllText($LogFile, (Get-Date).ToString('s') + ' ' + $m + $NL, $Utf8)
    } catch { }
}
function Write-Row($row) { [IO.File]::AppendAllText($PingFile, (ConvertTo-Json -InputObject $row -Compress) + $NL, $Utf8) }
function Minute([DateTime]$d) { return New-Object DateTime($d.Year, $d.Month, $d.Day, $d.Hour, $d.Minute, 0, [DateTimeKind]::Utc) }

$targets = @{}       # test id -> state

function NewBucket([DateTime]$m) { return @{ m = $m; n = 0; lost = 0; sum = 0.0; min = $null; max = $null; jsum = 0.0; jn = 0; prev = $null; load = $false } }

function FlushBucket($st) {
    $b = $st.bucket
    if (($b -eq $null) -or ($b.n -eq 0)) { return }
    $ok = $b.n - $b.lost
    $row = [ordered]@{ t = (Iso ([DateTime]::UtcNow)); id = $st.id; type = 'pingm'; m = (Iso $b.m); n = $b.n; lost = $b.lost }
    if ($ok -gt 0) { $row.avg = R2 ($b.sum / $ok); $row.min = R2 $b.min; $row.max = R2 $b.max }
    if ($b.jn -gt 0) { $row.jit = R2 ($b.jsum / $b.jn) }
    if ($b.load) { $row.load = 1 }
    Write-Row $row
    $st.bucket = $null
}

function WriteOutage($st, [DateTime]$to, [bool]$open) {
    $row = [ordered]@{ t = (Iso ([DateTime]::UtcNow)); id = $st.id; type = 'outage'; from = (Iso $st.outFrom); to = (Iso $to); dur = R2 ($to - $st.outFrom).TotalSeconds }
    if ($open) { $row.open = 1 }   # the ping stopped (end of the period / stopped) while there was no connection
    Write-Row $row
    $st.outFrom = $null
    $st.trCount = 0; $st.trLast = $null
}

# At an outage: traceroute to the same address in a process of its own (the ping goes on meanwhile),
# then every 5 minutes while it lasts, at most 24 times
function TraceOutage($st) {
    if ((-not $st.trace) -or ($st.outFrom -eq $null) -or ($st.trCount -ge 24)) { return }
    if (($st.trProc -ne $null) -and (-not $st.trProc.HasExited)) { return }
    if (($st.trLast -ne $null) -and (([DateTime]::UtcNow - $st.trLast).TotalMinutes -lt 5)) { return }
    if (-not (Test-Path $Tracer)) { return }
    try {
        $ps = Join-Path $env:windir 'System32\WindowsPowerShell\v1.0\powershell.exe'
        $st.trProc = Start-Process -FilePath $ps -WindowStyle Hidden -PassThru -ArgumentList @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', $Tracer, '-Id', $st.id, '-Target', $st.target, '-From', (Iso $st.outFrom))
        $st.trLast = [DateTime]::UtcNow
        $st.trCount = $st.trCount + 1
    } catch { Log ('Ne mogu pokrenuti traceroute: ' + $_); $st.trLast = [DateTime]::UtcNow }
}

# One ping result, in the order they were sent
function Handle($st, [DateTime]$at, [bool]$ok, [double]$rtt) {
    $m = Minute $at
    if (($st.bucket -ne $null) -and ($st.bucket.m -ne $m)) { FlushBucket $st }
    if ($st.bucket -eq $null) { $st.bucket = NewBucket $m }
    $b = $st.bucket
    $b.n = $b.n + 1
    if ($script:busy) { $b.load = $true }
    if ($ok) {
        $b.sum = $b.sum + $rtt
        if (($b.min -eq $null) -or ($rtt -lt $b.min)) { $b.min = $rtt }
        if (($b.max -eq $null) -or ($rtt -gt $b.max)) { $b.max = $rtt }
        if ($b.prev -ne $null) { $b.jsum = $b.jsum + [Math]::Abs($rtt - $b.prev); $b.jn = $b.jn + 1 }
        $b.prev = $rtt
        if ($st.outFrom -ne $null) { WriteOutage $st $at $false }
        $st.consec = 0
        $st.last = $rtt
    } else {
        $b.lost = $b.lost + 1
        $b.prev = $null
        $st.consec = $st.consec + 1
        if ($st.consec -eq 1) { $st.firstLost = $at }
        if (($st.consec -ge $OUTAGE) -and ($st.outFrom -eq $null)) { $st.outFrom = $st.firstLost }
    }
}

function Harvest($st, [bool]$all) {
    while ($st.queue.Count -gt 0) {
        $q = $st.queue.Peek()
        if (-not $q.task.IsCompleted) {
            if ($all -or (([DateTime]::UtcNow - $q.at).TotalMilliseconds -gt ($TIMEOUT + 5000))) { [void]$st.queue.Dequeue(); Handle $st $q.at $false 0; continue }
            break
        }
        [void]$st.queue.Dequeue()
        $ok = $false; $rtt = 0
        if ([string]$q.task.Status -eq 'RanToCompletion') {
            $r = $q.task.Result
            if ([string]$r.Status -eq 'Success') { $ok = $true; $rtt = [double]$r.RoundtripTime }
        }
        try { $q.ping.Dispose() } catch { }
        Handle $st $q.at $ok $rtt
    }
}

function Finish($st) {
    Harvest $st $true
    FlushBucket $st
    if ($st.outFrom -ne $null) { WriteOutage $st ([DateTime]::UtcNow) $true }
}

# Re-reads config.json: new ping tests start, stopped / finished ones end
function Sync {
    $now = [DateTime]::UtcNow
    $act = @()
    try { $cfg = [IO.File]::ReadAllText($CfgFile) | ConvertFrom-Json; $act = @(@($cfg.tests) | Where-Object { (IsActive $_ $now) -and ([string]$_.type -eq 'ping') }) } catch { }
    $ids = @($act | ForEach-Object { [string]$_.id })
    foreach ($id in @($targets.Keys)) { if ($ids -notcontains $id) { Finish $targets[$id]; $targets.Remove($id) } }
    foreach ($t in $act) {
        $id = [string]$t.id
        if ($targets.ContainsKey($id)) { $targets[$id].until = ParseIso $t.until; $targets[$id].trace = [bool]$t.trace; continue }
        $targets[$id] = @{ id = $id; target = [string]$t.target; until = (ParseIso $t.until); queue = (New-Object System.Collections.Queue); bucket = $null; consec = 0; firstLost = $null; outFrom = $null; last = $null
            trace = [bool]$t.trace; trProc = $null; trLast = $null; trCount = 0 }
        Log ('Pokrećem ping prema ' + $t.target)
    }
}

function SaveState {
    $list = @()
    foreach ($st in $targets.Values) {
        $o = [ordered]@{ id = $st.id; target = $st.target; last = $st.last; consec = $st.consec }
        if ($st.outFrom -ne $null) { $o.outFrom = Iso $st.outFrom }
        $list += $o
    }
    try { [IO.File]::WriteAllText($PingState, (ConvertTo-Json -InputObject ([ordered]@{ t = (Iso ([DateTime]::UtcNow)); pid = $PID; targets = $list }) -Compress -Depth 4), $Utf8) } catch { }
}

$mutex = New-Object Threading.Mutex($false, 'Global\MeshMasterPing')
$got = $false
try { $got = $mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $got = $true }
if (-not $got) { exit 0 }    # already running
try {
    Sync
    if ($targets.Count -eq 0) {
        Log 'Nema aktivnih ping testova, uklanjam zadatak.'
        $m = RemoveTask $PingTask $Pinger $false; if ($m) { Log $m }
        exit 0
    }
    $next = [DateTime]::UtcNow
    $lastSync = [DateTime]::UtcNow
    $script:busy = $false
    while ($true) {
        $now = [DateTime]::UtcNow
        if (($now - $lastSync).TotalSeconds -ge 10) {
            Sync
            SaveState
            $lastSync = $now
            if ($targets.Count -eq 0) { break }
        }
        $script:busy = $false
        try { if (Test-Path $BusyFile) { $script:busy = (($now - (Get-Item $BusyFile).LastWriteTimeUtc).TotalMinutes -lt 30) } } catch { }
        foreach ($st in @($targets.Values)) {
            if ($st.until -gt $now) {
                $pg = New-Object Net.NetworkInformation.Ping
                $task = $null
                try { $task = $pg.SendPingAsync($st.target, $TIMEOUT) } catch { }
                if ($task -eq $null) { try { $pg.Dispose() } catch { }; Handle $st $now $false 0 }
                else { $st.queue.Enqueue(@{ at = $now; task = $task; ping = $pg }) }
            }
            Harvest $st $false
            if ($st.outFrom -ne $null) { TraceOutage $st }
        }
        $next = $next.AddSeconds(1)
        $wait = ($next - [DateTime]::UtcNow).TotalMilliseconds
        if ($wait -gt 0) { Start-Sleep -Milliseconds ([int]$wait) }
        elseif ($wait -lt -5000) { $next = [DateTime]::UtcNow }   # after sleep / hibernation: carry on from now
    }
    Log 'Svi ping testovi su završili, uklanjam zadatak.'
    $m = RemoveTask $PingTask $Pinger $false; if ($m) { Log $m }
} catch {
    Log ('Greška: ' + $_)
    foreach ($st in @($targets.Values)) { try { Finish $st } catch { } }
} finally {
    SaveState
    try { $mutex.ReleaseMutex() } catch { }
}
`.split('__COMMON__').join(COMMON);

// params (from the server): { action, key, meshUrl, toolUrl, tests, testIds, deleteData, since, max }
// The parameters go in as base64 JSON, so nothing in them can break the script.
const CTL = String.raw`
$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }
$P = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('__PARAMS__')) | ConvertFrom-Json
$Dir = Join-Path $env:ProgramData 'MeshMaster\speedtest'
__COMMON__
$out = [ordered]@{ ok = $true; warnings = @() }

function Emit { Write-Output ('MMST ' + (ConvertTo-Json -InputObject $out -Compress -Depth 6)) }
function ReadCfg { if (Test-Path $CfgFile) { return ([IO.File]::ReadAllText($CfgFile) | ConvertFrom-Json) }; return $null }
function SaveCfg($c) { [IO.File]::WriteAllText($CfgFile, (ConvertTo-Json -InputObject $c -Depth 6), $Utf8) }

# Our folders: C:\ProgramData lets every user make folders, so a folder an ordinary user made before us (or a
# junction / symbolic link) would let that user change the script the task runs as SYSTEM. Our folders may only
# belong to SYSTEM or Administrators, must not be links, and only SYSTEM and Administrators may access them.
$TrustedSids = @('S-1-5-18', 'S-1-5-32-544')
function OwnerSid([string]$path) { return (Get-Acl -LiteralPath $path).GetOwner([Security.Principal.SecurityIdentifier]).Value }
function IsLink($item) { return (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) }
function Unsafe([string]$path, [string]$why) { return ('Mapa ' + $path + ' ' + $why + ' Iz sigurnosnih razloga ne nastavljam: neka je administrator računala pregleda i obriše, pa pokrenite ponovno.') }
function CheckTree([string]$path) {
    foreach ($c in @(Get-ChildItem -LiteralPath $path -Force)) {
        if (IsLink $c) { throw (Unsafe $path ('sadrži poveznicu ' + $c.Name + '.')) }
        $o = OwnerSid $c.FullName
        if ($TrustedSids -notcontains $o) { throw (Unsafe $path ('sadrži ' + $c.Name + ', a vlasnik nije SYSTEM ni Administratori (' + $o + ').')) }
        if ($c.PSIsContainer) { CheckTree $c.FullName }
    }
}
# $tree: also everything in it
function SecureDir([string]$path, [bool]$tree) {
    $sec = New-Object Security.AccessControl.DirectorySecurity
    $sec.SetAccessRuleProtection($true, $false)
    foreach ($sid in $TrustedSids) {
        $sec.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule((New-Object Security.Principal.SecurityIdentifier($sid)), 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow')))
    }
    $item = Get-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue
    if ($item -eq $null) {
        [void][IO.Directory]::CreateDirectory($path, $sec)       # with its rights at once, no moment without them
    } else {
        if (-not $item.PSIsContainer) { throw (Unsafe $path 'nije mapa.') }
        if (IsLink $item) { throw (Unsafe $path 'je poveznica (junction ili simbolička veza).') }
        $o = OwnerSid $path
        if ($TrustedSids -notcontains $o) { throw (Unsafe $path ('nije napravio Mesh Master (vlasnik: ' + $o + ').')) }
        if ($tree) { CheckTree $path }
        Set-Acl -LiteralPath $path -AclObject $sec
    }
    # once more: nothing may have been changed meanwhile
    $item = Get-Item -LiteralPath $path -Force
    if ((IsLink $item) -or ($TrustedSids -notcontains (OwnerSid $path))) { throw (Unsafe $path 'promijenjena je za vrijeme postavljanja.') }
}
# Deletes a folder without ever following a link in it (a link itself is removed, not what it points to)
function SafeDelete([string]$path) {
    $item = Get-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue
    if ($item -eq $null) { return }
    if (IsLink $item) { [IO.Directory]::Delete($path); return }
    foreach ($c in @(Get-ChildItem -LiteralPath $path -Force)) {
        if ($c.PSIsContainer) { if (IsLink $c) { [IO.Directory]::Delete($c.FullName) } else { SafeDelete $c.FullName } }
        else { [IO.File]::Delete($c.FullName) }
    }
    [IO.Directory]::Delete($path)
}

function Lock {
    $script:mutex = New-Object Threading.Mutex($false, 'Global\MeshMasterSpeedtest')
    try { if (-not $script:mutex.WaitOne(150000)) { throw 'Test upravo traje predugo, pokušajte ponovno za nekoliko minuta.' } } catch [Threading.AbandonedMutexException] { }
}
function Unlock { try { $script:mutex.ReleaseMutex() } catch { } }

# $ping: the continuous ping task (also at startup, no time limit, started at once)
function RegisterTask([string]$name, [string]$script, [DateTime]$untilUtc, [bool]$ping) {
    $f = FindTask $name $script
    if (($f -ne $null) -and (-not $f.ours)) { throw (ForeignMsg $name $f) }
    $ps = Join-Path $env:windir 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $arg = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $script + '"'
    $registered = $false
    try {
        $start = (Get-Date).AddMinutes(1)
        $dur = $untilUtc - [DateTime]::UtcNow + (New-TimeSpan -Days 1)
        $triggers = @(New-ScheduledTaskTrigger -Once -At $start -RepetitionInterval (New-TimeSpan -Minutes 5) -RepetitionDuration $dur)
        if ($ping) { $triggers += New-ScheduledTaskTrigger -AtStartup }
        $action = New-ScheduledTaskAction -Execute $ps -Argument $arg
        $principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
        $limit = New-TimeSpan -Hours 1
        if ($ping) { $limit = New-TimeSpan -Seconds 0 }   # 0 = no time limit
        $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit $limit
        $desc = 'Mesh Master: mjerenje brzine veze (MeshCentral plugin)'
        if ($ping) { $desc = 'Mesh Master: neprekidni ping (MeshCentral plugin)' }
        Register-ScheduledTask -TaskName $name -TaskPath '\' -Action $action -Trigger $triggers -Principal $principal -Settings $settings -Description $desc -Force | Out-Null
        $registered = $true
    } catch {
        $e1 = [string]$_
        # older Windows without the ScheduledTasks module (the paths have no spaces, so no quotes are needed)
        $tr = $ps + ' -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File ' + $script
        $r = Native { schtasks.exe /Create /TN ('\' + $name) /SC MINUTE /MO 5 /RU SYSTEM /RL HIGHEST /F /TR $tr 2>&1 }
        if ($LASTEXITCODE -ne 0) { throw ('Ne mogu napraviti zakazani zadatak: ' + $e1 + ' / ' + ($r -join ' ')) }
    }
    if ($ping) {
        if ($registered) { try { Start-ScheduledTask -TaskName $name -TaskPath '\' -ErrorAction Stop } catch { $out.warnings += ('Ping nije odmah pokrenut (krenut će u roku od 5 minuta): ' + $_) } }
        else { Native { schtasks.exe /Run /TN ('\' + $name) 2>&1 } | Out-Null }
    }
}

# Waits until the continuous ping has stopped by itself (it re-reads config.json every 10 s)
function WaitPinger([int]$seconds) {
    $m = New-Object Threading.Mutex($false, 'Global\MeshMasterPing')
    $got = $false
    try { $got = $m.WaitOne($seconds * 1000) } catch [Threading.AbandonedMutexException] { $got = $true }
    if ($got) { try { $m.ReleaseMutex() } catch { } }
    return $got
}

function TaskInfo([string]$name, [string]$script) {
    $o = [ordered]@{ exists = $false }
    $f = $null
    try { $f = FindTask $name $script } catch { }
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

function FindIperf {
    $p = Join-Path $Dir 'bin\iperf3\iperf3.exe'
    if (Test-Path $p) { return $p }
    return $null
}

function FindWinget {
    $wg = Get-ChildItem (Join-Path $env:ProgramFiles 'WindowsApps') -Filter 'Microsoft.DesktopAppInstaller_*_x64__8wekyb3d8bbwe' -Directory -ErrorAction SilentlyContinue | Sort-Object Name -Descending | ForEach-Object { Join-Path $_.FullName 'winget.exe' } | Where-Object { Test-Path $_ } | Select-Object -First 1
    if (-not $wg) { $c = Get-Command winget.exe -ErrorAction SilentlyContinue; if ($c) { $wg = $c.Source } }
    if (-not $wg) { throw 'winget nije pronađen' }
    return $wg
}

# iperf3 for Windows (with its DLLs) into bin\iperf3: winget (ar51an.iPerf3) first, else from the MeshCentral server
function InstallIperf {
    $bin = Join-Path $Dir 'bin\iperf3'
    $errs = @()
    try {
        $wg = FindWinget
        $r = Native { & $wg install --id ar51an.iPerf3 --exact --scope machine --silent --accept-package-agreements --accept-source-agreements 2>&1 }
        $found = @(Get-ChildItem (Join-Path $env:ProgramFiles 'WinGet\Packages') -Filter iperf3.exe -Recurse -ErrorAction SilentlyContinue | Where-Object { $_.FullName -match 'iperf' } | ForEach-Object { $_.FullName })
        if ($found.Count -eq 0) { throw ('winget instalacija nije uspjela (kod ' + $LASTEXITCODE + '): ' + ((@($r) | Select-Object -Last 3) -join ' ')) }
        New-Item -ItemType Directory -Force -Path $bin | Out-Null
        Copy-Item (Join-Path (Split-Path -Parent $found[0]) '*') $bin -Recurse -Force
        if (-not (FindIperf)) { throw 'iperf3.exe nije kopiran' }
        return 'winget'
    } catch { $errs += ('winget: ' + $_) }
    try {
        if (-not $P.iperfUrl) { throw 'nije zadan' }
        try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor 3072 } catch { }
        if (-not ('MMSpeedTrust' -as [type])) {
            Add-Type -TypeDefinition 'using System.Net; using System.Net.Security; using System.Security.Cryptography.X509Certificates; public static class MMSpeedTrust { static bool Ok(object s, X509Certificate c, X509Chain ch, SslPolicyErrors e) { return true; } public static void Set(HttpWebRequest r) { r.ServerCertificateValidationCallback = Ok; } }'
        }
        $req = [Net.HttpWebRequest]::Create([string]$P.iperfUrl)
        [MMSpeedTrust]::Set($req)
        $req.Timeout = 120000
        $resp = $req.GetResponse()
        $tmp = Join-Path $Dir 'iperf3.download'
        $fs = [IO.File]::Create($tmp)
        try { $resp.GetResponseStream().CopyTo($fs) } finally { $fs.Close(); $resp.Close() }
        $head = New-Object byte[] 2
        $fs = [IO.File]::OpenRead($tmp); try { [void]$fs.Read($head, 0, 2) } finally { $fs.Close() }
        if (Test-Path $bin) { Remove-Item $bin -Recurse -Force }
        New-Item -ItemType Directory -Force -Path $bin | Out-Null
        if ($head[0] -eq 0x4D -and $head[1] -eq 0x5A) {
            Move-Item $tmp (Join-Path $bin 'iperf3.exe') -Force
        } else {
            # zip: iperf3.exe and the files next to it (cygwin DLLs)
            Add-Type -AssemblyName System.IO.Compression.FileSystem
            $x = Join-Path $Dir 'iperf3.unzip'
            if (Test-Path $x) { Remove-Item $x -Recurse -Force }
            [IO.Compression.ZipFile]::ExtractToDirectory($tmp, $x)
            $exe = Get-ChildItem $x -Filter iperf3.exe -Recurse | Select-Object -First 1
            if ($exe -eq $null) { throw 'u zipu nema iperf3.exe' }
            Copy-Item (Join-Path $exe.DirectoryName '*') $bin -Recurse -Force
            Remove-Item $x -Recurse -Force
            Remove-Item $tmp -Force
        }
        if (-not (FindIperf)) { throw 'iperf3.exe nije postavljen' }
        return 'server'
    } catch {
        $m = [string]$_
        if ($m -match '\(404\)') { $m = 'iperf3 nije učitan na MeshCentral server (tab Speedtest)' }
        $errs += ('MeshCentral server: ' + $m)
    }
    throw ($errs -join '; ')
}

# Ookla Speedtest CLI: winget first (as SYSTEM winget is not on the PATH), else from the MeshCentral server
function InstallOokla {
    $bin = Join-Path $Dir 'bin'
    New-Item -ItemType Directory -Force -Path $bin | Out-Null
    $dest = Join-Path $bin 'speedtest.exe'
    $errs = @()
    try {
        $wg = FindWinget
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
    $out.task = TaskInfo $SpeedTask $Runner
    $out.pingTask = TaskInfo $PingTask $Pinger
    $out.ookla = [bool](FindOokla)
    $out.iperf = [bool](FindIperf)
    $out.count = 0
    if (Test-Path $ResFile) {
        $n = 0; $lastLine = $null
        foreach ($l in [IO.File]::ReadLines($ResFile)) { if ($l.StartsWith('{')) { $n++; $lastLine = $l } }
        $out.count = $n
        if ($lastLine) { $out.last = $lastLine }
        $out.bytes = (Get-Item $ResFile).Length
    }
    $out.pingCount = 0
    if (Test-Path $PingFile) {
        $n = 0
        foreach ($l in [IO.File]::ReadLines($PingFile)) { if ($l.StartsWith('{')) { $n++ } }
        $out.pingCount = $n
    }
    $out.traceCount = 0
    if (Test-Path $TraceFile) {
        $n = 0
        foreach ($l in [IO.File]::ReadLines($TraceFile)) { if ($l.StartsWith('{')) { $n++ } }
        $out.traceCount = $n
    }
    if (Test-Path $PingState) { try { $out.pinger = [IO.File]::ReadAllText($PingState) | ConvertFrom-Json } catch { } }
    $out.now = Iso ([DateTime]::UtcNow)
}

# Lines of a .jsonl file written after $since (the files are in order of "t")
function NewLines([string]$file, [string]$since, [int]$max) {
    $lines = New-Object System.Collections.ArrayList
    $more = $false
    if (Test-Path $file) {
        foreach ($l in [IO.File]::ReadLines($file)) {
            if (-not $l.StartsWith('{"t":"') -or $l.Length -lt 30) { continue }
            if ($since -and ([string]::CompareOrdinal($l.Substring(6, 24), $since) -le 0)) { continue }
            if ($lines.Count -ge $max) { $more = $true; break }
            [void]$lines.Add($l)
        }
    }
    return @{ lines = $lines; more = $more }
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
            $startSpeed = $false
            # The runner runs as SYSTEM: only SYSTEM and Administrators may change these files (and the folder above them)
            SecureDir (Split-Path -Parent $Dir) $false
            SecureDir $Dir $true
            Lock
            try {
                foreach ($x in @(@($SpeedTask, $Runner), @($PingTask, $Pinger))) {
                    $f = FindTask $x[0] $x[1]
                    if (($f -ne $null) -and (-not $f.ours)) { throw (ForeignMsg $x[0] $f) }
                }
                $bom = New-Object System.Text.UTF8Encoding($true)
                [IO.File]::WriteAllText($Runner, [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('__RUNNER__')), $bom)
                [IO.File]::WriteAllText($Pinger, [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('__PINGER__')), $bom)
                [IO.File]::WriteAllText($Tracer, [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('__TRACER__')), $bom)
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
                $needIperf = $false
                foreach ($n in @($P.tests)) { if ($n.type -eq 'iperf') { $needIperf = $true } }
                $skipIperf = $false
                if ($needIperf -and -not (FindIperf)) {
                    try { $out.iperfInstalled = InstallIperf } catch { $skipIperf = $true; $out.warnings += ('iperf3 nije postavljen: ' + $_) }
                }
                foreach ($n in @($P.tests)) {
                    if ($skipOokla -and $n.type -eq 'ookla') { continue }
                    if ($skipIperf -and $n.type -eq 'iperf') { continue }
                    # the same test again (same type and target): new interval / duration
                    $old = $null
                    foreach ($t in $tests) { if (([string]$t.sig -eq [string]$n.sig) -or ($n.oldSig -and ([string]$t.sig -eq [string]$n.oldSig))) { $old = $t } }
                    # first measurement now; with several computers each one $P.offset minutes later (the plugin counts them)
                    $next = Iso ([DateTime]::UtcNow)
                    if ((-not $n.once) -and ([int]$n.interval -gt 0)) { $next = Iso ([DateTime]::UtcNow.AddMinutes([int]$P.offset % [int]$n.interval)) }
                    if ($old -ne $null) {
                        $n | Add-Member -NotePropertyName id -NotePropertyValue ([string]$old.id) -Force
                        [void]$tests.Remove($old)
                    }
                    $n | Add-Member -NotePropertyName next -NotePropertyValue $next -Force
                    [void]$tests.Add($n)
                }
                $cfg.tests = @($tests.ToArray())
                SaveCfg $cfg
                $now = [DateTime]::UtcNow
                $speed = @($cfg.tests | Where-Object { (IsActive $_ $now) -and ([string]$_.type -ne 'ping') })
                $pings = @($cfg.tests | Where-Object { (IsActive $_ $now) -and ([string]$_.type -eq 'ping') })
                if ($speed.Count -gt 0) { RegisterTask $SpeedTask $Runner ($speed | ForEach-Object { ParseIso $_.until } | Sort-Object -Descending | Select-Object -First 1) $false; $startSpeed = $true }
                if ($pings.Count -gt 0) { RegisterTask $PingTask $Pinger ($pings | ForEach-Object { ParseIso $_.until } | Sort-Object -Descending | Select-Object -First 1) $true }
            } finally { Unlock }
            # the first measurement now, not at the task's next 5-minute start (after Unlock: the runner takes the same lock)
            if ($startSpeed) {
                try { Start-ScheduledTask -TaskName $SpeedTask -TaskPath '\' -ErrorAction Stop }
                catch { Native { schtasks.exe /Run /TN ('\' + $SpeedTask) 2>&1 } | Out-Null }
            }
            Status
        }
        'status' { Status }
        'results' {
            # (PowerShell names ignore case: never $p here, it would be $P, the parameters)
            $resL = NewLines $ResFile ([string]$P.since) ([int]$P.max)
            $pingL = NewLines $PingFile ([string]$P.sinceP) ([int]$P.max)
            $traceL = NewLines $TraceFile ([string]$P.sinceT) ([int]$P.maxT)
            $out.rows = $resL.lines.Count
            $out.pingRows = $pingL.lines.Count
            $out.traceRows = $traceL.lines.Count
            $out.more = ($resL.more -or $pingL.more -or $traceL.more)
            Status
            Emit
            if ($resL.lines.Count -gt 0) { Write-Output ('MMRS ' + (Gz (($resL.lines.ToArray()) -join [string][char]10))) }
            if ($pingL.lines.Count -gt 0) { Write-Output ('MMRP ' + (Gz (($pingL.lines.ToArray()) -join [string][char]10))) }
            if ($traceL.lines.Count -gt 0) { Write-Output ('MMRT ' + (Gz (($traceL.lines.ToArray()) -join [string][char]10))) }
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
                    $now = [DateTime]::UtcNow
                    $speed = @(); $pings = @()
                    if ($cfg -ne $null) {
                        $speed = @(@($cfg.tests) | Where-Object { (IsActive $_ $now) -and ([string]$_.type -ne 'ping') })
                        $pings = @(@($cfg.tests) | Where-Object { (IsActive $_ $now) -and ([string]$_.type -eq 'ping') })
                    }
                    if ($speed.Count -eq 0) { $m = RemoveTask $SpeedTask $Runner $false; if ($m) { $out.warnings += $m } }
                    if ($pings.Count -eq 0) {
                        # the ping notices the change itself within 10 s and saves its last minute; stopped only if it does not
                        $stopped = WaitPinger 30
                        $m = RemoveTask $PingTask $Pinger (-not $stopped); if ($m) { $out.warnings += $m }
                    }
                } finally { Unlock }
                if ($P.deleteData) {
                    foreach ($x in @(@($SpeedTask, $Runner), @($PingTask, $Pinger))) { $m = RemoveTask $x[0] $x[1] $true; if ($m) { $out.warnings += $m } }
                    Start-Sleep -Seconds 2
                    SafeDelete $Dir
                    $parent = Split-Path -Parent $Dir
                    if ((Test-Path -LiteralPath $parent) -and -not (Get-ChildItem -LiteralPath $parent -Force)) { [IO.Directory]::Delete($parent) }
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
`.split('__COMMON__').join(COMMON);

// Traceroute at an outage, started by pinger.ps1 (in a process of its own, so the ping goes on)
const TRACER = String.raw`
param([string]$Id, [string]$Target, [string]$From)
# Mesh Master traceroute at a connection outage - started by pinger.ps1
$ErrorActionPreference = 'Stop'
$Dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$LogFile = Join-Path $Dir 'ping.log'
__COMMON__
$row = [ordered]@{ t = (Iso ([DateTime]::UtcNow)); id = $Id; type = 'trace'; reason = 'outage'; ok = $true; outFrom = $From }
$sw = [Diagnostics.Stopwatch]::StartNew()
try { TraceInto $row $Target } catch {
    $row.ok = $false
    $m = [string]$_
    if ($_.Exception -ne $null -and $_.Exception.Message) { $m = $_.Exception.Message }
    $row.err = $m
}
$row.sec = R2 $sw.Elapsed.TotalSeconds
try { WriteTrace $row } catch { try { [IO.File]::AppendAllText($LogFile, (Get-Date).ToString('s') + ' traceroute: ' + $_ + $NL, $Utf8) } catch { } }
`.split('__COMMON__').join(COMMON);

function ctlScript(params) {
    const b64 = Buffer.from(JSON.stringify(params), 'utf8').toString('base64');
    const setup = params.action === 'setup';
    let s = CTL.split('__PARAMS__').join(b64);
    s = s.split('__RUNNER__').join(setup ? Buffer.from(RUNNER, 'utf8').toString('base64') : '');
    s = s.split('__PINGER__').join(setup ? Buffer.from(PINGER, 'utf8').toString('base64') : '');
    s = s.split('__TRACER__').join(setup ? Buffer.from(TRACER, 'utf8').toString('base64') : '');
    return s;
}

module.exports = { ctlScript, RUNNER, PINGER, TRACER, CTL, TASKFUNCS, COMMON };
