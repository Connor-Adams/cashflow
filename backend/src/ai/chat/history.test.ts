/**
 * What the model is sent of an existing thread. The Chat Completions API wants
 * each tool result right behind the assistant message that made the call, and
 * each call answered, so a thread that breaks this can never be continued.
 */
import { before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { sequelize } from '../../db';
import { ChatMessage, ChatThread } from '../../models';
import type { ChatMessageForApi, StreamEvent, streamChat } from './openaiClient';
import { runChatTurn } from './loop';
import { callTool, seedChatTxn } from '../../../test/helpers/chatFixture';
import { seedHousehold } from '../../../test/helpers/seedHousehold';
import { resetTestDb } from '../../../test/helpers/resetTestDb';

process.env.NODE_ENV = 'test';

let app: (typeof import('../../app'))['default'];
let me: Awaited<ReturnType<typeof seedHousehold>>;
let thread: ChatThread;

before(async () => {
  app = (await import('../../app')).default;
});

beforeEach(async () => {
  delete process.env.CHAT_HISTORY_WINDOW_MESSAGES;
  await resetTestDb(sequelize);
  me = await seedHousehold('me', 'Robin');
  thread = await ChatThread.create({ userId: me.userId } as never);
});

const call = (id: string, name = 'query_transactions') => ({
  id,
  type: 'function' as const,
  function: { name, arguments: '{}' },
});

async function say(role: 'user' | 'assistant' | 'tool', fields: Record<string, unknown>): Promise<ChatMessage> {
  return ChatMessage.create({ threadId: thread.id, role, ...fields } as never);
}

/** Send one more message and return the history the model was given, without the system prompt. */
async function nextTurn(userMessage = 'and now?'): Promise<ChatMessageForApi[]> {
  let sent: ChatMessageForApi[] = [];
  const stub = async function* (args: { messages: ChatMessageForApi[] }): AsyncGenerator<StreamEvent> {
    sent = args.messages.slice(1);
    yield { type: 'text_delta', text: 'ok' };
  } as unknown as typeof streamChat;
  const turn = runChatTurn({
    thread,
    userMessage,
    userId: me.userId,
    householdId: me.householdId,
    promptContext: { todayIso: '2026-12-28', defaultCurrency: 'CAD', contacts: [] },
    streamChatImpl: stub,
  });
  for await (const event of turn) assert.notEqual(event.type, 'error');
  assertAcceptable(sent);
  assert.equal(sent.at(-1)?.content, userMessage);
  return sent;
}

/** The rules the API answers with a 400 when they are broken. */
function assertAcceptable(messages: ChatMessageForApi[]): void {
  let open: string[] = [];
  for (const m of messages) {
    if (m.role === 'tool') {
      assert.ok(open.includes(m.tool_call_id!), `tool result ${m.tool_call_id} answers no open call`);
      open = open.filter((id) => id !== m.tool_call_id);
      continue;
    }
    assert.deepEqual(open, [], 'calls left without a result');
    if (m.role === 'assistant') {
      assert.ok(m.content || m.tool_calls?.length, 'an assistant message needs content or tool calls');
    }
    open = (m.tool_calls ?? []).map((c) => c.id);
  }
  assert.deepEqual(open, []);
}

const shape = (messages: ChatMessageForApi[]) =>
  messages.map((m) => (m.tool_calls ? `calls ${m.tool_calls.map((c) => c.id).join()}` : m.role));

for (const [action, status] of [['apply', 'applied'], ['reject', 'rejected']] as const) {
  test(`a thread goes on after ${action}, and the model learns the outcome`, async () => {
    const { Account } = await import('../../models');
    const account = await Account.create({ name: 'Card', owner: 'me', householdId: me.householdId } as never);
    const question = await say('user', { contentText: 'mark it for review' });
    const chat = { ...me, threadId: thread.id, messageId: question.id, accountId: account.id };
    const txnId = await seedChatTxn(chat);
    const staged = await callTool(chat, 'propose_transaction_edit', {
      transaction_id: txnId,
      patch: { review_flag: true },
    });
    assert.ok(staged.ok);
    const { proposal_id: proposalId } = staged.data as { proposal_id: number };
    await say('assistant', { toolCalls: [call('call_1', 'propose_transaction_edit')] });
    await say('tool', { toolCallId: 'call_1', contentText: JSON.stringify({ proposal_id: proposalId }) });
    await say('assistant', { contentText: 'Click Apply.' });

    const res = await request(app)
      .post(`/api/chat/proposals/${proposalId}/${action}`)
      .set('Cookie', `cashflow_session=${me.token}`);
    assert.equal(res.status, 200, JSON.stringify(res.body));

    const sent = await nextTurn();
    assert.deepEqual(shape(sent), ['user', 'calls call_1', 'tool', 'assistant', 'user', 'user']);
    assert.match(sent[4].content!, new RegExp(`${status} proposal ${proposalId}\\b.*transaction_edit`));
  });
}

test('an outcome stored between a call and its result does not separate them', async () => {
  await say('user', { contentText: 'two things' });
  await say('assistant', { toolCalls: [call('a'), call('b')] });
  await say('tool', { toolCallId: 'a', contentText: '{}' });
  await say('tool', { toolCallId: 'proposal_7', toolName: 'apply_bulk_patch', contentText: '{"applied":"bulk_patch"}' });
  await say('tool', { toolCallId: 'b', contentText: '{}' });
  assert.deepEqual(shape(await nextTurn()), ['user', 'calls a,b', 'tool', 'tool', 'user', 'user']);
});

test('a history window that starts inside a turn drops the results it cut off from their call', async () => {
  process.env.CHAT_HISTORY_WINDOW_MESSAGES = '4';
  await say('user', { contentText: 'first' });
  await say('assistant', { toolCalls: [call('a'), call('b')] });
  await say('tool', { toolCallId: 'a', contentText: '{}' });
  await say('tool', { toolCallId: 'b', contentText: '{}' });
  await say('assistant', { contentText: 'done' });
  assert.deepEqual(shape(await nextTurn()), ['assistant', 'user']);
});

test('calls that never got a result are left out', async () => {
  await say('user', { contentText: 'first' });
  // The server stopped here.
  await say('assistant', { toolCalls: [call('lost')] });
  // The last round of a turn may ask for a tool that is no longer run.
  await say('assistant', { contentText: 'summary', toolCalls: [call('answered'), call('ignored')] });
  await say('tool', { toolCallId: 'answered', contentText: '{}' });
  // An empty answer.
  await say('assistant', {});
  const sent = await nextTurn();
  assert.deepEqual(shape(sent), ['user', 'calls answered', 'tool', 'user']);
  assert.equal(sent[1].content, 'summary');
});

test('a provider that numbers its calls per turn keeps each result with its own call', async () => {
  for (const answer of ['one', 'two']) {
    await say('user', { contentText: answer });
    await say('assistant', { toolCalls: [call('call_0')] });
    await say('tool', { toolCallId: 'call_0', contentText: answer });
  }
  const sent = await nextTurn();
  assert.deepEqual(sent.filter((m) => m.role === 'tool').map((m) => m.content), ['one', 'two']);
});
