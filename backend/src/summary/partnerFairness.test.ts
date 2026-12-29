import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  aggregateCategoryBreakdown,
  buildFairnessByCurrency,
  buildFairnessMonthly,
  buildFairnessByContact,
  buildFairnessMonthlyByContact,
  buildSettlementRecommendation,
  buildSettlementRecommendationByContact,
  projectSettlementContribution,
  resolveSolePartnerId,
  contactForSharedRow,
  topLargestShared,
  computeTransfersByContact,
  selectBalanceRows,
  buildPaybacks,
  type SettlementTotals,
  type SharedTxnRow,
  type RawSettlementForPayback,
} from './partnerFairness';

// ---------------- resolveSolePartnerId / contactForSharedRow ----------------

function row(p: Partial<SharedTxnRow>): SharedTxnRow {
  return {
    date: '2026-01-01', currency: 'CAD', category: null, merchant: 'm',
    amount: -100, myShare: -50, partnerShare: -50, txnId: 1,
    ownershipType: 'me', ownershipContactId: null, contactName: null,
    counterpartyContactId: null, payerUserId: null, ...p,
  };
}

test('resolveSolePartnerId returns the id only when exactly one partner', () => {
  assert.equal(resolveSolePartnerId(new Set([7])), 7);
  assert.equal(resolveSolePartnerId(new Set()), null);
  assert.equal(resolveSolePartnerId(new Set([7, 9])), null);
});

test('contactForSharedRow: contact-owned split keeps its contact', () => {
  const r = row({ ownershipType: 'contact', ownershipContactId: 3, partnerShare: -640.56 });
  assert.equal(contactForSharedRow(r, 7), 3);
});

test('contactForSharedRow: unlabeled split falls to sole partner', () => {
  const r = row({ ownershipType: 'me', ownershipContactId: null, partnerShare: -50 });
  assert.equal(contactForSharedRow(r, 7), 7);
});

test('contactForSharedRow: partner split stamped with a contact keeps it (survives a second partner)', () => {
  const r = row({ ownershipType: 'partner', ownershipContactId: 7, partnerShare: -50 });
  assert.equal(contactForSharedRow(r, null), 7);
});

test('contactForSharedRow: unlabeled split with no sole partner is null (Unassigned)', () => {
  const r = row({ ownershipType: 'me', ownershipContactId: null, partnerShare: -50 });
  assert.equal(contactForSharedRow(r, null), null);
});

// ---------------- projectSettlementContribution ----------------

test('projectSettlementContribution: owner (recorder) sees direction unchanged', () => {
  const r = projectSettlementContribution('i_paid_partner', 40, 1, 1);
  assert.deepEqual(r, { iPaid: 40, partnerPaid: 0 });
});

test('projectSettlementContribution: other viewer sees direction flipped', () => {
  const r = projectSettlementContribution('i_paid_partner', 40, 1, 2);
  assert.deepEqual(r, { iPaid: 0, partnerPaid: 40 });
});

test('projectSettlementContribution: no viewer or no recorder => owner POV (no flip)', () => {
  assert.deepEqual(projectSettlementContribution('partner_paid_me', 10, 1, null), { iPaid: 0, partnerPaid: 10 });
  assert.deepEqual(projectSettlementContribution('partner_paid_me', 10, null, 2), { iPaid: 0, partnerPaid: 10 });
});

function makeRow(over: Partial<SharedTxnRow> = {}): SharedTxnRow {
  return {
    txnId: 1,
    date: '2026-05-15',
    currency: 'CAD',
    category: 'Groceries',
    merchant: 'Test',
    amount: -100,
    myShare: -50,
    partnerShare: -50,
    ownershipType: 'shared',
    ownershipContactId: null,
    counterpartyContactId: null,
    contactName: null,
    payerUserId: null,
    ...over,
  };
}

// ---------------- viewer-relative projection ----------------

test('buildFairnessByCurrency: viewer projection mirrors balance between partners', () => {
  // Connor (user 1) paid a shared $100 grocery; partner owes 50 (stored negative).
  const rows: SharedTxnRow[] = [
    makeRow({ txnId: 1, amount: -100, myShare: -50, partnerShare: -50, payerUserId: 1 }),
  ];
  const owner = buildFairnessByCurrency(rows, [], '2026-05-01', '2026-06-01', { viewerUserId: 1 });
  const partner = buildFairnessByCurrency(rows, [], '2026-05-01', '2026-06-01', { viewerUserId: 2 });
  // Owner: partner owes me 50.
  assert.equal(Math.round(owner[0].balance * 100) / 100, 50);
  assert.equal(owner[0].direction, 'partner_owes_me');
  // Partner: I owe 50 — exact mirror.
  assert.equal(Math.round(partner[0].balance * 100) / 100, -50);
  assert.equal(partner[0].direction, 'i_owe_partner');
});

test('buildFairnessByCurrency: viewer projection swaps consumption display', () => {
  const rows: SharedTxnRow[] = [
    makeRow({ txnId: 1, amount: -100, myShare: -70, partnerShare: -30, payerUserId: 1, category: 'Dining' }),
  ];
  const owner = buildFairnessByCurrency(rows, [], '2026-05-01', '2026-06-01', { viewerUserId: 1 });
  const partner = buildFairnessByCurrency(rows, [], '2026-05-01', '2026-06-01', { viewerUserId: 2 });
  // Owner consumed 70, partner consumed 30.
  assert.equal(owner[0].myShareTotal, -70);
  assert.equal(owner[0].partnerShareTotal, -30);
  // Partner's POV: their own consumption is 30, the other's is 70.
  assert.equal(partner[0].myShareTotal, -30);
  assert.equal(partner[0].partnerShareTotal, -70);
});

