/**
 * feishu-steer — a tiny sidecar plugin for the Feishu bridge.
 *
 * The ACP server (`dsh-acp`) starts turns through `session/prompt` and rejects
 * a second prompt while one is in flight. The Web GUI's "steer" path
 * (`agent.steer()`) injects input into the NEXT STEP of the running turn, which
 * is what a chat user expects when they send a correction mid-task.
 *
 * It also answers `ask_user_question` for Feishu-owned sessions. `dsh-acp`
 * forwards approval requests to `session/request_permission`, but questions
 * travel on the `user-questions/request` waterfall, which the Web profile
 * hands to the browser. Without a browser the tool waits forever. This plugin
 * registers a prepended answerer that claims only sessions the bridge bound,
 * pushes the questions over the socket, and returns the bridge's answer.
 *
 * Both features share one newline-delimited JSON socket.
 *   bridge → plugin  {sessionId, text, requestId}            steer (reply {ok, mode})
 *                   {type: 'bind', sessionId}                let the bridge answer this session's questions
 *                   {type: 'ask:answer', askId, answers}     settle one question batch
 *   plugin → bridge  {type: 'ask', askId, sessionId, questions}
 *                   {type: 'ask:end', askId, reason}         the tool call was cancelled or settled elsewhere
 *
 * Mount via a --patch overlay next to the `acp` row of the acp profile:
 *   - insert:
 *       - id: feishu-steer
 *         name: !!js process.env.DSH_FEISHU_STEER_PLUGIN
 *         config:
 *           socketPath: !!js process.env.DSH_FEISHU_STEER_SOCKET
 */

import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

// Resolve dependencies from the DSH entry point, including npm/npx symlinks.
// DSH_INSTALL_DIR remains supported for installations that explicitly set it.
const installation = process.env.DSH_INSTALL_DIR
  ? path.join(process.env.DSH_INSTALL_DIR, 'package.json') : fs.realpathSync(process.argv[1]);
const runtimeRequire = createRequire(installation);
const fromInstallation = (pkg) => import(pathToFileURL(runtimeRequire.resolve(pkg)).href);
const { createUserMessage } = await fromInstallation('@deepseek-ai/dsh-llm');
const schemaDirectory = path.dirname(runtimeRequire.resolve('@deepseek-ai/schemastery/package.json'));
const { default: Schema } = await import(pathToFileURL(path.join(schemaDirectory, 'lib/index.mjs')).href);

export const name = 'feishu-steer';
export const inject = ['agents'];

export const Config = Schema.object({
  socketPath: Schema.string().required(),
});

// Skipped answer batch: the model's own guidance says to continue without the
// question and never treat a skip as permission. Used when the bridge goes away
// while a question is open, so the turn ends instead of hanging.
const skippedAnswers = (questions) => ({ answers: questions.map((question) => ({ id: question.id, selected: [] })) });

// Validate an untrusted answer batch against the questions it settles.
function validAnswers(value, questions) {
  const answers = value?.answers;
  if (!Array.isArray(answers) || answers.length !== questions.length) return false;
  const byId = new Map(questions.map((question) => [question.id, question]));
  const seen = new Set();
  for (const answer of answers) {
    if (typeof answer?.id !== 'string' || !byId.has(answer.id) || seen.has(answer.id)) return false;
    seen.add(answer.id);
    if (!Array.isArray(answer.selected) || !answer.selected.every((label) => typeof label === 'string')) return false;
    if (answer.custom !== undefined && typeof answer.custom !== 'string') return false;
    const labels = byId.get(answer.id).options?.map((option) => option.label);
    if (labels && !answer.selected.every((label) => labels.includes(label))) return false;
  }
  return true;
}

