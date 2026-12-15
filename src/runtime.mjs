import { spawn, execSync } from 'node:child_process';
import readline from 'node:readline';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MESSAGE_LIMIT = 80;
const MESSAGE_CHARS = 200_000;

export class SessionManager {
  constructor(filePath) {
    this.filePath = filePath;
    this.data = { chats: {} };
    this.load();
  }

  load() {
    try {
      if (fs.existsSync(this.filePath)) {
        const raw = fs.readFileSync(this.filePath, 'utf8');
        this.data = JSON.parse(raw);
        if (!this.data.chats) this.data.chats = {};
      }
    } catch (err) {
      console.warn('[session-manager] Failed to load sessions, initializing fresh:', err.message);
      this.data = { chats: {} };
    }
  }

  save() {
    try {
      const dir = path.dirname(this.filePath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      fs.writeFileSync(this.filePath, JSON.stringify(this.data, null, 2), 'utf8');
    } catch (err) {
      console.error('[session-manager] Failed to save sessions:', err.message);
    }
  }

  sanitizeName(name) {
    if (!name) return '';
    const clean = name
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, '-')
      .replace(/-+/g, '-')
      .slice(0, 32);
    // Session names are keys of a plain object: these would reach Object.prototype.
    return RESERVED_NAMES.has(clean) ? `s-${clean}` : clean;
  }

  ensureChat(chatId) {
    const id = String(chatId);
    if (!this.data.chats[id]) {
      this.data.chats[id] = {
        activeSession: 'default',
        sessions: {
          default: {
            id: null,
            createdAt: new Date().toISOString(),
            lastActiveAt: new Date().toISOString(),
          },
        },
      };
      this.save();
    }
    const chat = this.data.chats[id];
    if (!chat.sessions || Object.keys(chat.sessions).length === 0) {
      chat.sessions = {
        default: {
          id: null,
          createdAt: new Date().toISOString(),
          lastActiveAt: new Date().toISOString(),
        },
      };
      chat.activeSession = 'default';
      this.save();
    }
    if (!chat.sessions[chat.activeSession]) {
      chat.activeSession = Object.keys(chat.sessions)[0];
      this.save();
    }
    return chat;
  }

  getActive(chatId) {
    const chat = this.ensureChat(chatId);
    return {
      name: chat.activeSession,
      ...chat.sessions[chat.activeSession],
    };
  }

  list(chatId) {
    const chat = this.ensureChat(chatId);
    return Object.entries(chat.sessions).map(([name, s]) => ({
      name,
      id: s.id || null,
      model: s.model || null,
      isActive: name === chat.activeSession,
      createdAt: s.createdAt,
      lastActiveAt: s.lastActiveAt,
    }));
  }

  switch(chatId, sessionName) {
    const chat = this.ensureChat(chatId);
    const sanitized = this.sanitizeName(sessionName);
    if (!chat.sessions[sanitized]) {
      return { success: false, error: `Session "${sanitized}" does not exist.` };
    }
    chat.activeSession = sanitized;
    chat.sessions[sanitized].lastActiveAt = new Date().toISOString();
    this.save();
    return { success: true, session: { name: sanitized, ...chat.sessions[sanitized] } };
  }

  create(chatId, sessionName) {
    const chat = this.ensureChat(chatId);
    let name = this.sanitizeName(sessionName);
    if (!name) {
      let counter = Object.keys(chat.sessions).length + 1;
      while (chat.sessions[`session-${counter}`]) {
        counter++;
      }
      name = `session-${counter}`;
    }

    if (chat.sessions[name]) {
      chat.activeSession = name;
      chat.sessions[name].lastActiveAt = new Date().toISOString();
      this.save();
      return { success: true, name, existed: true };
    }

    chat.sessions[name] = {
      id: null,
      createdAt: new Date().toISOString(),
      lastActiveAt: new Date().toISOString(),
    };
    chat.activeSession = name;
    this.save();
    return { success: true, name, existed: false };
  }

