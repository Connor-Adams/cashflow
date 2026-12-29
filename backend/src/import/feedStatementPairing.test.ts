/**
 * Which SimpleFIN rows and which statement rows are the same charge.
 *
 * The two word a payee differently and date it up to a couple of days apart, so
 * nothing but the amount has to agree. These pin when that is enough, and when
 * the answer has to be "cannot tell".
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { merchantSimilarity, pairFeedWithStatement, type PairableRow } from './feedStatementPairing';

type Row = PairableRow & { name: string };

function row(name: string, date: string, text: string, amount = -10, currency = 'CAD'): Row {
  return { name, date, amount, currency, merchantTexts: [text] };
}

function pairs(feed: Row[], statement: Row[]): string[] {
  return pairFeedWithStatement(feed, statement)
    .pairs.map((p) => `${p.feed.name}=${p.statement.name}`)
    .sort();
}

function ambiguous(feed: Row[], statement: Row[]): string[][] {
  return pairFeedWithStatement(feed, statement).ambiguous.map((g) =>
    [...g.feed, ...g.statement].map((r) => r.name).sort(),
  );
}

test('similarity ignores branch numbers, cities and spacing, and gives noise no weight', () => {
  assert.equal(merchantSimilarity(['Guelph Grotto'], ['GUELPH-GROTTO']), 1);
  assert.equal(merchantSimilarity(['Loblaws'], ['LOBLAWS #1021 GUELPH']), 0.9);
  assert.equal(merchantSimilarity(['Guelph Grotto'], ['GUELPHGROTTO GUELPH ON']), 0.9);
  assert.equal(merchantSimilarity(['Starbucks'], ['MCDONALDS #99']), 0);
  assert.equal(merchantSimilarity([''], ['LOBLAWS']), 0);
});

test('one feed row and one statement row pair on amount alone, up to three days apart', () => {
  const feed = [row('f', '2026-11-06', 'Guelph Grotto', -84.1)];
  assert.deepEqual(pairs(feed, [row('s', '2026-11-05', 'GG CLIMBING CTR', -84.1)]), ['f=s']);
  assert.deepEqual(pairs(feed, [row('s', '2026-11-03', 'GG CLIMBING CTR', -84.1)]), ['f=s']);
  assert.deepEqual(pairs(feed, [row('s', '2026-11-02', 'GG CLIMBING CTR', -84.1)]), []);
});

test('a different amount, sign or currency never pairs', () => {
  const feed = [row('f', '2026-11-06', 'Loblaws', -10)];
  assert.deepEqual(pairs(feed, [row('s', '2026-11-06', 'LOBLAWS', -10.01)]), []);
  assert.deepEqual(pairs(feed, [row('s', '2026-11-06', 'LOBLAWS', 10)]), []);
  assert.deepEqual(pairs(feed, [row('s', '2026-11-06', 'LOBLAWS', -10, 'USD')]), []);
});

test('the closest merchant text wins over the closest date', () => {
  const feed = [row('grotto', '2026-11-06', 'Guelph Grotto'), row('loblaws', '2026-11-08', 'Loblaws')];
  assert.deepEqual(pairs(feed, [row('s', '2026-11-06', 'LOBLAWS #1021')]), ['loblaws=s']);
});

test('the same wording wins over a longer one that contains it', () => {
  const feed = [row('f', '2026-11-06', 'Presto')];
  const statement = [row('fare', '2026-11-06', 'PRESTO FARE TORONTO'), row('same', '2026-11-06', 'PRESTO')];
  assert.deepEqual(pairs(feed, statement), ['f=same']);
});

test('with no text to go on, the closest date wins', () => {
  const feed = [row('near', '2026-11-06', 'Alpha'), row('far', '2026-11-08', 'Bravo')];
  assert.deepEqual(pairs(feed, [row('s', '2026-11-05', 'ZZZ')]), ['near=s']);
});

test('two different merchants equally close cannot be told apart', () => {
  const feed = [row('a', '2026-11-06', 'Alpha'), row('b', '2026-11-06', 'Bravo')];
  const statement = [row('s', '2026-11-05', 'ZZZ')];
  assert.deepEqual(pairs(feed, statement), []);
  assert.deepEqual(ambiguous(feed, statement), [['a', 'b', 's']]);
});

test('two statement rows competing for one feed row cannot be told apart either', () => {
  const feed = [row('f', '2026-11-06', 'Alpha')];
  const statement = [row('x', '2026-11-05', 'XXX'), row('y', '2026-11-05', 'YYY')];
  assert.deepEqual(pairs(feed, statement), []);
  assert.deepEqual(ambiguous(feed, statement), [['f', 'x', 'y']]);
});

test('text settles one pair, which leaves the other unambiguous', () => {
  const feed = [row('grotto', '2026-11-06', 'Guelph Grotto'), row('loblaws', '2026-11-06', 'Loblaws')];
  const statement = [row('gg', '2026-11-05', 'CLIMBING CTR'), row('lob', '2026-11-05', 'LOBLAWS #1021')];
  assert.deepEqual(pairs(feed, statement), ['grotto=gg', 'loblaws=lob']);
  assert.deepEqual(ambiguous(feed, statement), []);
});

test('interchangeable rows pair in order, and the surplus stays unpaired', () => {
  const tap = (name: string) => row(name, '2026-12-08', 'Presto', -3.35);
  const line = (name: string) => row(name, '2026-12-07', 'PRESTO FARE TORONTO', -3.35);
  assert.deepEqual(pairs([tap('f1'), tap('f2')], [line('s1'), line('s2')]), ['f1=s1', 'f2=s2']);
  assert.deepEqual(pairs([tap('f1'), tap('f2')], [line('s1')]), ['f1=s1']);
  assert.deepEqual(pairs([tap('f1')], [line('s1'), line('s2')]), ['f1=s1']);
});

test('a daily fare posted a day late pairs all the way along the run', () => {
  // Taking the nearest date first would pair s2 with f1 (same day), and so on,
  // leaving s1 and f5 five days apart: one charge counted twice per run.
  const days = [1, 2, 3, 4, 5];
  const feed = days.map((d) => row(`f${d}`, `2026-12-0${d + 1}`, 'Presto', -3.35));
  const statement = days.map((d) => row(`s${d}`, `2026-12-0${d}`, 'PRESTO FARE', -3.35));
  assert.deepEqual(pairs(feed, statement), ['f1=s1', 'f2=s2', 'f3=s3', 'f4=s4', 'f5=s5']);
});

test('the same merchant a day either side: the feed row dated later is taken', () => {
  const feed = [row('before', '2026-12-07', 'Presto', -3.35), row('after', '2026-12-09', 'Presto', -3.35)];
  assert.deepEqual(pairs(feed, [row('s', '2026-12-08', 'PRESTO FARE', -3.35)]), ['after=s']);
});
