/**
 * Antigravity CLI Process Provider
 * Provider-specific logic for Google's Antigravity CLI (agy), successor of Gemini CLI
 *
 * agy --output-format stream-json --input-format stream-json [--model <id>] [--conversation <id>]
 * The prompt goes as one JSON line via stdin; closing stdin ends the run after the turn.
 * Every output line is {"event": "<type>", "<type>": {...}} with the types init,
 * step_update and result (checked by Agentuino against agy 1.5.8 and the headless docs).
 * Text arrives in fragments (text_delta) per step. Login: Google account (run agy once)
 * or a Gemini API key (see cli.apiKeyLogin in providerConfigs.js).
 */

const { executeProcessProvider, cleanProcessOutput } = require('./processProvider');
const cliSupport = require('./cliSupport');

const STEP_TEXT = 'agent_response';
const STATUS_SUCCESS = 'SUCCESS';

/**
 * Build command arguments with session support (built-in default, the config may override it)
 * @param {string} prompt - User prompt (sent via stdin, not as argument)
 * @param {string|null} sessionId - Conversation ID for persistent conversations
 * @param {boolean} agenticMode - If true, allow file editing without asking
 * @param {string|null} modelId - Selected model ID
 * @returns {Array<string>} Command arguments
 */
function buildArgs(prompt, sessionId = null, agenticMode = false, modelId = null) {
    const args = ['--output-format', 'stream-json', '--input-format', 'stream-json'];

    if (agenticMode) {
        args.push('--dangerously-skip-permissions');
    }

    if (modelId && modelId !== 'default') {
        args.push('--model', modelId);
    }

    if (sessionId) {
        args.push('--conversation', sessionId);
    }

    return args;
}

/**
 * Prompt as one streaming input message (built-in default)
 * @param {string} prompt - Prompt
 * @returns {string} JSON line
 */
function formatInput(prompt) {
    return JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n';
}

/**
 * Extract response and conversation ID from the JSON lines
 * @param {string} stdout - Raw output from agy
 * @returns {Object} { response, sessionId }
 */
function extractResponse(stdout) {
    const texts = new Map();
    let sessionId = null;
    let result = null;

    for (const line of cleanProcessOutput(String(stdout || '')).split('\n')) {
        let event;
        try {
            event = JSON.parse(line);
        } catch {
            continue;
        }
        if (!event || typeof event !== 'object') continue;
        const type = event.event;
        const payload = (type && event[type]) || event;
        if (payload.conversation_id) sessionId = payload.conversation_id;

        if (type === 'step_update' && payload.step_type === STEP_TEXT) {
            const key = payload.step_index;
            texts.set(key, (texts.get(key) || '') + (payload.text_delta || ''));
        } else if (type === 'result') {
            result = payload;
        }
    }

    const joined = [...texts.values()].map(text => text.trim()).filter(Boolean).join('\n\n');
    if (result) {
        if (result.status && result.status !== STATUS_SUCCESS) {
            throw new Error(result.error || result.status || 'Antigravity error');
        }
        return { response: result.response || joined, sessionId: result.conversation_id || sessionId };
    }
    if (joined) {
        return { response: joined, sessionId };
    }
    // No JSON at all: show what agy printed (often a login or setup message)
    throw new Error(cleanProcessOutput(String(stdout || '')) || 'Antigravity error');
}

/**
 * Does an error mean the conversation no longer exists?
 * @param {string} message - Error message
 * @returns {boolean}
 */
function isStaleSession(message) {
    return /conversation .*not found/i.test(message || '');
}

/**
 * Execute Antigravity CLI command with project awareness
 * @param {string} toolPath - Path to agy
 * @param {string} prompt - User prompt
 * @param {Object} context - Extension context
 * @param {string|null} sessionId - Conversation ID for persistent conversations
 * @param {string|null} workspacePath - Project directory (used as cwd)
 * @param {boolean} agenticMode - If true, allow file editing
 * @param {string|null} modelId - Selected model ID
 * @param {Object} run - {provider, env} from the agentic client
 * @returns {Promise<string>} Raw output from agy
 */
async function executeCommand(toolPath, prompt, context, sessionId = null, workspacePath = null, agenticMode = false, modelId = null, run = {}) {
    const { t } = context;
    const cli = run.provider?.cli;
    const args = cliSupport.buildArgs(cli, { prompt, sessionId, agenticMode, modelId })
        || buildArgs(prompt, sessionId, agenticMode, modelId);

    const options = workspacePath ? { cwd: workspacePath } : {};
    const input = cliSupport.stdinInput(cli, prompt, formatInput(prompt));
    if (input !== null) options.input = input;
    if (run.env) options.env = run.env;

    return executeProcessProvider(toolPath, args, 'Antigravity CLI', t, 300000, options);
}

module.exports = {
    executeCommand,
    extractResponse,
    isStaleSession
};
