import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { sequelize } from '../db';
import { resetTestDb } from '../../test/helpers/resetTestDb';
import { Account, Entity, Household, ShareholderLoan, Transaction } from '../models';
import { buildCorpFacts } from './builders/buildCorpFacts';
import { ratesFor } from './engine/brackets';
import { buildT2 } from './engine/t2';

beforeEach(async () => { await resetTestDb(sequelize); });

async function seedCorp() {
  const household = await Household.create({ name: 'C' });
  const entity = await Entity.create({
    householdId: household.id, kind: 'corp', legalName: 'Corp',
    jurisdiction: 'CA-ON', fiscalYearEnd: '12-31',
  } as never);
  const account = await Account.create({
    name: 'Corp Chq', householdId: household.id, accountType: 'checking',
    entityId: entity.id, taxStatus: 'non_registered', defaultCurrency: 'CAD',
  } as never);
  return { household, entity, account };
}

test('classified corp dividend legs feed dividendsPaid with correct kind', async () => {
  const s = await seedCorp();
  await Transaction.create({
    accountId: s.account.id, householdId: s.household.id, entityId: s.entity.id,
    date: '2025-04-01', amount: '-20000.0000', currency: 'CAD',
    merchantRaw: 'OWNER', merchantClean: 'OWNER', taxTreatmentOverride: 'eligible_dividend',
    importBatch: 'seed', sourceRowFingerprint: 'fp-c1', sourceIdentityFingerprint: 'sif-c1',
  } as never);
  const facts = await buildCorpFacts(s.entity.id, { startDate: '2025-01-01', endDate: '2025-12-31' });
  assert.equal(facts.dividendsPaid.length, 1);
  assert.equal(facts.dividendsPaid[0].kind, 'eligible');
  assert.equal(facts.dividendsPaid[0].amount.toFixed(2), '20000.00');
});

test('classified corp salary leg feeds salaryPaid', async () => {
  const s = await seedCorp();
  await Transaction.create({
    accountId: s.account.id, householdId: s.household.id, entityId: s.entity.id,
    date: '2025-04-01', amount: '-5000.0000', currency: 'CAD',
    merchantRaw: 'OWNER', merchantClean: 'OWNER', taxTreatmentOverride: 'salary',
    importBatch: 'seed', sourceRowFingerprint: 'fp-c2', sourceIdentityFingerprint: 'sif-c2',
  } as never);
  const facts = await buildCorpFacts(s.entity.id, { startDate: '2025-01-01', endDate: '2025-12-31' });
  assert.equal(facts.salaryPaid.toFixed(2), '5000.00');
});

test('classified non-eligible dividend leg feeds dividendsPaid kind non_eligible', async () => {
  const s = await seedCorp();
  await Transaction.create({
    accountId: s.account.id, householdId: s.household.id, entityId: s.entity.id,
    date: '2025-04-01', amount: '-8000.0000', currency: 'CAD',
    merchantRaw: 'OWNER', merchantClean: 'OWNER', taxTreatmentOverride: 'non_eligible_dividend',
    importBatch: 'seed', sourceRowFingerprint: 'fp-c3', sourceIdentityFingerprint: 'sif-c3',
  } as never);
  const facts = await buildCorpFacts(s.entity.id, { startDate: '2025-01-01', endDate: '2025-12-31' });
  assert.equal(facts.dividendsPaid.length, 1);
  assert.equal(facts.dividendsPaid[0].kind, 'non_eligible');
  assert.equal(facts.dividendsPaid[0].amount.toFixed(2), '8000.00');
});

test('salary reaches the T2 once: not as an expense row, and shareholder-loan credits count', async () => {
  const s = await seedCorp();
  const row = (n: number, amount: string, over: Record<string, unknown>) => Transaction.create({
    accountId: s.account.id, householdId: s.household.id, entityId: s.entity.id,
    date: '2025-04-01', amount, currency: 'CAD', finalBusiness: true,
    importBatch: 'seed', sourceRowFingerprint: `fp-s${n}`, sourceIdentityFingerprint: `sif-s${n}`,
    ...over,
  } as never);
  await row(1, '100000.0000', { merchantRaw: 'CLIENT', merchantClean: 'CLIENT', txnType: 'income' });
  await row(2, '-40000.0000', { merchantRaw: 'OWNER', merchantClean: 'OWNER', taxTreatmentOverride: 'salary' });
  await ShareholderLoan.create({
    entityId: s.entity.id, kind: 'salary_credit', amount: '20000', date: '2025-05-01', description: null,
  });

  const facts = await buildCorpFacts(s.entity.id, { startDate: '2025-01-01', endDate: '2025-12-31' });
  assert.deepEqual(facts.activeBusinessIncome.map((i) => i.cadAmount.toFixed(2)), ['100000.00']);
  assert.equal(facts.salaryPaid.toFixed(2), '60000.00');
  const ret = buildT2(facts, ratesFor(2025));
  assert.equal(ret.totals.taxableIncome.toFixed(2), '40000.00');
  assert.equal(ret.totals.netTaxPayable.toFixed(2), '4880.00'); // 40,000 × 12.2%
});
