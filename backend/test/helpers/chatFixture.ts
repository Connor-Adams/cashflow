/**
 * A household with a chat thread, for the unit tests of the chat tools. The
 * tests call the tools the way the model does: by name, with JSON arguments.
 */
import type { ToolContext, ToolReturn } from '../../src/ai/chat/tools';

export interface ChatFixture extends ToolContext {
  accountId: number;
}

export async function seedChat(): Promise<ChatFixture> {
  const { Account, ChatMessage, ChatThread, Household, User } = await import('../../src/models');
  const user = await User.create({
    email: `chat-${Math.random()}@example.com`,
    displayName: 'Chat',
    passwordHash: 'x',
    passwordSalt: 'x',
    passwordParams: 'x',
  } as never);
  const household = await Household.create({ name: 'Chat house' } as never);
  const account = await Account.create({
    name: 'Card',
    owner: 'me',
    householdId: household.id,
  } as never);
  const thread = await ChatThread.create({ userId: user.id } as never);
  const message = await ChatMessage.create({
    threadId: thread.id,
    role: 'user',
    contentText: 'do the thing',
  } as never);
  return {
    userId: user.id,
    householdId: household.id,
    threadId: thread.id,
    messageId: message.id,
    accountId: account.id,
  };
}

let txnCount = 0;

/** A -100.00 CAD purchase on 2026-05-10 unless overridden. Returns its id. */
export async function seedChatTxn(
  chat: ChatFixture,
  overrides: Record<string, unknown> = {},
): Promise<number> {
  const { Transaction } = await import('../../src/models');
  txnCount += 1;
  const row = await Transaction.create({
    accountId: chat.accountId,
    householdId: chat.householdId,
    visibility: 'shared',
    importBatch: 'seed',
    date: '2026-05-10',
    merchantRaw: 'COFFEE SHOP',
    merchantClean: 'COFFEE SHOP',
    amount: '-100.00',
    currency: 'CAD',
    sourceRowFingerprint: `fp-${txnCount}`,
    sourceIdentityFingerprint: `sid-${txnCount}`,
    ...overrides,
  } as never);
  return row.id;
}

/** Call a tool as the model does. */
export async function callTool(
  chat: ToolContext,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolReturn> {
  const { dispatchTool } = await import('../../src/ai/chat/tools');
  return dispatchTool(name, JSON.stringify(args), chat);
}
