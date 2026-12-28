/**
 * Take one date out of a recurring series, so that date can be marked paid or
 * skipped while the rest of the series carries on.
 *
 * Pure: no DB, no clock.
 */
import { expandRecurrence as expandForCalendar } from '../calendar/expandRecurrence';
import { expandRecurrence } from './expandRecurrence';

export type SeriesPart = { expectedDate: string; recurrenceRule: string | null };

export type SeriesSplit = {
  /** The dates before the one taken out, or null when it was the first. */
  before: SeriesPart | null;
  /** The dates after the one taken out, or null when it was the last. */
  after: SeriesPart | null;
};

const END_OF_TIME = '9999-12-31';

function addDays(iso: string, days: number): string {
  return new Date(Date.parse(iso) + days * 86_400_000).toISOString().slice(0, 10);
}

/** Replace or add rule parts by key; null removes the part. Others are kept. */
function withRuleParts(rule: string, changes: Record<string, string | null>): string {
  const [, prefix, body] = /^(\s*RRULE:)?(.*)$/is.exec(rule) as RegExpExecArray;
  const kept = body
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part !== '' && !(part.split('=')[0].trim().toUpperCase() in changes));
  const added = Object.entries(changes)
    .filter(([, value]) => value !== null)
    .map(([key, value]) => `${key}=${value}`);
  return `${(prefix ?? '').trim()}${[...kept, ...added].join(';')}`;
}

function ruleValue(rule: string, key: string): string | null {
  return new RegExp(`(?:^|[;:])\\s*${key}\\s*=\\s*([^;]+)`, 'i').exec(rule)?.[1].trim() ?? null;
}

/**
 * Split `series` around `date`. Returns null when the series does not fall on
 * `date`, which is also the case once that date has been taken out before.
 */
export function splitSeriesAt(
  series: { expectedDate: string; recurrenceRule: string },
  date: string,
): SeriesSplit | null {
  const { expectedDate, recurrenceRule: rule } = series;
  // The forecast and the calendar expand rules separately and disagree on some
  // (weekly rules with several weekdays). Accept a date that either one shows.
  const datesBetween = (from: string, to: string): string[] => {
    const forecast = expandRecurrence(
      { id: 0, expectedDate, recurrenceRule: rule, status: 'planned' },
      from,
      to,
    ).map((o) => o.date);
    return [...new Set([...forecast, ...expandForCalendar(rule, expectedDate, from, to)])].sort();
  };

  if (datesBetween(date, date).length === 0) return null;

  const upToDate = datesBetween(expectedDate, date);
  let before: SeriesPart | null = null;
  if (date > expectedDate) {
    before = {
      expectedDate,
      recurrenceRule:
        upToDate.length === 2
          ? null
          : withRuleParts(rule, { COUNT: null, UNTIL: addDays(date, -1).replaceAll('-', '') }),
    };
  }

  const next = datesBetween(addDays(date, 1), END_OF_TIME)[0];
  if (next === undefined) return { before, after: null };

  const changes: Record<string, string | null> = {};
  const count = ruleValue(rule, 'COUNT');
  if (count !== null) changes.COUNT = String(Number(count) - upToDate.length);
  // Starting again from 28 February would turn a series on the 31st into one on
  // the 28th, so write the day down.
  const day = Number(expectedDate.slice(8));
  if (
    ruleValue(rule, 'FREQ')?.toUpperCase() === 'MONTHLY' &&
    ruleValue(rule, 'BYMONTHDAY') === null &&
    Number(next.slice(8)) !== day
  ) {
    changes.BYMONTHDAY = String(day);
  }
  return { before, after: { expectedDate: next, recurrenceRule: withRuleParts(rule, changes) } };
}
