/**
 * CSV for Excel (Croatian / European locale): ';' separator, decimal comma,
 * UTF-8 with BOM so č/ć/š/ž display correctly.
 */
"use strict";

function cell(v) {
    if (v === null || v === undefined) return '';
    if (typeof v === 'number') return String(v).replace('.', ',');
    if (typeof v === 'boolean') return v ? 'Da' : 'Ne';
    let s = String(v);
    // Prevent formula injection when the file is opened in Excel (=, +, -, @ at start)
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
    if (/[;"\r\n]/.test(s)) s = '"' + s.replace(/"/g, '""') + '"';
    return s;
}

function toCsv(header, rows) {
    const lines = [header.map(cell).join(';')];
    for (const r of rows) lines.push(r.map(cell).join(';'));
    return '﻿' + lines.join('\r\n') + '\r\n';
}

module.exports = { toCsv, cell };