test('buildFairnessByCurrency: a me-only row is shared for neither viewer', () => {
  // partnerShare 0 => not a shared expense; must not surface even for the non-payer.
  const rows: SharedTxnRow[] = [
    makeRow({ txnId: 1, amount: -100, myShare: -100, partnerShare: 0, payerUserId: 1 }),
  ];
  const partner = buildFairnessByCurrency(rows, [], '2026-05-01', '2026-06-01', { viewerUserId: 2 });
  assert.equal(partner.length, 0);
});

test('buildFairnessByCurrency: shared row with stored myShare=0 still appears in breakdown for the non-payer', () => {
  // Payer (user 1) fronted a $100 cost that is 100% the partner's (myShare 0,
  // partnerShare -100). The non-payer (user 2) consumed all of it. From the
  // non-payer view the projected partnerShare (the OTHER's consumption) is 0,
  // but the row is still shared — it must not vanish from the breakdown/balance.
  const rows: SharedTxnRow[] = [
    makeRow({ txnId: 1, amount: -100, myShare: 0, partnerShare: -100, payerUserId: 1, category: 'Gifts' }),
  ];
  const partner = buildFairnessByCurrency(rows, [], '2026-05-01', '2026-06-01', { viewerUserId: 2 });
  assert.equal(partner.length, 1);
  assert.equal(partner[0].sharedTransactionCount, 1);
  assert.equal(partner[0].categoryBreakdown.length, 1);
  assert.equal(partner[0].categoryBreakdown[0].category, 'Gifts');
  assert.equal(partner[0].largestShared.length, 1);
  // Non-payer owes the full 100.
  assert.equal(Math.round(partner[0].balance * 100) / 100, -100);
});

test('buildFairnessByCurrency: no viewerUserId behaves as owner POV (back-compat)', () => {
  const rows: SharedTxnRow[] = [
    makeRow({ txnId: 1, amount: -100, myShare: -50, partnerShare: -50, payerUserId: 1 }),
  ];
  const legacy = buildFairnessByCurrency(rows, [], '2026-05-01', '2026-06-01');
  assert.equal(Math.round(legacy[0].balance * 100) / 100, 50);
});

test('buildFairnessMonthly: viewer projection mirrors netDelta', () => {
  const rows: SharedTxnRow[] = [
    makeRow({ txnId: 1, date: '2026-05-10', amount: -100, myShare: -50, partnerShare: -50, payerUserId: 1 }),
  ];
  const owner = buildFairnessMonthly(rows, [], { viewerUserId: 1 });
  const partner = buildFairnessMonthly(rows, [], { viewerUserId: 2 });
  assert.equal(Math.round(owner[0].netDelta * 100) / 100, 50);
  assert.equal(Math.round(partner[0].netDelta * 100) / 100, -50);
});

// ---------------- aggregateCategoryBreakdown ----------------

test('aggregateCategoryBreakdown: groups by category and ranks by |sharedSpend|', () => {
  const rows: SharedTxnRow[] = [
    makeRow({ txnId: 1, category: 'Groceries', amount: -200, myShare: -100, partnerShare: -100 }),
    makeRow({ txnId: 2, category: 'Groceries', amount: -50, myShare: -25, partnerShare: -25 }),
    makeRow({ txnId: 3, category: 'Dining', amount: -300, myShare: -150, partnerShare: -150 }),
  ];
  const result = aggregateCategoryBreakdown(rows);
  assert.equal(result.length, 2);
  // Dining (-300) > Groceries (-250) by |sharedSpend|.
  assert.equal(result[0].category, 'Dining');
  assert.equal(result[0].sharedSpend, -300);
  assert.equal(result[0].transactionCount, 1);
  assert.equal(result[1].category, 'Groceries');
  assert.equal(result[1].sharedSpend, -250);
  assert.equal(result[1].transactionCount, 2);
});

test('aggregateCategoryBreakdown: null category surfaces as "Uncategorized"', () => {
  const rows = [makeRow({ category: null, amount: -10, partnerShare: -5 })];
  const result = aggregateCategoryBreakdown(rows);
  assert.equal(result[0].category, 'Uncategorized');
});

test('aggregateCategoryBreakdown: rows with partnerShare=0 are ignored', () => {
  const rows = [
    makeRow({ category: 'Groceries', amount: -100, myShare: -100, partnerShare: 0 }),
  ];
  const result = aggregateCategoryBreakdown(rows);
  assert.equal(result.length, 0);
});

test('aggregateCategoryBreakdown: caps result at 8 categories', () => {
  const rows: SharedTxnRow[] = [];
  for (let i = 0; i < 12; i++) {
    rows.push(
      makeRow({
        txnId: i + 1,
        category: `Cat${i}`,
        amount: -(100 + i),
        partnerShare: -(50 + i),
      }),
    );
  }
  const result = aggregateCategoryBreakdown(rows);
  assert.equal(result.length, 8);
});

// ---------------- topLargestShared ----------------

test('topLargestShared: ranks descending by |amount| and caps at 10', () => {
  const rows: SharedTxnRow[] = [];
  for (let i = 0; i < 15; i++) {
    rows.push(makeRow({ txnId: i + 1, amount: -(i + 1) * 10, partnerShare: -(i + 1) * 5 }));
  }
  const result = topLargestShared(rows);
  assert.equal(result.length, 10);
  // Largest first: amount = -150 (txn 15), then -140, etc.
  assert.equal(result[0].amount, -150);
  assert.equal(result[9].amount, -60);
});

test('topLargestShared: refunds (positive amount) included by |amount|', () => {
  const rows: SharedTxnRow[] = [
    makeRow({ txnId: 1, amount: -50, partnerShare: -25 }),
    makeRow({ txnId: 2, amount: 200, partnerShare: 100 }), // refund — bigger absolute
  ];
  const result = topLargestShared(rows);
  assert.equal(result[0].txnId, 2);
});

