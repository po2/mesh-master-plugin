/**
 * Task: list monitors connected to the device.
 *
 * Every task has:
 *   id, title, timeout (s)
 *   scripts: { <process.platform>: { shell, script } }  - run on the agent
 *   parse(platform, stdout) -> object                   - run on the server, result goes to the web UI
 */
"use strict";

const { parseEdid, vendorName, diagonalInch } = require('../lib/edid.js');

const WINDOWS_SCRIPT = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }
$useCim = [bool](Get-Command Get-CimInstance -ErrorAction SilentlyContinue)
function Q($ns, $cls) {
    if ($useCim) { return @(Get-CimInstance -Namespace $ns -ClassName $cls -ErrorAction SilentlyContinue) }
    return @(Get-WmiObject -Namespace $ns -Class $cls -ErrorAction SilentlyContinue)
}
function Dec($a) {
    if ($a -eq $null) { return $null }
    $s = -join ($a | Where-Object { $_ -ne 0 } | ForEach-Object { [char]$_ })
    return $s.Trim()
}
$ids = Q 'root\wmi' 'WmiMonitorID'
$basic = Q 'root\wmi' 'WmiMonitorBasicDisplayParams'
$conn = Q 'root\wmi' 'WmiMonitorConnectionParams'
$modes = Q 'root\wmi' 'WmiMonitorListedSupportedSourceModes'
$monitors = @()
foreach ($m in $ids) {
    $b = $basic | Where-Object { $_.InstanceName -eq $m.InstanceName } | Select-Object -First 1
    $c = $conn | Where-Object { $_.InstanceName -eq $m.InstanceName } | Select-Object -First 1
    $p = $modes | Where-Object { $_.InstanceName -eq $m.InstanceName } | Select-Object -First 1
    $pref = $null
    if ($p -ne $null -and $p.MonitorSourceModes -ne $null -and $p.PreferredMonitorSourceModeIndex -ne $null) {
        $sm = $p.MonitorSourceModes[$p.PreferredMonitorSourceModeIndex]
        if ($sm -ne $null) { $pref = @{ width = $sm.HorizontalActivePixels; height = $sm.VerticalActivePixels } }
    }
    $monitors += New-Object PSObject -Property @{
        instance = $m.InstanceName
        active = $m.Active
        manufacturerCode = (Dec $m.ManufacturerName)
        productCode = (Dec $m.ProductCodeID)
        serial = (Dec $m.SerialNumberID)
        name = (Dec $m.UserFriendlyName)
        week = $m.WeekOfManufacture
        year = $m.YearOfManufacture
        widthCm = $b.MaxHorizontalImageSize
        heightCm = $b.MaxVerticalImageSize
        videoOutput = $c.VideoOutputTechnology
        preferredMode = $pref
    }
}
$legacy = @()
if ($monitors.Count -eq 0) {
    foreach ($d in (Q 'root\cimv2' 'Win32_DesktopMonitor')) {
        $legacy += New-Object PSObject -Property @{ name = $d.Name; manufacturer = $d.MonitorManufacturer; pnp = $d.PNPDeviceID; width = $d.ScreenWidth; height = $d.ScreenHeight; status = $d.Status }
    }
}
$adapters = @()
foreach ($v in (Q 'root\cimv2' 'Win32_VideoController')) {
    $adapters += New-Object PSObject -Property @{ name = $v.Name; width = $v.CurrentHorizontalResolution; height = $v.CurrentVerticalResolution; refresh = $v.CurrentRefreshRate; driver = $v.DriverVersion }
}
ConvertTo-Json -InputObject @{ monitors = @($monitors); legacy = @($legacy); adapters = @($adapters) } -Depth 5 -Compress
`;

const LINUX_SCRIPT = String.raw`
found=0
for d in /sys/class/drm/card*-*; do
  [ -e "$d/status" ] || continue
  found=1
  st=$(cat "$d/status" 2>/dev/null)
  en=$(cat "$d/enabled" 2>/dev/null)
  mode=$(head -n 1 "$d/modes" 2>/dev/null)
  edid=""
  if [ -s "$d/edid" ]; then edid=$(od -An -v -tx1 "$d/edid" 2>/dev/null | tr -d ' \n'); fi
  echo "MM|$(basename "$d")|$st|$en|$mode|$edid"
