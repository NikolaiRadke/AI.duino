#!/usr/bin/env node
/*
 * AI.duino - Check the CLI providers against the real CLIs
 * Copyright 2026 Monster Maker
 *
 * Licensed under the Apache License, Version 2.0
 *
 * The CLIs change their options without AI.duino changing anything. This script
 * takes the options AI.duino really uses and checks that each one still appears
 * in the help text of the installed CLI. No login needed. Both sources count:
 * - the "cli.args" templates in providerConfigs.js (AI.duino ≥ 2.9.0 uses them,
 *   so a failure here can be fixed with a config update)
 * - buildArgs() of each agent module (older versions and the fallback use them;
 *   a failure here only means older installations are affected)
 *
 * Usage: node .github/scripts/check-cli-providers.js [--all] [--install]
 * --all:     a missing CLI is an error (CI, where all CLIs are installed)
 * --install: print "<module>\t<install command>" for every CLI and exit
 */

"use strict";

const path = require('path');
const fs = require('fs');
const { execFileSync, spawnSync } = require('child_process');

const EXTENSION_OUT = path.join(__dirname, '..', '..', 'aiduino', 'extension', 'out');
const MODULE_DIR = path.join(EXTENSION_OUT, 'localProviders', 'processProviders');
const { PROVIDER_CONFIGS } = require(path.join(EXTENSION_OUT, 'config', 'providerConfigs.js'));

const HELP_TIMEOUT_MS = 30000;
const MAX_HELP_BUFFER = 4 * 1024 * 1024;
const OPTION_PATTERN = /^--?[a-zA-Z]/;
const BUILD_ARGS_SOURCE = /^function buildArgs\([\s\S]*?\n\}/m;

// Install command (Linux) and help calls per agent module.
// Help is read from the subcommand AI.duino uses, e.g. 'codex exec'.
const CLIS = {
    claudeCode:  { install: 'curl -fsSL https://claude.ai/install.sh | bash', help: [['--help']] },
    codexCli:    { install: 'npm install -g @openai/codex', help: [['exec', '--help'], ['exec', 'resume', '--help']] },
    mistralVibe: { install: 'curl -LsSf https://mistral.ai/vibe/install.sh | bash', help: [['--help']] },
    openCode:    { install: 'curl -fsSL https://opencode.ai/install | bash', help: [['run', '--help']] },
    geminiCli:   { install: 'npm install -g @google/gemini-cli', help: [['--help']] },
    antigravity: { install: 'curl -fsSL https://antigravity.google/cli/install.sh | bash', help: [['--help']] },
    groqCode:    {
        install: 'git clone --depth 1 https://github.com/NikolaiRadke/groq-code-cli.git "$RUNNER_TEMP/groq-code-cli" && cd "$RUNNER_TEMP/groq-code-cli" && npm install && npm run build && npm link',
        help: [['--help']]
    }
};

/**
 * CLI providers of providerConfigs.js (they have a command to start)
 * @returns {Array<{id: string, cfg: Object}>} Providers
 */
function cliProviders() {
    return Object.entries(PROVIDER_CONFIGS)
        .filter(([, cfg]) => cfg.agentModule && cfg.processConfig?.command)
        .map(([id, cfg]) => ({ id, cfg }));
}

/**
 * Load buildArgs() of an agent module without loading the module itself
 * (the modules need the extension runtime)
 * @param {string} moduleName - Agent module name
 * @returns {Function} buildArgs
 */
function loadBuildArgs(moduleName) {
    const source = fs.readFileSync(path.join(MODULE_DIR, `${moduleName}.js`), 'utf8');
    const match = source.match(BUILD_ARGS_SOURCE);
    if (!match) throw new Error(`no top-level buildArgs() in ${moduleName}.js`);
    return new Function(`${match[0]}\nreturn buildArgs;`)();
}