test('topLargestShared: rows with partnerShare=0 excluded', () => {
  const rows: SharedTxnRow[] = [
    makeRow({ txnId: 1, amount: -1000, partnerShare: 0 }),
    makeRow({ txnId: 2, amount: -50, partnerShare: -25 }),
  ];
  const result = topLargestShared(rows);
  assert.equal(result.length, 1);
  assert.equal(result[0].txnId, 2);
});

// ---------------- buildFairnessByCurrency ----------------

test('buildFairnessByCurrency: single shared purchase produces partner_owes_me balance', () => {
  const rows = [makeRow({ amount: -100, myShare: -50, partnerShare: -50 })];
  const result = buildFairnessByCurrency(rows, [], '2026-05-01', '2026-06-01');
  assert.equal(result.length, 1);
  const cad = result[0];
  assert.equal(cad.currency, 'CAD');
  assert.equal(cad.sharedTransactionCount, 1);
  // partnerShare sum = -50 (a purchase I paid). balance = -partnerShareTotal = 50 → partner owes me.
  assert.equal(cad.partnerShareTotal, -50);
  assert.equal(cad.balance, 50);
  assert.equal(cad.direction, 'partner_owes_me');
});

test('buildFairnessByCurrency: settlement i_paid_partner raises balance', () => {
  const rows = [makeRow({ amount: -100, myShare: -50, partnerShare: -50 })];
  const settlements: SettlementTotals[] = [
    { contactId: 1, currency: 'CAD', iPaid: 80, partnerPaid: 0 },
  ];
  const result = buildFairnessByCurrency(rows, settlements, '2026-05-01', '2026-06-01');
  const cad = result[0];
  // balance = -partnerShareTotal(-50) + (iPaid 80 - partnerPaid 0) = 50 + 80 = 130
  assert.equal(cad.balance, 130);
  assert.equal(cad.direction, 'partner_owes_me');
});

test('buildFairnessByCurrency: sub-cent imbalance collapses to "even"', () => {
  const rows = [makeRow({ amount: -100, myShare: -50, partnerShare: 0.001 })];
  const result = buildFairnessByCurrency(rows, [], '2026-05-01', '2026-06-01');
  assert.equal(result[0].direction, 'even');
});

test('buildFairnessByCurrency: currentMonthSharedSpend sums purchases in [start, next)', () => {
  const rows = [
    makeRow({ date: '2026-05-01', amount: -100, partnerShare: -50 }), // in window (boundary inclusive)
    makeRow({ date: '2026-05-31', amount: -40, partnerShare: -20 }), // in window
    makeRow({ date: '2026-06-01', amount: -999, partnerShare: -499 }), // outside (boundary exclusive)
    makeRow({ date: '2026-04-30', amount: -77, partnerShare: -38 }), // before window
    makeRow({ date: '2026-05-15', amount: 20, partnerShare: 10 }), // refund — excluded from headline
  ];
  const result = buildFairnessByCurrency(rows, [], '2026-05-01', '2026-06-01');
  // Only the -100 and -40 should be counted, summed as positives: 140.
  assert.equal(result[0].currentMonthSharedSpend, 140);
});

test('buildFairnessByCurrency: multi-currency rows produce separate entries', () => {
  const rows = [
    makeRow({ currency: 'CAD', amount: -100, partnerShare: -50 }),
    makeRow({ currency: 'USD', amount: -80, partnerShare: -40 }),
  ];
  const result = buildFairnessByCurrency(rows, [], '2026-05-01', '2026-06-01');
  const currencies = result.map((r) => r.currency).sort();
  assert.deepEqual(currencies, ['CAD', 'USD']);
});

test('buildFairnessByCurrency: settlements in a currency with no rows still surface', () => {
  const settlements: SettlementTotals[] = [
    { contactId: 1, currency: 'CAD', iPaid: 50, partnerPaid: 0 },
  ];
  const result = buildFairnessByCurrency([], settlements, '2026-05-01', '2026-06-01');
  assert.equal(result.length, 1);
  assert.equal(result[0].currency, 'CAD');
  assert.equal(result[0].sharedTransactionCount, 0);
  assert.equal(result[0].balance, 50);
});

test('buildFairnessByCurrency: paidMore.youCovered = -myShareTotal floored at 0', () => {
  const rows = [
    makeRow({ amount: -200, myShare: -100, partnerShare: -100 }),
    makeRow({ amount: -50, myShare: -25, partnerShare: -25 }),
  ];
  const result = buildFairnessByCurrency(rows, [], '2026-05-01', '2026-06-01');
  // myShareTotal = -125 → youCovered = 125
  assert.equal(result[0].paidMore.youCovered, 125);
  assert.equal(result[0].paidMore.partnerCovered, 0);
});

test('buildFairnessByCurrency: paidMore.partnerCovered = partnerPaid - iPaid floored at 0', () => {
  const settlements: SettlementTotals[] = [
    { contactId: 1, currency: 'CAD', iPaid: 30, partnerPaid: 100 },
  ];
  const result = buildFairnessByCurrency([], settlements, '2026-05-01', '2026-06-01');
  assert.equal(result[0].paidMore.partnerCovered, 70);
});

test('buildFairnessByCurrency: category breakdown and largestShared populated', () => {
  const rows = [
    makeRow({ txnId: 1, category: 'Groceries', amount: -200, myShare: -100, partnerShare: -100 }),
    makeRow({ txnId: 2, category: 'Dining', amount: -50, myShare: -25, partnerShare: -25 }),
  ];
  const result = buildFairnessByCurrency(rows, [], '2026-05-01', '2026-06-01');
  assert.equal(result[0].categoryBreakdown.length, 2);
  assert.equal(result[0].largestShared.length, 2);
  // Largest by |amount|: Groceries (-200) > Dining (-50).
  assert.equal(result[0].largestShared[0].txnId, 1);
});

