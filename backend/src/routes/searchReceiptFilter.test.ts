/**
 * `has:receipt` and `no:receipt` on GET /api/search.
 *
 * `no:receipt` used to return every transaction: its "receipt id IS NULL" sat
 * in the JOIN's ON clause, where it filters nothing. `has:receipt` returned a
 * transaction once per receipt.
 */
import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Express } from 'express';
import { sequelize, Receipt, Transaction } from '../models';
import { memberTransaction, seedMemberAccount, seedTwoMemberHousehold, type MemberSession } from '../../test/helpers/twoMemberHousehold';

let alice: MemberSession;

before(async () => {
  await sequelize.sync({ force: true });
  const app = (await import('../app')).default as Express;
  const hh = await seedTwoMemberHousehold(app);
  alice = hh.alice;
  const account = await seedMemberAccount(hh.householdId, alice.userId, { name: 'Card', visibility: 'shared' });
  const seed = (merchantClean: string, date: string) =>
    Transaction.create(
      memberTransaction({
        householdId: hh.householdId,
        accountId: account.id,
        createdByUserId: alice.userId,
        visibility: 'shared',
        merchantClean,
        date,
      }) as never,
    );
  const two = await seed('Two receipts', '2026-11-12');
  const one = await seed('One receipt', '2026-11-11');
  await seed('No receipt', '2026-11-10');
  await Receipt.bulkCreate(
    [two.id, two.id, one.id].map((transactionId, i) => ({
      transactionId,
      storedFilename: `search-receipt-${i}.pdf`,
      originalName: 'receipt.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 1,
    })) as never,
  );
});

async function search(q: string, limit = 50): Promise<{ names: string[]; total: number }> {
  const res = await alice.agent.get('/api/search').query({ q, limit });
  assert.equal(res.status, 200);
  return { names: res.body.results.map((r: { merchantClean: string }) => r.merchantClean), total: res.body.total };
}

test('no:receipt returns only transactions without a receipt', async () => {
  assert.deepEqual(await search('no:receipt'), { names: ['No receipt'], total: 1 });
});

test('has:receipt lists each transaction once, and a page holds that many', async () => {
  assert.deepEqual(await search('has:receipt'), { names: ['Two receipts', 'One receipt'], total: 2 });
  assert.deepEqual(await search('has:receipt', 2), { names: ['Two receipts', 'One receipt'], total: 2 });
});

test('the receipt filter combines with free text', async () => {
  assert.deepEqual(await search('no:receipt receipt'), { names: ['No receipt'], total: 1 });
  assert.deepEqual(await search('has:receipt one'), { names: ['One receipt'], total: 1 });
});
