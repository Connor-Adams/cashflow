/**
 * PATCH /api/net-worth/accounts/:id/opening-balance is a partial update.
 *
 * The balance and its date anchor each other: balanceAtDate counts only
 * transactions after the date when there is one, and all history when there is
 * not. So a field the caller leaves out must keep its stored value. Treating a
 * missing date as null silently adds an account's whole earlier history on top
 * of its opening balance.
 */
import { before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { sequelize, Account } from '../models';
import { seedHousehold } from '../../test/helpers/seedHousehold';

let agent: ReturnType<typeof request.agent>;
let householdId: number;
let userId: number;
let accountId: number;

before(async () => {
  await sequelize.sync({ force: true });
  const seeded = await seedHousehold('networth-opening', 'Sam');
  householdId = seeded.householdId;
  userId = seeded.userId;
  const { default: app } = await import('../app.js');
  agent = request.agent(app);
  agent.jar.setCookie(`cashflow_session=${seeded.token}; Path=/`);
});

beforeEach(async () => {
  const account = await Account.create({
    name: 'Chequing',
    owner: 'me',
    accountType: 'checking',
    defaultCurrency: 'CAD',
    householdId,
    ownerUserId: userId,
    openingBalance: '1000',
    openingBalanceDate: '2025-12-31',
  } as never);
  accountId = account.id;
});

async function patchOpening(body: Record<string, unknown>) {
  const res = await agent
    .patch(`/api/net-worth/accounts/${accountId}/opening-balance`)
    .send(body);
  const row = await Account.findByPk(accountId);
  return {
    status: res.status,
    error: res.body.error as string | undefined,
    balance: Number(row!.openingBalance),
    date: row!.openingBalanceDate,
  };
}

test('an amount without a date keeps the stored date', async () => {
  const r = await patchOpening({ openingBalance: 2500 });
  assert.deepEqual(r, { status: 200, error: undefined, balance: 2500, date: '2025-12-31' });
});

test('a date without an amount keeps the stored amount', async () => {
  const r = await patchOpening({ openingBalanceDate: '2026-01-31' });
  assert.deepEqual(r, { status: 200, error: undefined, balance: 1000, date: '2026-01-31' });
});

test('an explicit null date clears the date', async () => {
  const r = await patchOpening({ openingBalance: 0, openingBalanceDate: null });
  assert.deepEqual(r, { status: 200, error: undefined, balance: 0, date: null });
});

for (const [name, body] of [
  ['an empty body', {}],
  ['a null amount', { openingBalance: null }],
  ['a blank amount', { openingBalance: '' }],
  ['a blank date', { openingBalance: 5, openingBalanceDate: '' }],
  ['a malformed date', { openingBalanceDate: '31/12/2025' }],
] as const) {
  test(`${name} is rejected and changes nothing`, async () => {
    const r = await patchOpening(body);
    assert.equal(r.status, 400);
    assert.ok(r.error);
    assert.equal(r.balance, 1000);
    assert.equal(r.date, '2025-12-31');
  });
}