// ---------------- buildFairnessMonthly ----------------

test('buildFairnessMonthly: groups rows by (currency, YYYY-MM)', () => {
  const rows = [
    makeRow({ date: '2026-04-10', amount: -100, partnerShare: -50 }),
    makeRow({ date: '2026-04-25', amount: -40, partnerShare: -20 }),
    makeRow({ date: '2026-05-05', amount: -60, partnerShare: -30 }),
  ];
  const result = buildFairnessMonthly(rows, []);
  assert.equal(result.length, 2);
  const apr = result.find((p) => p.month === '2026-04');
  assert.ok(apr);
  assert.equal(apr.sharedSpend, -140);
  assert.equal(apr.partnerShare, -70);
  const may = result.find((p) => p.month === '2026-05');
  assert.ok(may);
  assert.equal(may.partnerShare, -30);
});

test('buildFairnessMonthly: cumulativeBalance accumulates per currency in chronological order', () => {
  const rows = [
    makeRow({ date: '2026-04-10', amount: -100, partnerShare: -50 }),
    makeRow({ date: '2026-05-10', amount: -200, partnerShare: -100 }),
  ];
  const result = buildFairnessMonthly(rows, []);
  const apr = result.find((p) => p.month === '2026-04')!;
  const may = result.find((p) => p.month === '2026-05')!;
  assert.equal(apr.cumulativeBalance, 50);
  assert.equal(may.cumulativeBalance, 150);
});

test('buildFairnessMonthly: settlements modify cumulativeBalance', () => {
  const rows = [makeRow({ date: '2026-04-10', amount: -100, partnerShare: -50 })];
  const settlements = [
    { contactId: 1, currency: 'CAD', iPaid: 70, partnerPaid: 0, month: '2026-05' },
  ];
  const result = buildFairnessMonthly(rows, settlements);
  const apr = result.find((p) => p.month === '2026-04')!;
  assert.equal(apr.cumulativeBalance, 50);
  const may = result.find((p) => p.month === '2026-05')!;
  assert.equal(may.settlementDelta, 70);
  assert.equal(may.netDelta, 70);
  assert.equal(may.cumulativeBalance, 120);
});

test('buildFairnessMonthly: multi-currency cumulatives independent per currency', () => {
  const rows = [
    makeRow({ currency: 'CAD', date: '2026-04-10', amount: -100, partnerShare: -50 }),
    makeRow({ currency: 'USD', date: '2026-04-10', amount: -80, partnerShare: -40 }),
    makeRow({ currency: 'CAD', date: '2026-05-10', amount: -200, partnerShare: -100 }),
  ];
  const result = buildFairnessMonthly(rows, []);
  const cadApr = result.find((p) => p.currency === 'CAD' && p.month === '2026-04')!;
  const cadMay = result.find((p) => p.currency === 'CAD' && p.month === '2026-05')!;
  const usdApr = result.find((p) => p.currency === 'USD' && p.month === '2026-04')!;
  assert.equal(cadApr.cumulativeBalance, 50);
  assert.equal(cadMay.cumulativeBalance, 150);
  assert.equal(usdApr.cumulativeBalance, 40);
});

test('buildFairnessMonthly: rows with partnerShare=0 ignored', () => {
  const rows = [makeRow({ date: '2026-04-10', amount: -100, myShare: -100, partnerShare: 0 })];
  const result = buildFairnessMonthly(rows, []);
  assert.equal(result.length, 0);
});

// ---------------- buildSettlementRecommendation ----------------

test('buildSettlementRecommendation: positive balance → partner pays you', () => {
  const rec = buildSettlementRecommendation([
    {
      currency: 'CAD',
      sharedSpendTotal: 0,
      myShareTotal: 0,
      partnerShareTotal: 100,
      sharedTransactionCount: 1,
      currentMonthSharedSpend: 0,
      partnerInflows: 0,
      nonPartnerInflows: 0,
      balance: 100,
      direction: 'partner_owes_me',
      paidMore: { youCovered: 0, partnerCovered: 0 },
      categoryBreakdown: [],
      largestShared: [],
    },
  ]);
  assert.equal(rec[0].direction, 'partner_pays_you');
  assert.equal(rec[0].amount, 100);
});

test('buildSettlementRecommendation: negative balance → you pay partner', () => {
  const rec = buildSettlementRecommendation([
    {
      currency: 'CAD',
      sharedSpendTotal: 0,
      myShareTotal: 0,
      partnerShareTotal: -75,
      sharedTransactionCount: 1,
      currentMonthSharedSpend: 0,
      partnerInflows: 0,
      nonPartnerInflows: 0,
      balance: -75,
      direction: 'i_owe_partner',
      paidMore: { youCovered: 0, partnerCovered: 0 },
      categoryBreakdown: [],
      largestShared: [],
    },
  ]);
  assert.equal(rec[0].direction, 'you_pay_partner');
  assert.equal(rec[0].amount, 75);
});

test('buildSettlementRecommendation: sub-cent balance collapses to direction "none"', () => {
  const rec = buildSettlementRecommendation([
    {
      currency: 'CAD',
      sharedSpendTotal: 0,
      myShareTotal: 0,
      partnerShareTotal: 0.001,
      sharedTransactionCount: 0,
      currentMonthSharedSpend: 0,
      partnerInflows: 0,
      nonPartnerInflows: 0,
      balance: 0.001,
      direction: 'even',
      paidMore: { youCovered: 0, partnerCovered: 0 },
      categoryBreakdown: [],
      largestShared: [],
    },
  ]);
  assert.equal(rec[0].direction, 'none');
  assert.equal(rec[0].amount, 0);
});

