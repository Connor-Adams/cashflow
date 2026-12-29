/**
 * What the chat assistant may propose, and what Apply may write. The values come
 * from a language model, so each one is checked when the proposal is made and
 * again when it is applied: a proposal can be older than the check.
 */
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { sequelize } from '../../db';
import { Category, ChatProposal, Rule, Transaction } from '../../models';
import { applyRuleToAuto, type RuleRow } from '../../import/applyRules';
import { waitForBackfillDrain } from '../../import/backfillCoordinator';
import { recomputeTransactionAmounts } from '../../import/calculateShares';
import { resetTestDb } from '../../../test/helpers/resetTestDb';
import { callTool, seedChat, seedChatTxn, type ChatFixture } from '../../../test/helpers/chatFixture';
import { applyProposal } from './proposals';
import { getToolDefinitions } from './tools';

let chat: ChatFixture;
beforeEach(async () => {
  await resetTestDb(sequelize);
  chat = await seedChat();
});

async function propose(name: string, args: Record<string, unknown>): Promise<{ id: number; preview: Record<string, unknown> }> {
  const res = await callTool(chat, name, args);
  if (!res.ok) throw new Error(`${name} was refused: ${res.error}`);
  const data = res.data as { proposal_id: number; preview: Record<string, unknown> };
  return { id: data.proposal_id, preview: data.preview };
}

/** The tool must refuse, say why, and leave no proposal behind. */
async function assertRefused(name: string, args: Record<string, unknown>, message: RegExp): Promise<void> {
  const res = await callTool(chat, name, args);
  assert.equal(res.ok, false, `${name} accepted ${JSON.stringify(args)}`);
  if (!res.ok) assert.match(res.error, message, JSON.stringify(args));
  assert.equal(await ChatProposal.count(), 0);
}

async function applyOk(id: number): Promise<Record<string, unknown>> {
  const res = await applyProposal(id, chat);
  if (!res.ok) throw new Error(`apply was refused: ${res.message}`);
  // A changed rule is applied to the existing rows in the background.
  await waitForBackfillDrain(chat.householdId);
  return res.result;
}

/** A pending proposal written before the checks existed. */
async function storedProposal(kind: string, payload: Record<string, unknown>): Promise<number> {
  const row = await ChatProposal.create({
    threadId: chat.threadId,
    messageId: chat.messageId,
    kind,
    payload,
    preview: { matched_count: 1 },
    status: 'pending',
    expiresAt: new Date(Date.now() + 3_600_000),
  } as never);
  return row.id;
}

function seedRule(overrides: Record<string, unknown> = {}): Promise<Rule> {
  return Rule.create({
    merchantPattern: 'NETFLIX',
    householdId: chat.householdId,
    matchKind: 'substring',
    priority: 1,
    category: 'Fun',
    isBusiness: false,
    splitType: 'me',
    actions: [{ type: 'set_category', payload: { category: 'Fun' } }],
    ...overrides,
  } as never);
}

// --- split types --------------------------------------------------------------

test('no tool offers a split type the share calculation does not know', () => {
  const enums: unknown[] = [];
  const visit = (node: unknown, key: string): void => {
    if (node == null || typeof node !== 'object') return;
    if (/^split_/.test(key)) enums.push((node as { enum?: unknown }).enum);
    for (const [k, v] of Object.entries(node)) visit(v, k);
  };
  visit(getToolDefinitions(), '');
  assert.ok(enums.length >= 5, 'every split field of every tool is typed');
  for (const e of enums) assert.deepEqual(e, ['me', 'partner', 'shared']);
});

test('a "business" split is refused and pointed at the business flag', async () => {
  const txnId = await seedChatTxn(chat);
  const rule = await seedRule();
  await assertRefused('propose_rule_create', { merchant_pattern: 'AWS', split_type: 'business' }, /me, partner, shared.*is_business/);
  await assertRefused('propose_rule_update', { rule_id: rule.id, patch: { split_type: 'business' } }, /is_business/);
  await assertRefused('propose_transaction_edit', { transaction_id: txnId, patch: { split_override: 'business' } }, /business_override/);
  await assertRefused('propose_bulk_patch', { filter: {}, patch: { split_override: 'Split 50/50' } }, /me, partner, shared/);
});