/**
 * All options AI.duino passes: chat and agentic mode, new and resumed session
 * @param {Function} buildArgs - buildArgs of the module
 * @returns {string[]} Options
 */
function collectOptions(buildArgs) {
    const calls = [
        ['PROMPT', null, false, 'MODEL'],
        ['PROMPT', 'SESSION', true, 'MODEL']
    ];
    const parts = calls.flatMap(call => buildArgs(...call));
    return [...new Set(parts.filter(part => typeof part === 'string' && OPTION_PATTERN.test(part)))];
}

/**
 * Options in the "cli.args" templates of the config
 * @param {Object} cfg - Provider config
 * @returns {string[]} Options
 */
function configOptions(cfg) {
    const args = cfg.cli?.args;
    if (!args || typeof args !== 'object') return [];
    const parts = Object.entries(args)
        .filter(([key, list]) => key !== 'order' && Array.isArray(list))
        .flatMap(([, list]) => list);
    return [...new Set(parts.filter(part => typeof part === 'string' && OPTION_PATTERN.test(part)))];
}

/**
 * Find an executable in PATH
 * @param {string} command - Command name
 * @returns {string|null} Path
 */
function which(command) {
    try {
        return execFileSync('which', [command], { encoding: 'utf8' }).split(/\r?\n/).find(Boolean) || null;
    } catch {
        return null;
    }
}

/**
 * Run a CLI and return stdout and stderr (help often goes to stderr)
 * @param {string} toolPath - Executable
 * @param {string[]} args - Arguments
 * @returns {string} Output
 */
function run(toolPath, args) {
    const out = spawnSync(toolPath, args, {
        encoding: 'utf8', timeout: HELP_TIMEOUT_MS, maxBuffer: MAX_HELP_BUFFER,
        stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, NO_COLOR: '1', CI: '1' }
    });
    return `${out.stdout || ''}${out.stderr || ''}`;
}

/**
 * Does the help text list an option?
 * @param {string} help - Help text
 * @param {string} option - Option like --model
 * @returns {boolean} Found
 */
function helpHasOption(help, option) {
    const escaped = option.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(^|[\\s,\\[(])${escaped}(?=[\\s,=\\])<]|$)`, 'm').test(help);
}

function main() {
    const args = process.argv.slice(2);
    const providers = cliProviders();

    if (args.includes('--install')) {
        for (const { cfg } of providers) {
            if (CLIS[cfg.agentModule]) console.log(`${cfg.agentModule}\t${CLIS[cfg.agentModule].install}`);
        }
        return;
    }

    const all = args.includes('--all');
    let failed = false;
    for (const { id, cfg } of providers) {
        const cli = CLIS[cfg.agentModule];
        if (!cli) {
            console.log(`✗ ${cfg.name}: no entry for '${cfg.agentModule}' in this script`);
            failed = true;
            continue;
        }
        let options;
        try {
            options = [...new Set([...configOptions(cfg), ...collectOptions(loadBuildArgs(cfg.agentModule))])];
        } catch (e) {
            console.log(`✗ ${cfg.name}: ${e.message}`);
            failed = true;
            continue;
        }
        const command = cfg.processConfig.command;
        const toolPath = which(command);
        if (!toolPath) {
            console.log(`${all ? '✗' : '-'} ${cfg.name} (${id}): '${command}' not installed${all ? '' : ', skipped'}`);
            failed = failed || all;
            continue;
        }
        const version = run(toolPath, ['--version']).trim().split(/\r?\n/)[0];
        const help = cli.help.map(helpArgs => run(toolPath, helpArgs)).join('\n');
        const missing = options.filter(option => !helpHasOption(help, option));
        console.log(`${missing.length ? '✗' : '✓'} ${cfg.name} (${version || '?'}): ${options.join(' ')}`);
        missing.forEach(option => console.log(`    option not in help: ${option}`));
        failed = failed || missing.length > 0;
    }
    process.exit(failed ? 1 : 0);
}

main();