  delete(chatId, sessionName) {
    const chat = this.ensureChat(chatId);
    const sanitized = this.sanitizeName(sessionName);
    if (!chat.sessions[sanitized]) {
      return { success: false, error: `Session "${sanitized}" not found.` };
    }

    delete chat.sessions[sanitized];

    if (chat.activeSession === sanitized) {
      const remaining = Object.keys(chat.sessions);
      if (remaining.length > 0) {
        chat.activeSession = remaining[0];
      } else {
        chat.sessions.default = {
          id: null,
          createdAt: new Date().toISOString(),
          lastActiveAt: new Date().toISOString(),
        };
        chat.activeSession = 'default';
      }
    }
    this.save();
    return { success: true, activeSession: chat.activeSession };
  }

  updateClaudeId(chatId, sessionName, claudeSessionId) {
    const chat = this.ensureChat(chatId);
    if (chat.sessions[sessionName]) {
      chat.sessions[sessionName].id = claudeSessionId;
      chat.sessions[sessionName].lastActiveAt = new Date().toISOString();
      this.save();
    }
  }

  setModel(chatId, sessionName, model) {
    const chat = this.ensureChat(chatId);
    const name = this.sanitizeName(sessionName) || chat.activeSession;
    if (!chat.sessions[name]) {
      return { success: false, error: `Session "${name}" does not exist.` };
    }
    if (model) {
      chat.sessions[name].model = model;
    } else {
      delete chat.sessions[name].model;
    }
    chat.sessions[name].lastActiveAt = new Date().toISOString();
    this.save();
    return { success: true, name, model: chat.sessions[name].model || null };
  }

  resetActiveContext(chatId) {
    const chat = this.ensureChat(chatId);
    if (chat.sessions[chat.activeSession]) {
      chat.sessions[chat.activeSession].id = null;
      chat.sessions[chat.activeSession].lastActiveAt = new Date().toISOString();
      this.save();
      return chat.activeSession;
    }
    return 'default';
  }

  appendMessage(chatId, sessionName, message) {
    const chat = this.ensureChat(chatId);
    const name = sessionName ? this.sanitizeName(sessionName) : chat.activeSession;
    const session = chat.sessions[name];
    if (!session) return { success: false, error: `Session "${name}" does not exist.` };
    if (!Array.isArray(session.messages)) session.messages = [];
    session.messages.push({
      role: message.role,
      text: String(message.text || '').slice(0, MESSAGE_CHARS),
      at: message.at || new Date().toISOString(),
    });
    if (session.messages.length > MESSAGE_LIMIT) {
      session.messages.splice(0, session.messages.length - MESSAGE_LIMIT);
    }
    session.lastActiveAt = new Date().toISOString();
    this.save();
    return { success: true, name };
  }

  getMessages(chatId, sessionName) {
    const chat = this.ensureChat(chatId);
    const name = sessionName || chat.activeSession;
    const session = chat.sessions[name];
    if (!session || !Array.isArray(session.messages)) return [];
    return session.messages.map((m) => ({ role: m.role, text: m.text, at: m.at }));
  }
}

export function envDefaultModel() {
  return (process.env.ANTHROPIC_DEFAULT_MODEL || '').trim();
}

export function modelForLaunch(session) {
  const pinned = (session?.model || '').trim();
  if (pinned) return pinned;
  return envDefaultModel();
}

const RESERVED_NAMES = new Set(['__proto__', 'constructor', 'prototype']);

// Values the agent process must not see. Claude runs with a shell tool and, under prompt
// injection, could print its environment into a transcript or a model request. Each of these
// is only needed by the container's entrypoint (which has already used it), or by another
// service. WEB_OPAQUE_* in particular would let someone who reads it guess the sign-in secret offline.
const AGENT_ENV_DENY = new Set(['GIT_PAT', 'DOCKER_PASSWORD', 'KUBECONFIG_BASE64', 'GOOGLE_API_KEY', 'BIFROST_ENCRYPTION_KEY']);

export function agentEnv(source = process.env) {
  const env = {};
  for (const [key, value] of Object.entries(source)) {
    if (AGENT_ENV_DENY.has(key) || key.startsWith('WEB_OPAQUE_')) continue;
    env[key] = value;
  }
  return { ...env, CI: 'true', FORCE_COLOR: '0' };
}

