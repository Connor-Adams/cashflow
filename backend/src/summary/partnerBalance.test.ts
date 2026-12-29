/**
 * The Reports partner card, the AI answer and the settlement insight read
 * `loadPartnerBalance`; Partner Fairness reads `GET /api/partner/fairness`. For
 * the same data every contact listed on both must owe the same amount, direct
 * transfers included, and nobody else's money may read as a partner's debt.
 *
 * Uses the per-process SQLite test DB (backend/test/setup.ts).
 */
import { before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import express from 'express';
import type { Request } from 'express';
import request from 'supertest';
import {
  sequelize, Account, Contact, Household, PartnerSettlement, Transaction, User,
} from '../models';
import partnerRouter from '../routes/partner';
import { loadPartnerBalance, type PartnerBalanceFilters } from './partnerBalance';

let userId: number;
let householdId: number;
let accountId: number;
const contactIds: Record<string, number> = {};

function auth() {
  return { user: { id: userId, globalRole: 'user' }, household: { id: householdId }, role: 'owner' };
}

async function addTxn(fields: Record<string, unknown> & { amount: number }): Promise<void> {
  const fingerprint = crypto.randomBytes(16).toString('hex');
  await Transaction.create({
    accountId,
    householdId,
    visibility: 'shared',
    createdByUserId: userId,
    importBatch: 'partner-balance-test',
    date: '2026-03-10',
    currency: 'CAD',
    merchantRaw: 'M',
    merchantClean: 'M',
    sourceRowFingerprint: fingerprint,
    sourceIdentityFingerprint: fingerprint,
    reviewFlag: false,
    ownershipType: 'me',
    myShareAmount: fields.amount,
    partnerShareAmount: 0,
    ...fields,
  } as never);
}

const split = (amount: number, fields: Record<string, unknown> = {}) =>
  addTxn({ amount, myShareAmount: amount / 2, partnerShareAmount: amount / 2, ...fields });

const transfer = (name: string, amount: number, fields: Record<string, unknown> = {}) =>
  addTxn({ amount, counterpartyContactId: contactIds[name], ...fields });

/** Contact name + currency → balance, the way Reports sees it. */
async function reports(filters: PartnerBalanceFilters = {}) {
  const req = { auth: auth(), query: {} } as unknown as Request;
  const { byCurrency, unmatchedSettlements } = await loadPartnerBalance(req, filters);
  const balances = byCurrency
    .filter((r) => r.ownershipContactId != null)
    .map((r) => [`${r.contactName} ${r.currency}`, r.net] as const);
  return { byCurrency, unmatchedSettlements, balances: Object.fromEntries(balances) };
}

/** The same, the way Partner Fairness sees it. */
async function fairness(query: Record<string, string> = {}): Promise<Record<string, number>> {
  const app = express();
  app.use((req, _res, next) => {
    (req as unknown as { auth: unknown }).auth = auth();
    next();
  });
  app.use('/api/partner', partnerRouter);
  const res = await request(app).get('/api/partner/fairness').query(query);
  assert.equal(res.status, 200);
  type Contacts = Array<{ contactName: string; byCurrency: Array<{ currency: string; balance: number }> }>;
  return Object.fromEntries(
    (res.body.contacts as Contacts).flatMap((c) =>
      c.byCurrency.map((b) => [`${c.contactName} ${b.currency}`, b.balance] as const),
    ),
  );
}

before(async () => {
  await sequelize.sync({ force: true });
  const user = await User.create({
    email: 'partner-balance@example.com', displayName: 'U', globalRole: 'user',
    passwordHash: 'x', passwordSalt: 'x', passwordParams: 'x',
  } as never);
  userId = user.id;
  const household = await Household.create({ name: 'Partner Balance HH' } as never);
  householdId = household.id;
  const account = await Account.create({
    householdId, name: 'Card', accountType: 'credit_card', visibility: 'shared', defaultCurrency: 'CAD',
  } as never);
  accountId = account.id;
  for (const [name, fields] of Object.entries({
    Robin: { isPartner: true },
    Sam: {},
    Lee: { loanDefault: true },
    'A Client Inc.': {},
  })) {
    const contact = await Contact.create({ householdId, name, ...fields } as never);
    contactIds[name] = contact.id;
  }
});

beforeEach(async () => {
  await PartnerSettlement.destroy({ where: {} });
  await Transaction.destroy({ where: {} });
});

test("a partner's direct transfers settle the split spend on Reports as they do on Fairness", async () => {
  await split(-400);
  await transfer('Robin', 120);
  await transfer('Robin', -10);
  await PartnerSettlement.create({
    householdId, contactId: contactIds.Robin, direction: 'partner_paid_me',
    amount: '15.0000', currency: 'CAD', settledDate: '2026-03-12',
  } as never);

  const r = await reports();
  assert.deepEqual(r.balances, { 'Robin CAD': 75 });
  assert.deepEqual(await fairness(), r.balances);
  assert.deepEqual(r.unmatchedSettlements, []);
  const row = r.byCurrency.find((b) => b.contactName === 'Robin');
  assert.equal(row?.rawNet, 200);
  assert.equal(row?.settledAmount, -125);
  assert.equal(row?.settlementCount, 3);
});

test('a partner with transfers and no split spend still has a balance, not an unmatched settlement', async () => {
  await transfer('Robin', 120);
  const r = await reports();
  assert.deepEqual(r.balances, { 'Robin CAD': -120 });
  assert.deepEqual(r.unmatchedSettlements, []);
  assert.deepEqual(await fairness(), r.balances);
});

test('somebody else has a loan counted beside their split, and untagged money is not a debt', async () => {
  await split(-60, { ownershipType: 'contact', ownershipContactId: contactIds.Sam });
  await transfer('Sam', -500, { counterpartyRole: 'loan' });
  await transfer('Sam', -7000);
  await transfer('A Client Inc.', 9000);

  const r = await reports();
  assert.deepEqual(r.balances, { 'Sam CAD': 530 });
  assert.deepEqual(r.unmatchedSettlements, []);
  assert.deepEqual(await fairness(), r.balances);
});

test('a loan with no split is left to the People page and never called an unmatched settlement', async () => {
  await transfer('Lee', -250);
  const r = await reports();
  assert.deepEqual(r.balances, {});
  assert.deepEqual(r.unmatchedSettlements, []);
  assert.deepEqual(await fairness(), { 'Lee CAD': 250 });
});

test('transfers follow the same date and currency filters as the spend', async () => {
  await split(-400);
  await split(-80, { currency: 'USD' });
  await transfer('Robin', 120, { date: '2026-02-01' });
  await transfer('Robin', 30, { currency: 'USD' });

  const march = { dateFrom: '2026-03-01', dateTo: '2026-03-31' };
  assert.deepEqual((await reports(march)).balances, { 'Robin CAD': 200, 'Robin USD': 10 });
  assert.deepEqual(await fairness(march), { 'Robin CAD': 200, 'Robin USD': 10 });
  assert.deepEqual((await reports({ currency: 'usd' })).balances, { 'Robin USD': 10 });
});
