/**
 * HTTP tests for the large-purchase listings: what the row cap may and may not
 * hide, and which rows count as purchases at all. Runs on the per-PID SQLite
 * DB from test/setup.ts.
 */
import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import type { Express } from 'express';
import { sequelize, TransactionLargePurchaseReview } from '../models';
import {
  seedMemberAccount,
  seedMemberTxn,
  seedTwoMemberHousehold,
  type TwoMemberHousehold,
} from '../../test/helpers/twoMemberHousehold';

let app: Express;
let hh: TwoMemberHousehold;
let card = 0;

const purchase = (merchant: string, amount: number, overrides: Record<string, unknown> = {}, accountId = card) =>
  seedMemberTxn({
    householdId: hh.householdId,
    accountId,
    createdByUserId: hh.alice.userId,
    visibility: 'private',
    date: '2026-05-10',
    amount,
    merchant,
    overrides,
  });

async function list(path: string): Promise<{ data: Array<{ merchant: string }>; count: number; total: number }> {
  const res = await request(app)
    .get(`/api/large-purchases/${path}`)
    .set('Cookie', `cashflow_session=${hh.alice.token}`);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body;
}

const merchants = (body: { data: Array<{ merchant: string }> }) => body.data.map((r) => r.merchant);

before(async () => {
  process.env.NODE_ENV = 'test';
  await sequelize.sync({ force: true });
  hh = await seedTwoMemberHousehold();
  card = await seedMemberAccount({
    householdId: hh.householdId,
    ownerUserId: hh.alice.userId,
    visibility: 'private',
    name: 'Alice card',
  });
  const brokerage = await seedMemberAccount({
    householdId: hh.householdId,
    ownerUserId: hh.alice.userId,
    visibility: 'private',
    name: 'Alice TFSA',
    accountType: 'investment',
  });

  // More already-handled purchases than the default page of 100, all larger
  // than everything still waiting for review.
  for (let i = 0; i < 100; i += 1) {
    const transactionId = await purchase(`Rent ${i}`, -2000);
    await TransactionLargePurchaseReview.create({ transactionId, status: 'reviewed' } as never);
  }
  const dismissedId = await purchase('Old couch', -950);
  await TransactionLargePurchaseReview.create({ transactionId: dismissedId, status: 'dismissed' } as never);

  await purchase('New TV', -900);
  const reopenedId = await purchase('New laptop', -1500);
  await TransactionLargePurchaseReview.create({ transactionId: reopenedId, status: 'pending' } as never);

  // Money movement above the threshold: not purchases.
  await purchase('Visa payment', -5000, { txnType: 'payment' });
  await purchase('To savings', -8000, { txnType: 'transfer' });
  await purchase('Buy XEQT', -7000, {}, brokerage);

  // Another member's private purchase must stay out whatever the filters are.
  await seedMemberTxn({
    householdId: hh.householdId,
    accountId: card,
    createdByUserId: hh.bob.userId,
    visibility: 'private',
    date: '2026-05-10',
    amount: -3000,
    merchant: 'Secret Jeweller',
  });

  app = (await import('../app')).default;
});

test('the inbox still shows new purchases when 100 bigger ones are already reviewed', async () => {
  const inbox = await list('inbox');
  assert.deepEqual(merchants(inbox), ['New laptop', 'New TV']);
  assert.equal(inbox.total, 2);
});

test('the inbox cap reports how many purchases are waiting beyond it', async () => {
  const inbox = await list('inbox?limit=1');
  assert.deepEqual(merchants(inbox), ['New laptop']);
  assert.equal(inbox.count, 1);
  assert.equal(inbox.total, 2);
});

test('/all?status= filters before the cap, so small reviewed groups are not cut off', async () => {
  assert.deepEqual(merchants(await list('all?status=dismissed')), ['Old couch']);
  const reviewed = await list('all?status=reviewed&limit=10');
  assert.equal(reviewed.count, 10);
  assert.equal(reviewed.total, 100);
});

test('/all lists purchases only, never transfers, card payments or investment buys', async () => {
  const all = await list('all?limit=500');
  assert.equal(all.total, 103);
  for (const name of ['Visa payment', 'To savings', 'Buy XEQT', 'Secret Jeweller']) {
    assert.ok(!merchants(all).includes(name), `${name} must not be listed`);
  }
});

test('/all rejects an unknown status', async () => {
  const res = await request(app)
    .get('/api/large-purchases/all?status=approved')
    .set('Cookie', `cashflow_session=${hh.alice.token}`);
  assert.equal(res.status, 400);
});