export function describeModel(session) {
  const pinned = (session?.model || '').trim();
  if (pinned) return `${pinned} (this session)`;
  const fallback = envDefaultModel();
  if (fallback) return `${fallback} (env default)`;
  return 'sonnet (built-in)';
}

export const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@[\]/-]{0,127}$/;

export function truncateString(str, maxLen = 80) {
  if (!str) return '';
  const singleLine = str.replace(/\s+/g, ' ').trim();
  if (singleLine.length <= maxLen) return singleLine;
  return singleLine.substring(0, maxLen - 3) + '...';
}

export function toolDetail(toolInput) {
  if (!toolInput) return '';
  if (typeof toolInput === 'string') return toolInput;
  if (toolInput.command) return toolInput.command;
  if (toolInput.file_path) return toolInput.file_path;
  if (toolInput.path) return toolInput.path;
  if (toolInput.pattern) return toolInput.pattern;
  if (toolInput.query) return toolInput.query;
  if (toolInput.url) return toolInput.url;
  try {
    return JSON.stringify(toolInput);
  } catch {
    return '';
  }
}

export function createStreamState() {
  return {
    finalResultText: '',
    latestAssistantText: '',
    allAssistantTexts: [],
    streamedText: '',
    nonJsonOutput: '',
    detectedSessionId: null,
    toolCalls: [],
  };
}

export function applyStreamLine(state, line) {
  const trimmed = String(line || '').trim();
  if (!trimmed) return;

  try {
    const event = JSON.parse(trimmed);

    if (event.session_id) state.detectedSessionId = event.session_id;
    else if (event.sessionId) state.detectedSessionId = event.sessionId;
    else if (event.session?.id) state.detectedSessionId = event.session.id;

    if (event.type === 'tool_use' || event.type === 'tool_call') {
      state.toolCalls.push({
        name: event.name || event.tool || 'Tool',
        input: event.input || event.arguments,
      });
    } else if (event.type === 'content_block_start' && event.content_block?.type === 'tool_use') {
      state.toolCalls.push({
        name: event.content_block.name || 'Tool',
        input: event.content_block.input,
      });
    }

    if (event.type === 'assistant' && event.message?.content) {
      let turnText = '';
      const blocks = Array.isArray(event.message.content) ? event.message.content : [event.message.content];
      for (const block of blocks) {
        if (block.type === 'text' && block.text) {
          turnText += block.text;
        } else if (block.type === 'tool_use') {
          state.toolCalls.push({ name: block.name || 'Tool', input: block.input });
        }
      }
      if (turnText.trim()) {
        state.latestAssistantText = turnText.trim();
        state.allAssistantTexts.push(turnText.trim());
      }
    }

    if (Array.isArray(event.content)) {
      let blockText = '';
      for (const block of event.content) {
        if (block.type === 'text' && block.text) {
          blockText += block.text;
        } else if (block.type === 'tool_use') {
          state.toolCalls.push({ name: block.name || 'Tool', input: block.input });
        }
      }
      if (blockText.trim()) {
        state.latestAssistantText = blockText.trim();
        state.allAssistantTexts.push(blockText.trim());
      }
    }

    if (event.type === 'stream_event') {
      const streamDelta = event.event?.delta;
      if (streamDelta?.text) state.streamedText += streamDelta.text;
    } else if (event.type === 'content_block_delta' && event.delta?.text) {
      state.streamedText += event.delta.text;
    } else if (event.type === 'text' && event.text) {
      state.streamedText += event.text;
    }

    if (event.type === 'result') {
      if (typeof event.result === 'string' && event.result.trim()) {
        state.finalResultText = event.result.trim();
      } else if (event.result?.text && typeof event.result.text === 'string') {
        state.finalResultText = event.result.text.trim();
      }
      if (event.session_id) state.detectedSessionId = event.session_id;
    }
  } catch {
    state.nonJsonOutput += trimmed + '\n';
  }
}