test('a business rule leaves the whole expense with me', async () => {
  const { id } = await propose('propose_rule_create', {
    merchant_pattern: 'AWS',
    category: 'Software',
    is_business: true,
  });
  const { rule_id: ruleId } = await applyOk(id);
  const rule = (await Rule.findByPk(ruleId as number))!;
  const txn = { amount: '-1000.00', ...applyRuleToAuto(rule.toJSON() as unknown as RuleRow) } as Record<string, unknown>;
  recomputeTransactionAmounts(txn);
  assert.equal(txn.my_share_amount, -1000);
  assert.equal(txn.partner_share_amount, 0);
  assert.equal(txn.business_amount, -1000);
});

// --- percentages --------------------------------------------------------------

test('percentages must be fractions that sum to 1 and belong to a shared split', async () => {
  const rule = (extra: Record<string, unknown>) => ({ merchant_pattern: 'RENT', split_type: 'shared', ...extra });
  await assertRefused('propose_rule_create', rule({ pct_me: 70, pct_partner: 30 }), /pct_me must be a number from 0 to 1/);
  await assertRefused('propose_rule_create', rule({ pct_me: -0.1 }), /pct_me must be a number from 0 to 1/);
  await assertRefused('propose_rule_create', rule({ pct_me: '70%' }), /pct_me must be a number from 0 to 1/);
  await assertRefused('propose_rule_create', rule({ pct_me: 0.7, pct_partner: 0.7 }), /must add up to 1.*1\.4/);
  await assertRefused('propose_rule_create', { merchant_pattern: 'RENT', pct_me: 0.7 }, /split_type.*shared/);
  await assertRefused('propose_bulk_patch', { filter: {}, patch: { pct_me_override: 0.7 } }, /split_override.*shared/);
});

test('one percentage implies the other, whatever the row held before', async () => {
  const txnId = await seedChatTxn(chat, { autoSplitType: 'shared', autoPctMe: '0.5', autoPctPartner: '0.5' });
  const { id } = await propose('propose_transaction_edit', {
    transaction_id: txnId,
    patch: { split_override: 'shared', pct_me_override: 0.8 },
  });
  await applyOk(id);
  const txn = (await Transaction.findByPk(txnId))!;
  assert.equal(Number(txn.myShareAmount), -80);
  assert.equal(Number(txn.partnerShareAmount), -20);
});

// --- the other values ---------------------------------------------------------

test('dates, patterns, flags and numbers are checked before a rule is proposed', async () => {
  const rule = (extra: Record<string, unknown>) => ({ merchant_pattern: 'GYM', ...extra });
  const cases: Array<[Record<string, unknown>, RegExp]> = [
    [rule({ effective_from: '2026-02-30' }), /effective_from must be a calendar date/],
    [rule({ effective_to: 'next year' }), /effective_to must be a calendar date/],
    [rule({ effective_from: '2026-05-01', effective_to: '2026-05-01' }), /effective_from must be before effective_to/],
    [rule({ match_kind: 'exact' }), /match_kind must be one of: substring, regex/],
    [rule({ merchant_pattern: '(a+)+$', match_kind: 'regex' }), /merchant_pattern.*quantifiers/],
    [rule({ merchant_pattern: '   ' }), /merchant_pattern is required/],
    [rule({ priority: 1.5 }), /priority must be a whole number/],
    [rule({ is_business: 'false' }), /is_business must be true or false/],
    [rule({ category: '' }), /category must be a category name/],
    [rule({ category: 'x'.repeat(129) }), /category must be a category name/],
    [rule({ household_id: 7 }), /"household_id" is not in the rule patch whitelist/],
  ];
  for (const [args, message] of cases) await assertRefused('propose_rule_create', args, message);
});

test('a rule update is checked together with what the rule already holds', async () => {
  const rule = await seedRule({ merchantPattern: '(a+)+$', effectiveFrom: '2026-05-01' });
  await assertRefused('propose_rule_update', { rule_id: rule.id, patch: { effective_to: '2026-04-01' } }, /effective_from must be before effective_to/);
  await assertRefused('propose_rule_update', { rule_id: rule.id, patch: { match_kind: 'regex' } }, /quantifiers/);
});

test('transaction edits check flags, notes and categories', async () => {
  const txnId = await seedChatTxn(chat);
  const cases: Array<[Record<string, unknown>, RegExp]> = [
    [{ business_override: 'no' }, /business_override must be true or false/],
    [{ review_flag: 'false' }, /review_flag must be true or false/],
    [{ notes: { text: 'hi' } }, /notes must be text/],
    [{ category_override: 12 }, /category_override must be a category name/],
  ];
  for (const [patch, message] of cases) {
    await assertRefused('propose_transaction_edit', { transaction_id: txnId, patch }, message);
  }
});

