// Run: node --test test/
"use strict";
const test = require('node:test');
const assert = require('node:assert');
const { parseEdid } = require('../lib/edid.js');
const monitors = require('../tasks/monitors.js');

// Build a valid 128-byte EDID 1.4 block: DELL, product 0xA0B3, 2021 week 12,
// DisplayPort, 597x336 mm, 3840x2160@60, name "DELL U2720Q", serial "ABC1234".
function makeEdid() {
    const b = new Array(128).fill(0);
    [0x00, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0x00].forEach((v, i) => b[i] = v);
    const code = ((4) << 10) | ((5) << 5) | 12; // D=4 E=5 L=12
    b[8] = code >> 8; b[9] = code & 0xFF;
    b[10] = 0xB3; b[11] = 0xA0;
    b[12] = 0x4C; b[13] = 0x30; b[14] = 0x42; b[15] = 0x31;
    b[16] = 12; b[17] = 2021 - 1990; b[18] = 1; b[19] = 4;
    b[20] = 0x80 | 0x05; b[21] = 60; b[22] = 34;
    // DTD: 533.25 MHz, 3840x2160, blanking 160 / 62
    let o = 54;
    const pc = 53325; b[o] = pc & 0xFF; b[o + 1] = pc >> 8;
    b[o + 2] = 3840 & 0xFF; b[o + 3] = 160; b[o + 4] = ((3840 >> 8) << 4) | 0;
    b[o + 5] = 2160 & 0xFF; b[o + 6] = 62; b[o + 7] = ((2160 >> 8) << 4) | 0;
    b[o + 12] = 597 & 0xFF; b[o + 13] = 336 & 0xFF; b[o + 14] = ((597 >> 8) << 4) | (336 >> 8);
    const text = (off, tag, s) => { b[off + 3] = tag; const t = (s + '\n').padEnd(13, ' '); for (let i = 0; i < 13; i++) b[off + 5 + i] = t.charCodeAt(i); };
    text(72, 0xFC, 'DELL U2720Q');
    text(90, 0xFF, 'ABC1234');
    text(108, 0xFD, '');
    let sum = 0; for (let i = 0; i < 127; i++) sum += b[i]; b[127] = (256 - (sum % 256)) % 256;
    return b;
}
const toHex = (b) => b.map((x) => x.toString(16).padStart(2, '0')).join('');

test('EDID parser', () => {
    const e = parseEdid(toHex(makeEdid()));
    assert.strictEqual(e.manufacturerCode, 'DEL');
    assert.strictEqual(e.manufacturer, 'Dell');
    assert.strictEqual(e.productCode, 'A0B3');
    assert.strictEqual(e.name, 'DELL U2720Q');
    assert.strictEqual(e.serial, 'ABC1234');
    assert.strictEqual(e.year, 2021);
    assert.strictEqual(e.week, 12);
    assert.strictEqual(e.interface, 'DisplayPort');
    assert.deepStrictEqual([e.widthMm, e.heightMm], [597, 336]);
    assert.strictEqual(e.preferredMode.width, 3840);
    assert.strictEqual(e.preferredMode.height, 2160);
    assert.strictEqual(e.preferredMode.refresh, 60);
    assert.strictEqual(parseEdid('00ff'), null);
});

test('Linux output', () => {
    const out = [
        'MM|card0-DP-1|connected|enabled|3840x2160|' + toHex(makeEdid()),
        'MM|card0-HDMI-A-1|disconnected|disabled||',
        'MM|card0-eDP-1|connected|enabled|1920x1080|',
        'GPU|card0|0x8086|0x9a49|i915'
    ].join('\n');
    const r = monitors.parse('linux', out);
    assert.strictEqual(r.monitors.length, 2);
    const m = r.monitors[0];
    assert.strictEqual(m.name, 'DELL U2720Q');
    assert.strictEqual(m.connection, 'DisplayPort');
    assert.strictEqual(m.resolution, '3840×2160');
    assert.strictEqual(m.diagonalInch, 27);
    assert.strictEqual(r.monitors[1].connection, 'eDP (interni)');
    assert.strictEqual(r.monitors[1].note, 'EDID nije dostupan');
    assert.strictEqual(r.adapters[0].name, 'Intel 0x9a49 (card0)');
    assert.ok(monitors.parse('linux', 'NODRM\n').warning);
});

test('Windows output', () => {
    const json = JSON.stringify({
        monitors: { instance: 'DISPLAY\\DELA0B3\\5&1', active: true, manufacturerCode: 'DEL', productCode: 'A0B3', serial: 'ABC1234', name: 'DELL U2720Q', week: 12, year: 2021, widthCm: 60, heightCm: 34, videoOutput: 10, preferredMode: { width: 3840, height: 2160 } },
        legacy: [],
        adapters: [{ name: 'Intel(R) UHD Graphics', width: 3840, height: 2160, refresh: 60, driver: '31.0.101' }]
    });
    const r = monitors.parse('win32', '﻿' + json + '\r\n');
    assert.strictEqual(r.monitors.length, 1);
    assert.strictEqual(r.monitors[0].manufacturer, 'Dell');
    assert.strictEqual(r.monitors[0].connection, 'DisplayPort');
    assert.strictEqual(r.monitors[0].diagonalInch, 27.2);
    assert.strictEqual(r.adapters[0].resolution, '3840×2160');
});

test('macOS output', () => {
    const json = JSON.stringify({ SPDisplaysDataType: [{ sppci_model: 'Apple M1', spdisplays_ndrvs: [{ _name: 'LG HDR 4K', '_spdisplays_display-vendor-id': '1e6d', _spdisplays_resolution: '3840 x 2160 @ 60.00Hz', spdisplays_main: 'spdisplays_yes', spdisplays_online: 'spdisplays_yes', spdisplays_connection_type: 'spdisplays_displayport' }] }] });
    const r = monitors.parse('darwin', json);
    assert.strictEqual(r.monitors[0].name, 'LG HDR 4K');
    assert.strictEqual(r.monitors[0].connection, 'displayport');
    assert.strictEqual(r.adapters[0].name, 'Apple M1');
});

test('task scripts are well formed', () => {
    for (const p of ['win32', 'linux', 'darwin']) {
        assert.ok(monitors.scripts[p].script.length > 10);
        assert.ok(!monitors.scripts[p].script.includes('${'));
    }
});
