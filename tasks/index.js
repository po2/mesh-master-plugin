/**
 * Registry of predefined tasks. To add a new feature, create tasks/<name>.js
 * (same shape as monitors.js) and add it to the list below.
 */
"use strict";

const tasks = [
    require('./monitors.js'),
    require('./printers.js')
];

module.exports = {};
for (const t of tasks) module.exports[t.id] = t;
