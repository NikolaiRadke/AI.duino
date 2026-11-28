/*
 * AI.duino - Agent Login
 * Copyright 2026 Monster Maker
 *
 * Licensed under the Apache License, Version 2.0
 *
 * Recognizes expired or missing logins of CLI agents and offers to run the
 * agent's login command in the system terminal (the Arduino IDE has none).
 * Patterns and terminal handling taken from Agentuino.
 */

"use strict";

const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const cliSupport = require('../localProviders/processProviders/cliSupport');

const IS_WINDOWS = process.platform === 'win32';

// Login errors per agent module. Only checked when a run already failed.
const AUTH_PATTERNS = {
    claudeCode: /\/login|not logged in|login expired|oauth|authentication_(error|failed)|invalid api key/i,
    codexCli: /401|unauthori[sz]ed|not logged in|login required|api key|oauth|refresh|expired/i,
    mistralVibe: /401|unauthori[sz]ed|api key|setup|credential|login/i,
    openCode: /401|unauthori[sz]ed|api key|authenticat|oauth|credential|log ?in|ProviderAuthError/i,
    geminiCli: /401|unauthori[sz]ed|api key|authenticat|oauth|credential|log ?in/i
};

// Arguments of the login command per agent module (claude and gemini log in interactively)
const LOGIN_ARGS = {
    claudeCode: [],
    codexCli: ['login'],
    mistralVibe: ['--setup'],
    openCode: ['auth', 'login'],
    geminiCli: []
};

// ===== CONSTANTS =====

// Linux terminals in order of preference, each with the option after which the
// rest of the line is the command. x-terminal-emulator comes last: what its -e
// takes depends on the terminal it points to.
const LINUX_TERMINALS = [
    { name: 'gnome-terminal', run: ['--'] },
    { name: 'konsole', run: ['-e'] },
    { name: 'xfce4-terminal', run: ['-x'] },
    { name: 'mate-terminal', run: ['-x'] },
    { name: 'kitty', run: [] },
    { name: 'alacritty', run: ['-e'] },
    { name: 'xterm', run: ['-e'] },
    { name: 'x-terminal-emulator', run: ['-e'] }
];
const OSASCRIPT = '/usr/bin/osascript';

// ===== HELPERS =====

/**
 * Quote an argument for a POSIX shell
 * @param {string} arg - Argument
 * @returns {string} Quoted argument
 */