test('buildSettlementRecommendation: amount is always positive (absolute)', () => {
  const rec = buildSettlementRecommendation([
    {
      currency: 'USD',
      sharedSpendTotal: 0,
      myShareTotal: 0,
      partnerShareTotal: -200,
      sharedTransactionCount: 0,
      currentMonthSharedSpend: 0,
      partnerInflows: 0,
      nonPartnerInflows: 0,
      balance: -200,
      direction: 'i_owe_partner',
      paidMore: { youCovered: 0, partnerCovered: 0 },
      categoryBreakdown: [],
      largestShared: [],
    },
  ]);
  assert.equal(rec[0].amount, 200);
  assert.ok(rec[0].amount >= 0);
});

// ---------------- #375 partner_inflows / non_partner_inflows -----------

test('buildFairnessByCurrency: classifies positive-amount rows by counterparty', () => {
  // Three inflows: one from partner (counterparty=1), one from non-partner contact
  // (counterparty=2), one with NULL counterparty (anonymous deposit).
  const rows = [
    makeRow({
      txnId: 1,
      amount: 500,
      myShare: 0,
      partnerShare: 250,
      counterpartyContactId: 1, // partner
      category: 'Income',
    }),
    makeRow({
      txnId: 2,
      amount: 30,
      myShare: 0,
      partnerShare: 15,
      counterpartyContactId: 2, // non-partner contact (friend)
      category: 'Reimbursement',
    }),
    makeRow({
      txnId: 3,
      amount: 100,
      myShare: 0,
      partnerShare: 50,
      counterpartyContactId: null, // unknown counterparty
      category: 'Income',
    }),
  ];
  const partnerContactIds = new Set([1]);
  const result = buildFairnessByCurrency(rows, [], '2026-05-01', '2026-06-01', {
    partnerContactIds,
  });
  assert.equal(result.length, 1);
  // partnerInflows = 500 (only the row with counterparty=1).
  assert.equal(result[0].partnerInflows, 500);
  // nonPartnerInflows = 30 + 100 = 130 (other inflows).
  assert.equal(result[0].nonPartnerInflows, 130);
});

test('buildFairnessByCurrency: excludeNonPartnerInflows drops non-partner inflow rows from totals', () => {
  const rows = [
    // Partner inflow: kept regardless.
    makeRow({
      txnId: 1,
      amount: 500,
      myShare: 0,
      partnerShare: 250,
      counterpartyContactId: 1,
      category: 'Income',
    }),
    // Non-partner inflow: dropped when toggle on.
    makeRow({
      txnId: 2,
      amount: 30,
      myShare: 0,
      partnerShare: 15,
      counterpartyContactId: 2,
      category: 'Reimbursement',
    }),
    // Purchase row: kept (amount < 0, the toggle only filters inflows).
    makeRow({
      txnId: 3,
      amount: -200,
      myShare: -100,
      partnerShare: -100,
      counterpartyContactId: null,
      category: 'Groceries',
    }),
  ];
  const partnerContactIds = new Set([1]);
  const result = buildFairnessByCurrency(rows, [], '2026-05-01', '2026-06-01', {
    partnerContactIds,
    excludeNonPartnerInflows: true,
  });
  const cad = result[0];
  // sharedTransactionCount drops the non-partner inflow → 2 (partner inflow + grocery).
  assert.equal(cad.sharedTransactionCount, 2);
  // partnerShareTotal: 250 + (-100) = 150 (non-partner +15 excluded).
  assert.equal(cad.partnerShareTotal, 150);
  // sharedSpendTotal: 500 + (-200) = 300 (non-partner 30 excluded).
  assert.equal(cad.sharedSpendTotal, 300);
  // Inflow split is reported on the unfiltered input regardless of the toggle.
  assert.equal(cad.partnerInflows, 500);
  assert.equal(cad.nonPartnerInflows, 30);
  // Balance reflects the cleaned set: -partnerShareTotal(150) + 0 settlements = -150.
  assert.equal(cad.balance, -150);
});

test('buildFairnessByCurrency: excludeNonPartnerInflows=false preserves legacy behavior', () => {
  const rows = [
    makeRow({
      txnId: 1,
      amount: 100,
      myShare: 0,
      partnerShare: 50,
      counterpartyContactId: 99, // not in partner set
    }),
  ];
  const partnerContactIds = new Set([1]);
  const result = buildFairnessByCurrency(rows, [], '2026-05-01', '2026-06-01', {
    partnerContactIds,
    excludeNonPartnerInflows: false,
  });
  // Without exclusion, the non-partner inflow is counted.
  assert.equal(result[0].sharedTransactionCount, 1);
  assert.equal(result[0].partnerShareTotal, 50);
  assert.equal(result[0].nonPartnerInflows, 100);
  assert.equal(result[0].partnerInflows, 0);
});

test('buildFairnessByCurrency: empty partnerContactIds → all inflows are non-partner', () => {
  const rows = [
    makeRow({
      txnId: 1,
      amount: 200,
      myShare: 0,
      partnerShare: 100,
      counterpartyContactId: 1,
    }),
  ];
  const result = buildFairnessByCurrency(rows, [], '2026-05-01', '2026-06-01', {
    // No partner contact ids registered.
    partnerContactIds: new Set(),
    excludeNonPartnerInflows: false,
  });
  assert.equal(result[0].partnerInflows, 0);
  assert.equal(result[0].nonPartnerInflows, 200);
});

