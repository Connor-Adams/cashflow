/**
 * The chat assistant and the app must give the same figure for the same
 * question, so these tests ask both: get_summary, and the endpoint behind the
 * page that shows the number.
 */
import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { sequelize } from '../../db';
import { Account, Contact, Transaction } from '../../models';
import { callTool } from '../../../test/helpers/chatFixture';
import { seedHousehold } from '../../../test/helpers/seedHousehold';

process.env.NODE_ENV = 'test';

const DECEMBER = { date_from: '2026-12-01', date_to: '2026-12-31' };

let app: (typeof import('../../app'))['default'];
let me: Awaited<ReturnType<typeof seedHousehold>>;
let account: Record<'chequing' | 'card' | 'broker', number>;

async function txn(on: keyof typeof account, amount: number, fields: Record<string, unknown> = {}): Promise<void> {
  const key = `${Math.random()}`;
  await Transaction.create({
    accountId: account[on],
    householdId: me.householdId,
    createdByUserId: me.userId,
    visibility: 'shared',
    importBatch: 'seed',
    date: '2026-12-10',
    merchantRaw: 'SHOP',
    merchantClean: 'SHOP',
    amount: String(amount),
    myShareAmount: String(amount),
    currency: 'CAD',
    txnType: 'purchase',
    sourceRowFingerprint: key,
    sourceIdentityFingerprint: key,
    ...fields,
  } as never);
}

async function summary(args: Record<string, unknown>): Promise<Record<string, any>> {
  const res = await callTool({ ...me, threadId: 0, messageId: 0 }, 'get_summary', args);
  if (!res.ok) throw new Error(res.error);
  return res.data as Record<string, any>;
}

async function page(path: string): Promise<Record<string, any>> {
  const res = await request(app)
    .get(`/api/summary/${path}`)
    .query({ dateFrom: DECEMBER.date_from, dateTo: DECEMBER.date_to })
    .set('Cookie', `cashflow_session=${me.token}`);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body;
}

before(async () => {
  await sequelize.sync({ force: true });
  app = (await import('../../app')).default;
  me = await seedHousehold('me', 'Robin');
  await Contact.update({ isPartner: true } as never, { where: { id: me.contactId } });
  const other = await seedHousehold('other', 'Sam');
  const make = async (name: string, accountType: string): Promise<number> =>
    (await Account.create({ name, owner: 'me', accountType, householdId: me.householdId, ownerUserId: me.userId } as never)).id;
  account = {
    chequing: await make('Chequing', 'checking'),
    card: await make('Card', 'credit_card'),
    broker: await make('TFSA', 'investment'),
  };

  await txn('card', -100, { finalCategory: 'Groceries' });
  await txn('card', 10, { txnType: 'refund' });
  await txn('card', -50, { currency: 'USD' });
  await txn('card', -40, { finalBusiness: true, businessAmount: '-40' });
  await txn('card', -60, {
    ownershipType: 'shared', finalSplitType: 'shared', myShareAmount: '-30', partnerShareAmount: '-30',
  });
  // Money that moved without being spent.
  await txn('chequing', -2000, { txnType: 'payment', finalBusiness: true, businessAmount: '-2000' });
  await txn('card', 2000, { txnType: 'payment' });
  await txn('chequing', -5000, { txnType: 'transfer' });
  await txn('broker', -5000, { txnType: 'unknown' });
  await txn('chequing', 3000, { txnType: 'income' });
  // Not December, and not visible to me.
  await txn('card', -7, { date: '2026-11-30' });
  await txn('card', -999, { visibility: 'private', createdByUserId: other.userId });
});

test('spending is what the dashboard says, per currency, without payments and transfers', async () => {
  const { by_currency: rows } = await summary({ scope: 'dashboard', ...DECEMBER });
  const cad = rows.find((r: { currency: string }) => r.currency === 'CAD');
  assert.deepEqual(cad, {
    currency: 'CAD',
    total_spend: 200,
    total_credits: 10,
    net_spend: 190,
    total_income: 3000,
    total_payments: 2000,
    transaction_count: 9,
  });
  const { metricsByCurrency } = await page('dashboard');
  assert.equal(rows.length, 2);
  assert.deepEqual(
    rows.map((r: Record<string, unknown>) => [r.currency, r.total_spend, r.total_credits, r.net_spend, r.total_income, r.total_payments]),
    metricsByCurrency.map((m: Record<string, unknown>) => [m.currency, m.totalSpend, m.totalCredits, m.netSpend, m.totalIncome, m.totalPayments]),
  );
});

test('a currency narrows the summary, in any case', async () => {
  const { by_currency: rows } = await summary({ scope: 'dashboard', currency: 'usd', ...DECEMBER });
  assert.deepEqual(rows.map((r: Record<string, unknown>) => [r.currency, r.net_spend]), [['USD', 50]]);
});

test('the monthly breakdown matches the dashboard month by month', async () => {
  const { by_month: rows } = await summary({ scope: 'monthly' });
  assert.deepEqual(
    rows.map((r: Record<string, unknown>) => [r.month, r.currency, r.net_spend]),
    [['2026-11', 'CAD', 7], ['2026-12', 'CAD', 190], ['2026-12', 'USD', 50]],
  );
});

test('business spending matches the dashboard and leaves out a business card payment', async () => {
  const { by_currency: rows } = await summary({ scope: 'business', ...DECEMBER });
  assert.deepEqual(rows, [{ currency: 'CAD', total_spend: 40, total_credits: 0, net_spend: 40, total_income: 0 }]);
  const { netSpendByBusiness } = await page('dashboard');
  const business = netSpendByBusiness.filter((b: { business: boolean }) => b.business);
  assert.deepEqual(business.map((b: { netSpend: number }) => b.netSpend), [40]);
});

test('the partner balance is the one on the reports page', async () => {
  const { balances } = await summary({ scope: 'partner', ...DECEMBER });
  assert.deepEqual(balances, [
    { partner: 'Robin', currency: 'CAD', partner_share_of_spend: 30, settled: 0, balance: 30, direction: 'partner_owes_me' },
  ]);
  const { byCurrency } = await page('partner');
  const row = byCurrency.find((r: { ownershipContactId: number | null }) => r.ownershipContactId === me.contactId);
  assert.equal(row.net, 30);
});

test('a period it cannot read is refused, not ignored', async () => {
  const chat = { ...me, threadId: 0, messageId: 0 };
  for (const args of [{ date_from: 'last month' }, { from: '2026-12-01' }]) {
    const res = await callTool(chat, 'get_summary', { scope: 'dashboard', ...args });
    assert.equal(res.ok, false, JSON.stringify(args));
  }
});
