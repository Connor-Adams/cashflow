/**
 * PUT /api/planned-events/:id on one occurrence of a recurring event (finding:
 * "Paid" on January's rent removed every later month from the forecast).
 */
import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import request from 'supertest';
import { sequelize } from '../db';
import { Household, User } from '../models';
import { PlannedEvent } from '../models/PlannedEvent';
import { gatherPlannedOccurrences } from '../forecast/gatherOccurrences';
import { resetTestDb } from '../../test/helpers/resetTestDb';
import plannedEventsRouter from './plannedEvents';
import calendarRouter from './calendar';
import reportingRouter from './reporting';

let household: Household;
let user: User;
let app: express.Express;

beforeEach(async () => {
  await resetTestDb(sequelize);
  user = await User.create({
    email: 'occ@example.com', displayName: 'Occ', globalRole: 'user',
    passwordHash: 'x', passwordSalt: 'x', passwordParams: 'x',
  } as never);
  household = await Household.create({ name: 'Occ household' } as never);
  app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.auth = { user, household, role: 'owner' } as unknown as NonNullable<typeof req.auth>;
    req.reportingAuth = { household } as unknown as NonNullable<typeof req.reportingAuth>;
    next();
  });
  app.use('/api/planned-events', plannedEventsRouter);
  app.use('/api/calendar', calendarRouter);
  app.use('/api/v1', reportingRouter);
});

after(async () => {
  await sequelize.close();
});

async function rent(over: Record<string, unknown> = {}): Promise<number> {
  const res = await request(app).post('/api/planned-events').send({
    type: 'expense', name: 'Rent', amount: 1500, currency: 'CAD',
    expectedDate: '2027-01-01', recurrenceRule: 'FREQ=MONTHLY', ...over,
  });
  assert.equal(res.status, 201);
  return res.body.id;
}

const mark = (id: number, status: string, occurrenceDate?: string, extra = {}) =>
  request(app).put(`/api/planned-events/${id}`).send({ status, occurrenceDate, ...extra });

async function upcoming(from = '2027-01-01', to = '2027-04-30'): Promise<string[]> {
  const occ = await gatherPlannedOccurrences({ householdId: household.id, currency: 'CAD', from, to });
  return occ.map((o) => o.date).sort();
}

async function calendar(from: string, to: string): Promise<string[]> {
  const res = await request(app).get('/api/calendar/events').query({ from, to });
  assert.equal(res.status, 200);
  return res.body.events.map((e: { eventDate: string; status: string }) => `${e.eventDate} ${e.status}`);
}

test('paying one month leaves the later months in the forecast and the calendar', async () => {
  const id = await rent();
  const res = await mark(id, 'posted', '2027-01-01');
  assert.equal(res.status, 200);
  assert.equal(res.body.id, id);
  assert.equal(res.body.status, 'planned');
  assert.equal(res.body.expectedDate, '2027-02-01');
  assert.deepEqual(await upcoming(), ['2027-02-01', '2027-03-01', '2027-04-01']);
  assert.deepEqual(await calendar('2027-01-01', '2027-03-31'), [
    '2027-01-01 posted', '2027-02-01 planned', '2027-03-01 planned',
  ]);
});

test('a second click on the same date changes nothing', async () => {
  const id = await rent();
  assert.equal((await mark(id, 'posted', '2027-01-01')).status, 200);
  const again = await mark(id, 'posted', '2027-01-01');
  assert.equal(again.status, 409);
  assert.match(again.body.error, /2027-01-01/);
  assert.deepEqual(await upcoming(), ['2027-02-01', '2027-03-01', '2027-04-01']);
  assert.equal(await PlannedEvent.count(), 2);
});

