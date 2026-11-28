/*
 * AI.duino - CLI Model Lists
 * Copyright 2026 Monster Maker
 *
 * Licensed under the Apache License, Version 2.0
 *
 * CLI providers with cli.modelsCommand in providerConfigs.js are asked for
 * their models once per session, so new models show up without a config
 * update. Nothing here is required: on any failure the static list remains.
 * Parsers taken from Agentuino (modelCatalog.js).
 */

"use strict";

const { execFile } = require('child_process');
const cliSupport = require('./cliSupport');

const LIST_TIMEOUT_MS = 30000;
// opencode models --verbose prints a JSON block per model, several hundred KB
const MAX_LIST_BUFFER = 16 * 1024 * 1024;
const MAX_MODELS = 200;
const HIDDEN_VISIBILITY = 'hide';
const MODEL_ID = /^[\w.:/@-]{2,120}$/;
// opencode-verbose: a model ID on its own line, then its JSON block up to a "}" line
const OPENCODE_BLOCK = /^(\S+)\r?\n(\{[\s\S]*?\r?\n\})\s*$/gm;

// Key: provider name and executable, value: Promise of the list
const cache = new Map();

/**
 * Parse JSON without throwing
 * @param {string} text - Text
 * @returns {*} Data or null
 */
function parseJson(text) {
    try {
        return JSON.parse(text);
    } catch {
        return null;
    }
}

/**
 * One model per line, the first word counts. Headings ("Models:") are skipped.
 * @param {string} text - Output
 * @returns {string[]} Model IDs
 */
function parseLines(text) {
    return String(text).split(/\r?\n/)
        .map(line => line.trim())
        .filter(line => line && !line.endsWith(':'))
        .map(line => line.split(/\s+/)[0]);
}

/**
 * codex debug models: {models: [{slug, visibility}]}
 * @param {string} text - Output
 * @returns {string[]} Model IDs
 */
function parseCodexJson(text) {
    const data = parseJson(text);
    if (!Array.isArray(data?.models)) return [];
    return data.models
        .filter(model => typeof model?.slug === 'string' && model.visibility !== HIDDEN_VISIBILITY)
        .map(model => model.slug);
}

/**
 * opencode models --verbose: "provider/model" lines, each followed by a JSON block
 * @param {string} text - Output
 * @returns {string[]} Model IDs
 */
function parseOpencodeVerbose(text) {
    return [...String(text).matchAll(OPENCODE_BLOCK)].map(match => match[1]);
}

const PARSERS = {
    'lines': parseLines,
    'codex-json': parseCodexJson,
    'opencode-verbose': parseOpencodeVerbose
};

/**
 * Parse the output of a model list command
 * @param {string} format - Format from cli.modelsCommand
 * @param {string} text - Output
 * @returns {string[]} Unique model IDs
 */
function parse(format, text) {
    const parser = PARSERS[format];
    if (!parser) return [];
    return [...new Set(parser(text).filter(id => MODEL_ID.test(id)))].slice(0, MAX_MODELS);
}

/**
 * Run the model list command
 * @param {Object} command - {args, format}
 * @param {string} toolPath - Executable
 * @returns {Promise<string[]>} Model IDs, empty on any failure
 */
function runList(command, toolPath) {
    return new Promise(resolve => {
        try {
            const isCmd = process.platform === 'win32' && /\.cmd$/i.test(toolPath);
            const child = execFile(toolPath, command.args, {
                timeout: LIST_TIMEOUT_MS,
                maxBuffer: MAX_LIST_BUFFER,
                windowsHide: true,
                shell: isCmd
            }, (err, stdout) => resolve(err ? [] : parse(command.format, stdout)));
            // Nothing to read: an agent waiting for a prompt on stdin ends at once
            child.stdin?.on('error', () => {});
            child.stdin?.end();
        } catch {
            resolve([]);
        }
    });
}

/**
 * Models a CLI provider reports, asked once per session. A failed attempt is
 * not kept, so the next model selection tries again (e.g. after logging in).
 * @param {Object} provider - Provider config
 * @param {string} storedValue - Stored path (format: path|model)
 * @returns {Promise<Array<{id, name, displayName}>>} Models
 */
async function listModels(provider, storedValue) {
    const command = provider?.cli?.modelsCommand;
    const toolPath = typeof storedValue === 'string' ? storedValue.split('|')[0].trim() : '';
    if (!command || !cliSupport.isStringList(command.args) || !PARSERS[command.format] || !toolPath) {
        return [];
    }
    const key = `${provider.name}\n${toolPath}`;
    if (!cache.has(key)) {
        const promise = runList(command, toolPath).then(ids => {
            if (ids.length === 0) cache.delete(key);
            return ids;
        });
        cache.set(key, promise);
    }
    const ids = await cache.get(key);
    return ids.map(id => ({ id, name: id, displayName: id }));
}

/**
 * Static models first (curated names), then the ones the CLI reports in addition
 * @param {Array} staticModels - Models from the config
 * @param {Array} listed - Models from listModels
 * @returns {Array} Merged list
 */
function merge(staticModels, listed) {
    const known = new Set(staticModels.map(model => model.id));
    return [...staticModels, ...listed.filter(model => !known.has(model.id))];
}

module.exports = {
    parse,
    listModels,
    merge
};
