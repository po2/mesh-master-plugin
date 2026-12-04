/**
 * Minimal EDID (1.3 / 1.4) parser + PNP vendor id lookup.
 */
"use strict";

// Most common display vendors (PNP ids). Unknown codes are shown as-is.
const PNP_IDS = {
    ACI: 'ASUS', ACR: 'Acer', AOC: 'AOC', API: 'Acer', APP: 'Apple', AUO: 'AU Optronics', AUS: 'ASUS',
    BNQ: 'BenQ', BOE: 'BOE', CMN: 'Innolux', CMO: 'Chi Mei', CPQ: 'Compaq', DEL: 'Dell', DELL: 'Dell',
    ENC: 'EIZO', EIZ: 'EIZO', FUS: 'Fujitsu', GBT: 'Gigabyte', GSM: 'LG', GWY: 'Gateway', HKC: 'HKC',
    HPN: 'HP', HSD: 'HannStar', HWP: 'HP', IVM: 'iiyama', LEN: 'Lenovo', LGD: 'LG Display', LPL: 'LG Philips',
    MEI: 'Panasonic', MSI: 'MSI', MST: 'MStar', NEC: 'NEC', NOK: 'Nokia', PHL: 'Philips', PNR: 'Planar',
    SAM: 'Samsung', SDC: 'Samsung Display', SEC: 'Samsung', SHP: 'Sharp', SNY: 'Sony', SPT: 'Sceptre',
    TOS: 'Toshiba', TSB: 'Toshiba', VIZ: 'Vizio', VSC: 'ViewSonic', XMI: 'Xiaomi', HIS: 'Hisense', TCL: 'TCL',
    RHT: 'Red Hat (virtual)', QEMU: 'QEMU', VBX: 'VirtualBox', MSFT: 'Microsoft', MS_: 'Microsoft', INL: 'InnoLux',
    LTN: 'Lite-On', KDS: 'KDS', CTX: 'CTX', NVD: 'NVIDIA', HUW: 'Huawei', YLT: 'Yuraku', PRI: 'Prism', WAC: 'Wacom'
};

function vendorName(code) {
    if (!code) return null;
    return PNP_IDS[code.toUpperCase()] || code;
}

function hexToBytes(hex) {
    hex = String(hex || '').replace(/[^0-9a-fA-F]/g, '');
    const out = [];
    for (let i = 0; i + 1 < hex.length; i += 2) out.push(parseInt(hex.substr(i, 2), 16));
    return out;
}

function descriptorText(b, off) {
    let s = '';
    for (let i = off + 5; i < off + 18; i++) {
        if (b[i] === 0x0A || b[i] === 0x00) break;
        s += String.fromCharCode(b[i]);
    }
    return s.trim();
}

const DIGITAL_INTERFACES = { 1: 'DVI', 2: 'HDMI', 3: 'HDMI', 4: 'MDDI', 5: 'DisplayPort' };

/**
 * @param {number[]|Buffer|string} input EDID bytes or a hex string
 * @returns {object|null}
 */
function parseEdid(input) {
    const b = (typeof input === 'string') ? hexToBytes(input) : Array.from(input || []);
    if (b.length < 128) return null;
    const header = [0x00, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0x00];
    for (let i = 0; i < 8; i++) if (b[i] !== header[i]) return null;

    const m = (b[8] << 8) | b[9];
    const manufacturerCode = String.fromCharCode(((m >> 10) & 31) + 64, ((m >> 5) & 31) + 64, (m & 31) + 64);
    const productCode = ((b[11] << 8) | b[10]).toString(16).toUpperCase().padStart(4, '0');
    const serialNumeric = (b[12] | (b[13] << 8) | (b[14] << 16) | (b[15] << 24)) >>> 0;
    const week = b[16];
    const year = b[17] + 1990;
    const version = b[18] + '.' + b[19];
    const digital = (b[20] & 0x80) !== 0;
    let widthCm = b[21], heightCm = b[22];

    const r = {
        manufacturerCode,
        manufacturer: vendorName(manufacturerCode),
        productCode,
        serial: serialNumeric ? String(serialNumeric) : null,
        week: (week > 0 && week <= 54) ? week : null,
        year: year,
        modelYear: week === 0xFF,
        edidVersion: version,
        digital,
        interface: (digital && b[18] === 1 && b[19] >= 4) ? (DIGITAL_INTERFACES[b[20] & 0x0F] || null) : (digital ? null : 'Analog'),
        name: null,
        text: null,
        widthMm: null,
        heightMm: null,
        preferredMode: null,
        extensions: b[126]
    };

    for (let off = 54; off <= 108; off += 18) {
        if (b[off] === 0 && b[off + 1] === 0) {
            const tag = b[off + 3];
            if (tag === 0xFC) r.name = descriptorText(b, off);
            else if (tag === 0xFF) { const s = descriptorText(b, off); if (s) r.serial = s; }
            else if (tag === 0xFE && !r.text) r.text = descriptorText(b, off);
        } else {
            const pixelClock = (b[off] | (b[off + 1] << 8)) * 10000; // Hz
            const hActive = b[off + 2] | ((b[off + 4] & 0xF0) << 4);
            const hBlank = b[off + 3] | ((b[off + 4] & 0x0F) << 8);
            const vActive = b[off + 5] | ((b[off + 7] & 0xF0) << 4);
            const vBlank = b[off + 6] | ((b[off + 7] & 0x0F) << 8);
            const wMm = b[off + 12] | ((b[off + 14] & 0xF0) << 4);
            const hMm = b[off + 13] | ((b[off + 14] & 0x0F) << 8);
            if (r.preferredMode == null && hActive && vActive) {
                const total = (hActive + hBlank) * (vActive + vBlank);
                r.preferredMode = { width: hActive, height: vActive, refresh: total ? Math.round(pixelClock / total * 100) / 100 : null };
                if (wMm && hMm) { r.widthMm = wMm; r.heightMm = hMm; }
            }
        }
    }
    if (r.widthMm == null && widthCm && heightCm) { r.widthMm = widthCm * 10; r.heightMm = heightCm * 10; }
    return r;
}

function diagonalInch(widthMm, heightMm) {
    if (!widthMm || !heightMm) return null;
    return Math.round(Math.sqrt(widthMm * widthMm + heightMm * heightMm) / 25.4 * 10) / 10;
}

module.exports = { parseEdid, vendorName, diagonalInch, hexToBytes };
