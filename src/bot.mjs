import { Telegraf } from 'telegraf';
import {
  describeModel,
  envDefaultModel,
  MODEL_PATTERN,
  truncateString,
} from './runtime.mjs';

function escapeMarkdown(text) {
  if (!text) return '';
  return text.replace(/([_*[\]()~`>#+\-=|{}.!])/g, '\\$1');
}

function buildSessionsView(coordinator, chatId) {
  const sessions = coordinator.sessions.list(chatId);
  const active = coordinator.sessions.getActive(chatId);

  let text = `📂 *Claude Sessions Manager*\n\n`;
  text += `Active Session: *${escapeMarkdown(active.name)}*\n\n`;

  for (const s of sessions) {
    const icon = s.isActive ? '🟢' : '⚪';
    const idLabel = s.id ? `\`${s.id.slice(0, 8)}...\`` : '_New (no messages)_';
    const activeBadge = s.isActive ? ' *(Active)*' : '';
    text += `${icon} *${escapeMarkdown(s.name)}*${activeBadge}\n`;
    text += `   ID: ${idLabel}\n`;
    text += `   Model: \`${describeModel(s)}\`\n`;
  }

  text += `\n_Tap a session below to switch to it:_`;

  const inline_keyboard = [];
  let currentRow = [];

  for (const s of sessions) {
    const icon = s.isActive ? '🟢 ' : '';
    currentRow.push({
      text: `${icon}${s.name}`,
      callback_data: `switch_sess:${s.name}`,
    });
    if (currentRow.length === 2) {
      inline_keyboard.push(currentRow);
      currentRow = [];
    }
  }
  if (currentRow.length > 0) inline_keyboard.push(currentRow);

  inline_keyboard.push([
    { text: '➕ New Session', callback_data: 'prompt_new_sess' },
    { text: '🗑️ Delete', callback_data: 'del_sess_menu' },
    { text: '🔄 Refresh', callback_data: 'refresh_sess' },
  ]);

  return { text, reply_markup: { inline_keyboard } };
}

function buildDeleteView(coordinator, chatId) {
  const sessions = coordinator.sessions.list(chatId);
  let text = `🗑️ *Delete a Session*\n\nTap a session to delete it:\n_(If you delete the active session, Heimdall will switch to another session)_`;

  const inline_keyboard = [];
  let currentRow = [];

  for (const s of sessions) {
    currentRow.push({
      text: `❌ ${s.name}`,
      callback_data: `confirm_del_sess:${s.name}`,
    });
    if (currentRow.length === 2) {
      inline_keyboard.push(currentRow);
      currentRow = [];
    }
  }
  if (currentRow.length > 0) inline_keyboard.push(currentRow);

  inline_keyboard.push([{ text: '⬅️ Back to Sessions', callback_data: 'refresh_sess' }]);
  return { text, reply_markup: { inline_keyboard } };
}

class ProgressUpdater {
  constructor(ctx, statusMsgId) {
    this.ctx = ctx;
    this.statusMsgId = statusMsgId;
    this.toolHistory = [];
    this.pendingText = '';
    this.lastSentText = '';
    this.lastUpdateTime = 0;
    this.minIntervalMs = 1500;
    this.updateTimer = null;
    this.isClosed = false;
  }

  recordToolUse(toolName, toolInput) {
    if (this.isClosed) return;

    let detail = '';
    if (toolInput) {
      if (typeof toolInput === 'string') detail = toolInput;
      else if (toolInput.command) detail = toolInput.command;
      else if (toolInput.file_path) detail = toolInput.file_path;
      else if (toolInput.path) detail = toolInput.path;
      else if (toolInput.pattern) detail = toolInput.pattern;
      else if (toolInput.query) detail = toolInput.query;
      else if (toolInput.url) detail = toolInput.url;
      else {
        try {
          detail = JSON.stringify(toolInput);
        } catch {}
      }
    }

    const shortDetail = truncateString(detail, 60);
    const item = shortDetail ? `🔧 *${toolName}*: \`${shortDetail}\`` : `🔧 *${toolName}*`;
    this.toolHistory.push(item);
    const recent = this.toolHistory.slice(-3).join('\n');
    const updateText = `⚡ *Claude Code in progress...*\n\n${recent}\n\n⏳ _Executing tools..._`;
    this.requestUpdate(updateText);
  }

  requestUpdate(text) {
    if (this.isClosed || text === this.lastSentText) return;
    this.pendingText = text;
    const now = Date.now();
    const elapsed = now - this.lastUpdateTime;
    if (elapsed >= this.minIntervalMs) {
      this.sendUpdate();
    } else if (!this.updateTimer) {
      this.updateTimer = setTimeout(() => {
        this.updateTimer = null;
        this.sendUpdate();
      }, this.minIntervalMs - elapsed);
    }
  }

  async sendUpdate() {
    if (this.isClosed || !this.pendingText || this.pendingText === this.lastSentText) return;
    const textToSend = this.pendingText;
    this.lastSentText = textToSend;
    this.lastUpdateTime = Date.now();

    try {
      await this.ctx.telegram.editMessageText(
        this.ctx.chat.id,
        this.statusMsgId,
        undefined,
        textToSend,
        { parse_mode: 'Markdown' }
      );
    } catch (err) {
      const msg = err.message || '';
      if (!msg.includes('message is not modified') && msg.includes("can't parse entities")) {
        await this.ctx.telegram
          .editMessageText(this.ctx.chat.id, this.statusMsgId, undefined, textToSend.replace(/[*_`]/g, ''))
          .catch(() => {});
      }
    }
  }

  async close(finalText) {
    if (this.isClosed) return;
    this.isClosed = true;
    if (this.updateTimer) {
      clearTimeout(this.updateTimer);
      this.updateTimer = null;
    }
    if (finalText) {
      try {
        await this.ctx.telegram.editMessageText(
          this.ctx.chat.id,
          this.statusMsgId,
          undefined,
          finalText,
          { parse_mode: 'Markdown' }
        );
      } catch {
        try {
          await this.ctx.telegram.editMessageText(
            this.ctx.chat.id,
            this.statusMsgId,
            undefined,
            finalText.replace(/[*_`]/g, '')
          );
        } catch {}
      }
    }
  }
}

function splitIntoTelegramChunks(text, maxChunkSize = 3800) {
  if (text.length <= maxChunkSize) return [text];
  const chunks = [];
  let remaining = text;

  while (remaining.length > 0) {
    if (remaining.length <= maxChunkSize) {
      chunks.push(remaining);
      break;
    }
    let splitIdx = remaining.lastIndexOf('\n\n', maxChunkSize);
    if (splitIdx === -1 || splitIdx < maxChunkSize * 0.4) {
      splitIdx = remaining.lastIndexOf('\n', maxChunkSize);
    }
    if (splitIdx === -1 || splitIdx < maxChunkSize * 0.4) {
      splitIdx = remaining.lastIndexOf(' ', maxChunkSize);
    }
    if (splitIdx === -1) splitIdx = maxChunkSize;
    chunks.push(remaining.substring(0, splitIdx).trim());
    remaining = remaining.substring(splitIdx).trim();
  }

  return chunks.filter((c) => c.length > 0);
}

async function sendSafeTelegramMessage(ctx, text) {
  if (!text || !text.trim()) return;
  try {
    await ctx.reply(text, { parse_mode: 'Markdown' });
  } catch (err) {
    console.warn('[response] Markdown formatting failed, sending as plain text:', err.message);
    try {
      await ctx.reply(text.replace(/[*_`\[\]()]/g, ''));
    } catch {
      await ctx.reply(text);
    }
  }
}

async function deliverResult(ctx, updater, result) {
  if (result.canceled) {
    await updater?.close('🛑 *Execution canceled.*');
    return;
  }

  if (result.spawnError) {
    await updater?.close('❌ *Failed to spawn Claude process.*');
    await ctx.reply(`❌ Failed to start Claude CLI: ${result.spawnError}`);
    return;
  }

  if (result.failed) {
    await updater?.close(`❌ *Claude exited with code ${result.code}* (${result.durationSec}s)`);
    const errDetails = result.stderr || 'No stderr details captured.';
    await ctx.reply(
      `⚠️ *Execution Failed (Exit Code ${result.code}):*\n\`\`\`\n${truncateString(errDetails, 1000)}\n\`\`\``,
      { parse_mode: 'Markdown' }
    );
    return;
  }

  let outputText = result.text;
  if (!outputText) {
    outputText = `_Task completed in ${result.durationSec}s with no textual output._`;
  }

  await updater?.close(`✅ *Completed in ${result.durationSec}s*`);

  const MAX_CHAT_LENGTH = parseInt(process.env.MAX_CHAT_MESSAGE_LENGTH || '12000', 10);
  if (outputText.length <= MAX_CHAT_LENGTH) {
    const chunks = splitIntoTelegramChunks(outputText, 3800);
    for (const chunk of chunks) {
      await sendSafeTelegramMessage(ctx, chunk);
    }
    return;
  }

  const filename = `claude-response-${Date.now()}.md`;
  const previewText = outputText.slice(0, 800).trim() + '\n\n... _(Full output attached below)_';
  await sendSafeTelegramMessage(ctx, previewText);
  console.log(`[response] Output length ${outputText.length} > ${MAX_CHAT_LENGTH}. Sending as document attachment: ${filename}`);
  try {
    await ctx.replyWithDocument(
      { source: Buffer.from(outputText, 'utf-8'), filename },
      {
        caption: `📄 *Full Response Attached* (${outputText.length} characters).\nFile: \`${filename}\``,
        parse_mode: 'Markdown',
      }
    );
  } catch (attachErr) {
    console.error('[response] Failed to send document attachment, falling back to chunking:', attachErr);
    const chunks = splitIntoTelegramChunks(outputText, 3800);
    for (const chunk of chunks) {
      await sendSafeTelegramMessage(ctx, chunk);
    }
  }
}

export function startTelegram(coordinator) {
  const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
  if (!BOT_TOKEN) {
    throw new Error('TELEGRAM_BOT_TOKEN is not set.');
  }

  const allowedUserIds = (process.env.ALLOWED_TELEGRAM_USER_IDS || '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);

  const workspaceDir = process.env.WORKSPACE_DIR || '/workspace';
  console.log('----------------------------------------------------');
  console.log('🤖 Starting Claude Remote Dev Agent Telegram Bot');
  console.log(`📂 Workspace Directory: ${workspaceDir}`);
  console.log(`🧠 Default model: ${envDefaultModel() || 'sonnet (built-in)'} (override a session with /model)`);
  console.log(`🔒 Allowed User IDs: ${allowedUserIds.length > 0 ? allowedUserIds.join(', ') : 'ALL (WARNING: Open access!)'}`);
  console.log('----------------------------------------------------');

  const bot = new Telegraf(BOT_TOKEN);
  const progressByChat = new Map();
  const typingByChat = new Map();

  bot.use(async (ctx, next) => {
    const userId = ctx.from?.id?.toString();
    if (!userId) return;
    if (allowedUserIds.length > 0 && !allowedUserIds.includes(userId)) {
      console.warn(`[auth] Unauthorized access rejected for user ID ${userId} (@${ctx.from?.username || 'unknown'})`);
      if (ctx.chat?.type === 'private') {
        await ctx
          .reply(
            `⛔ *Access Denied*\n\nYour Telegram User ID is \`${userId}\`.\nYou are not authorized to use this bot.`,
            { parse_mode: 'Markdown' }
          )
          .catch(() => {});
      }
      return;
    }
    return next();
  });

  function chatId(ctx) {
    return String(ctx.chat.id);
  }

  function isBusy(ctx) {
    return coordinator.snapshot(chatId(ctx)).running;
  }

  function executeClaudePrompt(ctx, promptText, customInitialStatus = null) {
    const id = chatId(ctx);
    let updater = null;
    const accepted = coordinator.submit(id, promptText, {
      async onStart({ session }) {
        const defaultStatus = `🚀 *Starting Claude Code...* [_${escapeMarkdown(session.name)}_]`;
        const statusMsg = await ctx.reply(customInitialStatus || defaultStatus, { parse_mode: 'Markdown' });
        updater = new ProgressUpdater(ctx, statusMsg.message_id);
        progressByChat.set(id, updater);
        const typingInterval = setInterval(() => {
          ctx.sendChatAction('typing').catch(() => {});
        }, 4000);
        typingByChat.set(id, typingInterval);
        ctx.sendChatAction('typing').catch(() => {});
      },
      onTool({ name, input }) {
        (progressByChat.get(id) || updater)?.recordToolUse(name, input);
      },
      async onDone(result) {
        const typingInterval = typingByChat.get(id);
        if (typingInterval) clearInterval(typingInterval);
        typingByChat.delete(id);
        const activeUpdater = progressByChat.get(id) || updater;
        progressByChat.delete(id);
        await deliverResult(ctx, activeUpdater, result);
      },
    });

    if (accepted.queued) {
      return ctx.reply(
        `⏳ Queued at position ${accepted.position}. Your message will run after the current task finishes. Use /queue to view or /clearqueue to cancel all queued messages.`
      );
    }
  }

  bot.command(['start', 'help'], async (ctx) => {
    const helpMessage = `🛡️ *Heimdall: DevOps Guardian*

I am Heimdall, your remote DevOps guardian standing on the Bifrost bridge. Send me instructions and I will inspect Kubernetes, build & push Docker images, edit code, and deploy Helm charts directly from Telegram.

*Available Commands:*
• /sessions - List and switch between sessions (interactive buttons)
• /switch <name> - Switch active session by name
• /new [name] - Clear active session, or create a new named session (\`/new <name>\`)
• /compact [focus] - Compact conversation context to reduce memory and tokens
• /model [alias] - Show or set the model for the active session (\`/model opus\`, \`/model clear\`)
• /current - View active session details
• /delete [name] - Delete a saved session
• /cancel - Abort currently running task
• /cancelall - Abort running task and clear the entire queue
• /queue - View queued messages
• /clearqueue - Cancel all queued messages
• /status - View task, Git, Kubernetes, Docker, and session status
• /help - Display this help guide

*Examples:*
• "Check why pods in namespace staging are crashlooping"
• "Inspect the git diff and summarize recent changes"
• "Build and push the docker image tagged myrepo/app:v1.0"
• "Deploy helm upgrade for the web service"
• "/compact focus on Kubernetes cluster debugging"
`;
    await ctx.reply(helpMessage, { parse_mode: 'Markdown' });
  });

  bot.command('sessions', async (ctx) => {
    const view = buildSessionsView(coordinator, ctx.chat.id);
    await ctx.reply(view.text, { parse_mode: 'Markdown', reply_markup: view.reply_markup });
  });

  bot.command('switch', async (ctx) => {
    if (isBusy(ctx)) {
      return ctx.reply('⚠️ A task is currently running. Please wait or use /cancel first before switching sessions.');
    }
    const parts = ctx.message.text.trim().split(/\s+/);
    const targetName = parts[1];
    if (!targetName) {
      const view = buildSessionsView(coordinator, ctx.chat.id);
      return ctx.reply(`ℹ️ *Usage:* \`/switch <session-name>\`\n\n${view.text}`, {
        parse_mode: 'Markdown',
        reply_markup: view.reply_markup,
      });
    }
    const res = coordinator.sessions.switch(ctx.chat.id, targetName);
    if (!res.success) {
      return ctx.reply(`❌ ${res.error}\nUse /sessions to view sessions or \`/new ${targetName}\` to create it.`);
    }
    const idStr = res.session.id ? `\`${res.session.id.slice(0, 8)}...\`` : '_New (no messages yet)_';
    await ctx.reply(
      `🟢 *Switched to session "${escapeMarkdown(res.session.name)}"* (ID: ${idStr}).\nModel: \`${describeModel(res.session)}\`\nAll subsequent messages will resume this conversation.`,
      { parse_mode: 'Markdown' }
    );
  });

  bot.command('new', async (ctx) => {
    if (isBusy(ctx)) {
      return ctx.reply('⚠️ A task is currently running. Please cancel it first with /cancel before resetting or creating a session.');
    }
    const parts = ctx.message.text.trim().split(/\s+/);
    const nameArg = parts.slice(1).join(' ').trim();
    if (nameArg) {
      const res = coordinator.sessions.create(ctx.chat.id, nameArg);
      if (res.existed) {
        return ctx.reply(`🟢 Session "*${escapeMarkdown(res.name)}*" already exists. Switched to it.`, { parse_mode: 'Markdown' });
      }
      return ctx.reply(
        `✨ *Created and switched to new session: "${escapeMarkdown(res.name)}"*.\nYour next message will begin this conversation context.`,
        { parse_mode: 'Markdown' }
      );
    }
    const activeName = coordinator.sessions.resetActiveContext(ctx.chat.id);
    console.log(`[session] Reset active session "${activeName}" for chat ${ctx.chat.id}`);
    await ctx.reply(
      `✨ *Session reset.* Active session "*${escapeMarkdown(activeName)}*" context has been cleared. The next message will begin a fresh conversation.\n\n💡 *Tip:* Use \`/new <name>\` (e.g. \`/new k8s-debug\`) to create a separate named session without clearing this one.`,
      { parse_mode: 'Markdown' }
    );
  });

  bot.command('current', async (ctx) => {
    const active = coordinator.sessions.getActive(ctx.chat.id);
    const idStr = active.id ? `\`${active.id}\`` : '_None (New session)_';
    const created = active.createdAt ? new Date(active.createdAt).toLocaleString() : 'Unknown';
    const lastActive = active.lastActiveAt ? new Date(active.lastActiveAt).toLocaleString() : 'Unknown';
    const msg =
      `📌 *Active Session:* *${escapeMarkdown(active.name)}*\n\n` +
      `• *Claude Session ID:* ${idStr}\n` +
      `• *Model:* \`${describeModel(active)}\`\n` +
      `• *Created:* ${created}\n` +
      `• *Last Active:* ${lastActive}\n\n` +
      `_Use /model <alias> to pin a model, /sessions to view all sessions, or /switch <name> to switch._`;
    await ctx.reply(msg, { parse_mode: 'Markdown' });
  });

  bot.command('delete', async (ctx) => {
    if (isBusy(ctx)) {
      return ctx.reply('⚠️ A task is currently running. Please cancel it first with /cancel.');
    }
    const parts = ctx.message.text.trim().split(/\s+/);
    const nameArg = parts[1];
    if (!nameArg) {
      const view = buildDeleteView(coordinator, ctx.chat.id);
      return ctx.reply(view.text, { parse_mode: 'Markdown', reply_markup: view.reply_markup });
    }
    const res = coordinator.sessions.delete(ctx.chat.id, nameArg);
    if (!res.success) return ctx.reply(`❌ ${res.error}`);
    await ctx.reply(
      `🗑️ Session "*${escapeMarkdown(nameArg)}*" deleted.\nActive session is now "*${escapeMarkdown(res.activeSession)}*".`,
      { parse_mode: 'Markdown' }
    );
  });

  bot.command('model', async (ctx) => {
    const active = coordinator.sessions.getActive(ctx.chat.id);
    const arg = ctx.message.text.replace(/^\/model(?:@\S+)?/i, '').trim();
    if (!arg) {
      return ctx.reply(
        `🧠 *Model for "${escapeMarkdown(active.name)}":* \`${describeModel(active)}\`\n\n` +
          `Pin one with \`/model opus\`, \`/model sonnet\`, \`/model haiku\`, \`/model fable\`, or a full id such as \`gemini-4-argon[1m]\`.\n` +
          `\`/model clear\` removes the pin and uses \`ANTHROPIC_DEFAULT_MODEL\`.`,
        { parse_mode: 'Markdown' }
      );
    }
    if (arg === 'clear' || arg === 'default') {
      const res = coordinator.sessions.setModel(ctx.chat.id, active.name, null);
      return ctx.reply(
        `🧠 Session "*${escapeMarkdown(res.name)}*" now uses the env default: \`${describeModel(coordinator.sessions.getActive(ctx.chat.id))}\`.`,
        { parse_mode: 'Markdown' }
      );
    }
    if (!MODEL_PATTERN.test(arg)) {
      return ctx.reply('❌ Model must be an alias (`opus`, `sonnet`, `haiku`, `fable`) or a model id such as `gemini-4-argon[1m]`.');
    }
    const res = coordinator.sessions.setModel(ctx.chat.id, active.name, arg);
    await ctx.reply(
      `🧠 Session "*${escapeMarkdown(res.name)}*" will use \`${res.model}\` on the next message, including when that conversation is resumed.`,
      { parse_mode: 'Markdown' }
    );
  });

  bot.command('compact', async (ctx) => {
    if (isBusy(ctx)) {
      return ctx.reply('⏳ A task is already in progress. Use /cancel to abort it, or wait for it to finish.');
    }
    const activeSession = coordinator.sessions.getActive(ctx.chat.id);
    if (!activeSession.id) {
      return ctx.reply(`ℹ️ Session "*${escapeMarkdown(activeSession.name)}*" does not have any conversation history yet to compact.`);
    }
    const parts = ctx.message.text.trim().split(/\s+/);
    const instructions = parts.slice(1).join(' ').trim();
    const prompt = instructions ? `/compact ${instructions}` : '/compact';
    await executeClaudePrompt(ctx, prompt, `🧹 *Compacting conversation context...* [_${escapeMarkdown(activeSession.name)}_]`);
  });

  bot.command('cancel', async (ctx) => {
    const id = chatId(ctx);
    const result = coordinator.cancel(id);
    if (!result.canceled) return ctx.reply('ℹ️ No active task is running in this chat.');
    const updater = progressByChat.get(id);
    if (updater) await updater.close('🛑 *Execution canceled by user.*');
    const queueNote = result.queueLength > 0 ? ` ${result.queueLength} queued message(s) will run next. Use /clearqueue to discard them.` : '';
    await ctx.reply(`🛑 Execution has been canceled.${queueNote}`);
  });

  bot.command('cancelall', async (ctx) => {
    const id = chatId(ctx);
    const result = coordinator.cancelAll(id);
    if (!result.had && result.queueCount === 0) {
      return ctx.reply('ℹ️ Nothing is running and the queue is empty.');
    }
    if (result.had) {
      const updater = progressByChat.get(id);
      if (updater) await updater.close('🛑 *Execution canceled by user.*');
    }
    const parts = [];
    if (result.had) parts.push('running task canceled');
    if (result.queueCount > 0) parts.push(`${result.queueCount} queued message(s) cleared`);
    await ctx.reply(`🛑 ${parts.join(' and ').replace(/^./, (c) => c.toUpperCase())}.`);
  });

  bot.command('queue', async (ctx) => {
    const queue = coordinator.snapshot(ctx.chat.id).queue;
    if (queue.length === 0) return ctx.reply('📭 No messages in queue.');
    let msg = `📋 *Message Queue* (${queue.length} pending):\n\n`;
    queue.forEach((prompt, i) => {
      msg += `${i + 1}\\. ${escapeMarkdown(truncateString(prompt, 80))}\n`;
    });
    msg += '\n_Use /clearqueue to cancel all queued messages\\._';
    await ctx.reply(msg, { parse_mode: 'MarkdownV2' });
  });

  bot.command('clearqueue', async (ctx) => {
    const count = coordinator.clearQueue(ctx.chat.id);
    if (count === 0) return ctx.reply('📭 Queue is already empty.');
    await ctx.reply(`🗑️ Cleared ${count} queued message(s).`);
  });

  bot.command('status', async (ctx) => {
    const snap = coordinator.snapshot(ctx.chat.id);
    const sys = coordinator.systemStatus();
    const taskStatus = snap.running ? '🏃 *Running*' : '💤 *Idle*';
    const sessionStatus = snap.active.id
      ? `"${snap.active.name}" (\`${snap.active.id.slice(0, 8)}...\`)`
      : `"${snap.active.name}" _(New / empty context)_`;
    const workspaceDir = process.env.WORKSPACE_DIR || '/workspace';
    const statusMsg = `📊 *Heimdall Status*

• *Task State:* ${taskStatus}
• *Active Session:* ${sessionStatus} (${snap.sessions.length} total)
• *Workspace:* \`${workspaceDir}\`
• *Git Branch:* \`${sys.gitBranch}\`
• *Last Commit:* \`${sys.gitCommit}\`
• *Working Tree:* ${sys.gitDirty}
• *K8s Context:* \`${sys.k8sContext}\`
• *Docker:* \`${sys.dockerStatus}\`
• *Model:* \`${describeModel(snap.active)}\`
`;
    await ctx.reply(statusMsg, { parse_mode: 'Markdown' });
  });

  bot.action(/^switch_sess:(.+)$/, async (ctx) => {
    if (isBusy(ctx)) {
      return ctx.answerCbQuery('⚠️ A task is currently running. Wait or /cancel first.', { show_alert: true });
    }
    const targetName = ctx.match[1];
    const res = coordinator.sessions.switch(ctx.chat.id, targetName);
    if (!res.success) return ctx.answerCbQuery(res.error, { show_alert: true });
    await ctx.answerCbQuery(`Switched to "${res.session.name}"`);
    const view = buildSessionsView(coordinator, ctx.chat.id);
    try {
      await ctx.editMessageText(view.text, { parse_mode: 'Markdown', reply_markup: view.reply_markup });
    } catch {}
  });

  bot.action('prompt_new_sess', async (ctx) => {
    await ctx.answerCbQuery();
    const keyboard = {
      inline_keyboard: [
        [{ text: '⚡ Auto-named Session', callback_data: 'create_auto_sess' }],
        [{ text: '⬅️ Back to Sessions', callback_data: 'refresh_sess' }],
      ],
    };
    try {
      await ctx.editMessageText(
        `➕ *Create a New Session*\n\nTo create a named session, send:\n\`/new <session-name>\` (e.g. \`/new k8s-debug\`)\n\nOr tap below to create an auto-named session:`,
        { parse_mode: 'Markdown', reply_markup: keyboard }
      );
    } catch {}
  });

  bot.action('create_auto_sess', async (ctx) => {
    if (isBusy(ctx)) return ctx.answerCbQuery('⚠️ A task is currently running.', { show_alert: true });
    const res = coordinator.sessions.create(ctx.chat.id, '');
    await ctx.answerCbQuery(`Created "${res.name}"`);
    const view = buildSessionsView(coordinator, ctx.chat.id);
    try {
      await ctx.editMessageText(view.text, { parse_mode: 'Markdown', reply_markup: view.reply_markup });
    } catch {}
  });

  bot.action('del_sess_menu', async (ctx) => {
    await ctx.answerCbQuery();
    const view = buildDeleteView(coordinator, ctx.chat.id);
    try {
      await ctx.editMessageText(view.text, { parse_mode: 'Markdown', reply_markup: view.reply_markup });
    } catch {}
  });

  bot.action(/^confirm_del_sess:(.+)$/, async (ctx) => {
    if (isBusy(ctx)) return ctx.answerCbQuery('⚠️ A task is currently running.', { show_alert: true });
    const targetName = ctx.match[1];
    const res = coordinator.sessions.delete(ctx.chat.id, targetName);
    if (!res.success) return ctx.answerCbQuery(res.error, { show_alert: true });
    await ctx.answerCbQuery(`Deleted "${targetName}"`);
    const view = buildSessionsView(coordinator, ctx.chat.id);
    try {
      await ctx.editMessageText(view.text, { parse_mode: 'Markdown', reply_markup: view.reply_markup });
    } catch {}
  });

  bot.action('refresh_sess', async (ctx) => {
    await ctx.answerCbQuery('Refreshed');
    const view = buildSessionsView(coordinator, ctx.chat.id);
    try {
      await ctx.editMessageText(view.text, { parse_mode: 'Markdown', reply_markup: view.reply_markup });
    } catch {}
  });

  bot.on('text', async (ctx) => {
    const text = ctx.message.text.trim();
    if (text.startsWith('/')) {
      if (text.startsWith('/compact')) {
        const activeSession = coordinator.sessions.getActive(ctx.chat.id);
        if (!activeSession.id) {
          return ctx.reply(`ℹ️ Session "*${escapeMarkdown(activeSession.name)}*" does not have any conversation history yet to compact.`);
        }
        return executeClaudePrompt(
          ctx,
          text,
          `🧹 *Compacting conversation context...* [_${escapeMarkdown(activeSession.name)}_]`
        );
      }
      return executeClaudePrompt(ctx, text);
    }
    await executeClaudePrompt(ctx, text);
  });

  const launched = bot
    .launch({ dropPendingUpdates: true })
    .then(async () => {
      console.log('🚀 Heimdall Bot is online and listening for Telegram updates via long-polling.');
      try {
        await bot.telegram.setMyCommands([
          { command: 'sessions', description: 'List and switch sessions (interactive buttons)' },
          { command: 'switch', description: 'Switch active session by name (/switch <name>)' },
          { command: 'new', description: 'Reset context or create named session (/new [name])' },
          { command: 'compact', description: 'Compact conversation context (/compact [focus])' },
          { command: 'current', description: 'View active session details' },
          { command: 'delete', description: 'Delete a saved session (/delete [name])' },
          { command: 'status', description: 'View system, K8s, Docker, and session status' },
          { command: 'cancel', description: 'Abort currently running task' },
          { command: 'cancelall', description: 'Abort running task and clear the entire queue' },
          { command: 'queue', description: 'View queued messages' },
          { command: 'clearqueue', description: 'Cancel all queued messages' },
          { command: 'help', description: 'Display command menu and examples' },
        ]);
        console.log('📋 Telegram bot commands automatically registered with Telegram API.');
      } catch (cmdErr) {
        console.warn('[bot] Notice: Could not register command menu with Telegram:', cmdErr.message);
      }
    });

  return { bot, launched };
}
