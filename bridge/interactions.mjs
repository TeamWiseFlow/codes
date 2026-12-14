import { randomUUID } from 'node:crypto';

const replies = new Map();
const byAgent = new Map();
const questionTimeoutMs = 10 * 60_000;

export const button = (text, value, type = 'default') => ({
  tag: 'button', text: { tag: 'plain_text', content: text }, type,
  value, behaviors: [{ type: 'callback', value }],
});
export const markdownCard = (text, elements = []) => ({
  schema: '2.0', config: { wide_screen_mode: true },
  body: { elements: [{ tag: 'markdown', content: text }, ...elements] },
});

export function splitCardText(text) {
  const chunks = [];
  let chunk = '';
  let bytes = 0;
  for (const character of text) {
    const size = Buffer.byteLength(JSON.stringify(character)) - 2;
    if (bytes + size > 24000) { chunks.push(chunk); chunk = ''; bytes = 0; }
    chunk += character;
    bytes += size;
  }
  if (chunk) chunks.push(chunk);
  return chunks;
}

// A reply owns its callbacks and pending questions until that turn ends.
// Button values identify the reply, so delayed clicks cannot affect a later turn.
export class ReplyInteraction {
  constructor({ agent, channel, chatId, incomingMessageId, canSend = () => true, timeoutMs = questionTimeoutMs }) {
    Object.assign(this, { agent, channel, chatId, incomingMessageId, canSend, timeoutMs });
    this.id = randomUUID();
    this.cardId = null;
    this.edits = Promise.resolve();
    this.asks = [];
    this.closed = false;
    this.timer = null;
    this.forceText = false;
    this.stopping = false;
    replies.set(this.id, this);
    byAgent.set(agent, this);
  }

  async send(card, notice = true, forceText = false) {
    const text = card.body.elements[0].content;
    const options = this.incomingMessageId ? { replyTo: this.incomingMessageId } : {};
    const deliver = async () => {
      if (!forceText) {
        try {
          const result = await this.channel.send(this.chatId, { card }, options);
          return { id: result?.messageId || result?.data?.message_id, card: true, result };
        } catch (error) { console.warn('[card] send failed, using text:', error.message); }
      }
      const result = await this.channel.send(this.chatId, { text }, options);
      return { id: result?.messageId || result?.data?.message_id, card: false, result };
    };
    const registry = notice && this.channel.bridgeNotices;
    let delivery;
    if (registry) await registry.send(this.chatId, text, async () => { delivery = await deliver(); return delivery.result; });
    else delivery = await deliver();
    return delivery;
  }

  progressCard(text) {
    return markdownCard(text, [button('⏹ 停止', { action: 'codex_interrupt', replyId: this.id }, 'danger')]);
  }

  async start() {
    try {
      const delivery = await this.send(this.progressCard('💭 正在思考…'));
      if (delivery.card) this.cardId = delivery.id;
      else this.forceText = true;
    } catch (error) { console.warn('[card] progress unavailable:', error.message); }
    let count = 0;
    let lastKey = '';
    let lastEdit = Date.now();
    this.timer = setInterval(() => {
      if (this.closed || this.stopping || !this.canSend() || !this.cardId || count >= 16) return;
      const key = `${this.agent._lastActivity?.type}:${this.agent._toolRevision || 0}:${this.asks[0]?.id || ''}`;
      if (key === lastKey && Date.now() - lastEdit < 120000) return;
      const text = this.asks.length ? '❓ 等待你的回答…' : this.agent.progressText();
      if (!text) return;
      lastKey = key;
      lastEdit = Date.now();
      count++;
      const card = this.progressCard(text);
      this.edits = this.edits.then(async () => {
        if (this.closed || !this.cardId) return;
        try { await this.channel.updateCard(this.cardId, card); }
        catch (error) { this.cardId = null; this.forceText = true; console.warn('[card] progress update failed:', error.message); }
      });
    }, 1500);
    this.timer.unref?.();
  }

  async finish(text, notice = false) {
    this.close('⚡ 当前处理已结束');
    await this.edits;
    if (!this.canSend() && !notice) return;
    const chunks = splitCardText(text);
    const first = chunks.shift();
    if (!first) return;
    let updated = false;
    if (this.cardId) {
      const registry = this.channel.bridgeNotices;
      if (!notice) registry?.forget(this.cardId);
      try { await this.channel.updateCard(this.cardId, markdownCard(first)); updated = true; }
      catch (error) { this.forceText = true; registry?.remember(this.cardId); console.warn('[card] final update failed:', error.message); }
    }
    if (!updated) await this.send(markdownCard(first), notice, this.forceText);
    for (const chunk of chunks) await this.send(markdownCard(chunk), notice, this.forceText);
  }