test('buildFairnessMonthly: excludeNonPartnerInflows drops non-partner rows from monthly trend', () => {
  const rows = [
    // Partner inflow in April.
    makeRow({
      txnId: 1,
      date: '2026-04-10',
      amount: 500,
      myShare: 0,
      partnerShare: 250,
      counterpartyContactId: 1,
    }),
    // Non-partner inflow in April: dropped.
    makeRow({
      txnId: 2,
      date: '2026-04-20',
      amount: 30,
      myShare: 0,
      partnerShare: 15,
      counterpartyContactId: 2,
    }),
    // Purchase in May, kept.
    makeRow({
      txnId: 3,
      date: '2026-05-05',
      amount: -100,
      myShare: -50,
      partnerShare: -50,
      counterpartyContactId: null,
    }),
  ];
  const partnerContactIds = new Set([1]);
  const result = buildFairnessMonthly(rows, [], {
    partnerContactIds,
    excludeNonPartnerInflows: true,
  });
  const apr = result.find((p) => p.month === '2026-04')!;
  assert.ok(apr);
  // April partnerShare = 250 only (15 dropped).
  assert.equal(apr.partnerShare, 250);
  assert.equal(apr.cumulativeBalance, -250);
  const may = result.find((p) => p.month === '2026-05')!;
  assert.ok(may);
  assert.equal(may.partnerShare, -50);
  assert.equal(may.cumulativeBalance, -200);
});

test('buildFairnessByCurrency: refunds (negative-amount rows) are unaffected by the toggle', () => {
  // A refund row (positive amount on the partner side counts), but for purchase refunds
  // we get negative amount + positive partnerShare. Confirm that toggle doesn't cull the
  // amount > 0 rows belonging to partner.
  const rows = [
    makeRow({
      txnId: 1,
      amount: -200,
      myShare: -100,
      partnerShare: -100,
      counterpartyContactId: null,
    }),
    makeRow({
      txnId: 2,
      amount: 50, // a partner-attributable refund inflow
      myShare: 25,
      partnerShare: 25,
      counterpartyContactId: 1,
    }),
  ];
  const partnerContactIds = new Set([1]);
  const result = buildFairnessByCurrency(rows, [], '2026-05-01', '2026-06-01', {
    partnerContactIds,
    excludeNonPartnerInflows: true,
  });
  // Both rows kept; partner refund counted as partnerInflow=50.
  assert.equal(result[0].sharedTransactionCount, 2);
  assert.equal(result[0].partnerInflows, 50);
  assert.equal(result[0].nonPartnerInflows, 0);
});

test('buildFairnessByCurrency folds partner transfers into balance', () => {
  // No shared rows; only a partner transfer-in of 2000 → balance -2000.
  const transfers = new Map([['CAD', { in: 2000, out: 0 }]]);
  const out = buildFairnessByCurrency([], [], '2026-09-01', '2026-10-01', {
    partnerContactIds: new Set([7]),
    partnerTransfersByCurrency: transfers,
  });
  const cad = out.find((c) => c.currency === 'CAD');
  assert.ok(cad, 'expected a CAD entry from transfers-only input');
  assert.equal(cad.balance, -2000);
  assert.deepEqual(cad.partnerTransfers, { in: 2000, out: 0 });
});

// ---------------- computeTransfersByContact ----------------

test('computeTransfersByContact buckets pure transfers per contact+currency', () => {
  const rows = [
    row({ counterpartyContactId: 7, partnerShare: 0, amount: 5000 }),
    row({ counterpartyContactId: 7, partnerShare: 0, amount: 2000 }),
    row({ counterpartyContactId: 7, partnerShare: -50, amount: -100 }), // shared split — ignored
    row({ counterpartyContactId: 3, partnerShare: 0, amount: -300 }),   // I sent Dad
  ];
  const m = computeTransfersByContact(rows);
  assert.deepEqual(m.get(7)?.get('CAD'), { in: 7000, out: 0 });
  assert.deepEqual(m.get(3)?.get('CAD'), { in: 0, out: 300 });
});

// ---------------- buildPaybacks ----------------

test('buildPaybacks merges tagged transfers and settlements with source tags', () => {
  const rows = [
    row({ counterpartyContactId: 7, partnerShare: 0, amount: 5000, date: '2025-07-28', merchant: 'Cash received', txnId: 1045 }),
    row({ counterpartyContactId: 7, partnerShare: -50, amount: -100 }), // shared — not a payback
  ];
  const settlements: RawSettlementForPayback[] = [
    { contactId: 7, currency: 'CAD', direction: 'partner_paid_me', amount: 300, settledDate: '2026-02-01', note: 'cash' },
  ];
  const pb = buildPaybacks(rows, settlements);
  assert.equal(pb.length, 2);
  assert.deepEqual(pb.find((p) => p.source === 'transfer'), {
    source: 'transfer', date: '2025-07-28', amount: 5000, currency: 'CAD',
    direction: 'partner_paid_me', note: 'Cash received', txnId: 1045,
  });
  assert.deepEqual(pb.find((p) => p.source === 'settlement'), {
    source: 'settlement', date: '2026-02-01', amount: 300, currency: 'CAD',
    direction: 'partner_paid_me', note: 'cash', txnId: null,
  });
});

// ---------------- buildFairnessByContact ----------------

