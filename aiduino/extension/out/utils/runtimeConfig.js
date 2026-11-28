/*
 * AI.duino - Runtime Config
 * Copyright 2026 Monster Maker
 *
 * Licensed under the Apache License, Version 2.0
 *
 * RUNTIME_CONFIG in providerConfigs.js holds data that is not about a single
 * provider but may change without an AI.duino release: phrases of retired
 * models, Arduino IDE log lines and install paths. Older AI.duino versions do
 * not read this export. Everything is optional; missing or broken values fall
 * back to the built-in defaults of the caller.
 */

"use strict";

const os = require('os');
const path = require('path');

let cached = null;

/**
 * Remember RUNTIME_CONFIG of the config file in use
 * @param {*} runtime - Export of providerConfigs.js
 */
function setRuntimeConfig(runtime) {
    cached = runtime && typeof runtime === 'object' && !Array.isArray(runtime) ? runtime : {};
}

/**
 * RUNTIME_CONFIG of the config file in use
 * @returns {Object} Runtime config ({} if none)
 */
function getRuntimeConfig() {
    if (!cached) {
        try {
            // Loading the provider configs also sets the runtime config
            require('./configUpdater').loadProviderConfigs();
        } catch {
            cached = {};
        }
    }
    return cached || {};
}

/**
 * List of strings from the runtime config
 * @param {string} key - Key
 * @returns {string[]|null} List, null if missing or not a list of strings
 */
function stringList(key) {
    const value = getRuntimeConfig()[key];
    return Array.isArray(value) && value.length > 0 && value.every(item => typeof item === 'string') ? value : null;
}

/**
 * Regular expressions from the runtime config (strings, case-insensitive)
 * @param {string} key - Key
 * @returns {RegExp[]|null} Expressions, null if none is usable
 */
function patterns(key) {
    const list = stringList(key) || [];
    const result = [];
    for (const source of list) {
        try {
            result.push(new RegExp(source, 'i'));
        } catch {
            // A broken pattern is skipped, the others still count
        }
    }
    return result.length > 0 ? result : null;
}

/**
 * Paths for this platform from the runtime config, placeholders resolved.
 * Format: {linux: [...], darwin: [...], win32: [...]}
 * Placeholders: {home}, {appData}, {localAppData}, {programFiles}, {appRoot}, {exe}
 * @param {string} key - Key
 * @param {Object} values - Extra placeholder values (e.g. {appRoot, exe})
 * @returns {string[]} Paths (may be empty)
 */
function platformPaths(key, values = {}) {
    const entry = getRuntimeConfig()[key];
    const list = entry && typeof entry === 'object' ? entry[process.platform] : null;
    if (!Array.isArray(list)) return [];
    const home = os.homedir();
    const all = {
        home,
        appData: process.env.APPDATA || path.join(home, 'AppData', 'Roaming'),
        localAppData: process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'),
        programFiles: process.env.ProgramFiles || 'C:\\Program Files',
        ...values
    };
    const result = [];
    for (const item of list) {
        if (typeof item !== 'string') continue;
        let missing = false;
        const filled = item.replace(/\{(\w+)\}/g, (match, name) => {
            if (all[name] === undefined || all[name] === null) {
                missing = true;
                return match;
            }
            return String(all[name]);
        });
        if (!missing) result.push(path.normalize(filled));
    }
    return result;
}

module.exports = {
    setRuntimeConfig,
    getRuntimeConfig,
    stringList,
    patterns,
    platformPaths
};