  close(reason) {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.timer);
    replies.delete(this.id);
    if (byAgent.get(this.agent) === this) byAgent.delete(this.agent);
    for (const ask of [...this.asks]) this.cancelAsk(ask, reason);
  }

  ask(params, respond) {
    if (this.closed || !this.canSend() || !params.questions?.length) { respond({}); return () => {}; }
    const ask = {
      id: randomUUID(), params, respond, index: 0, answers: {}, cardId: null,
      edits: Promise.resolve(), card: null, timer: null, settled: false, deliveryDone: false, forceText: false,
    };
    this.asks.push(ask);
    if (this.asks[0] === ask) this.presentAsk(ask);
    return (reason = '⚡ 问题已取消') => this.cancelAsk(ask, reason);
  }

  askCard(ask) {
    const question = ask.params.questions[ask.index];
    const choices = question.options || [];
    const lines = [
      `**❓ 需要你的回答（${ask.index + 1}/${ask.params.questions.length}）**`,
      question.header, question.question,
      ...choices.map((choice) => `- **${choice.label}** ${choice.description || ''}`),
      '\n可以点击选项或直接回复文字。群聊回复请 @机器人。',
    ];
    const action = { action: 'codex_answer', replyId: this.id, askId: ask.id, question: ask.index };
    return markdownCard(lines.filter(Boolean).join('\n'), [
      ...choices.map((choice, index) => button(choice.label, { ...action, choice: index })),
      button('跳过', { ...action, skip: true }, 'danger'),
    ]);
  }

  presentAsk(ask) {
    ask.card = this.askCard(ask);
    // Plan-mode questions explicitly block until the user answers or cancels.
    if (ask.params.isBlocking !== true && this.timeoutMs > 0) {
      ask.timer = setTimeout(() => this.submitAsk(ask, '⏱ 未作答的问题已跳过'), this.timeoutMs);
      ask.timer.unref?.();
    }
    void this.send(ask.card).then((delivery) => {
      ask.deliveryDone = true;
      if (delivery.card) ask.cardId = delivery.id;
      else ask.forceText = true;
      if (ask.settled || ask.index > 0) this.updateAsk(ask, ask.card);
    }).catch((error) => {
      console.warn('[question] delivery failed:', error.message);
      this.submitAsk(ask, '问题发送失败，已跳过');
    });
  }

  updateAsk(ask, card) {
    ask.card = card;
    ask.edits = ask.edits.then(async () => {
      if (!ask.deliveryDone) return;
      if (ask.cardId) {
        try { await this.channel.updateCard(ask.cardId, card); return; }
        catch (error) { ask.cardId = null; ask.forceText = true; console.warn('[question] card update failed:', error.message); }
      }
      try { await this.send(card, true, ask.forceText); }
      catch (error) { console.warn('[question] text update failed:', error.message); if (!ask.settled) this.submitAsk(ask, '问题发送失败，已跳过'); }
    });
  }

  removeAsk(ask) {
    if (ask.settled) return false;
    ask.settled = true;
    clearTimeout(ask.timer);
    const index = this.asks.indexOf(ask);
    if (index >= 0) this.asks.splice(index, 1);
    if (index === 0 && this.asks.length && !this.closed) this.presentAsk(this.asks[0]);
    return true;
  }

  submitAsk(ask, title = '✅ 已回答') {
    if (!this.removeAsk(ask)) return;
    const answers = Object.fromEntries(ask.params.questions.map((question) => [
      question.id, { answers: ask.answers[question.id] || [] },
    ]));
    ask.respond(answers);
    const summary = ask.params.questions.map((question) => {
      const answer = answers[question.id].answers;
      return `- ${question.question}\n  ${question.isSecret ? '（已提交）' : answer.join('、') || '（已跳过）'}`;
    });
    this.updateAsk(ask, markdownCard([title, ...summary].join('\n')));
  }

  cancelAsk(ask, reason) {
    if (!this.removeAsk(ask)) return;
    this.updateAsk(ask, markdownCard(reason));
  }

  answer(ask, answers) {
    if (ask.settled || this.asks[0] !== ask || this.closed || !this.canSend()) return false;
    const question = ask.params.questions[ask.index];
    ask.answers[question.id] = answers;
    ask.index++;
    if (ask.index === ask.params.questions.length) this.submitAsk(ask);
    else this.updateAsk(ask, this.askCard(ask));
    return true;
  }
}

export function answerPendingQuestion(agent, text) {
  const view = byAgent.get(agent);
  const ask = view?.asks[0];
  if (!ask || !text.trim()) return false;
  return view.answer(ask, [text.trim()]);
}

export function handleReplyAction(channel, event) {
  const value = event.action?.value || {};
  if (!['codex_interrupt', 'codex_answer'].includes(value.action)) return false;
  const view = replies.get(value.replyId);
  if (!view || view.channel !== channel || !view.canSend() || (event.chatId && event.chatId !== view.chatId)) return true;
  if (value.action === 'codex_interrupt') {
    if (view.agent.interrupt()) {
      view.stopping = true;
      view.edits = view.edits.then(async () => {
        if (view.closed || !view.cardId) return;
        try { await channel.updateCard(view.cardId, markdownCard('⏹ 正在停止…')); }
        catch (error) { view.cardId = null; view.forceText = true; console.warn('[card] stop acknowledgement failed:', error.message); }
      });
    }
    return true;
  }
  const ask = view.asks[0];
  if (!ask || ask.id !== value.askId || ask.index !== value.question) return true;
  const question = ask.params.questions[ask.index];
  if (value.skip === true) view.answer(ask, []);
  else if (Number.isInteger(value.choice) && question.options?.[value.choice]) {
    view.answer(ask, [question.options[value.choice].label]);
  }
  return true;
}