test('buildFairnessByContact separates Alex from Dad — no conflation', () => {
  const rows: SharedTxnRow[] = [
    // Alex 50/50 shared expense: I paid 18,811.58 of partner share total across rows.
    row({ ownershipType: 'me', ownershipContactId: null, amount: -37623.16, myShare: -18811.58, partnerShare: -18811.58, currency: 'CAD' }),
    // Alex inbound transfer (the $7k + more): pure transfer, partnerShare 0.
    row({ ownershipType: 'me', counterpartyContactId: 7, amount: 8425, myShare: 0, partnerShare: 0, currency: 'CAD', date: '2025-07-28' }),
    // Dad partner-split row (100% Dad): ownershipType contact.
    row({ ownershipType: 'contact', ownershipContactId: 3, amount: -640.56, myShare: 0, partnerShare: -640.56, currency: 'CAD' }),
  ];
  const settlements: SettlementTotals[] = [
    { contactId: 3, currency: 'CAD', iPaid: 0, partnerPaid: 11198.30 },
  ];
  const raw: RawSettlementForPayback[] = [
    { contactId: 3, currency: 'CAD', direction: 'partner_paid_me', amount: 11198.30, settledDate: '2024-11-21', note: 'NORTHVUE' },
  ];
  const meta = new Map([
    [7, { name: 'Alex', isPartner: true }],
    [3, { name: 'Dad', isPartner: false }],
  ]);
  const contacts = buildFairnessByContact(
    rows, settlements, raw, '2026-06-01', '2026-07-01',
    { partnerContactIds: new Set([7]) }, meta,
  );

  const alex = contacts.find((c) => c.contactId === 7);
  const dad = contacts.find((c) => c.contactId === 3);
  assert.ok(alex && dad);
  // Alex: -partnerShareTotal (+18,811.58) + transfer (out - in = -8425) = 10,386.58
  assert.equal(Math.round((alex.byCurrency[0].balance) * 100) / 100, 10386.58);
  assert.equal(alex.isPartner, true);
  // Dad: -partnerShareTotal (+640.56) + (iPaid - partnerPaid = -11,198.30) = -10,557.74
  assert.equal(Math.round((dad.byCurrency[0].balance) * 100) / 100, -10557.74);
  // Alex's $8,425 transfer is not in Dad's bucket and vice-versa.
  assert.equal(alex.paybacks.length, 1);
  assert.equal(alex.paybacks[0].source, 'transfer');
  assert.equal(dad.paybacks.length, 1);
  assert.equal(dad.paybacks[0].source, 'settlement');
});

test('buildFairnessByContact routes unlabeled splits to Unassigned when no sole partner', () => {
  const rows: SharedTxnRow[] = [
    row({ ownershipType: 'me', ownershipContactId: null, amount: -100, myShare: -50, partnerShare: -50, currency: 'CAD' }),
  ];
  const contacts = buildFairnessByContact(
    rows, [], [], '2026-06-01', '2026-07-01',
    { partnerContactIds: new Set([7, 9]) }, new Map(),
  );
  assert.equal(contacts.length, 1);
  assert.equal(contacts[0].contactId, null);
  assert.equal(contacts[0].contactName, 'Unassigned');
});

// ---------------- buildFairnessMonthlyByContact ----------------

test('buildFairnessMonthlyByContact keys trend per contact', () => {
  const rows: SharedTxnRow[] = [
    row({ ownershipType: 'me', amount: -100, myShare: -50, partnerShare: -50, date: '2026-01-15', currency: 'CAD' }),
    row({ ownershipType: 'contact', ownershipContactId: 3, amount: -200, myShare: 0, partnerShare: -200, date: '2026-01-20', currency: 'CAD' }),
  ];
  const meta = new Map([[7, { name: 'Alex', isPartner: true }], [3, { name: 'Dad', isPartner: false }]]);
  const out = buildFairnessMonthlyByContact(rows, [], { partnerContactIds: new Set([7]) }, meta);
  const alex = out.find((c) => c.contactId === 7);
  const dad = out.find((c) => c.contactId === 3);
  assert.equal(alex?.points[0].partnerShare, -50);
  assert.equal(dad?.points[0].partnerShare, -200);
});

// ---------------- excludeNonPartnerInflows forwards through the per-contact delegate ----------------

test('buildFairnessByContact: forwards excludeNonPartnerInflows so #375 still drops non-partner inflows within a bucket', () => {
  // #375 filters by COUNTERPARTY partner-membership (who paid in), which is
  // orthogonal to the ownership-contact bucketing. A row owned by contact 3 whose
  // counterparty is a non-partner (or null) is a reimbursement/side-income inflow
  // and must still drop when the toggle is on.
  const rows: SharedTxnRow[] = [
    // Owned by contact 3, partner counterparty (7) — kept.
    row({ ownershipType: 'contact', ownershipContactId: 3, amount: 200, myShare: 0, partnerShare: 200, counterpartyContactId: 7 }),
    // Owned by contact 3, non-partner counterparty (null) — a positive inflow; dropped when toggle on.
    row({ ownershipType: 'contact', ownershipContactId: 3, amount: 50, myShare: 0, partnerShare: 50, counterpartyContactId: null }),
  ];
  const meta = new Map([
    [7, { name: 'Alex', isPartner: true }],
    [3, { name: 'Dad', isPartner: false }],
  ]);
  const on = buildFairnessByContact(
    rows, [], [], '2026-06-01', '2026-07-01',
    { partnerContactIds: new Set([7]), excludeNonPartnerInflows: true },
    meta,
  );
  const dadOn = on.find((c) => c.contactId === 3);
  assert.ok(dadOn);
  // Only the partner-counterparty row survives the toggle.
  assert.equal(dadOn.byCurrency[0].sharedTransactionCount, 1);
  assert.equal(dadOn.byCurrency[0].partnerShareTotal, 200);

  const off = buildFairnessByContact(
    rows, [], [], '2026-06-01', '2026-07-01',
    { partnerContactIds: new Set([7]), excludeNonPartnerInflows: false },
    meta,
  );
  const dadOff = off.find((c) => c.contactId === 3);
  assert.ok(dadOff);
  // Toggle off: both rows count.
  assert.equal(dadOff.byCurrency[0].sharedTransactionCount, 2);
  assert.equal(dadOff.byCurrency[0].partnerShareTotal, 250);
});

// ---------------- buildSettlementRecommendationByContact ----------------

