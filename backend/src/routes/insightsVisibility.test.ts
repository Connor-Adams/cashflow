/**
 * Insights and dismissed money leaks are household rows written from one
 * member's transactions. What they say must not reach the other member.
 */
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import type { Express } from 'express';
import { sequelize, Insight, PlannedEvent } from '../models';
import {
  seedMemberAccount,
  seedMemberTxn,
  seedTwoMemberHousehold,
  type TwoMemberHousehold,
} from '../../test/helpers/twoMemberHousehold';

let app: Express;
let hh: TwoMemberHousehold;

type Dismissal = { id: number; identityKey: string; snapshot: { title?: string } | null };
type Leak = { leakType: string; identityKey: string; title: string; currency: string };

const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);

async function leaks(who: 'alice' | 'bob'): Promise<Leak[]> {
  return (await hh[who].agent.get('/api/money-leaks').expect(200)).body.items;
}

async function dismissed(who: 'alice' | 'bob' | 'root'): Promise<Dismissal[]> {
  return (await hh[who].agent.get('/api/money-leaks/dismissed').expect(200)).body.items;
}

const keys = (rows: { identityKey: string }[]) => rows.map((r) => r.identityKey).sort();

before(async () => {
  await sequelize.sync({ force: true });
  app = (await import('../app')).default as Express;
  hh = await seedTwoMemberHousehold(app);
  const { householdId, alice, bob } = hh;

  const charge = async (owner: number, accountId: number, merchant: string, amount: number) => {
    for (const age of [70, 40, 10]) {
      await seedMemberTxn({
        householdId, accountId, createdByUserId: owner, visibility: 'private',
        date: daysAgo(age), amount, merchant, category: 'Bank Fees',
      });
    }
  };
  const bobs = await seedMemberAccount(householdId, bob.userId, { name: 'Bob card', visibility: 'private' });
  const alices = await seedMemberAccount(householdId, alice.userId, { name: 'Alice card', visibility: 'private' });
  await charge(bob.userId, bobs.id, 'Secret Club Fee', -31);
  await charge(bob.userId, bobs.id, 'Monthly Account Fee', -17);
  await charge(alice.userId, alices.id, 'Monthly Account Fee', -5);

  for (const leak of await leaks('bob')) {
    await hh.bob.agent
      .post('/api/money-leaks/dismiss')
      .send({ leakType: leak.leakType, identityKey: leak.identityKey, snapshot: { title: leak.title, note: 'bob 17.00' } })
      .expect(201);
  }
});

test("updating an insight built on the other member's private transaction is a 404", async () => {
  const { householdId, bob } = hh;
  const card = await seedMemberAccount(householdId, bob.userId, { name: 'Bob other', visibility: 'private' });
  const txn = await seedMemberTxn({
    householdId, accountId: card.id, createdByUserId: bob.userId, visibility: 'private',
    date: daysAgo(3), amount: -900, merchant: 'Secret Jeweller',
  });
  const insight = await Insight.create({
    householdId, userId: null, type: 'missing_receipt', severity: 'info', title: 'Missing receipt: Secret Jeweller',
    description: null, entityType: 'transaction', entityId: txn, status: 'open', fingerprint: `receipt|${txn}`,
    metadata: null, detectedAt: new Date(),
  } as never);

  const res = await hh.alice.agent.patch(`/api/insights/${insight.id}`).send({ status: 'dismissed' });
  assert.equal(res.status, 404);
  assert.equal((await insight.reload()).status, 'open');
  await hh.bob.agent.patch(`/api/insights/${insight.id}`).send({ status: 'dismissed' }).expect(200);
});

test("dismissed leaks name only merchants from the viewer's own list", async () => {
  assert.deepEqual(keys(await dismissed('bob')), ['monthly account fee|CAD', 'secret club fee|CAD']);
  assert.deepEqual(keys(await dismissed('root')), ['monthly account fee|CAD', 'secret club fee|CAD']);

  const [mine, ...rest] = await dismissed('alice');
  assert.deepEqual(rest, []);
  assert.equal(mine.identityKey, 'monthly account fee|CAD');
  assert.ok(!JSON.stringify(mine).includes('bob'), "not the other member's snapshot");
  assert.match(String(mine.snapshot?.title), /Monthly Account Fee/);
});

test('the insights page leaves out leaks the other member dismissed', async () => {
  const leaksOnPage = async (who: 'alice' | 'bob') =>
    ((await hh[who].agent.get('/api/insights').expect(200)).body.data as { entityType: string }[])
      .filter((row) => row.entityType === 'money_leak').length;
  assert.equal(await leaksOnPage('alice'), 0);
  assert.equal(await leaksOnPage('bob'), 2);
});

test('a dismissed subscription leak stays visible to both members', async () => {
  const sub = await PlannedEvent.create({
    householdId: hh.householdId, userId: hh.bob.userId, kind: 'subscription', type: 'bill', name: 'Joint Stream',
    normalizedName: 'joint stream', amount: '4.0000', currency: 'CAD', cadence: 'monthly', status: 'planned',
    expectedDate: daysAgo(-10), nextExpectedDate: daysAgo(-10),
  } as never);
  await hh.bob.agent
    .post('/api/money-leaks/dismiss')
    .send({ leakType: 'small_subscription', identityKey: String(sub.id), snapshot: { title: 'Joint Stream is small' } })
    .expect(201);
  const seen = (await dismissed('alice')).find((d) => d.identityKey === String(sub.id));
  assert.equal(seen?.snapshot?.title, 'Joint Stream is small');
});

test('restoring a leak the other member dismissed brings it back', async () => {
  const [mine] = (await dismissed('alice')).filter((d) => d.identityKey.startsWith('monthly'));
  assert.deepEqual(keys(await leaks('alice')).filter((k) => k.startsWith('monthly')), []);
  await hh.alice.agent.delete(`/api/money-leaks/dismiss/${mine.id}`).expect(204);
  assert.deepEqual(keys(await leaks('alice')).filter((k) => k.startsWith('monthly')), ['monthly account fee|CAD']);
});