done
for g in /sys/class/drm/card[0-9]*; do
  [ -e "$g/device/vendor" ] || continue
  case "$(basename "$g")" in *-*) continue;; esac
  echo "GPU|$(basename "$g")|$(cat "$g/device/vendor" 2>/dev/null)|$(cat "$g/device/device" 2>/dev/null)|$(basename "$(readlink "$g/device/driver" 2>/dev/null)")"
done
[ "$found" = "1" ] || echo "NODRM"
`;

const MAC_SCRIPT = String.raw`
system_profiler SPDisplaysDataType -json 2>/dev/null || system_profiler SPDisplaysDataType
`;

// WmiMonitorConnectionParams.VideoOutputTechnology
const VIDEO_OUTPUT = {
    '-2': 'Neinicijalizirano', '-1': 'Ostalo', 0: 'VGA', 1: 'S-Video', 2: 'Composite', 3: 'Component', 4: 'DVI', 5: 'HDMI',
    6: 'LVDS (interni)', 8: 'D-Jpn', 9: 'SDI', 10: 'DisplayPort', 11: 'DisplayPort (interni)', 12: 'UDI', 13: 'UDI (interni)',
    14: 'SDTV dongle', 15: 'Miracast', 16: 'Indirektno (žično)', 2147483648: 'Interni', '-2147483648': 'Interni'
};

function connectorType(name) {
    // card0-HDMI-A-1 -> HDMI, card1-eDP-1 -> eDP (interni)
    const n = String(name).replace(/^card\d+-/, '').replace(/-\d+$/, '');
    if (/^HDMI/i.test(n)) return 'HDMI';
    if (/^eDP/i.test(n)) return 'eDP (interni)';
    if (/^LVDS/i.test(n)) return 'LVDS (interni)';
    if (/^DP/i.test(n)) return 'DisplayPort';
    if (/^DVI/i.test(n)) return 'DVI';
    if (/^VGA/i.test(n)) return 'VGA';
    if (/^Virtual/i.test(n)) return 'Virtualni';
    return n;
}

function cleanMonitor(m) {
    m.diagonalInch = diagonalInch(m.widthMm, m.heightMm);
    for (const k of Object.keys(m)) if (m[k] === '' || m[k] === undefined) m[k] = null;
    return m;
}

function parseWindows(stdout) {
    const start = stdout.indexOf('{');
    const data = JSON.parse(stdout.substring(start));
    const arr = (x) => (x == null) ? [] : (Array.isArray(x) ? x : [x]);
    const monitors = arr(data.monitors).map((m) => cleanMonitor({
        name: m.name || null,
        manufacturer: vendorName(m.manufacturerCode),
        manufacturerCode: m.manufacturerCode,
        productCode: m.productCode,
        serial: (m.serial && m.serial !== '0') ? m.serial : null,
        week: (m.week > 0 && m.week <= 54) ? m.week : null,
        year: m.year || null,
        widthMm: m.widthCm ? m.widthCm * 10 : null,
        heightMm: m.heightCm ? m.heightCm * 10 : null,
        connection: (m.videoOutput != null) ? (VIDEO_OUTPUT[m.videoOutput] || String(m.videoOutput)) : null,
        resolution: m.preferredMode ? (m.preferredMode.width + '×' + m.preferredMode.height) : null,
        active: m.active !== false,
        connector: m.instance || null
    }));
    for (const l of arr(data.legacy)) {
        monitors.push(cleanMonitor({ name: l.name, manufacturer: l.manufacturer, connector: l.pnp, resolution: (l.width && l.height) ? (l.width + '×' + l.height) : null, active: true, note: 'Win32_DesktopMonitor (WMI EDID nije dostupan)' }));
    }
    const adapters = arr(data.adapters).map((a) => ({
        name: a.name,
        resolution: (a.width && a.height) ? (a.width + '×' + a.height) : null,
        refresh: a.refresh || null,
        driver: a.driver || null
    }));
    return { monitors, adapters };
}

const GPU_VENDORS = { '0x8086': 'Intel', '0x10de': 'NVIDIA', '0x1002': 'AMD', '0x1af4': 'Red Hat / virtio', '0x15ad': 'VMware', '0x80ee': 'VirtualBox', '0x1234': 'QEMU', '0x1414': 'Microsoft Hyper-V', '0x1a03': 'ASPEED', '0x102b': 'Matrox' };

function parseLinux(stdout) {
    const monitors = [], adapters = [];
    let noDrm = false;
    for (const line of stdout.split(/\r?\n/)) {
        if (line === 'NODRM') { noDrm = true; continue; }
        const f = line.split('|');
        if (f[0] === 'MM' && f.length >= 6) {
            const [, connector, status, enabled, mode, edidHex] = f;
            if (status !== 'connected') continue;
            const e = edidHex ? parseEdid(edidHex) : null;
            const m = {
                name: e ? (e.name || e.text) : null,
                manufacturer: e ? e.manufacturer : null,
                manufacturerCode: e ? e.manufacturerCode : null,
                productCode: e ? e.productCode : null,
                serial: e ? e.serial : null,
                week: e ? e.week : null,
                year: e ? e.year : null,
                widthMm: e ? e.widthMm : null,
                heightMm: e ? e.heightMm : null,
                connection: connectorType(connector),
                resolution: mode || (e && e.preferredMode ? (e.preferredMode.width + '×' + e.preferredMode.height) : null),
                active: enabled === 'enabled',
                connector: connector,
                edidVersion: e ? e.edidVersion : null
            };
            if (m.resolution) m.resolution = m.resolution.replace('x', '×');
            if (!e) m.note = 'EDID nije dostupan';
            monitors.push(cleanMonitor(m));
        } else if (f[0] === 'GPU' && f.length >= 5) {
            adapters.push({ name: (GPU_VENDORS[f[2]] || f[2]) + ' ' + f[3] + ' (' + f[1] + ')', driver: f[4] || null, resolution: null, refresh: null });
        }
    }
    const r = { monitors, adapters };
    if (noDrm) r.warning = 'Nema /sys/class/drm konektora (server bez grafike ili vlasnički driver).';
    return r;
}

function parseMac(stdout) {
    const start = stdout.indexOf('{');
    if (start < 0) return { monitors: [], adapters: [], raw: stdout };
    const data = JSON.parse(stdout.substring(start));
    const monitors = [], adapters = [];
    for (const gpu of (data.SPDisplaysDataType || [])) {
        adapters.push({ name: gpu.sppci_model || gpu._name, driver: null, resolution: null, refresh: null });
        for (const d of (gpu.spdisplays_ndrvs || [])) {
            const vendorHex = d['_spdisplays_display-vendor-id'];
            const res = d._spdisplays_resolution || d.spdisplays_resolution || d._spdisplays_pixels || null;
            monitors.push(cleanMonitor({
                name: d._name || null,
                manufacturer: vendorHex ? ('Vendor 0x' + vendorHex) : null,
                manufacturerCode: vendorHex || null,
                productCode: d['_spdisplays_display-product-id'] || null,
                serial: d['_spdisplays_display-serial-number'] || d['spdisplays_display-serial-number'] || null,
                week: d['_spdisplays_display-week'] ? Number(d['_spdisplays_display-week']) : null,
                year: d['_spdisplays_display-year'] ? Number(d['_spdisplays_display-year']) : null,
                connection: d.spdisplays_connection_type ? String(d.spdisplays_connection_type).replace('spdisplays_', '') : null,
                resolution: res ? String(res).replace(/\s*x\s*/, '×') : null,
                active: d.spdisplays_online !== 'spdisplays_no',
                connector: d.spdisplays_main === 'spdisplays_yes' ? 'Glavni zaslon' : null
            }));
        }
    }
    return { monitors, adapters };
}

module.exports = {
    id: 'monitors',
    title: 'Monitori',
    timeout: 60,
    scripts: {
        win32: { shell: 'powershell', script: WINDOWS_SCRIPT },
        linux: { shell: 'sh', script: LINUX_SCRIPT },
        freebsd: { shell: 'sh', script: LINUX_SCRIPT },
        darwin: { shell: 'sh', script: MAC_SCRIPT }
    },
    parse: function (platform, stdout) {
        if (platform === 'win32') return parseWindows(stdout);
        if (platform === 'darwin') return parseMac(stdout);
        return parseLinux(stdout);
    },
    _internal: { parseWindows, parseLinux, parseMac, connectorType }
};
