import test from 'node:test';
import assert from 'node:assert/strict';
import { ReplyInteraction, answerPendingQuestion, handleReplyAction, splitCardText } from './interactions.mjs';
import { BridgeNoticeRegistry } from './notices.mjs';

const tick = () => new Promise((resolve) => setImmediate(resolve));
const textOf = (card) => card.body.elements[0].content;
const valueOf = (card, index = 1) => card.body.elements[index].behaviors[0].value;

function fixture(t, options = {}) {
  const sends = [];
  const updates = [];
  const agent = { interrupts: 0, interrupt() { this.interrupts++; return true; }, progressText() { return this.progress || '正在思考'; } };
  const channel = {
    bridgeNotices: new BridgeNoticeRegistry(),
    async send(chatId, input) {
      if (options.cardFailure && input.card) throw new Error('card unavailable');
      sends.push(input);
      return { messageId: `card-${sends.length}` };
    },
    async updateCard(id, card) {
      if (options.updateFailure) throw new Error('230001 This message is NOT a card');
      updates.push({ id, card });
    },
  };
  const view = new ReplyInteraction({ agent, channel, chatId: 'chat', timeoutMs: 20, ...options.view });
  t.after(() => view.close('结束'));
  return { view, channel, agent, sends, updates };
}

test('stop callbacks identify the owning reply without a chat ID and expire at turn end', async (t) => {
  const f = fixture(t);
  await f.view.start();
  const stop = valueOf(f.sends[0].card);
  assert.equal(f.sends[0].card.body.elements[1].tag, 'button');
  assert.equal(handleReplyAction({}, { action: { value: stop } }), true);
  assert.equal(f.agent.interrupts, 0);
  handleReplyAction(f.channel, { action: { value: stop } });
  assert.equal(f.agent.interrupts, 1);
  await tick();
  assert.equal(textOf(f.updates.at(-1).card), '⏹ 正在停止…');
  await f.view.finish('完成');
  handleReplyAction(f.channel, { action: { value: stop } });
  assert.equal(f.agent.interrupts, 1);
  assert.equal(f.channel.bridgeNotices.has('card-1'), false);
  assert.equal(f.updates.at(-1).card.body.elements.length, 1);
});

test('native question batches accept a choice and text with one question-ID response', async (t) => {
  const f = fixture(t);
  await f.view.start();
  const answers = [];
  f.view.ask({ isBlocking: true, questions: [
    { id: 'plan', header: '方案', question: '选择方案', options: [{ label: 'A', description: '方案 A' }] },
    { id: 'value', header: '补充', question: '填写补充信息', isSecret: true },
  ] }, (answer) => answers.push(answer));
  await tick();
  const firstChoice = valueOf(f.sends[1].card);
  handleReplyAction(f.channel, { action: { value: firstChoice } });
  handleReplyAction(f.channel, { action: { value: firstChoice } });
  assert.equal(answers.length, 0);
  assert.equal(answerPendingQuestion(f.agent, 'secret-answer'), true);
  await tick();
  assert.deepEqual(answers, [{ plan: { answers: ['A'] }, value: { answers: ['secret-answer'] } }]);
  assert.ok(!textOf(f.updates.at(-1).card).includes('secret-answer'));
  assert.equal(answerPendingQuestion(f.agent, 'another-answer'), false);
});

test('concurrent requests are presented in order and only nonblocking asks time out', async (t) => {
  const f = fixture(t);
  const answered = [];
  f.view.ask({ isBlocking: true, questions: [{ id: 'first', question: '第一个问题' }] }, (answers) => answered.push(answers));
  f.view.ask({ isBlocking: false, questions: [{ id: 'second', question: '第二个问题' }] }, (answers) => answered.push(answers));
  await new Promise((resolve) => setTimeout(resolve, 35));
  assert.equal(f.sends.length, 1);
  assert.equal(answered.length, 0);
  answerPendingQuestion(f.agent, '先回答');
  await new Promise((resolve) => setTimeout(resolve, 35));
  assert.deepEqual(answered, [{ first: { answers: ['先回答'] } }, { second: { answers: [] } }]);
  assert.equal(f.sends.length, 2);
});