export function resolveOutput(state) {
  if (state.finalResultText && state.finalResultText.trim()) return state.finalResultText.trim();
  if (state.latestAssistantText && state.latestAssistantText.trim()) return state.latestAssistantText.trim();
  if (state.allAssistantTexts.length > 0) return state.allAssistantTexts.join('\n\n').trim();
  if (state.streamedText && state.streamedText.trim()) return state.streamedText.trim();
  if (state.nonJsonOutput && state.nonJsonOutput.trim()) return state.nonJsonOutput.trim();
  return '';
}

export function getSystemStatus(workspaceDir) {
  const status = {
    gitBranch: 'Unknown',
    gitCommit: 'Unknown',
    gitDirty: 'Unknown',
    k8sContext: 'Not configured',
    dockerStatus: 'Not connected',
  };

  try {
    if (fs.existsSync(path.join(workspaceDir, '.git'))) {
      status.gitBranch = execSync('git rev-parse --abbrev-ref HEAD', {
        cwd: workspaceDir,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
        .toString()
        .trim();
      status.gitCommit = execSync('git log -1 --oneline', {
        cwd: workspaceDir,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
        .toString()
        .trim();
      const statusOutput = execSync('git status --porcelain', {
        cwd: workspaceDir,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
        .toString()
        .trim();
      status.gitDirty = statusOutput ? `${statusOutput.split('\n').length} modified file(s)` : 'Clean';
    } else {
      status.gitBranch = 'No git repository in workspace';
    }
  } catch (err) {
    status.gitBranch = `Error: ${err.message}`;
  }

  try {
    const ctx = execSync('kubectl config current-context 2>/dev/null', {
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .toString()
      .trim();
    if (ctx) status.k8sContext = ctx;
  } catch {}

  try {
    const dVer = execSync(
      'docker version --format "Client: {{.Client.Version}} | Server: {{.Server.Version}}" 2>/dev/null',
      { stdio: ['ignore', 'pipe', 'ignore'] }
    )
      .toString()
      .trim();
    if (dVer) status.dockerStatus = dVer;
  } catch {
    if (fs.existsSync('/var/run/docker.sock')) {
      status.dockerStatus = 'Socket mounted (Daemon status check failed)';
    } else {
      status.dockerStatus = 'Socket /var/run/docker.sock not mounted';
    }
  }

  return status;
}

function safetyPromptPath() {
  const candidates = [
    path.join(path.dirname(fileURLToPath(import.meta.url)), 'safety-prompt.txt'),
    '/app/src/safety-prompt.txt',
    path.join(process.cwd(), 'src/safety-prompt.txt'),
  ];
  return candidates.find((candidate) => fs.existsSync(candidate)) || null;
}

function hookCall(fn, arg) {
  if (!fn) return;
  try {
    const result = fn(arg);
    if (result && typeof result.then === 'function') {
      result.catch((err) => console.error('[runtime] hook failed:', err));
    }
  } catch (err) {
    console.error('[runtime] hook failed:', err);
  }
}

export function createCoordinator({ sessionsFile, workspaceDir, claudePath, label }) {
  const sessions = new SessionManager(sessionsFile);
  const runs = new Map();
  const tag = label || 'agent';

  function slot(id) {
    const key = String(id);
    if (!runs.has(key)) {
      runs.set(key, {
        child: null,
        starting: false,
        canceling: false,
        killTimer: null,
        deltaTimer: null,
        publishing: false,
        queue: [],
        live: emptyLive(),
      });
    }
    return runs.get(key);
  }

  function emptyLive() {
    return { tools: [], streamedText: '', prompt: '', startedAt: null };
  }

  function snapshot(id) {
    const st = slot(id);
    const active = sessions.getActive(id);
    return {
      running: Boolean(st.child) || (st.starting && !st.publishing),
      queue: st.queue.map((item) => item.prompt),
      live: {
        tools: st.live.tools.map((tool) => ({ ...tool })),
        streamedText: st.live.streamedText,
        prompt: st.live.prompt,
        startedAt: st.live.startedAt,
      },
      active: {
        name: active.name,
        id: active.id || null,
        model: active.model || null,
        createdAt: active.createdAt,
        lastActiveAt: active.lastActiveAt,
      },
      sessions: sessions.list(id),
      messages: sessions.getMessages(id),
    };
  }

  function clearKillTimer(st) {
    if (st.killTimer) {
      clearTimeout(st.killTimer);
      st.killTimer = null;
    }
  }

  function armKill(st) {
    clearKillTimer(st);
    st.killTimer = setTimeout(() => {
      st.killTimer = null;
      if (st.child) {
        try {
          st.child.kill('SIGKILL');
        } catch {}
      }
    }, 2500);
  }

  function cancel(id) {
    const st = slot(id);
    const active = Boolean(st.child) || st.starting;
    if (!active) return { canceled: false, queueLength: st.queue.length };
    st.canceling = true;
    if (st.child) {
      console.log(`[${tag}] Canceling process PID ${st.child.pid} for ${id}`);
      try {
        st.child.kill('SIGINT');
      } catch (err) {
        console.error('[cancel] Error signaling process:', err);
      }
      armKill(st);
    }
    return { canceled: true, queueLength: st.queue.length };
  }

  function cancelAll(id) {
    const st = slot(id);
    const had = Boolean(st.child) || st.starting;
    const queueCount = st.queue.length;
    st.queue = [];
    if (had) {
      st.canceling = true;
      if (st.child) {
        console.log(`[${tag}] cancelall: killing PID ${st.child.pid} for ${id}`);
        try {
          st.child.kill('SIGINT');
        } catch (err) {
          console.error('[cancelall] Error signaling process:', err);
        }
        armKill(st);
      }
    }
    return { had, queueCount };
  }

  function clearQueue(id) {
    const st = slot(id);
    const count = st.queue.length;
    st.queue = [];
    return count;
  }

  function submit(id, prompt, hooks = {}) {
    const st = slot(id);
    if (st.child || st.starting) {
      st.queue.push({ prompt, hooks });
      return { queued: true, position: st.queue.length };
    }
    st.starting = true;
    void begin(String(id), prompt, hooks);
    return { queued: false };
  }

  async function endRun(st, hooks, result) {
    if (hooks.onDone) {
      try {
        await hooks.onDone(result);
      } catch (err) {
        console.error('[runtime] onDone failed:', err);
      }
    }
    st.live = emptyLive();
    st.publishing = true;
    if (hooks.onSettled) {
      try {
        await hooks.onSettled(result);
      } catch (err) {
        console.error('[runtime] onSettled failed:', err);
      }
    }
    st.publishing = false;
    st.starting = false;
  }

  function pump(id) {
    const st = slot(id);
    if (st.child || st.starting) return;
    const next = st.queue.shift();
    if (!next) return;
    st.starting = true;
    void begin(id, next.prompt, next.hooks);
  }

  async function begin(id, prompt, hooks) {
    const st = slot(id);
    st.live = emptyLive();
    st.live.prompt = prompt;
    st.live.startedAt = Date.now();
    const activeSession = sessions.getActive(id);

    if (hooks.onStart) {
      try {
        await hooks.onStart({ session: activeSession, prompt });
      } catch (err) {
        console.error('[runtime] onStart failed:', err);
      }
    }

    if (st.canceling) {
      st.canceling = false;
      await endRun(st, hooks, { canceled: true, text: '', durationSec: '0.0', code: null, failed: false });
      pump(id);
      return;
    }

    const args = [
      '-p',
      prompt,
      '--output-format',
      'stream-json',
      '--verbose',
      '--dangerously-skip-permissions',
      '--permission-prompts',
      'none',
    ];

    const userHome = process.env.HOME || '/home/node';
    const settingsPath = path.join(userHome, '.claude', 'settings.json');
    if (fs.existsSync(settingsPath)) {
      args.push('--settings', settingsPath);
    } else if (fs.existsSync('/root/.claude/settings.json')) {
      args.push('--settings', '/root/.claude/settings.json');
    }

    const promptPath = safetyPromptPath();
    if (promptPath) args.push('--append-system-prompt-file', promptPath);

    const launchModel = modelForLaunch(activeSession);
    if (launchModel) {
      args.push('--model', launchModel);
      console.log(`[${tag}] Model for "${activeSession.name}": ${launchModel}`);
    }

    if (activeSession.id) {
      args.push('--resume', activeSession.id);
      console.log(`[${tag}] Resuming session "${activeSession.name}": ${activeSession.id}`);
    } else {
      console.log(`[${tag}] Starting new session "${activeSession.name}"`);
    }

    const startTime = Date.now();
    const state = createStreamState();
    let stderrBuffer = '';
    // args[1] is the prompt. Keep message text out of the logs.
    const loggedArgs = args.map((arg, index) => (index === 1 ? `<prompt: ${prompt.length} chars>` : arg));
    console.log(`[${tag}] Spawning: ${claudePath} ${loggedArgs.join(' ')} (cwd: ${workspaceDir})`);

    let child;
    try {
      child = spawn(claudePath, args, {
        cwd: workspaceDir,
        env: agentEnv(process.env),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      await endRun(st, hooks, {
        canceled: false,
        failed: true,
        spawnError: err.message,
        text: '',
        code: null,
        durationSec: '0.0',
        stderr: err.message,
      });
      pump(id);
      return;
    }

    st.child = child;
    st.starting = false;

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on('line', (line) => {
      const beforeTools = state.toolCalls.length;
      const beforeStream = state.streamedText;
      applyStreamLine(state, line);
      if (state.toolCalls.length > beforeTools) {
        const tool = state.toolCalls[state.toolCalls.length - 1];
        const detail = truncateString(toolDetail(tool.input), 80);
        st.live.tools.push({ name: tool.name, detail });
        if (st.live.tools.length > 20) st.live.tools.splice(0, st.live.tools.length - 20);
        hookCall(hooks.onTool, { name: tool.name, input: tool.input, detail });
      }
      if (state.streamedText !== beforeStream) {
        st.live.streamedText = state.streamedText;
        if (!st.deltaTimer) {
          st.deltaTimer = setTimeout(() => {
            st.deltaTimer = null;
            hookCall(hooks.onDelta, { text: st.live.streamedText });
          }, 80);
        }
      }
    });

    child.stderr.on('data', (chunk) => {
      stderrBuffer += chunk.toString();
    });

    let settled = false;
    const finish = async (code, signal) => {
      if (settled) return;
      settled = true;
      if (st.deltaTimer) {
        clearTimeout(st.deltaTimer);
        st.deltaTimer = null;
      }
      clearKillTimer(st);
      const durationSec = ((Date.now() - startTime) / 1000).toFixed(1);
      const wasCanceled = st.canceling || signal === 'SIGINT' || signal === 'SIGTERM';
      st.child = null;
      st.canceling = false;
      st.starting = true;

      if (state.detectedSessionId) {
        sessions.updateClaudeId(id, activeSession.name, state.detectedSessionId);
        console.log(`[${tag}] Saved session ID ${state.detectedSessionId} for session "${activeSession.name}"`);
      }

      const text = resolveOutput(state);
      st.live.streamedText = '';
      const result = {
        canceled: wasCanceled,
        failed: !wasCanceled && code !== 0 && !text,
        text,
        code,
        signal,
        durationSec,
        stderr: stderrBuffer.trim(),
        sessionName: activeSession.name,
      };

      await endRun(st, hooks, result);
      pump(id);
    };

    child.on('error', (err) => {
      // Node's error object carries spawnargs, which include the prompt. Log the message only.
      console.error(`[${tag}] Process error: ${err.message}`);
      stderrBuffer += `${err.message}\n`;
    });
    child.on('close', (code, signal) => {
      void finish(code, signal);
    });
  }

  function shutdown() {
    for (const [id, st] of runs.entries()) {
      clearKillTimer(st);
      if (st.deltaTimer) clearTimeout(st.deltaTimer);
      if (st.child) {
        console.log(`[${tag}] Killing active process for ${id}`);
        try {
          st.child.kill('SIGKILL');
        } catch {}
      }
    }
  }

  return {
    sessions,
    snapshot,
    submit,
    cancel,
    cancelAll,
    clearQueue,
    shutdown,
    systemStatus: () => getSystemStatus(workspaceDir),
  };
}