test('skipping a later month first keeps the earlier one', async () => {
  const id = await rent();
  assert.equal((await mark(id, 'skipped', '2027-02-01')).status, 200);
  assert.deepEqual(await upcoming(), ['2027-01-01', '2027-03-01', '2027-04-01']);
  assert.deepEqual(await calendar('2027-01-01', '2027-03-31'), [
    '2027-01-01 planned', '2027-02-01 skipped', '2027-03-01 planned',
  ]);
});

test('past dates nobody marked stay on the calendar as they were', async () => {
  const id = await rent({ expectedDate: '2026-10-01' });
  assert.equal((await mark(id, 'posted', '2027-01-01')).status, 200);
  assert.deepEqual(await calendar('2026-10-01', '2027-02-28'), [
    '2026-10-01 planned', '2026-11-01 planned', '2026-12-01 planned',
    '2027-01-01 posted', '2027-02-01 planned',
  ]);
  assert.deepEqual(await upcoming(), ['2027-02-01', '2027-03-01', '2027-04-01']);
});

test('the reporting API lists the event once after past dates are left behind', async () => {
  const id = await rent({ expectedDate: '2020-10-01' });
  assert.equal((await mark(id, 'posted', '2021-01-01')).status, 200);
  const res = await request(app).get('/api/v1/recurring');
  assert.equal(res.status, 200);
  assert.deepEqual(
    res.body.recurringItems.map((i: { id: string; name: string }) => [i.id, i.name]),
    [[`pe-${id}`, 'Rent']],
  );
});

test('finishing the last date closes the event itself', async () => {
  const id = await rent({ recurrenceRule: 'FREQ=MONTHLY;COUNT=1' });
  const res = await mark(id, 'posted', '2027-01-01');
  assert.equal(res.status, 200);
  assert.equal(res.body.status, 'posted');
  assert.equal(res.body.recurrenceRule, null);
  assert.deepEqual(await upcoming(), []);
  assert.equal(await PlannedEvent.count(), 1);
  // A stale screen naming another date must not touch it.
  assert.equal((await mark(id, 'skipped', '2027-02-01')).status, 409);
});

test('the last date can be marked while an earlier one is still open', async () => {
  const id = await rent({ recurrenceRule: 'FREQ=MONTHLY;COUNT=2' });
  const res = await mark(id, 'posted', '2027-02-01');
  assert.equal(res.body.expectedDate, '2027-01-01');
  assert.equal(res.body.status, 'planned');
  assert.deepEqual(await upcoming(), ['2027-01-01']);
});

test('other fields sent with the outcome belong to that date only', async () => {
  const id = await rent();
  await mark(id, 'posted', '2027-01-01', { amount: 1450, notes: 'short month', expectedDate: '2027-01-01' });
  const rows = await PlannedEvent.findAll({ order: [['expectedDate', 'ASC']] });
  assert.deepEqual(
    rows.map((r) => [r.expectedDate, Number(r.amount), r.notes, r.recurrenceRule, r.status]),
    [
      ['2027-01-01', 1450, 'short month', null, 'posted'],
      ['2027-02-01', 1500, null, 'FREQ=MONTHLY', 'planned'],
    ],
  );
});

test('a recurring event cannot be marked without saying which date', async () => {
  const id = await rent();
  for (const status of ['posted', 'skipped']) {
    const res = await mark(id, status);
    assert.equal(res.status, 400);
    assert.match(res.body.error, /occurrenceDate/);
  }
  assert.equal((await mark(id, 'posted', 'January')).status, 400);
  assert.equal((await upcoming()).length, 4);
});

test('cancelling still ends the whole series, and one-off events behave as before', async () => {
  const id = await rent();
  assert.equal((await mark(id, 'cancelled')).status, 200);
  assert.deepEqual(await upcoming(), []);

  const oneOff = await rent({ name: 'Couch', recurrenceRule: null });
  const res = await mark(oneOff, 'posted', '2027-01-01');
  assert.equal(res.status, 200);
  assert.equal(res.body.status, 'posted');
  assert.equal(res.body.expectedDate, '2027-01-01');
});