test('buildSettlementRecommendationByContact derives per-contact recs', () => {
  const contacts = [
    { contactId: 7, contactName: 'Alex', isPartner: true, paybacks: [],
      byCurrency: [{ currency: 'CAD', balance: 10386.58, direction: 'partner_owes_me' } as never] },
  ];
  const recs = buildSettlementRecommendationByContact(contacts as never);
  assert.equal(recs[0].contactId, 7);
  assert.equal(recs[0].recommendations[0].direction, 'partner_pays_you');
  assert.equal(recs[0].recommendations[0].amount, 10386.58);
});

// ---------------- selectBalanceRows: which transfers are debt ----------------

const people = new Map([
  [7, { name: 'Robin', isPartner: true, loanDefault: false }],
  [3, { name: 'Sam', isPartner: false, loanDefault: false }],
  [4, { name: 'Lee', isPartner: false, loanDefault: true }],
  [8, { name: 'A Client Inc.', isPartner: false, loanDefault: false }],
]);

/** A transfer to or from a contact: no split, so partnerShare is 0. */
function transfer(p: Partial<SharedTxnRow>): SharedTxnRow {
  return row({ myShare: 0, partnerShare: 0, ...p });
}

function countedIds(rows: SharedTxnRow[]): number[] {
  return selectBalanceRows(rows, people).map((r) => r.txnId);
}

test("selectBalanceRows: a partner's untagged transfers count, another contact's do not", () => {
  assert.deepEqual(
    countedIds([
      transfer({ txnId: 1, counterpartyContactId: 7, amount: 300 }),
      transfer({ txnId: 2, counterpartyContactId: 3, amount: 300 }),
      // Income from a client is not a debt to the client.
      transfer({ txnId: 3, counterpartyContactId: 8, amount: 9000 }),
      transfer({ txnId: 4, counterpartyContactId: null, amount: 300 }),
    ]),
    [1],
  );
});

test("selectBalanceRows: another contact's transfers follow the role, then the loan default", () => {
  assert.deepEqual(
    countedIds([
      transfer({ txnId: 1, counterpartyContactId: 3, amount: -500, counterpartyRole: 'loan' }),
      transfer({ txnId: 2, counterpartyContactId: 3, amount: 200, counterpartyRole: 'repayment' }),
      transfer({ txnId: 3, counterpartyContactId: 3, amount: -90, counterpartyRole: 'purchase' }),
      transfer({ txnId: 4, counterpartyContactId: 4, amount: -80 }),
      transfer({ txnId: 5, counterpartyContactId: 4, amount: -70, counterpartyRole: 'gift' }),
    ]),
    [1, 2, 4],
  );
});

test('selectBalanceRows: a role that says a partner transfer is no repayment takes it out, rent stays in', () => {
  assert.deepEqual(
    countedIds([
      transfer({ txnId: 1, counterpartyContactId: 7, amount: 300, counterpartyRole: 'gift' }),
      transfer({ txnId: 2, counterpartyContactId: 7, amount: 1000, counterpartyRole: 'rent' }),
    ]),
    [2],
  );
});

test('selectBalanceRows: both legs of a cancelled e-transfer are dropped', () => {
  assert.deepEqual(
    countedIds([
      transfer({ txnId: 1, counterpartyContactId: 4, amount: -80, merchantRaw: 'E-TRANSFER SENT LEE QW3RTY' }),
      transfer({ txnId: 2, counterpartyContactId: 4, amount: 80, merchantRaw: 'E-TRANSFER CANCEL LEE QW3RTY' }),
      transfer({ txnId: 3, counterpartyContactId: 4, amount: -25, merchantRaw: 'E-TRANSFER SENT LEE ZX9CVB' }),
    ]),
    [3],
  );
});

test('selectBalanceRows: a split row is kept whatever its counterparty', () => {
  assert.deepEqual(countedIds([row({ txnId: 1, counterpartyContactId: 8 })]), [1]);
});

test('buildFairnessByContact lists only people with a debt, at the figure the loan ledger gives', () => {
  const contacts = buildFairnessByContact(
    [
      row({ txnId: 1, amount: -100, myShare: -50, partnerShare: -50 }),
      transfer({ txnId: 2, counterpartyContactId: 7, amount: 20 }),
      transfer({ txnId: 3, counterpartyContactId: 8, amount: 9000 }),
      transfer({ txnId: 4, counterpartyContactId: 3, amount: -500, counterpartyRole: 'loan' }),
      transfer({ txnId: 5, counterpartyContactId: 3, amount: -7000 }),
    ],
    [], [], '2026-06-01', '2026-07-01', { partnerContactIds: new Set([7]) }, people,
  );
  assert.deepEqual(
    contacts.map((c) => [c.contactName, c.byCurrency[0].balance]),
    [['Robin', 30], ['Sam', 500]],
  );
  // The payback list shows what the balance counts, no more.
  assert.deepEqual(contacts[1].paybacks.map((p) => p.txnId), [4]);
});

test("buildFairnessMonthlyByContact ends on the headline balance, loans included", () => {
  const rows = [
    row({ txnId: 1, date: '2026-01-10', amount: -100, myShare: -50, partnerShare: -50 }),
    transfer({ txnId: 2, date: '2026-02-10', counterpartyContactId: 7, amount: 20 }),
    transfer({ txnId: 3, date: '2026-01-10', counterpartyContactId: 3, amount: -500, counterpartyRole: 'loan' }),
    transfer({ txnId: 4, date: '2026-02-10', counterpartyContactId: 3, amount: 120, counterpartyRole: 'repayment' }),
    transfer({ txnId: 5, date: '2026-02-10', counterpartyContactId: 8, amount: 9000 }),
  ];
  const monthly = buildFairnessMonthlyByContact(rows, [], { partnerContactIds: new Set([7]) }, people);
  assert.deepEqual(
    monthly.map((c) => [c.contactName, c.points.at(-1)?.cumulativeBalance]),
    [['Robin', 30], ['Sam', 380]],
  );
});