test('a category is stored under the name the household already uses', async () => {
  const food = await Category.create({ householdId: chat.householdId, name: 'Food', icon: null, parentId: null } as never);
  await Category.create({ householdId: chat.householdId, name: 'Coffee', icon: null, parentId: food.id } as never);
  const txnId = await seedChatTxn(chat);
  for (const said of ['coffee', 'Food / Coffee']) {
    const { id, preview } = await propose('propose_transaction_edit', {
      transaction_id: txnId,
      patch: { category_override: said },
    });
    assert.equal(preview.creates_category, undefined);
    await applyOk(id);
    assert.equal((await Transaction.findByPk(txnId))!.finalCategory, 'Coffee', said);
  }
  assert.equal(await Category.count(), 2);
});

test('a proposal that would create a category says so', async () => {
  const { preview } = await propose('propose_rule_create', { merchant_pattern: 'NETFLIX', category: 'Streaming' });
  assert.equal(preview.creates_category, 'Streaming');
});

test('null clears an override, and is the same as leaving a field out of a new rule', async () => {
  const txnId = await seedChatTxn(chat, { categoryOverride: 'Fun', splitOverride: 'shared', pctMeOverride: '0.8', pctPartnerOverride: '0.2' });
  const { id } = await propose('propose_transaction_edit', {
    transaction_id: txnId,
    patch: { category_override: null, split_override: null, pct_me_override: null },
  });
  await applyOk(id);
  const txn = (await Transaction.findByPk(txnId))!;
  assert.deepEqual(
    [txn.categoryOverride, txn.splitOverride, txn.pctMeOverride, txn.pctPartnerOverride],
    [null, null, null, null],
  );
  const created = await propose('propose_rule_create', { merchant_pattern: 'GYM', split_type: null, is_business: null, priority: null });
  const rule = (await Rule.findByPk((await applyOk(created.id)).rule_id as number))!;
  assert.deepEqual([rule.splitType, rule.isBusiness, rule.priority, rule.matchKind], ['me', false, 0, 'substring']);
});

// --- the rows a bulk edit reaches ---------------------------------------------

test('a bulk edit refuses a filter it cannot honour instead of widening it', async () => {
  await seedChatTxn(chat);
  const patch = { review_flag: true };
  const cases: Array<[Record<string, unknown>, RegExp]> = [
    [{ merchant: 'coffee' }, /filter "merchant" is not supported.*merchant_pattern/],
    [{ account_id: '5' }, /account_id must be a whole number/],
    [{ date_from: '2026-13-01' }, /date_from must be a calendar date/],
    [{ split_type: 'business' }, /split_type must be one of: me, partner, shared.*is_business/],
    [{ min_amount: '100' }, /min_amount must be a number/],
  ];
  for (const [filter, message] of cases) await assertRefused('propose_bulk_patch', { filter, patch }, message);
});

test('a bulk edit takes every filter the search tool takes', async () => {
  const travel = { autoCategory: 'Travel', finalCategory: 'Travel' };
  const big = await seedChatTxn(chat, { ...travel, amount: '-500.00', autoBusiness: true, finalBusiness: true });
  await seedChatTxn(chat, { ...travel, amount: '-20.00' });
  await seedChatTxn(chat, { amount: '-500.00', currency: 'USD' });
  for (const filter of [
    { max_amount: -100, currency: 'cad' },
    { is_business: true },
    { category: 'travel', max_amount: -100 },
  ]) {
    const search = await callTool(chat, 'query_transactions', filter);
    assert.ok(search.ok, JSON.stringify(search));
    assert.deepEqual((search.data as { rows: Array<{ id: number }> }).rows.map((r) => r.id), [big], JSON.stringify(filter));
    const { id, preview } = await propose('propose_bulk_patch', { filter, patch: { notes: 'seen' } });
    assert.equal(preview.matched_count, 1, JSON.stringify(filter));
    assert.deepEqual((await applyOk(id)).ids, [big]);
  }
});

// --- proposals stored before the checks ----------------------------------------