test('resolved or cancelled questions close their card and ignore stale clicks', async (t) => {
  const f = fixture(t);
  let answered = 0;
  const cancel = f.view.ask({ isBlocking: true, questions: [{ id: 'q', question: '继续？' }] }, () => answered++);
  await tick();
  const skip = valueOf(f.sends[0].card);
  cancel('问题已取消');
  handleReplyAction(f.channel, { action: { value: skip } });
  await tick();
  assert.equal(answered, 0);
  assert.equal(textOf(f.updates.at(-1).card), '问题已取消');
  assert.equal(answerPendingQuestion(f.agent, '继续'), false);
});

test('a failed final update delivers the full answer as fresh text', async (t) => {
  const f = fixture(t, { updateFailure: true });
  await f.view.start();
  await f.view.finish('完整的 **结果**');
  assert.deepEqual(f.sends.at(-1), { text: '完整的 **结果**' });
  assert.equal(f.sends.length, 2);
  assert.equal(f.channel.bridgeNotices.has('card-1'), true);
});

test('text fallback presents each question and the final answer without card updates', async (t) => {
  const f = fixture(t, { cardFailure: true });
  await f.view.start();
  const answers = [];
  f.view.ask({ isBlocking: true, questions: [
    { id: 'a', question: '问题一' }, { id: 'b', question: '问题二' },
  ] }, (answer) => answers.push(answer));
  await tick();
  answerPendingQuestion(f.agent, '回答一');
  await tick();
  assert.ok(f.sends.some((input) => input.text?.includes('问题二')));
  answerPendingQuestion(f.agent, '回答二');
  await tick();
  await f.view.finish('最终结果');
  assert.deepEqual(answers, [{ a: { answers: ['回答一'] }, b: { answers: ['回答二'] } }]);
  assert.equal(f.updates.length, 0);
  assert.deepEqual(f.sends.at(-1), { text: '最终结果' });
});

test('a question cancelled during card creation is rendered closed after delivery', async (t) => {
  const f = fixture(t);
  let release;
  f.channel.send = () => new Promise((resolve) => { release = () => resolve({ messageId: 'late-card' }); });
  const cancel = f.view.ask({ isBlocking: true, questions: [{ id: 'q', question: '等待中的问题' }] }, () => assert.fail('cancelled request answered'));
  cancel('已取消');
  release();
  await tick();
  assert.equal(textOf(f.updates.at(-1).card), '已取消');
});

test('invisible questions settle with empty answers if card and text delivery both fail', async (t) => {
  const f = fixture(t);
  f.channel.send = async () => { throw new Error('offline'); };
  const answers = [];
  f.view.ask({ isBlocking: true, questions: [{ id: 'q', question: '问题' }] }, (answer) => answers.push(answer));
  await tick();
  assert.deepEqual(answers, [{ q: { answers: [] } }]);
});

test('long UTF-8 answers split below card limits while retaining every character', () => {
  const text = '中文🙂\\"\n'.repeat(15000);
  const chunks = splitCardText(text);
  assert.ok(chunks.length > 1);
  assert.equal(chunks.join(''), text);
  for (const chunk of chunks) assert.ok(Buffer.byteLength(JSON.stringify(chunk)) <= 24002);
});

test('tool progress keeps updating after assistant text has appeared', async (t) => {
  const f = fixture(t);
  f.agent._hasAssistantText = true;
  f.agent._lastActivity = { type: 'tool_use' };
  f.agent._toolRevision = 2;
  f.agent.progress = '工具调用 2 次 · jina.search';
  await f.view.start();
  await new Promise((resolve) => setTimeout(resolve, 1600));
  assert.ok(f.updates.some(({ card }) => textOf(card).includes('jina.search')));
});