function quotePosix(arg) {
    return /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${String(arg).replace(/'/g, `'\\''`)}'`;
}

/**
 * Find an executable in PATH
 * @param {string} name - Executable name
 * @returns {string|null} Full path
 */
function findInPath(name) {
    for (const dir of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
        const file = path.join(dir, name);
        try {
            fs.accessSync(file, fs.constants.X_OK);
            return file;
        } catch { /* not here */ }
    }
    return null;
}

/**
 * Start a detached process, report whether it could be started
 * @param {string} command - Executable
 * @param {string[]} args - Arguments
 * @param {Object} options - spawn() options
 * @returns {Promise<boolean>} Started
 */
function launch(command, args, options) {
    return new Promise(resolve => {
        try {
            const child = spawn(command, args, { ...options, detached: true, stdio: 'ignore' });
            child.once('error', () => resolve(false));
            child.once('spawn', () => {
                child.unref();
                resolve(true);
            });
        } catch {
            resolve(false);
        }
    });
}

// ===== PUBLIC =====

/**
 * Open the system terminal in a folder and run a command in it
 * @param {string} toolPath - Executable of the agent (full path or name)
 * @param {string[]} args - Arguments, e.g. ['login']
 * @param {string} cwd - Folder for the terminal
 * @returns {Promise<boolean>} A terminal was opened
 */
async function openInTerminal(toolPath, args, cwd) {
    if (IS_WINDOWS) {
        // The outer quotes keep cmd /k from stripping the quotes of the path
        const line = [toolPath, ...args].map(a => (/[\s&()^|<>"]/.test(a) ? `"${a}"` : a)).join(' ');
        return launch('cmd.exe', ['/d', '/c', `start "" cmd /k "${line}"`], { cwd, windowsVerbatimArguments: true });
    }

    const line = [toolPath, ...args].map(quotePosix).join(' ');
    if (process.platform === 'darwin') {
        const script = `cd ${quotePosix(cwd)} && ${line}`.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
        return launch(OSASCRIPT, [
            '-e', `tell application "Terminal" to do script "${script}"`,
            '-e', 'tell application "Terminal" to activate'
        ], { cwd });
    }

    // Keep the terminal open after the agent ends, so messages stay readable
    const shell = process.env.SHELL || '/bin/sh';
    const script = `${line}; exec ${quotePosix(shell)}`;
    for (const terminal of LINUX_TERMINALS) {
        const found = findInPath(terminal.name);
        if (found && await launch(found, [...terminal.run, shell, '-c', script], { cwd })) return true;
    }
    return false;
}

/**
 * Check whether an error message of a failed run means a missing or expired login
 * @param {string} agentModule - Agent module name from providerConfigs.js
 * @param {string} message - Error message
 * @param {Object} provider - Provider config (optional): cli.authError wins over the built-in pattern
 * @returns {boolean}
 */
function isAuthError(agentModule, message, provider = null) {
    const fromConfig = cliSupport.matches(provider?.cli, 'authError', message);
    if (fromConfig !== null) return Boolean(message) && fromConfig;
    const pattern = AUTH_PATTERNS[agentModule];
    return Boolean(pattern && message && pattern.test(message));
}

/**
 * Login arguments: cli.loginArgs from the config, else the built-in ones
 * @param {Object} provider - Provider config
 * @returns {string[]} Arguments
 */
function loginArgs(provider) {
    const fromConfig = provider?.cli?.loginArgs;
    return cliSupport.isStringList(fromConfig) ? fromConfig : (LOGIN_ARGS[provider?.agentModule] || []);
}

/**
 * API key login of an agent (e.g. Antigravity with a Gemini API key), from cli.apiKeyLogin:
 * {keyFrom, env, settingsFile, settings}. The key of the provider keyFrom is passed in the
 * environment variable env, but only while the agent's settings file contains the settings.
 * @param {Object} provider - Provider config
 * @returns {Object|null} Checked block with the resolved settings file, null if none
 */
function apiKeyLogin(provider) {
    const block = provider?.cli?.apiKeyLogin;
    if (!block || typeof block !== 'object') return null;
    const { keyFrom, env, settingsFile, settings } = block;
    if (typeof keyFrom !== 'string' || typeof env !== 'string' || !/^[A-Z][A-Z0-9_]*$/.test(env)) return null;
    if (typeof settingsFile !== 'string' || !settings || typeof settings !== 'object') return null;
    const file = cliSupport.fill(settingsFile, { home: require('os').homedir() });
    return file ? { keyFrom, env, settings, file: path.normalize(file) } : null;
}

/**
 * Read a JSON settings file
 * @param {string} file - Path
 * @returns {Object|null} Content ({} if the file does not exist), null if unreadable
 */
function readSettings(file) {
    if (!fs.existsSync(file)) return {};
    try {
        const data = JSON.parse(fs.readFileSync(file, 'utf8'));
        return data && typeof data === 'object' && !Array.isArray(data) ? data : null;
    } catch {
        return null;
    }
}

/**
 * Stored API key of a provider (keyfile format: key|model)
 * @param {Object} apiKeys - All stored keys
 * @param {string} providerId - Provider ID
 * @returns {string|null} Key
 */
function storedKey(apiKeys, providerId) {
    const value = apiKeys?.[providerId];
    return typeof value === 'string' && value.trim() ? value.split('|')[0].trim() : null;
}

/**
 * Environment for a run: the API key, if the agent is switched to API key login
 * @param {Object} provider - Provider config
 * @param {Object} apiKeys - All stored keys
 * @returns {Object|null} Environment additions, null for none
 */
function apiKeyEnv(provider, apiKeys) {
    const login = apiKeyLogin(provider);
    if (!login) return null;
    const settings = readSettings(login.file);
    const active = settings && Object.entries(login.settings).every(([key, value]) => settings[key] === value);
    const key = storedKey(apiKeys, login.keyFrom);
    return active && key ? { [login.env]: key } : null;
}

/**
 * Switch the agent to API key login after asking: writes the settings into its settings file
 * @param {Object} context - Extension context (t, apiKeys, minimalModelManager)
 * @param {Object} provider - Provider config
 * @returns {Promise<boolean>} Switched
 */
async function enableApiKeyLogin(context, provider) {
    const { t } = context;
    const login = apiKeyLogin(provider);
    if (!login) return false;
    const keyProvider = context.minimalModelManager?.providers?.[login.keyFrom];
    const keyName = keyProvider?.name || login.keyFrom;
    if (!storedKey(context.apiKeys, login.keyFrom)) {
        vscode.window.showErrorMessage(t('errors.apiKeyLoginNoKey', provider.name, keyName));
        return false;
    }
    const confirm = t('buttons.continue');
    const choice = await vscode.window.showWarningMessage(
        t('messages.apiKeyLoginConfirm', provider.name, keyName, login.file), { modal: true }, confirm
    );
    if (choice !== confirm) return false;

    const settings = readSettings(login.file);
    if (!settings) {
        vscode.window.showErrorMessage(t('errors.apiKeyLoginFailed', login.file));
        return false;
    }
    try {
        fs.mkdirSync(path.dirname(login.file), { recursive: true });
        fs.writeFileSync(login.file, JSON.stringify({ ...settings, ...login.settings }, null, 2) + '\n');
    } catch {
        vscode.window.showErrorMessage(t('errors.apiKeyLoginFailed', login.file));
        return false;
    }
    vscode.window.showInformationMessage(t('messages.apiKeyLoginEnabled', provider.name, keyName));
    return true;
}

/**
 * Tell the user the agent needs a login and offer to open it in a terminal.
 * Does not wait for the user.
 * @param {Object} context - Extension context (t)
 * @param {Object} provider - Provider config
 * @param {string} toolPath - Agent executable
 * @param {string|null} cwd - Sketch folder
 */
function offerLogin(context, provider, toolPath, cwd) {
    const { t } = context;
    const args = loginArgs(provider);
    const command = [toolPath, ...args].join(' ');
    const button = t('buttons.loginTerminal');
    const login = apiKeyLogin(provider);
    const keyName = login && (context.minimalModelManager?.providers?.[login.keyFrom]?.name || login.keyFrom);
    const keyButton = login ? t('buttons.useApiKey', keyName) : null;
    const buttons = keyButton ? [button, keyButton] : [button];

    vscode.window.showErrorMessage(t('errors.agentLogin', provider.name), ...buttons).then(async choice => {
        if (keyButton && choice === keyButton) {
            await enableApiKeyLogin(context, provider);
            return;
        }
        if (choice !== button) return;
        const folder = cwd && fs.existsSync(cwd) ? cwd : require('os').homedir();
        const opened = await openInTerminal(toolPath, args, folder);
        if (!opened) {
            // No terminal found: give the command to copy
            await vscode.env.clipboard.writeText(command);
            vscode.window.showInformationMessage(t('messages.loginCommandCopied', command));
        }
    });
}

module.exports = {
    isAuthError,
    offerLogin,
    openInTerminal,
    apiKeyEnv
};
