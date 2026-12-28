/**
 * Rule health, enrichment stats and category hints summarise the household's
 * transactions. The totals cover everybody; the lists that name a merchant or a
 * category must not name one the viewer only shares a household with.
 */
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import type { Express } from 'express';
import { sequelize, Rule } from '../models';
import {
  seedMemberAccount,
  seedMemberTxn,
  seedTwoMemberHousehold,
  type TwoMemberHousehold,
} from '../../test/helpers/twoMemberHousehold';

const DAY_MS = 24 * 60 * 60 * 1000;
const daysAgo = (n: number): string => new Date(Date.now() - n * DAY_MS).toISOString().slice(0, 10);

let app: Express;
let hh: TwoMemberHousehold;
let ruleIds: number[];

async function get<T>(who: 'alice' | 'bob' | 'root', url: string): Promise<T> {
  return (await hh[who].agent.get(url).expect(200)).body as T;
}

before(async () => {
  await sequelize.sync({ force: true });
  app = (await import('../app')).default as Express;
  hh = await seedTwoMemberHousehold(app);
  const { householdId, alice, bob } = hh;
  const aliceCard = await seedMemberAccount(householdId, alice.userId, { name: 'Alice card', visibility: 'private' });
  const bobCard = await seedMemberAccount(householdId, bob.userId, { name: 'Bob card', visibility: 'private' });
  ruleIds = [];
  for (const merchantPattern of ['active', 'stale', 'STALE']) {
    const rule = await Rule.create({
      householdId, merchantPattern, matchKind: 'substring', category: 'Shopping', splitType: 'me', isBusiness: false,
    } as never);
    ruleIds.push(rule.id);
  }
  const [active, stale] = ruleIds;

  const alices = { householdId, accountId: aliceCard.id, createdByUserId: alice.userId, visibility: 'private' } as const;
  const bobs = { householdId, accountId: bobCard.id, createdByUserId: bob.userId, visibility: 'private' } as const;
  const named = (merchantCanonical: string, appliedRuleId?: number) => ({ overrides: { merchantCanonical, appliedRuleId } });
  await seedMemberTxn({ ...alices, date: daysAgo(3), amount: -5, category: 'Coffee', ...named('Alice Cafe') });
  await seedMemberTxn({ ...bobs, date: daysAgo(3), amount: -5, category: 'Therapy', ...named('Bob Therapist') });
  await seedMemberTxn({ ...bobs, date: daysAgo(3), amount: -5, category: 'Therapy', ...named('Bob Shop', active) });
  await seedMemberTxn({ ...alices, date: daysAgo(200), amount: -5, category: 'Coffee', ...named('Old Shop', stale) });
  await seedMemberTxn({ ...bobs, date: daysAgo(100), amount: -5, category: 'Therapy', ...named('Old Shop', stale) });
});

test('rule health names only merchants the viewer can see, and keeps household totals', async () => {
  type Health = {
    totalTransactions: number;
    hitCount: number;
    staleRules: { id: number; lastMatchedAt: string | null; matchCount: number }[];
    duplicateRules: { ruleIds: number[] }[];
    topMerchantsWithoutRules: { merchantCanonical: string }[];
  };
  const names = (h: Health) => h.topMerchantsWithoutRules.map((m) => m.merchantCanonical).sort();
  const health = await get<Health>('alice', '/api/rules/health');
  assert.deepEqual(names(health), ['Alice Cafe']);
  assert.equal(health.totalTransactions, 3);
  assert.equal(health.hitCount, 1);
  assert.deepEqual(health.duplicateRules.map((d) => d.ruleIds), [ruleIds.slice(1)]);

  // Bob's recent match keeps the active rule off the list; his old one is not
  // quoted on the stale rule.
  const stale = (h: Health) => h.staleRules.map(({ id, lastMatchedAt, matchCount }) => ({ id, lastMatchedAt, matchCount }));
  assert.deepEqual(stale(health), [
    { id: ruleIds[1], lastMatchedAt: daysAgo(200), matchCount: 1 },
    { id: ruleIds[2], lastMatchedAt: null, matchCount: 0 },
  ]);

  const root = await get<Health>('root', '/api/rules/health');
  assert.deepEqual(names(root), ['Alice Cafe', 'Bob Therapist']);
  assert.deepEqual(stale(root)[0], { id: ruleIds[1], lastMatchedAt: daysAgo(100), matchCount: 2 });
});

test('enrichment stats do the same', async () => {
  type Stats = {
    total: number;
    topCanonicalMerchants: { name: string }[];
    topRules: { ruleId: number; count: number }[];
    deadRules: { ruleId: number }[];
  };
  const names = (s: Stats) => s.topCanonicalMerchants.map((m) => m.name).sort();
  const stats = await get<Stats>('alice', '/api/transactions/enrichment/stats');
  assert.deepEqual(names(stats), ['Alice Cafe', 'Old Shop']);
  assert.deepEqual(stats.topRules.map((r) => [r.ruleId, r.count]), [[ruleIds[1], 1]]);
  assert.equal(stats.total, 5);
  assert.deepEqual(stats.deadRules.map((r) => r.ruleId), [ruleIds[2]], "a rule only Bob's rows use is not dead");

  const root = await get<Stats>('root', '/api/transactions/enrichment/stats');
  assert.deepEqual(names(root), ['Alice Cafe', 'Bob Shop', 'Bob Therapist', 'Old Shop']);
});

test("category hints leave out categories only the other member's private rows use", async () => {
  const labels = async (who: 'alice' | 'root') =>
    (await get<{ categories: { label: string }[] }>(who, '/api/transactions/category-hints')).categories.map((c) => c.label).sort();
  assert.deepEqual(await labels('alice'), ['Coffee', 'Shopping']);
  assert.deepEqual(await labels('root'), ['Coffee', 'Shopping', 'Therapy']);
});
