/**
 * What the app derives from transactions with AI or by pattern (rule proposals,
 * contact promotions, tracked suggestions) carries merchant names, amounts and
 * counterparties. A member must only get what comes from rows they can see.
 */
import { test, before, describe } from 'node:test';
import assert from 'node:assert/strict';
import type { Express } from 'express';
import { sequelize, AiSuggestion, Transaction } from '../models';
import { buildTransactionSuggestionContext } from './suggestTransaction';
import {
  seedMemberAccount,
  seedMemberTxn,
  seedTwoMemberHousehold,
  type TwoMemberHousehold,
} from '../../test/helpers/twoMemberHousehold';

const TODAY = new Date().toISOString().slice(0, 10);

let app: Express;
let hh: TwoMemberHousehold;
let aliceTxnId: number;
let bobTxnId: number;
let sharedTxnId: number;

type Who = 'alice' | 'bob' | 'root';

async function get<T>(who: Who, url: string): Promise<T> {
  return (await hh[who].agent.get(url).expect(200)).body as T;
}

function assertNoSecrets(payload: unknown): void {
  const text = JSON.stringify(payload);
  assert.ok(!/bobsecret/i.test(text), `leaked: ${text.slice(0, 600)}`);
}

async function seedSuggestion(fields: Record<string, unknown>): Promise<number> {
  const row = await AiSuggestion.create({
    householdId: hh.householdId,
    transactionId: null,
    status: 'suggested',
    inputSnapshot: {},
    ...fields,
  } as never);
  return row.id;
}

before(async () => {
  await sequelize.sync({ force: true });
  app = (await import('../app')).default as Express;
  hh = await seedTwoMemberHousehold(app);
  const { householdId, alice, bob } = hh;
  const aliceCard = await seedMemberAccount(householdId, alice.userId, { name: 'Alice card', visibility: 'private' });
  const bobCard = await seedMemberAccount(householdId, bob.userId, { name: 'Bob card', visibility: 'private' });

  const reviewed = { reviewedAt: new Date() };
  const alices = { householdId, accountId: aliceCard.id, createdByUserId: alice.userId, visibility: 'private', date: TODAY } as const;
  const bobs = { householdId, accountId: bobCard.id, createdByUserId: bob.userId, visibility: 'private', date: TODAY } as const;
  for (let i = 0; i < 3; i += 1) {
    aliceTxnId = await seedMemberTxn({
      ...alices, amount: -5, merchant: 'Alice Cafe', category: 'Coffee',
      overrides: { ...reviewed, counterpartyRaw: 'Alice Friend', importBatch: 'alice-batch' },
    });
    bobTxnId = await seedMemberTxn({
      ...bobs, amount: -200, merchant: 'BobSecret Clinic', category: 'BobSecret Health',
      overrides: { ...reviewed, counterpartyRaw: 'BobSecret Friend', importBatch: 'bobsecret-batch' },
    });
  }
  sharedTxnId = await seedMemberTxn({ ...bobs, visibility: 'shared', amount: -9, merchant: 'Joint Shop' });
});

describe('pattern suggestions', () => {
  type RuleProposals = { merchantPattern: string }[];
  const patterns = (rows: RuleProposals): string[] => rows.map((r) => r.merchantPattern).sort();

  test('rule proposals come from the rows the viewer can see', async () => {
    for (const [url, key] of [
      ['/api/ai/rule-proposals', 'proposals'],
      ['/api/rules/suggestions', 'suggestions'],
      ['/api/rules/auto-suggestions', 'suggestions'],
    ] as const) {
      const of = async (who: Who) => patterns((await get<Record<string, RuleProposals>>(who, url))[key]);
      assert.deepEqual(await of('alice'), ['Alice Cafe'], url);
      assert.deepEqual(await of('bob'), ['BobSecret Clinic'], url);
      assert.deepEqual(await of('root'), ['Alice Cafe', 'BobSecret Clinic'], url);
    }
  });

  test("another member's proposal cannot be accepted or dismissed by its id", async () => {
    const { suggestions } = await get<{ suggestions: { id: string }[] }>('bob', '/api/rules/auto-suggestions');
    await hh.alice.agent.post(`/api/rules/auto-suggestions/${suggestions[0].id}/accept`).expect(404);
    await hh.alice.agent.post(`/api/rules/auto-suggestions/${suggestions[0].id}/dismiss`).expect(404);
  });

  test('counterparty promotions too', async () => {
    const of = async (who: Who) =>
      (await get<{ promotions: { sampleRaw: string }[] }>(who, '/api/ai/counterparty-promotions'))
        .promotions.map((p) => p.sampleRaw).sort();
    assert.deepEqual(await of('alice'), ['Alice Friend']);
    assert.deepEqual(await of('bob'), ['BobSecret Friend']);
    assert.deepEqual(await of('root'), ['Alice Friend', 'BobSecret Friend']);
  });
});