export function apply(ctx, config) {
  const socketPath = config.socketPath;
  try { fs.unlinkSync(socketPath); } catch {}
  fs.mkdirSync(path.dirname(socketPath), { recursive: true });

  const reply = (socket, payload) => { try { socket.write(JSON.stringify(payload) + '\n'); } catch {} };
  const accepted = new Map();
  const bindings = new Map(); // sessionId → socket that owns its questions
  const asks = new Map();     // askId → open question request

  const endAsk = (askId, outcome) => {
    const ask = asks.get(askId);
    if (!ask) return;
    asks.delete(askId);
    ask.removeAbort?.();
    outcome(ask);
  };
  const release = (socket) => {
    for (const [sessionId, owner] of bindings) if (owner === socket) bindings.delete(sessionId);
    for (const askId of [...asks.keys()]) {
      if (asks.get(askId).socket !== socket) continue;
      endAsk(askId, (ask) => ask.resolve(skippedAnswers(ask.questions)));
    }
  };

  const server = net.createServer((socket) => {
    socket.setEncoding('utf8');
    let buf = '';
    socket.on('data', (chunk) => {
      buf += chunk.toString();
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        let req;
        try { req = JSON.parse(line); } catch { reply(socket, { ok: false, error: 'bad json' }); continue; }
        if (req.type === 'bind') {
          if (typeof req.sessionId !== 'string') { reply(socket, { ok: false, error: 'sessionId required' }); continue; }
          bindings.set(req.sessionId, socket);
          reply(socket, { ok: true, mode: 'bind', sessionId: req.sessionId });
          continue;
        }
        if (req.type === 'ask:answer') {
          const ask = asks.get(req.askId);
          if (!ask || ask.socket !== socket) { reply(socket, { ok: false, error: 'unknown ask' }); continue; }
          // The bridge sends the AskUserQuestionAnswer shape: {answers: [...]}.
          if (!validAnswers(req, ask.questions)) { reply(socket, { ok: false, error: 'answers must name each question once with option labels' }); continue; }
          endAsk(req.askId, (open) => open.resolve({ answers: req.answers }));
          reply(socket, { ok: true, mode: 'ask' });
          continue;
        }
        const { sessionId, text, requestId } = req;
        if (typeof sessionId !== 'string' || typeof text !== 'string' || !text.trim()) {
          reply(socket, { ok: false, error: 'sessionId and text required' }); continue;
        }
        const key = JSON.stringify([sessionId, requestId]);
        if (requestId && accepted.has(key)) { reply(socket, accepted.get(key)); continue; }
        const agent = ctx.agents.get(sessionId);
        if (!agent) { reply(socket, { ok: false, error: 'agent not found' }); continue; }
        if (agent.status !== 'running') { reply(socket, { ok: false, error: 'no active turn' }); continue; }
        try {
          const message = createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } });
          agent.steer(message);
          const result = { ok: true, mode: 'steer' };
          if (requestId) {
            accepted.set(key, result);
            if (accepted.size > 4096) accepted.delete(accepted.keys().next().value);
          }
          reply(socket, result);
        } catch (error) {
          reply(socket, { ok: false, error: String(error?.message || error) });
        }
      }
    });
    socket.on('error', () => {});
    socket.on('close', () => release(socket));
  });

  // Prepending runs this answerer before the Web profile's browser forwarder,
  // which otherwise holds the request until a browser answers. Unbound sessions
  // (every browser session) fall through unchanged.
  ctx.on('user-questions/request', async function (request, next) {
    const sessionId = request.agent?.session?.id;
    const socket = sessionId === undefined ? undefined : bindings.get(String(sessionId));
    if (!socket) return next();
    const questions = request.questions;
    const askId = randomUUID();
    try {
      return await new Promise((resolve, reject) => {
        const ask = { socket, questions, resolve, reject, removeAbort: null };
        asks.set(askId, ask);
        const onAbort = () => {
          const reason = request.signal?.reason;
          const error = new Error('ask_user_question was aborted before the user answered');
          error.name = 'UserQuestionError'; error.code = 'ASK_ABORTED';
          if (reason !== undefined) error.cause = reason;
          reply(socket, { type: 'ask:end', askId, reason: 'aborted' });
          endAsk(askId, (open) => open.reject(error));
        };
        request.signal?.addEventListener('abort', onAbort, { once: true });
        ask.removeAbort = () => request.signal?.removeEventListener('abort', onAbort);
        reply(socket, { type: 'ask', askId, sessionId: String(sessionId), questions });
      });
    } finally {
      endAsk(askId, () => {});
    }
  }, { prepend: true });

  server.on('error', (error) => ctx.logger?.warn?.(`feishu-steer: ${error.message}`));
  server.listen(socketPath, () => fs.chmodSync(socketPath, 0o600));
  ctx.on('dispose', () => { try { server.close(); } catch {} try { fs.unlinkSync(socketPath); } catch {} });
  ctx.logger?.info?.(`feishu-steer listening on ${socketPath}`);
}
