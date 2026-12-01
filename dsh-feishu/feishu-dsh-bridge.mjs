/**
 * Feishu ⇄ DeepSeek Harness bridge
 *
 * Drives `dsh --profile acp` over stdio JSON-RPC (ACP v1) and exposes it to a
 * Feishu bot via the Lark long-connection (no public endpoint needed).
 *
 *   Feishu ──ws── LarkChannel ──┐
 *                               ├─ bridge (this file)
 *   dsh --profile acp ──stdio──┘   one ACP agent process, one session per chat
 *
 * Commands (in chat): /new /stop /status /model /cwd /help /sessions
 * Config: ~/.dsh-feishu/config.json  (see config.example.json)
 * State:  ~/.dsh-feishu/state.json   (chat → sessionId map)
 */

import * as Lark from '@larksuiteoapi/node-sdk';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

// ─── logging ─────────────────────────────────────────────────────
const LOG_DIR = process.env.FEISHU_DSH_LOG_DIR || path.join(os.homedir(), '.dsh-feishu', 'logs');
const ts = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
let logSink = null;
try {
  fs.mkdirSync(LOG_DIR, { recursive: true });
  const file = path.join(LOG_DIR, 'bridge.log');
  logSink = (s) => { try { fs.appendFileSync(file, s); } catch {} };
} catch {}
const log = (...a) => { const s = `[${ts()}] ${a.map(x => typeof x === 'string' ? x : JSON.stringify(x)).join(' ')}\n`; process.stderr.write(s); logSink?.(s); };
const die = (...a) => { log('[FATAL]', ...a); process.exit(1); };

