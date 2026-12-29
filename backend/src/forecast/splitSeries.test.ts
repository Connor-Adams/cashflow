import { test } from 'node:test';
import assert from 'node:assert/strict';
import { splitSeriesAt } from './splitSeries';

const split = (recurrenceRule: string, expectedDate: string, date: string) =>
  splitSeriesAt({ expectedDate, recurrenceRule }, date);

test('splitSeriesAt: the first date leaves the series starting at the next one', () => {
  assert.deepEqual(split('FREQ=MONTHLY', '2027-01-01', '2027-01-01'), {
    before: null,
    after: { expectedDate: '2027-02-01', recurrenceRule: 'FREQ=MONTHLY' },
  });
});

test('splitSeriesAt: a later date keeps the earlier ones open', () => {
  assert.deepEqual(split('FREQ=MONTHLY', '2027-01-01', '2027-02-01'), {
    before: { expectedDate: '2027-01-01', recurrenceRule: null },
    after: { expectedDate: '2027-03-01', recurrenceRule: 'FREQ=MONTHLY' },
  });
  assert.deepEqual(split('RRULE:FREQ=MONTHLY;INTERVAL=1', '2026-06-01', '2027-01-01'), {
    before: { expectedDate: '2026-06-01', recurrenceRule: 'RRULE:FREQ=MONTHLY;INTERVAL=1;UNTIL=20261231' },
    after: { expectedDate: '2027-02-01', recurrenceRule: 'RRULE:FREQ=MONTHLY;INTERVAL=1' },
  });
});

test('splitSeriesAt: a date the series does not fall on is refused', () => {
  assert.equal(split('FREQ=MONTHLY', '2027-02-01', '2027-01-01'), null, 'already past it');
  assert.equal(split('FREQ=MONTHLY', '2027-01-01', '2027-01-15'), null);
  assert.equal(split('FREQ=MONTHLY;UNTIL=20270201', '2027-01-01', '2027-03-01'), null);
});

test('splitSeriesAt: COUNT keeps counting from the original start', () => {
  assert.deepEqual(split('FREQ=MONTHLY;COUNT=12', '2027-01-01', '2027-03-01'), {
    before: { expectedDate: '2027-01-01', recurrenceRule: 'FREQ=MONTHLY;UNTIL=20270228' },
    after: { expectedDate: '2027-04-01', recurrenceRule: 'FREQ=MONTHLY;COUNT=9' },
  });
});

test('splitSeriesAt: the last date leaves nothing after it', () => {
  assert.deepEqual(split('FREQ=MONTHLY;COUNT=1', '2027-01-01', '2027-01-01'), { before: null, after: null });
  assert.equal(split('FREQ=MONTHLY;UNTIL=20270215', '2027-01-01', '2027-02-01')?.after, null);
});

test('splitSeriesAt: a month-end series does not drift to the 28th', () => {
  assert.deepEqual(split('FREQ=MONTHLY', '2027-01-31', '2027-01-31')?.after, {
    expectedDate: '2027-02-28',
    recurrenceRule: 'FREQ=MONTHLY;BYMONTHDAY=31',
  });
  assert.deepEqual(split('FREQ=MONTHLY;BYMONTHDAY=31', '2027-02-28', '2027-02-28')?.after, {
    expectedDate: '2027-03-31',
    recurrenceRule: 'FREQ=MONTHLY;BYMONTHDAY=31',
  });
});

test('splitSeriesAt: accepts and advances to dates only the calendar expands', () => {
  // Mondays and Thursdays. The forecast expander only knows the anchor weekday.
  const rule = 'FREQ=WEEKLY;BYDAY=MO,TH';
  assert.equal(split(rule, '2027-01-04', '2027-01-04')?.after?.expectedDate, '2027-01-07');
  assert.equal(split(rule, '2027-01-04', '2027-01-07')?.after?.expectedDate, '2027-01-11');
});

test('splitSeriesAt: works on a daily series that started years ago', () => {
  assert.equal(split('FREQ=DAILY', '2018-01-01', '2027-01-01')?.after?.expectedDate, '2027-01-02');
});
