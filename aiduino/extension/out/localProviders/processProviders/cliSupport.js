/*
 * AI.duino - CLI Support
 * Copyright 2026 Monster Maker
 *
 * Licensed under the Apache License, Version 2.0
 *
 * Reads the optional "cli" block of a CLI provider in providerConfigs.js, so
 * changed CLI options, login hints and error texts can be fixed by a config
 * update instead of a release. Everything here is data: argument templates,
 * regular expressions as strings, paths with placeholders. Without a "cli"
 * block (or with broken values) the agent modules use their built-in defaults.
 *
 * Argument templates (cli.args):
 *   chat, agentic  base arguments for chat and agentic mode
 *   model          used when a model is selected (not 'default')
 *   resume         used when a session is continued
 *   prompt         prompt as argument; leave out when the prompt goes via stdin
 *   order          order of the groups, default ['base', 'model', 'resume', 'prompt']
 * Placeholders: {prompt}, {model}, {session}, {runDir}
 * cli.stdin: text written to stdin, null for none. {prompt} and {promptJson}
 * (the prompt as JSON string) are replaced.
 */

"use strict";

const os = require('os');
const path = require('path');

const DEFAULT_ORDER = ['base', 'model', 'resume', 'prompt'];
const GROUPS = ['base', 'model', 'resume', 'prompt'];
const PLACEHOLDER = /\{(prompt|promptJson|model|session|runDir|home|localAppData|appData|exe)\}/g;
const VERSION_NUMBER = /\d+\.\d+\.\d+/;
// Typical answers of a CLI to an option it does not know (too old or option renamed)
const UNKNOWN_OPTION = /unrecognized arguments?|unknown (option|argument|flag)|no such option|unexpected argument|invalid option/i;
// Module names are file names in this folder; nothing else may be required
const MODULE_NAME = /^[A-Za-z][A-Za-z0-9]*$/;

/**
 * Is this a list of strings?
 * @param {*} value - Value
 * @returns {boolean}
 */
function isStringList(value) {
    return Array.isArray(value) && value.every(item => typeof item === 'string');
}

/**
 * Replace placeholders in a string
 * @param {string} text - Template
 * @param {Object} values - Placeholder values
 * @returns {string|null} Result, null if a placeholder has no value
 */
function fill(text, values) {
    let missing = false;
    const result = text.replace(PLACEHOLDER, (match, name) => {
        const value = values[name];
        if (value === undefined || value === null) {
            missing = true;
            return match;
        }
        return String(value);
    });
    return missing ? null : result;
}

/**
 * Build the arguments of a run from the config templates
 * @param {Object|undefined} cli - "cli" block of the provider
 * @param {Object} run - {prompt, sessionId, agenticMode, modelId, runDir}
 * @returns {string[]|null} Arguments, null if the config has no usable templates
 */
function buildArgs(cli, run) {
    const templates = cli?.args;
    if (!templates || typeof templates !== 'object') return null;
    const base = run.agenticMode ? templates.agentic : templates.chat;
    if (!isStringList(base)) return null;

    const values = {
        prompt: run.prompt,
        model: run.modelId && run.modelId !== 'default' ? run.modelId : null,
        session: run.sessionId || null,
        runDir: run.runDir || null
    };
    const groups = {
        base,
        model: values.model ? templates.model : null,
        resume: values.session ? templates.resume : null,
        prompt: templates.prompt
    };
    const order = isStringList(templates.order) && templates.order.every(name => GROUPS.includes(name))
        ? templates.order
        : DEFAULT_ORDER;

    const args = [];
    for (const name of order) {
        const group = groups[name];
        if (group === null || group === undefined) continue;
        if (!isStringList(group)) return null;
        for (const part of group) {
            const value = fill(part, values);
            // A base argument without its value (e.g. no run folder) makes the template unusable
            if (value === null) {
                if (name === 'base') return null;
                continue;
            }
            args.push(value);
        }
    }
    return args;
}

/**
 * What to write to stdin
 * @param {Object|undefined} cli - "cli" block of the provider
 * @param {string} prompt - Prompt
 * @param {string|null} fallback - Built-in behaviour of the module (prompt or null)
 * @returns {string|null} Text for stdin, null for none
 */
function stdinInput(cli, prompt, fallback) {
    if (!cli || !('stdin' in cli)) return fallback;
    if (cli.stdin === null) return null;
    if (typeof cli.stdin !== 'string') return fallback;
    return cli.stdin.split('{promptJson}').map(part => part.split('{prompt}').join(prompt)).join(JSON.stringify(prompt));
}

/**
 * Regular expression from a config string
 * @param {*} source - Pattern as string
 * @returns {RegExp|null} Case-insensitive expression, null if missing or invalid
 */
function toRegExp(source) {
    if (typeof source !== 'string' || !source) return null;
    try {
        return new RegExp(source, 'i');
    } catch {
        return null;
    }
}

/**
 * Does the message match a pattern of the cli block?
 * @param {Object|undefined} cli - "cli" block
 * @param {string} key - 'sessionNotFound' or 'authError'
 * @param {string} message - Error message
 * @returns {boolean|null} Result, null if the config has no usable pattern
 */
function matches(cli, key, message) {
    const pattern = toRegExp(cli?.[key]);
    return pattern ? pattern.test(message || '') : null;
}

/**
 * Error for a CLI that does not know an option: probably too old
 * @param {Object} provider - Provider config
 * @param {Error} error - Error of the run
 * @param {Function} t - Translation function
 * @returns {Error|null} Friendlier error, null if not applicable
 */
function tooOldError(provider, error, t) {
    const cli = provider?.cli;
    if (!cli?.minVersion || !VERSION_NUMBER.test(cli.minVersion)) return null;
    if (!UNKNOWN_OPTION.test(error?.message || '')) return null;
    const name = String(provider.name || '').replace(/\s*\(.*\)\s*$/, '');
    return new Error(t('errors.cliTooOld', name, cli.minVersion, cli.updateHint || ''));
}

/**
 * Candidate paths of the executable from the config, placeholders resolved
 * @param {Object|undefined} cli - "cli" block
 * @param {string} name - Executable name
 * @returns {string[]} Paths for this platform
 */
function candidatePaths(cli, name) {
    const isWindows = process.platform === 'win32';
    const list = cli?.candidates?.[isWindows ? 'windows' : 'unix'];
    if (!isStringList(list)) return [];
    const home = os.homedir();
    const values = {
        home,
        localAppData: process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'),
        appData: process.env.APPDATA || path.join(home, 'AppData', 'Roaming'),
        exe: isWindows ? `${name}.exe` : name
    };
    return list.map(entry => fill(entry, values)).filter(Boolean).map(entry => path.normalize(entry));
}

/**
 * Check a module name from the config before it is used in require()
 * @param {*} name - agentModule
 * @returns {boolean}
 */
function isValidModuleName(name) {
    return typeof name === 'string' && MODULE_NAME.test(name);
}

module.exports = {
    buildArgs,
    stdinInput,
    toRegExp,
    matches,
    tooOldError,
    candidatePaths,
    isValidModuleName,
    isStringList,
    fill
};