// ─── config (codes/bridge style: one bot per project) ────────────
const HERE = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = process.env.FEISHU_DSH_CONFIG || path.join(os.homedir(), '.dsh-feishu', 'config.json');
const DEFAULTS = {
  dshBin: '/home/dsw/.npm/_npx/63d4cff42d507497/node_modules/@deepseek-ai/dsh/lib/bin.js',
  dshArgs: ['--profile', 'acp'],
  // The Web GUI's own patch supplies LLM providers + default model, so the
  // bridge follows whatever model the GUI is configured with.
  webPatch: path.join(os.homedir(), '.dsh', 'profiles', 'web', 'cordis.patch.yml'),
  patch: path.join(HERE, 'acp.patch.yml'),
  // Sidecar plugin (mounted via this overlay) that lets the bridge steer a
  // running agent: see steer-plugin/index.js.
  steerPatch: path.join(HERE, 'steer.patch.yml'),
  steerSocket: path.join(os.homedir(), '.dsh-feishu', 'steer.sock'),
  defaultCwd: path.join(os.homedir(), '文档', 'deepseek-harness', 'default-workspace'),
  allowedChats: [],        // empty = accept all DMs + all group mentions
  groupRequireMention: true,
};
const untildify = (p) => String(p).replace(/^~(?=$|\/)/, os.homedir());
function loadConfig() {
  if (!fs.existsSync(CONFIG_PATH)) die(`config not found: ${CONFIG_PATH} (see config.example.json)`);
  let raw; try { raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')); } catch (e) { die(`config parse error: ${e.message}`); }
  const cfg = { ...DEFAULTS, ...raw };
  const projects = raw.projects || {};
  if (!Object.keys(projects).length) die('config.projects is empty');
  for (const [alias, p] of Object.entries(projects)) {
    if (!p.feishu?.appId) die(`projects.${alias}.feishu.appId missing`);
    if (!p.feishu?.appSecretPath) die(`projects.${alias}.feishu.appSecretPath missing`);
    p.feishu.appSecretPath = untildify(p.feishu.appSecretPath);
    p.cwd = untildify(p.cwd || cfg.defaultCwd);
    if (!fs.existsSync(p.cwd)) die(`projects.${alias}.cwd not found: ${p.cwd}`);
    if (!fs.existsSync(p.feishu.appSecretPath)) die(`projects.${alias} secret file not found: ${p.feishu.appSecretPath}`);
  }
  cfg.projects = projects;
  cfg.statePath = untildify(cfg.statePath || path.join(path.dirname(CONFIG_PATH), 'state.json'));
  for (const k of ['dshBin', 'webPatch', 'patch', 'steerPatch', 'steerSocket']) cfg[k] = untildify(cfg[k]);
  return cfg;
}
const cfg = loadConfig();

// Follow the Web GUI's default model: parse its patch for agent-default-model.
// Exported to the dsh child as DSH_ACP_PROVIDER/MODEL (read by acp.patch.yml).
function readGuiDefaultModel() {
  const fallback = { provider: 'volc', model: 'glm-5.4' };
  try {
    // Minimal YAML scan: find the agent-default-model row, then its provider/model.
    const lines = fs.readFileSync(cfg.webPatch, 'utf8').split('\n');
    const start = lines.findIndex((l) => /^-\s*id:\s*agent-default-model\b/.test(l));
    if (start < 0) return fallback;
    const out = {};
    for (let i = start + 1; i < Math.min(lines.length, start + 12); i++) {
      const l = lines[i];
      if (/^-\s*id:/.test(l)) break;
      const m = l.match(/^\s+(provider|model):\s*["']?([^"'\s#]+)["']?\s*(#.*)?$/);
      if (m) out[m[1]] = m[2];
    }
    return out.provider && out.model ? out : fallback;
  } catch (e) { log('[model] cannot read GUI default, using fallback', e.message); return fallback; }
}
const GUI_MODEL = readGuiDefaultModel();
process.env.DSH_ACP_PROVIDER = GUI_MODEL.provider;
process.env.DSH_ACP_MODEL = GUI_MODEL.model;

// ─── persistent chat → session map ───────────────────────────────
const STATE = { data: {}, load() { try { this.data = JSON.parse(fs.readFileSync(cfg.statePath, 'utf8')); } catch { this.data = {}; } },
  save() { try { fs.mkdirSync(path.dirname(cfg.statePath), { recursive: true }); fs.writeFileSync(cfg.statePath + '.tmp', JSON.stringify(this.data, null, 2)); fs.renameSync(cfg.statePath + '.tmp', cfg.statePath); } catch (e) { log('[state] save failed', e.message); } } };
STATE.load();
const sessionOf = (chatId) => STATE.data[chatId]?.sessionId || null;
const bindSession = (chatId, sessionId, cwd) => { STATE.data[chatId] = { ...(STATE.data[chatId] || {}), sessionId, cwd, at: new Date().toISOString() }; STATE.save(); };
const unbind = (chatId) => { delete STATE.data[chatId]; STATE.save(); };

// ─── ACP client (one child process, shared by all chats) ─────────
class Acp {
  constructor() { this.p = null; this.buf = ''; this.pending = new Map(); this.nextId = 0; this.handlers = {}; this.ready = null; }
  on(h) { this.handlers = { ...this.handlers, ...h }; }
  async start() {
    if (this.ready) return this.ready;
    this.ready = (async () => {
      const args = [...cfg.dshArgs, '--patch', cfg.webPatch, '--patch', cfg.patch, '--patch', cfg.steerPatch];
      log('[acp] spawn', process.execPath, cfg.dshBin, args.join(' '), `· model ${GUI_MODEL.provider}/${GUI_MODEL.model}`);
      this.p = spawn(process.execPath, [cfg.dshBin, ...args], { cwd: cfg.defaultCwd, stdio: ['pipe', 'pipe', 'pipe'], env: process.env });
      this.p.stdout.on('data', (d) => this._onData(d));
      this.p.stderr.on('data', (d) => { for (const l of String(d).trim().split('\n').filter(Boolean)) log('[dsh]', l.slice(0, 300)); });
      this.p.on('exit', (code, sig) => { log('[acp] exited', code, sig); this.p = null; this.ready = null; this._failAll(new Error('dsh exited')); this.handlers.onExit?.(); });
      const r = await this.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
      log('[acp] initialized', JSON.stringify(r.agentInfo));
      return r;
    })();
    return this.ready;
  }
  async stop() { if (!this.p) return; const p = this.p; this.p = null; this.ready = null; p.kill('SIGTERM'); await new Promise(r => { const t = setTimeout(() => { try { p.kill('SIGKILL'); } catch {} r(); }, 5000); p.on('exit', () => { clearTimeout(t); r(); }); }); }
  _onData(d) {
    this.buf += d; let nl;
    while ((nl = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, nl); this.buf = this.buf.slice(nl + 1);
      if (!line.trim()) continue; let m; try { m = JSON.parse(line); } catch { continue; }
      // Handlers are isolated: a throwing handler must not kill the ACP reader.
      const safe = (fn) => { try { fn(); } catch (e) { log('[acp] handler error', e.stack || e.message); } };
      if (m.id !== undefined && this.pending.has(m.id)) { const h = this.pending.get(m.id); this.pending.delete(m.id); safe(() => m.error ? h.rej(new Error(`${m.error.message} ${JSON.stringify(m.error.data ?? '')}`)) : h.res(m.result)); continue; }
      if (m.method === 'session/update') safe(() => this.handlers.onUpdate?.(m.params.sessionId, m.params.update));
      // `reply(outcome)` takes the ACP RequestPermissionResponse outcome object,
      // e.g. { outcome: 'selected', optionId: 'allow-once' } or { outcome: 'cancelled' }.
      else if (m.method === 'session/request_permission') safe(() => this.handlers.onPermission?.(m.params, (outcome) => this._reply(m.id, { outcome })));
      else if (m.method) { log('[acp] unhandled request', m.method); this._reply(m.id, {}); }
    }
  }
  _reply(id, result) { this.p?.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n'); }
  // A JSON-RPC notification (no id, no response expected).
  notify(method, params) { if (this.p?.stdin.writable) this.p.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n'); }
  request(method, params) {
    return new Promise((res, rej) => { if (!this.p?.stdin.writable) return rej(new Error('dsh not running')); const id = ++this.nextId; this.pending.set(id, { res, rej }); this.p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
  }
  _failAll(err) { for (const [, h] of this.pending) h.rej(err); this.pending.clear(); }
}

// Resolved lazily: channels are created in main, after these handlers.
function channelFor(chatId) { return channels.get(STATE.data[chatId]?.project) || null; }

// ─── session registry ────────────────────────────────────────────
class Sessions {
  constructor(acp) { this.acp = acp; this.map = new Map(); } // chatId → {id, cwd, busy, cancel}
  get(chatId) { return this.map.get(chatId) || null; }
  async open(chatId, cwd = cfg.defaultCwd) {
    await this.acp.start();
    // 1) live in this ACP process already
    if (this.map.get(chatId)) return this.map.get(chatId);
    // 2) persisted by a previous bridge run → resume
    const saved = STATE.data[chatId];
    if (saved?.sessionId) {
      // resume validates cwd against the persisted session's origin workspace,
      // so replay the cwd this bridge bound the session to.
      try { const r = await this.acp.request('session/resume', { sessionId: saved.sessionId, cwd: saved.cwd || cwd, mcpServers: [] }); this.map.set(chatId, { id: saved.sessionId, cwd: saved.cwd || cwd, busy: false, configOptions: r.configOptions }); return this.map.get(chatId); }
      catch (e) { log('[acp] resume failed, creating new', e.message); unbind(chatId); }
    }
    // 3) fresh session
    const s = await this.acp.request('session/new', { cwd, mcpServers: [] });
    bindSession(chatId, s.sessionId, cwd);
    this.map.set(chatId, { id: s.sessionId, cwd, busy: false, configOptions: s.configOptions });
    return this.map.get(chatId);
  }
  // `keepBinding` preserves the chat's project/cwd binding (used by /new and
  // /cwd, which start a fresh session in the same project).
  async reset(chatId, keepBinding = false) {
    const s = this.map.get(chatId);
    if (s) { try { await this.acp.request('session/close', { sessionId: s.id }); } catch {} this.map.delete(chatId); }
    if (keepBinding) { if (STATE.data[chatId]) { delete STATE.data[chatId].sessionId; delete STATE.data[chatId].at; STATE.save(); } }
    else unbind(chatId);
  }
  async cancel(chatId) {
    const s = this.map.get(chatId); if (!s) return false;
    this.acp.notify('session/cancel', { sessionId: s.id }); return true;
  }
  async setModel(chatId, value) {
    const s = await this.open(chatId);
    await this.acp.request('session/set_config_option', { sessionId: s.id, configId: 'model', value });
  }
}

// ─── Feishu helpers ──────────────────────────────────────────────
const mdCard = (content, extra = []) => ({ schema: '2.0', config: { wide_screen_mode: true }, body: { elements: [{ tag: 'markdown', content }, ...extra] } });
const btn = (text, value, type = 'default') => ({ tag: 'button', text: { tag: 'plain_text', content: text }, type, value });
// `content` is markdown text, or a ready card object (has `schema`) which is sent as-is.
async function send(channel, chatId, content, replyTo, extra) {
  const card = typeof content === 'object' && content?.schema ? content : mdCard(content, extra);
  try { return await channel.send(chatId, { card }, replyTo ? { replyTo } : undefined); }
  catch (e) { log('[feishu] card send failed, plain text fallback', e.message); const text = typeof content === 'string' ? content : String(card.body?.elements?.[0]?.content ?? ''); return channel.send(chatId, { text: text.replace(/```[a-z]*\n?/g, '').replace(/[*#>|]/g, '') }, replyTo ? { replyTo } : undefined); }
}
const trunc = (s, n) => (s.length > n ? s.slice(0, n) + '…' : s);

// Permission card: tool name + raw args, two buttons.
function permissionCard(p) {
  const detail = typeof p.toolCall?.rawInput === 'object' ? JSON.stringify(p.toolCall.rawInput, null, 1) : String(p.toolCall?.rawInput ?? '');
  return mdCard(`**🔒 需要审批**\n工具: \`${p.toolCall?.title ?? '?'}\`\n\`\`\`\n${trunc(detail, 1500)}\n\`\`\``,
    [{ tag: 'action', actions: [btn('✅ 允许一次', { action: 'perm', id: p.sessionId, opt: 'allow-once' }), btn('❌ 拒绝', { action: 'perm', id: p.sessionId, opt: 'reject-once' }, 'danger')] }]);
}
// Progress card with a stop button. chatId travels in the button value
// because card actions do not carry the chat reliably in all SDK versions.
const progressCard = (chatId, text) => mdCard(text, [{ tag: 'action', actions: [btn('⏹ 停止', { action: 'stop', chat: chatId }, 'danger')] }]);

// ─── bridge wiring ────────────────────────────────────────────────
const acp = new Acp();
const channels = new Map(); // alias → LarkChannel, filled in main
// ACP permission outcomes (RequestPermissionResponse.outcome).
const CANCELLED = { outcome: 'cancelled' };
const sessions = new Map(); // chatId → { currentCard, toolCount, startedAt, pendingPerm }
const queue = new Map();    // chatId → { text, messageId } (single slot, like old bridge)

acp.on({
  onUpdate(sessionId, u) {
    const chatId = Object.entries(STATE.data).find(([, v]) => v.sessionId === sessionId)?.[0];
    if (!chatId) return;
    const st = sessions.get(chatId); if (!st) return;
    if (u.sessionUpdate === 'tool_call') { st.toolCount++; st.lastTool = u.title; st.tools.set(u.toolCallId, { title: u.title, rawInput: u.rawInput }); }
    else if (u.sessionUpdate === 'agent_message_chunk') { st.text += u.content.text; }
    else if (u.sessionUpdate === 'agent_thought_chunk') { st.thinking = true; }
  },
  onPermission(p, reply) {
    const chatId = Object.entries(STATE.data).find(([, v]) => v.sessionId === p.sessionId)?.[0];
    if (!chatId) return reply(CANCELLED);
    const st = sessions.get(chatId); if (!st) return reply(CANCELLED);
    // request_permission carries only toolCallId; enrich from the earlier tool_call update.
    const known = st.tools.get(p.toolCall?.toolCallId);
    const info = { ...p.toolCall, title: p.toolCall?.title || known?.title, rawInput: known?.rawInput };
    st.pendingPerm = { reply, at: Date.now() };
    const channel = channelFor(chatId);
    if (!channel) { reply(CANCELLED); return; }
    send(channel, chatId, permissionCard({ ...p, toolCall: info }), st.messageId).then((r) => { st.permMsgId = r?.messageId; }).catch((e) => log('[perm] send failed', e.message));
    // Safety: auto-reject after 10 min so the agent never hangs forever.
    setTimeout(() => { if (st.pendingPerm?.reply === reply) { st.pendingPerm = null; reply(CANCELLED); send(channel, chatId, '⏱ 审批超时，已自动拒绝。', st.messageId).catch(() => {}); } }, 10 * 60_000).unref?.();
  },
});


// ─── chat → project routing ──────────────────────────────────────
// Each project has its own bot; a chat is served by the project whose bot
// received the message. The binding persists so restarts keep routing.
function projOf(chatId) { return cfg.projects[STATE.data[chatId]?.project] || null; }
const projectCwd = (chatId) => STATE.data[chatId]?.cwd || projOf(chatId)?.cwd || cfg.defaultCwd;

async function runTurn(channel, chatId, text, messageId) {
  const s = await sess.open(chatId, projectCwd(chatId));
  const st = { text: '', toolCount: 0, lastTool: null, thinking: false, messageId, startedAt: Date.now(), cardMsgId: null, pendingPerm: null, tools: new Map(), sessionId: s.id, steered: 0 };
  sessions.set(chatId, st);
  const first = await send(channel, chatId, progressCard(chatId, '💭 正在思考…'), messageId);
  st.cardMsgId = first?.messageId;
  // Throttled progress updates (≤ ~12 edits per turn, under Feishu's card edit budget).
  let edits = 0; let lastKey = '';
  const timer = setInterval(() => {
    const key = `${st.toolCount}:${st.lastTool}:${st.steered}`;
    if (key !== lastKey && edits < 16) { lastKey = key; edits++; const m = Math.round((Date.now() - st.startedAt) / 1000); channel.updateCard(st.cardMsgId, progressCard(chatId, `🔧 ${trunc(st.lastTool ?? '处理中', 40)} · ${m}s · 工具调用 ${st.toolCount} 次${st.steered ? ` · 已并入 ${st.steered} 条新消息` : ''}`)).catch(() => {}); }
  }, 1500);
  const result = await acp.request('session/prompt', { sessionId: s.id, prompt: [{ type: 'text', text }] }).finally(() => clearInterval(timer));
  const final = st.text.trim() || (result.stopReason === 'cancelled' ? '⚡ 已停止' : '✅ 已执行（无文本输出）');
  await channel.updateCard(st.cardMsgId, mdCard(trunc(final, 28000))).catch(() => send(channel, chatId, trunc(final, 28000), messageId).catch(() => {}));
  // If too long for one card, send the rest as a follow-up.
  if (final.length > 28000) await send(channel, chatId, trunc(final.slice(28000), 28000), messageId).catch(() => {});
  sessions.delete(chatId);
  return result;
}

const HELP = `**DSH 飞书桥接** — 命令：
/new — 新建会话（丢弃上下文）
/stop — 停止当前任务
/status — 当前会话状态与模型
/model — 列出模型
/model <名称> — 切换模型
/cwd <路径> — 切换工作目录（下一条消息生效，等同 /new）
/sessions — 列出可恢复的会话
/help — 本帮助
其余消息直接发给 DSH agent；群聊需 @机器人。`;

async function handleCommand(channel, chatId, cmd, messageId) {
  const [c, ...rest] = cmd.replace(/^\//, '').split(/\s+/); const arg = rest.join(' ');
  switch (c) {
    case 'help': case '?': return send(channel, chatId, HELP, messageId);
    case 'status': { const s = sessions.get(chatId); const sid = sessionOf(chatId); const cwd = projectCwd(chatId); const p = projOf(chatId); return send(channel, chatId, mdCard(`**状态**\n项目: \`${p?.alias ?? '(未绑定)'}\`\n会话: \`${sid ?? '(未创建)'}\`\n工作目录: \`${cwd}\`\n${s ? `▶ 运行中 · 工具调用 ${s.toolCount} 次 · ${Math.round((Date.now() - s.startedAt) / 1000)}s` : '⏸ 空闲'}`), messageId); }
    case 'new': { await cancelIfBusy(chatId); await sess.reset(chatId, true); await sess.open(chatId, projectCwd(chatId)); return send(channel, chatId, '✅ 已新建会话', messageId); }
    case 'stop': { const ok = await sess.cancel(chatId); return send(channel, chatId, ok ? '⏹ 已发送停止信号' : '（当前没有运行中的任务）', messageId); }
    case 'model': {
      const s = await sess.open(chatId, projectCwd(chatId)); const opt = s.configOptions?.find((o) => o.id === 'model');
      if (!arg) return send(channel, chatId, mdCard(`**模型**（当前: \`${opt?.currentValue ?? `${GUI_MODEL.provider}/${GUI_MODEL.model}`}\`）\n${(opt?.options ?? []).flatMap((g) => g.options.map((o) => `- \`${o.name}\``)).join('\n')}`), messageId);
      const choice = (opt?.options ?? []).flatMap((g) => g.options).find((o) => o.name === arg || o.value === arg);
      if (!choice) return send(channel, chatId, `未找到模型 \`${arg}\``, messageId);
      await sess.setModel(chatId, choice.value); return send(channel, chatId, `✅ 模型已切换为 ${choice.name}`, messageId);
    }
    case 'cwd': {
      if (!arg) return send(channel, chatId, `当前工作目录: \`${projectCwd(chatId)}\``, messageId);
      const p = path.resolve(untildify(arg)); if (!fs.existsSync(p)) return send(channel, chatId, `目录不存在: ${p}`, messageId);
      await cancelIfBusy(chatId); await sess.reset(chatId, true); await sess.open(chatId, p); return send(channel, chatId, `✅ 工作目录已切换到 \`${p}\`（已新建会话）`, messageId);
    }
    case 'sessions': { await acp.start(); const r = await acp.request('session/list', {}); return send(channel, chatId, mdCard(`**可恢复会话**\n${(r.sessions ?? []).slice(0, 20).map((s) => `- \`${s.sessionId.slice(0, 8)}\` ${s.title ?? ''} \`${s.cwd ?? ''}\``).join('\n') || '(无)'}`), messageId); }
    default: return null; // pass through to the agent
  }
}
async function cancelIfBusy(chatId) { const st = sessions.get(chatId); if (st?.pendingPerm) { st.pendingPerm.reply(CANCELLED); st.pendingPerm = null; } await sess.cancel(chatId); }

const sess = new Sessions(acp);

// Tracks chats with a turn in flight (set before any await so a second
// message arriving mid-open is handled rather than double-processed).
const inflight = new Set();
// Deliver a message into the RUNNING turn's next step (like the GUI's steer).
// Returns 'steer' | 'followup' | null (sidecar unreachable).
function steer(sessionId, text) {
  return new Promise((resolve) => {
    const s = net.connect(cfg.steerSocket, () => s.write(JSON.stringify({ sessionId, text }) + '\n'));
    let buf = '';
    const done = (v) => { try { s.destroy(); } catch {} resolve(v); };
    const timer = setTimeout(() => done(null), 3000);
    s.on('data', (c) => { buf += c; if (buf.includes('\n')) { clearTimeout(timer); try { const r = JSON.parse(buf.trim()); done(r.ok ? r.mode : null); } catch { done(null); } } });
    s.on('error', () => { clearTimeout(timer); done(null); });
  });
}
async function onMessage(channel, project, msg) {
  const chatId = msg.chatId; const messageId = msg.messageId;
  if (cfg.allowedChats.length && !cfg.allowedChats.includes(chatId)) { log('[feishu] rejected chat', chatId); return; }
  let text = (msg.content || '').trim();
  if (msg.chatType === 'group') {
    if (cfg.groupRequireMention && !msg.mentionedBot) return;
    text = text.replace(/@_user_\d+\s*/g, '').trim();
  }
  if (!text && !(msg.resources?.length)) return;
  // Bind this chat to the project whose bot received the message (first
  // message wins; /new does not rebind). Sessions and cwd follow the binding.
  if (!STATE.data[chatId]?.project) { STATE.data[chatId] = { ...(STATE.data[chatId] || {}), project: project.alias }; STATE.save(); }
  const bound = projOf(chatId);
  if (bound && bound.alias !== project.alias) return send(channel, chatId, `此会话已绑定项目 \`${bound.alias}\`，请用该项目的机器人。`, messageId);
  // Attachments → note them; full image upload is a follow-up.
  const atts = (msg.resources || []).map((r) => `[附件: ${r.fileName || r.type}]`);
  text = [text, ...atts].filter(Boolean).join('\n');
  // Control commands that never need the session run serially with a turn.
  const IMMEDIATE = new Set(['/stop', '/help', '/?']);
  const isImmediate = IMMEDIATE.has(text.split(/\s+/)[0]);
  // A turn is running: fold this message into it instead of queueing. The
  // agent sees it at its next step and adjusts; the reply card is shared.
  // Only when the session is not yet established (opening) do we fall back
  // to a single-slot queue.
  if (inflight.has(chatId) && !isImmediate) {
    const st = sessions.get(chatId); const sid = st?.sessionId;
    if (sid) {
      const mode = text.startsWith('/') ? null : await steer(sid, text);
      if (mode) { log('[feishu] steer', chatId, mode, trunc(text, 100)); st.steered++; return; }
    }
    queue.set(chatId, { text, messageId, channel, project }); return send(channel, chatId, '⏳ 正在处理上一条消息，本条已排队。', messageId);
  }
  log('[feishu] in', chatId, project.alias, msg.chatType, trunc(text, 120));
  inflight.add(chatId);
  try {
    if (text.startsWith('/')) { const r = await handleCommand(channel, chatId, text, messageId); if (r !== null) return; }
    try { await runTurn(channel, chatId, text, messageId); }
    catch (e) { sessions.delete(chatId); log('[turn] failed', e.message); await send(channel, chatId, `（系统出错）${trunc(e.message, 500)}`, messageId).catch(() => {}); }
  } finally {
    inflight.delete(chatId);
    const q = queue.get(chatId); if (q) { queue.delete(chatId); void onMessage(q.channel, q.project, { ...msg, content: q.text, messageId: q.messageId }).catch(() => {}); }
  }
}

async function onCardAction(channel, evt) {
  const v = evt.action?.value || {};
  if (v.action === 'stop') { const ok = await cancelIfBusy(evt.chatId); await send(channel, evt.chatId, ok ? '⏹ 已停止' : '（无运行中任务）'); }
  else if (v.action === 'perm') {
    const chatId = Object.entries(STATE.data).find(([, s]) => s.sessionId === v.id)?.[0]; const st = chatId && sessions.get(chatId);
    if (!st?.pendingPerm) return;
    st.pendingPerm.reply({ outcome: 'selected', optionId: v.opt }); st.pendingPerm = null;
    await channel.updateCard(evt.messageId, mdCard(v.opt === 'allow-once' ? '✅ 已允许' : '❌ 已拒绝')).catch(() => {});
  }
}

// ─── main ────────────────────────────────────────────────────────
for (const [alias, project] of Object.entries(cfg.projects)) {
  project.alias = alias;
  const secret = fs.readFileSync(project.feishu.appSecretPath, 'utf8').trim();
  const channel = Lark.createLarkChannel({
    appId: project.feishu.appId, appSecret: secret, domain: Lark.Domain.Feishu, appType: Lark.AppType.SelfBuild,
    source: 'feishu-dsh-bridge', loggerLevel: Lark.LoggerLevel.warn,
    policy: { dmMode: 'open', requireMention: cfg.groupRequireMention, respondToMentionAll: false },
    safety: { chatQueue: { enabled: false } }, includeRawEvent: true,
    outbound: { streamThrottleMs: 400 }, wsConfig: { pingTimeout: 3 }, handshakeTimeoutMs: 8000,
  });
  channel.on({ message: (m) => void onMessage(channel, project, m).catch((e) => log('[msg] error', e.message)), cardAction: (e) => void onCardAction(channel, e).catch((e) => log('[card] error', e.message)),
    reconnecting: () => log('[ws] reconnecting', alias), reconnected: () => log('[ws] reconnected', alias), error: (e) => log('[ws] error', alias, e.message) });
  try {
    await channel.connect();
    channels.set(alias, channel);
    log('[ok] bot up', alias, `appId=${project.feishu.appId}`, `bot=${channel.botIdentity?.openId}`, `cwd=${project.cwd}`);
  } catch (e) {
    // One bad bot (secret, network) must not take down the others.
    log('[error] bot failed', alias, e.message);
  }
}
if (!channels.size) die('no bot connected');
// ACP session updates need the channel for the chat; resolve via the bound project.
// Patch the two send sites that run outside onMessage (permission + progress).
log('[ok] bridge up · model', `${GUI_MODEL.provider}/${GUI_MODEL.model}`, '· projects', [...channels.keys()].join(','));
process.on('SIGINT', shutdown); process.on('SIGTERM', shutdown);
async function shutdown() { log('[ok] shutting down'); STATE.save(); await acp.stop().catch(() => {}); for (const ch of channels.values()) await ch.disconnect().catch(() => {}); process.exit(0); }
