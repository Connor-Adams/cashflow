/**
 * End-to-end check of the insight privacy rule: run the real detectors over a
 * two-member household, then read the rows back as each member.
 *
 * `visibility.test.ts` covers the filter on hand-built rows. It could not catch
 * detectors that never record which transactions they used, which is how a
 * private merchant's name and amount reached the other member.
 */
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { sequelize, Contact, Insight, PartnerSettlement } from '../models';
import { runDetectorsForHousehold } from './runDetectors';
import { filterInsightsVisibleToUser } from './visibility';
import { resetTestDb } from '../../test/helpers/resetTestDb';
import {
  seedMemberAccount,
  seedMemberTxn,
  seedTwoMemberHousehold,
  type TwoMemberHousehold,
} from '../../test/helpers/twoMemberHousehold';

const NOW = new Date('2026-05-15T12:00:00Z');
const AGGREGATE_TYPES = [
  'category_trend',
  'merchant_spend_spike',
  'recurring_increase',
  'unusual_category_spend',
];
/** Rising for three months, then a jump: trips all four aggregate detectors. */
const SERIES: Array<[date: string, amount: number]> = [
  ['2026-02-10', -80],
  ['2026-03-10', -100],
  ['2026-04-10', -120],
  ['2026-05-03', -400],
];

let hh: TwoMemberHousehold;
let accountId = 0;

beforeEach(async () => {
  await resetTestDb(sequelize);
  hh = await seedTwoMemberHousehold();
  accountId = await seedMemberAccount({
    householdId: hh.householdId,
    ownerUserId: hh.bob.userId,
    visibility: 'private',
    name: 'Bob card',
  });
});

const bobTxn = (
  date: string,
  amount: number,
  visibility: 'shared' | 'private',
  overrides: Record<string, unknown> = {},
) =>
  seedMemberTxn({
    householdId: hh.householdId,
    accountId,
    createdByUserId: hh.bob.userId,
    visibility,
    date,
    amount,
    merchant: 'SecretClinic',
    category: 'Health',
    overrides,
  });

/** Types of the open insights `userId` may read after a detector run. */
async function typesSeenBy(userId: number, among: readonly string[]): Promise<string[]> {
  const rows = await Insight.findAll({
    where: { householdId: hh.householdId, status: 'open' },
  });
  const visible = await filterInsightsVisibleToUser(userId, rows);
  return visible.map((r) => r.type as string).filter((t) => among.includes(t)).sort();
}

test("insights computed from one member's private spend are hidden from the other", async () => {
  for (const [date, amount] of SERIES) await bobTxn(date, amount, 'private');
  await runDetectorsForHousehold(hh.householdId, { now: NOW });

  assert.deepEqual(await typesSeenBy(hh.bob.userId, AGGREGATE_TYPES), AGGREGATE_TYPES);
  assert.deepEqual(await typesSeenBy(hh.alice.userId, AGGREGATE_TYPES), []);
});

test('the same insights computed from shared spend are visible to both members', async () => {
  for (const [date, amount] of SERIES) await bobTxn(date, amount, 'shared');
  await runDetectorsForHousehold(hh.householdId, { now: NOW });

  assert.deepEqual(await typesSeenBy(hh.alice.userId, AGGREGATE_TYPES), AGGREGATE_TYPES);
});

test('one private row in the comparison months is enough to hide the insight', async () => {
  // The description quotes the prior average, which the private row is part of.
  for (const [date, amount] of SERIES) {
    await bobTxn(date, amount, date.startsWith('2026-03') ? 'private' : 'shared');
  }
  await runDetectorsForHousehold(hh.householdId, { now: NOW });

  assert.deepEqual(await typesSeenBy(hh.alice.userId, AGGREGATE_TYPES), []);
});

test('a private row past the 20-id display cap still counts', async () => {
  await bobTxn('2026-04-10', -50, 'shared');
  for (let i = 0; i < 24; i += 1) await bobTxn('2026-05-03', -10 - i / 100, 'shared');
  await bobTxn('2026-05-04', -30, 'private');
  await runDetectorsForHousehold(hh.householdId, { now: NOW });

  const types = ['merchant_spend_spike', 'unusual_category_spend'];
  assert.deepEqual(await typesSeenBy(hh.bob.userId, types), types);
  assert.deepEqual(await typesSeenBy(hh.alice.userId, types), []);
});

// ---- settlement_imbalance ---------------------------------------------------

const SETTLEMENT = ['settlement_imbalance'];

async function seedSam(): Promise<number> {
  const contact = await Contact.create({
    householdId: hh.householdId,
    name: 'Sam',
    isPartner: true,
    notes: null,
  } as never);
  return contact.id;
}

/** A 2x purchase Bob paid, half of it Sam's: Sam owes Bob `share`. */
const splitWithSam = (contactId: number | null, share: number, visibility: 'shared' | 'private') =>
  bobTxn('2026-05-01', -2 * share, visibility, {
    ownershipType: 'shared',
    ownershipContactId: contactId,
    myShareAmount: (-share).toFixed(4),
    partnerShareAmount: (-share).toFixed(4),
  });

const settle = (contactId: number, direction: 'i_paid_partner' | 'partner_paid_me', amount: number) =>
  PartnerSettlement.create({
    householdId: hh.householdId,
    recordedByUserId: null,
    contactId,
    direction,
    currency: 'CAD',
    amount: amount.toFixed(4),
    settledDate: '2026-05-02',
    notes: null,
  } as never);

const settlementInsight = () =>
  Insight.findOne({ where: { householdId: hh.householdId, type: 'settlement_imbalance' } });

test('a debt that has been paid off raises no settlement insight', async () => {
  const sam = await seedSam();
  await splitWithSam(sam, 1200, 'shared');
  await settle(sam, 'partner_paid_me', 1200);
  await runDetectorsForHousehold(hh.householdId, { now: NOW });

  assert.equal(await settlementInsight(), null);
});

test('the settlement insight states the balance the partner page shows', async () => {
  const sam = await seedSam();
  // One split stamped with Sam, one not: both belong to the sole partner.
  await splitWithSam(sam, 1200, 'shared');
  await splitWithSam(null, 300, 'shared');
  await settle(sam, 'partner_paid_me', 1000);
  await runDetectorsForHousehold(hh.householdId, { now: NOW });

  const row = await settlementInsight();
  assert.ok(row, 'expected a settlement insight');
  assert.match(String(row.description), /^Sam owes you 500\.00 CAD net\./);
  assert.equal(row.fingerprint, `settlement:${sam}:CAD`);
  assert.deepEqual(await typesSeenBy(hh.alice.userId, SETTLEMENT), SETTLEMENT);
});

test('a balance that includes a private split is hidden from the other member', async () => {
  const sam = await seedSam();
  await splitWithSam(sam, 1200, 'shared');
  await splitWithSam(sam, 300, 'private');
  await runDetectorsForHousehold(hh.householdId, { now: NOW });

  assert.deepEqual(await typesSeenBy(hh.bob.userId, SETTLEMENT), SETTLEMENT);
  assert.deepEqual(await typesSeenBy(hh.alice.userId, SETTLEMENT), []);
});
