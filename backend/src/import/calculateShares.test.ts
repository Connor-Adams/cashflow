import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  splitAmount,
  businessAmount,
  recomputeTransactionAmounts,
} from './calculateShares';

test('splitAmount: me gets full amount', () => {
  const r = splitAmount(-100, 'me', null, null);
  assert.equal(r.myShareAmount, -100);
  assert.equal(r.partnerShareAmount, 0);
});

test('splitAmount: shared 50/50', () => {
  const r = splitAmount(100, 'shared', 0.5, 0.5);
  assert.equal(r.myShareAmount, 50);
  assert.equal(r.partnerShareAmount, 50);
});

function closeTo(actual: number, want: number, msg?: string) {
  assert.ok(Math.abs(actual - want) < 1e-9, msg ?? `got ${actual}, want ~${want}`);
}

test('splitAmount: single-sided pctMe defaults partner to the complement', () => {
  const r = splitAmount(-100, 'shared', 0.8, null);
  closeTo(r.myShareAmount, -80);
  closeTo(r.partnerShareAmount, -20);
});

test('splitAmount: single-sided pctPartner defaults me to the complement', () => {
  const r = splitAmount(-100, 'shared', null, 0.3);
  closeTo(r.myShareAmount, -70);
  closeTo(r.partnerShareAmount, -30);
});

test('splitAmount: small single-sided pctMe is not inflated by a 0.5 default', () => {
  const r = splitAmount(-100, 'shared', 0.05, null);
  closeTo(r.myShareAmount, -5);
  closeTo(r.partnerShareAmount, -95);
});

test('splitAmount: both sides missing falls back to 50/50', () => {
  const r = splitAmount(100, 'shared', null, null);
  closeTo(r.myShareAmount, 50);
  closeTo(r.partnerShareAmount, 50);
});

test('splitAmount: both sides given renormalizes by their sum', () => {
  const r = splitAmount(100, 'shared', 0.6, 0.6);
  closeTo(r.myShareAmount, 50);
  closeTo(r.partnerShareAmount, 50);
});

/**
 * Simulate DECIMAL(14,4) persistence on Postgres: the driver sends the float's
 * decimal text and Postgres rounds it half away from zero at 4 places. (SQLite
 * stores the raw float, which is why this only bites in prod.)
 */
function pgDecimal4(x: number): number {
  const sign = x < 0 ? -1 : 1;
  const s = Math.abs(x).toString();
  const [int, frac = ''] = s.split('.');
  const scaled = BigInt(int + frac.slice(0, 4).padEnd(4, '0'));
  const nextDigit = frac.length > 4 ? Number(frac[4]) : 0;
  return (sign * Number(nextDigit >= 5 ? scaled + 1n : scaled)) / 10_000;
}

test('splitAmount: shares survive DECIMAL(14,4) persistence as exact complements', () => {
  // Tie case: 0.50 at 0.5001/0.4999 puts both raw shares on a 5th-decimal
  // boundary (0.25005 / 0.24995); independent half-away-from-zero rounding
  // would persist 0.2501 + 0.2500 = 0.5001 ≠ 0.5000.
  const cases: Array<[number, number, number]> = [
    [0.5, 0.5001, 0.4999],
    [-0.5, 0.5001, 0.4999],
    [100.01, 1, 2], // thirds: repeating decimals on both sides
    [-33.33, 0.3333, 0.6667],
    [0.0001, 0.5, 0.5],
  ];
  for (const [amount, pctMe, pctPartner] of cases) {
    const r = splitAmount(amount, 'shared', pctMe, pctPartner);
    const my = pgDecimal4(r.myShareAmount);
    const partner = pgDecimal4(r.partnerShareAmount);
    assert.equal(
      Math.round(my * 10_000) + Math.round(partner * 10_000),
      Math.round(amount * 10_000),
      `persisted shares must sum to amount for ${amount} @ ${pctMe}/${pctPartner}: ` +
        `got ${my} + ${partner}`,
    );
  }
});