test('Apply refuses a stored proposal with a bad value and changes nothing', async () => {
  const txnId = await seedChatTxn(chat, { finalSplitType: 'me' });
  const rule = await seedRule();
  const stored: Array<[string, Record<string, unknown>]> = [
    ['rule_create', { merchant_pattern: 'AWS', split_type: 'business' }],
    ['rule_update', { rule_id: rule.id, patch: { split_type: 'business' } }],
    ['transaction_edit', { transaction_id: txnId, patch: { split_override: 'business' } }],
    ['bulk_patch', { filter: {}, patch: { split_override: 'Split 50/50' } }],
    ['bulk_patch', { filter: { merchant: 'x' }, patch: { split_override: 'partner' } }],
  ];
  for (const [kind, payload] of stored) {
    const id = await storedProposal(kind, payload);
    const res = await applyProposal(id, chat);
    assert.equal(res.ok, false, kind);
    if (!res.ok) assert.equal(res.code, 'invalid', kind);
    assert.equal((await ChatProposal.findByPk(id))!.status, 'pending', kind);
  }
  assert.equal(await Rule.count(), 1);
  assert.equal((await rule.reload()).splitType, 'me');
  assert.equal((await Transaction.findByPk(txnId))!.splitOverride, null);
});

// --- a rule's columns and its actions -------------------------------------------

test('a rule written from chat carries the same effects in its columns and its actions', async () => {
  const { id } = await propose('propose_rule_create', {
    merchant_pattern: 'RENT', category: 'Home', split_type: 'shared', pct_me: 0.6,
  });
  const rule = (await Rule.findByPk((await applyOk(id)).rule_id as number))!;
  assert.deepEqual(rule.actions, [
    { type: 'set_category', payload: { category: 'Home' } },
    { type: 'set_split', payload: { splitType: 'shared', pctMe: '0.6', pctPartner: '0.4' } },
  ]);
});

test('updating a rule from chat replaces its scalar actions and keeps the others', async () => {
  const setType = { type: 'set_txn_type', payload: { txnType: 'transfer' } };
  const rule = await seedRule({
    actions: [{ type: 'set_category', payload: { category: 'Fun' } }, setType],
  });
  const { id } = await propose('propose_rule_update', { rule_id: rule.id, patch: { category: 'Streaming', is_business: true } });
  await applyOk(id);
  await rule.reload();
  assert.equal(rule.category, 'Streaming');
  assert.deepEqual(rule.actions, [
    { type: 'set_category', payload: { category: 'Streaming' } },
    { type: 'set_business', payload: { isBusiness: true } },
    setType,
  ]);
});

// --- a rule reaches the transactions already there -----------------------------

test('a rule approved in chat is applied to existing transactions, and so are its edits and removal', async () => {
  const categoryOf = async (id: number) => (await Transaction.findByPk(id))!.finalCategory;
  const gym = await seedChatTxn(chat, { merchantRaw: 'GYM CLUB', merchantClean: 'GYM CLUB' });
  const cafe = await seedChatTxn(chat, { merchantRaw: 'CORNER CAFE', merchantClean: 'CORNER CAFE' });

  const created = await propose('propose_rule_create', { merchant_pattern: 'GYM', category: 'Fitness' });
  const ruleId = (await applyOk(created.id)).rule_id;
  assert.equal(await categoryOf(gym), 'Fitness');

  const updated = await propose('propose_rule_update', {
    rule_id: ruleId, patch: { merchant_pattern: 'CAFE', category: 'Coffee' },
  });
  await applyOk(updated.id);
  assert.equal(await categoryOf(cafe), 'Coffee');
  assert.notEqual(await categoryOf(gym), 'Fitness', 'the old pattern no longer applies');

  const removed = await propose('propose_rule_delete', { rule_id: ruleId });
  await applyOk(removed.id);
  assert.notEqual(await categoryOf(cafe), 'Coffee');
});

// --- another member's private rows --------------------------------------------

test("search, bulk edit and the rule preview leave the other member's private rows alone", async () => {
  const mine = await seedChatTxn(chat);
  const other = await seedChat();
  const hidden = await seedChatTxn(chat, { visibility: 'private', createdByUserId: other.userId, notes: 'theirs' });

  const found = await callTool(chat, 'query_transactions', { merchant_pattern: 'coffee' });
  assert.ok(found.ok, JSON.stringify(found));
  assert.ok(!JSON.stringify(found).includes('theirs'), 'search shows the hidden row');

  const rule = await propose('propose_rule_create', { merchant_pattern: 'coffee', category: 'Fun' });
  assert.equal(rule.preview.would_affect_existing_count, 1);

  const edit = await propose('propose_bulk_patch', { filter: { merchant_pattern: 'coffee' }, patch: { notes: 'edited' } });
  assert.equal(edit.preview.matched_count, 1);
  await applyOk(edit.id);
  assert.equal((await Transaction.findByPk(mine))?.notes, 'edited');
  assert.equal((await Transaction.findByPk(hidden))?.notes, 'theirs');
});
