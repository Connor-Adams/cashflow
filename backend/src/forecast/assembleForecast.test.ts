/**
 * DB-backed tests for which streams and planned rows the forecast projects. The
 * ended-stream rule itself is unit-tested in forecastDetectIncome.test.ts.
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { sequelize } from '../db';
import { Account, Household, Transaction, User } from '../models';
import { PlannedEvent } from '../models/PlannedEvent';
import { resolveHouseholdToday } from '../time/householdToday';
import { assembleForecast } from './assembleForecast';
import { resetTestDb } from '../../test/helpers/resetTestDb';

let HH = 0;
let ACCOUNT = 0;

beforeEach(async () => {
  await resetTestDb(sequelize);
  const household = await Household.create({ name: 'Forecast household' } as never);
  HH = household.id;
  const account = await Account.create({
    householdId: HH, name: 'Chequing', owner: 'shared', accountType: 'checking', defaultCurrency: 'CAD',
  } as never);
  ACCOUNT = account.id;
});

function addDays(iso: string, days: number): string {
  return new Date(Date.parse(iso) + days * 86_400_000).toISOString().slice(0, 10);
}

async function seedStream(merchant: string, amount: number, dates: string[]) {
  for (const date of dates) {
    const fingerprint = `${merchant}-${date}`;
    await Transaction.create({
      householdId: HH, accountId: ACCOUNT, date, amount: String(amount), currency: 'CAD',
      merchantRaw: merchant, merchantClean: merchant, txnType: amount > 0 ? 'income' : 'purchase',
      sourceRowFingerprint: fingerprint, sourceIdentityFingerprint: fingerprint, importBatch: 'test',
    } as never);
  }
}

async function projectedNames(dateFrom: string, dateTo: string): Promise<string[]> {
  const { occurrences } = await assembleForecast({ householdId: HH, dateFrom, dateTo, currency: 'CAD' });
  return [...new Set(occurrences.map((o) => o.sourceName))].sort();
}

test('ended pay and cancelled subscriptions are not projected; active ones still are', async () => {
  await seedStream('OLD EMPLOYER', 3000, ['2026-07-15', '2026-07-31', '2026-08-14']);
  await seedStream('NEW EMPLOYER', 3500, ['2026-11-20', '2026-12-04', '2026-12-18']);
  await seedStream('Cancelled Gym', -60, ['2026-07-05', '2026-08-05', '2026-09-05']);
  await seedStream('Netflix', -21, ['2026-10-12', '2026-11-12', '2026-12-12']);

  assert.deepEqual(await projectedNames('2026-12-28', '2027-03-28'), ['NEW EMPLOYER', 'Netflix']);
});

test('a forecast that starts in the future does not treat active pay as ended', async () => {
  const today = resolveHouseholdToday(null);
  await seedStream('EMPLOYER', 3000, [addDays(today, -31), addDays(today, -17), addDays(today, -3)]);

  assert.deepEqual(await projectedNames(addDays(today, 90), addDays(today, 120)), ['EMPLOYER']);
});

async function plan(over: Record<string, unknown>) {
  const user = await User.create({
    email: `${String(over.name)}@example.com`, displayName: 'U', globalRole: 'user',
    passwordHash: 'x', passwordSalt: 'x', passwordParams: 'x',
  } as never);
  return PlannedEvent.create({
    userId: user.id, householdId: HH, type: 'expense', amount: '1500', currency: 'CAD', ...over,
  } as never);
}

test('a payment already marked paid does not come back as a detected charge', async () => {
  // Rent is due on the 1st; January's was marked paid, so the next planned date
  // is outside a 30-day window. The planned event still covers this merchant.
  await seedStream('Rent', -1500, ['2026-10-01', '2026-11-01', '2026-12-01']);
  await plan({ name: 'Rent', expectedDate: '2027-02-01', recurrenceRule: 'FREQ=MONTHLY' });
  assert.deepEqual(await projectedNames('2026-12-28', '2027-01-27'), []);
  assert.deepEqual(await projectedNames('2026-12-28', '2027-02-27'), ['Rent']);
});

test('a planned series that is over does not hide a detected charge', async () => {
  await seedStream('Rent', -1500, ['2026-10-01', '2026-11-01', '2026-12-01']);
  await plan({ name: 'Rent', expectedDate: '2026-01-01', recurrenceRule: 'FREQ=MONTHLY;UNTIL=20260601' });
  assert.deepEqual(await projectedNames('2026-12-28', '2027-01-27'), ['Rent']);
});

test('subscriptions are told apart from planned events', async () => {
  await plan({ name: 'Rent', expectedDate: '2027-01-01', recurrenceRule: 'FREQ=MONTHLY' });
  await plan({
    name: 'Netflix', kind: 'subscription', cadence: 'monthly', normalizedName: 'netflix',
    expectedDate: '2027-01-12', nextExpectedDate: '2027-01-12',
  });
  const { occurrences } = await assembleForecast({
    householdId: HH, dateFrom: '2026-12-28', dateTo: '2027-01-27', currency: 'CAD',
  });
  assert.deepEqual(
    occurrences.map((o) => [o.sourceName, o.sourceType]),
    [['Rent', 'planned_event'], ['Netflix', 'subscription']],
  );
});