test('businessAmount respects flag', () => {
  assert.equal(businessAmount(-40, true), -40);
  assert.equal(businessAmount(-40, false), 0);
});

test('recomputeTransactionAmounts sets finals', () => {
  const t = {
    amount: -20,
    categoryOverride: null,
    autoCategory: 'Food',
    businessOverride: null,
    autoBusiness: true,
    splitOverride: null,
    autoSplitType: 'me',
    pctMeOverride: null,
    autoPctMe: null,
    pctPartnerOverride: null,
    autoPctPartner: null,
  };
  const out = recomputeTransactionAmounts(t);
  assert.equal(out.finalCategory, 'Food');
  assert.equal(out.finalBusiness, true);
  assert.equal(out.myShareAmount, -20);
});

/** A −80 purchase the AI answered "me, 100/0", before any override. */
function aiSaidMe(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    amount: '-80.0000',
    splitOverride: null,
    autoSplitType: 'me',
    pctMeOverride: null,
    autoPctMe: '1.0000',
    pctPartnerOverride: null,
    autoPctPartner: '0.0000',
    ...overrides,
  };
}

test('recomputeTransactionAmounts: an explicit shared split is 50/50, not the percentages of the AI answer it replaced', () => {
  const out = recomputeTransactionAmounts(aiSaidMe({ splitOverride: 'shared' }));
  assert.equal(out.finalSplitType, 'shared');
  assert.equal(out.finalPctMe, null);
  assert.equal(out.finalPctPartner, null);
  assert.equal(out.myShareAmount, -40);
  assert.equal(out.partnerShareAmount, -40);
});

test('recomputeTransactionAmounts: percentages stated with the explicit split are kept', () => {
  const out = recomputeTransactionAmounts(
    aiSaidMe({ splitOverride: 'shared', pctMeOverride: '0.7500', pctPartnerOverride: '0.2500' }),
  );
  assert.equal(out.myShareAmount, -60);
  assert.equal(out.partnerShareAmount, -20);
});

test('recomputeTransactionAmounts: one stated percentage leaves the rest to the other side, not to the AI', () => {
  // Blending the stated 0.75 with the automatic 0 gave 100/0.
  const explicitSplit = recomputeTransactionAmounts(
    aiSaidMe({ splitOverride: 'shared', pctMeOverride: '0.7500' }),
  );
  assert.equal(explicitSplit.partnerShareAmount, -20);

  const automaticSplit = recomputeTransactionAmounts(
    aiSaidMe({ autoSplitType: 'shared', autoPctMe: '0.5000', autoPctPartner: '0.5000', pctMeOverride: '0.7500' }),
  );
  assert.equal(automaticSplit.finalPctPartner, null);
  assert.equal(automaticSplit.partnerShareAmount, -20);
});

test('recomputeTransactionAmounts: an automatic split keeps the percentages that came with it', () => {
  const out = recomputeTransactionAmounts(
    aiSaidMe({ autoSplitType: 'shared', autoPctMe: '0.6000', autoPctPartner: '0.4000' }),
  );
  assert.equal(out.finalPctMe, 0.6);
  assert.equal(out.partnerShareAmount, -32);
});

test('recomputeTransactionAmounts: restating the automatic split type keeps its percentages', () => {
  // "Shared" clicked on a row a 70/30 rule already shared: the same answer, not a new one.
  const out = recomputeTransactionAmounts(
    aiSaidMe({ splitOverride: 'shared', autoSplitType: 'shared', autoPctMe: '0.7000', autoPctPartner: '0.3000' }),
  );
  assert.equal(out.finalPctMe, 0.7);
  assert.equal(out.partnerShareAmount, -24);
});

test('recomputeTransactionAmounts: a stated "shared" never takes over a 100/0 split', () => {
  // Rows stored before type and percentages travelled together read "shared, 1/0".
  const out = recomputeTransactionAmounts(aiSaidMe({ splitOverride: 'shared', autoSplitType: 'shared' }));
  assert.equal(out.partnerShareAmount, -40);
});
