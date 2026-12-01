/**
 * feishu-steer — a tiny sidecar plugin for the Feishu bridge.
 *
 * The ACP server (`dsh-acp`) only exposes `followup` (next turn) and rejects a
 * second `session/prompt` while one is in flight. The Web GUI's "steer" path
 * (`agent.steer()`) injects input into the NEXT STEP of the running turn, which
 * is what a chat user expects when they send a correction mid-task.
 *
 * This plugin listens on a local unix socket. Each newline-delimited JSON line
 *   {"sessionId": "...", "text": "..."}
 * is turned into a user message and delivered with `steer()` when the agent is
 * running, or `followup()` when idle — so the message is never lost.
 *
 * Mount via a --patch overlay next to the `acp` row of the acp profile:
 *   - insert:
 *       - id: feishu-steer
 *         name: /abs/path/to/steer-plugin/index.js
 *         config:
 *           socketPath: /home/dsw/.dsh-feishu/steer.sock
 */

import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { pathToFileURL } from 'node:url';

// This package lives outside the dsh installation, so bare @deepseek-ai/*
// specifiers do not resolve from here. Import them by absolute file URL from
// the running dsh installation (DSH_INSTALL_DIR is exported into child processes).
// DSH_INSTALL_DIR = <install>/node_modules/@deepseek-ai/dsh, so its parent is
// the @deepseek-ai scope directory itself.
const installationScope = path.join(process.env.DSH_INSTALL_DIR || path.join(import.meta.dirname, '..', '..', 'node_modules', '@deepseek-ai', 'dsh'), '..');
const fromInstallation = (pkg, file = 'lib/index.js') => import(pathToFileURL(path.join(installationScope, pkg.replace(/^@deepseek-ai\//, ''), file)).href);
const { createUserMessage } = await fromInstallation('@deepseek-ai/dsh-llm');
const { default: Schema } = await fromInstallation('@deepseek-ai/schemastery', 'lib/index.mjs');

export const name = 'feishu-steer';
export const inject = ['agents'];

export const Config = Schema.object({
  socketPath: Schema.string().required(),
});

export function apply(ctx, config) {
  const socketPath = config.socketPath;
  try { fs.unlinkSync(socketPath); } catch {}
  fs.mkdirSync(path.dirname(socketPath), { recursive: true });

  const reply = (socket, payload) => { try { socket.write(JSON.stringify(payload) + '\n'); } catch {} };

  const server = net.createServer((socket) => {
    let buf = '';
    socket.on('data', (chunk) => {
      buf += chunk.toString();
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        let req;
        try { req = JSON.parse(line); } catch { reply(socket, { ok: false, error: 'bad json' }); continue; }
        const { sessionId, text } = req;
        if (!sessionId || !text) { reply(socket, { ok: false, error: 'sessionId and text required' }); continue; }
        const agent = ctx.agents.get(sessionId);
        if (!agent) { reply(socket, { ok: false, error: 'agent not found' }); continue; }
        const message = createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } });
        const busy = agent.status === 'running';
        try {
          if (busy) agent.steer(message); else agent.followup(message);
          reply(socket, { ok: true, mode: busy ? 'steer' : 'followup' });
        } catch (error) {
          reply(socket, { ok: false, error: String(error?.message || error) });
        }
      }
    });
    socket.on('error', () => {});
  });

  server.listen(socketPath);
  ctx.on('dispose', () => { try { server.close(); } catch {} try { fs.unlinkSync(socketPath); } catch {} });
  ctx.logger?.info?.(`feishu-steer listening on ${socketPath}`);
}