describe('tracked suggestions', () => {
  let bobsEmailMatchId: number;
  let bobsAuditId: number;

  before(async () => {
    const { alice, bob } = hh;
    const about = (merchantClean: string) => ({ transaction: { merchantClean } });
    const issue = (rationale: string) => ({ issues: [{ id: 1, rationale }] });
    // Bob's: one on his private row, one on a shared row, an audit of several.
    await seedSuggestion({
      userId: bob.userId, transactionId: bobTxnId, kind: 'transaction_fields',
      inputSnapshot: about('BobSecret Clinic'), output: { category: 'BobSecret Health' },
    });
    await seedSuggestion({
      userId: bob.userId, transactionId: sharedTxnId, kind: 'transaction_fields',
      inputSnapshot: { ...about('Joint Shop'), similarTransactions: [{ merchantClean: 'BobSecret Clinic' }] },
      output: { category: 'Shopping' },
    });
    bobsAuditId = await seedSuggestion({
      userId: bob.userId, kind: 'transaction_audit', output: issue('BobSecret Clinic looks wrong'),
    });
    // Alice's mail account matched a transfer of Bob's, and one of her own.
    bobsEmailMatchId = await seedSuggestion({
      userId: alice.userId, transactionId: bobTxnId, kind: 'counterparty_email_match', output: { name: 'BobSecret Friend' },
    });
    await seedSuggestion({
      userId: bob.userId, transactionId: aliceTxnId, kind: 'counterparty_email_match', output: { name: 'Alice Friend' },
    });
    await seedSuggestion({ userId: alice.userId, kind: 'transaction_audit', output: issue('Alice Cafe looks wrong') });
  });

  type Suggestion = { id: number; kind: string; userId: number; inputSnapshot: unknown };
  const kinds = (rows: { kind: string }[]) => rows.map((r) => r.kind).sort();

  test('are listed when their transaction is visible, or when they are mine and about none', async () => {
    const { suggestions } = await get<{ suggestions: Suggestion[] }>('alice', '/api/ai/suggestions');
    assertNoSecrets(suggestions);
    assert.deepEqual(kinds(suggestions), ['counterparty_email_match', 'transaction_audit', 'transaction_fields']);

    const bobs = await get<{ suggestions: Suggestion[] }>('bob', '/api/ai/suggestions');
    assert.deepEqual(kinds(bobs.suggestions), [
      'counterparty_email_match', 'transaction_audit', 'transaction_fields', 'transaction_fields',
    ]);
    assert.ok(JSON.stringify(bobs).includes('similarTransactions'), 'the author keeps the full snapshot');
    const root = await get<{ suggestions: Suggestion[] }>('root', '/api/ai/suggestions');
    assert.equal(root.suggestions.length, 6);
  });

  test('do not reach the inbox, its count, the review items or the eval totals', async () => {
    assertNoSecrets(await get('alice', '/api/ai/inbox'));
    assertNoSecrets(await get('alice', '/api/review-items?status=pending,accepted,rejected'));
    assert.equal((await get<{ total: number }>('alice', '/api/ai/inbox/count')).total, 1);
    assert.equal((await get<{ total: number }>('alice', '/api/ai/evals/summary')).total, 1);
  });

  test("cannot be rejected by a member who cannot see them", async () => {
    await hh.alice.agent.post(`/api/ai/suggestions/${bobsAuditId}/reject`).expect(404);
    await hh.alice.agent.post(`/api/ai/suggestions/${bobsEmailMatchId}/reject`).expect(404);
    await hh.bob.agent.post(`/api/ai/suggestions/${bobsAuditId}/reject`).expect(200);
  });
});

test('import cleanup lists only batches with rows the viewer can see', async () => {
  const batches = async (who: Who) =>
    (await get<{ batches: { importBatch: string }[] }>(who, '/api/ai/import-cleanup')).batches.map((b) => b.importBatch);
  assert.deepEqual((await batches('alice')).sort(), ['alice-batch', 'member-visibility']);
  assert.ok((await batches('root')).includes('bobsecret-batch'));
});

test("the prompt for one member's row holds none of the other's private rows", async () => {
  const { householdId, alice } = hh;
  const card = await seedMemberAccount(householdId, alice.userId, { name: 'Alice other card', visibility: 'private' });
  const id = await seedMemberTxn({
    householdId, accountId: card.id, createdByUserId: alice.userId, visibility: 'private',
    date: TODAY, amount: -1, merchant: 'BobSecret Clinic',
  });
  const txn = (await Transaction.findByPk(id))!;
  const similar = async (viewerUserId: number | undefined) =>
    (await buildTransactionSuggestionContext(txn, [], viewerUserId)).similarTransactions.length;
  assert.equal(await similar(alice.userId), 0);
  assert.equal(await similar(undefined), 3);
});
