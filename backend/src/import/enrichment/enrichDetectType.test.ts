import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runDetectTypeStage } from './detectTypeStage';

test('refund: narrative says refund + positive amount', () => {
  const signals = runDetectTypeStage({
    merchantRaw: 'AMAZON.COM REFUND',
    merchantClean: 'AMAZON.COM REFUND',
    amount: 42.0,
  });
  assert.equal(signals[0].fields.txnType, 'refund');
  assert.equal(signals[0].confidence, 'high');
});

test('transfer: narrative says transfer + opposite signs handled', () => {
  const out = runDetectTypeStage({
    merchantRaw: 'TRANSFER TO CHEQUING',
    merchantClean: 'TRANSFER TO CHEQUING',
    amount: -500,
  });
  assert.equal(out[0].fields.txnType, 'transfer');
});

test('payment: narrative says online payment + positive', () => {
  const out = runDetectTypeStage({
    merchantRaw: 'ONLINE PAYMENT THANK YOU',
    merchantClean: 'ONLINE PAYMENT THANK YOU',
    amount: 1200,
  });
  assert.equal(out[0].fields.txnType, 'payment');
});

test('fee: narrative says annual fee', () => {
  const out = runDetectTypeStage({
    merchantRaw: 'ANNUAL FEE',
    merchantClean: 'ANNUAL FEE',
    amount: -120,
  });
  assert.equal(out[0].fields.txnType, 'fee');
});

test('interest: interest charge narrative', () => {
  const out = runDetectTypeStage({
    merchantRaw: 'INTEREST CHARGE ON PURCHASES',
    merchantClean: 'INTEREST CHARGE ON PURCHASES',
    amount: -15.5,
  });
  assert.equal(out[0].fields.txnType, 'interest');
});

test('reward: cash back / reward narrative', () => {
  const out = runDetectTypeStage({
    merchantRaw: 'CASH BACK REWARD',
    merchantClean: 'CASH BACK REWARD',
    amount: 25,
  });
  assert.equal(out[0].fields.txnType, 'reward');
});

test('purchase: default when nothing else matches and negative', () => {
  const out = runDetectTypeStage({
    merchantRaw: 'STARBUCKS',
    merchantClean: 'STARBUCKS',
    amount: -6.5,
  });
  assert.equal(out[0].fields.txnType, 'purchase');
  assert.equal(out[0].confidence, 'medium');
});

test('unknown: positive amount with no narrative cue', () => {
  const out = runDetectTypeStage({
    merchantRaw: 'JOE COFFEE',
    merchantClean: 'JOE COFFEE',
    amount: 100,
  });
  assert.equal(out[0].fields.txnType, 'unknown');
});

// === Wealthsimple narrative patterns ===
// These were added when the bundle importer started routing the same
// descriptions through the regular /upload path. Each test guards against
// regression to the pre-PR-#59 behavior where every negative-amount WS row
// defaulted to 'purchase' and bloated the dashboard totalSpend metric.

test('payment: pre-authorized debit to a card (AFT_OUT narrative)', () => {
  // Was asserted as `transfer` until the card-network rule was added above the
  // broad transfer pattern. Paying down a credit-card balance is a payment,
  // not internal money movement — and the identical event on the card side of
  // the ledger has always been typed `payment`, so the two legs disagreed.
  const out = runDetectTypeStage({
    merchantRaw: 'Pre-authorized Debit to AMEX BILL PYMT',
    merchantClean: 'Pre-authorized Debit to AMEX BILL PYMT',
    amount: -2959.34,
  });
  assert.equal(out[0].fields.txnType, 'payment');
});

test('transfer: pre-authorized credit', () => {
  const out = runDetectTypeStage({
    merchantRaw: 'Pre-authorized Credit from EMPLOYER',
    merchantClean: 'Pre-authorized Credit from EMPLOYER',
    amount: 5000,
  });
  assert.equal(out[0].fields.txnType, 'transfer');
});

test('transfer: cash sent (P2P_SENT narrative)', () => {
  const out = runDetectTypeStage({
    merchantRaw: 'Cash sent',
    merchantClean: 'Cash sent',
    amount: -2500,
  });
  assert.equal(out[0].fields.txnType, 'transfer');
});

test('transfer: cash received (P2P_RECEIVED narrative)', () => {
  const out = runDetectTypeStage({
    merchantRaw: 'Cash received',
    merchantClean: 'Cash received',
    amount: 100,
  });
  assert.equal(out[0].fields.txnType, 'transfer');
});

test('income: direct deposit from a non-member payer (ADAMS GREENE, shares surname only)', () => {
  // Was historically 'transfer' (AFT_IN); reclassified to 'income' 2026-06-01.
  // "ADAMS GREENE" shares the "ADAMS" surname with member "Connor Adams" but is
  // not a full member-name match, so it is external income — not a self
  // transfer. Prod merchant_raw is truncated at 35 chars (no usable corp
  // marker), so the discriminator is household-member own-name exclusion.
  const out = runDetectTypeStage({
    merchantRaw: 'Direct deposit from ADAMS GREENE HO',
    merchantClean: 'Direct deposit from ADAMS GREENE HO',
    amount: 207.4,
    ownerNames: ['Connor Adams', 'LingLing'],
  });
  assert.equal(out[0].fields.txnType, 'income');
});

test('fee: subscription fee paid for period', () => {
  const out = runDetectTypeStage({
    merchantRaw: 'Subscription fee paid for period 2025-01-01 to 2025-01-31',
    merchantClean: 'Subscription fee paid for period 2025-01-01 to 2025-01-31',
    amount: -10,
  });
  assert.equal(out[0].fields.txnType, 'fee');
});

test('fee: staking reward fee', () => {
  const out = runDetectTypeStage({
    merchantRaw: 'Fee paid on DOT-Polkadot staking reward fee',
    merchantClean: 'Fee paid on DOT-Polkadot staking reward fee',
    amount: -0.05,
  });
  assert.equal(out[0].fields.txnType, 'fee');
});

test('investment: bought N shares (BUY narrative)', () => {
  const out = runDetectTypeStage({
    merchantRaw: 'XEQT - iShares Core Equity ETF Portfolio: Bought 0.0666 shares (executed at 2025-04-04)',
    merchantClean: 'XEQT - iShares Core Equity ETF Portfolio: Bought 0.0666 shares (executed at 2025-04-04)',
    amount: -2500,
  });
  assert.equal(out[0].fields.txnType, 'investment');
});

test('investment: sold N shares (SELL narrative)', () => {
  const out = runDetectTypeStage({
    merchantRaw: 'XEQT - iShares Core Equity ETF Portfolio: Sold 187.4063 shares at $40.02 per share (executed at 2025-12-31)',
    merchantClean: 'XEQT - iShares Core Equity ETF Portfolio: Sold 187.4063 shares at $40.02 per share (executed at 2025-12-31)',
    amount: 7500.51,
  });
  assert.equal(out[0].fields.txnType, 'investment');
});

test('dividend: cash dividend distribution (DIV narrative)', () => {
  const out = runDetectTypeStage({
    merchantRaw: 'XEQT - iShares Core Equity ETF Portfolio: Cash dividend distribution, received on 2026-01-05',
    merchantClean: 'XEQT - iShares Core Equity ETF Portfolio: Cash dividend distribution, received on 2026-01-05',
    amount: 146.47,
  });
  assert.equal(out[0].fields.txnType, 'dividend');
});

test('interest: stock lending monthly interest', () => {
  const out = runDetectTypeStage({
    merchantRaw: 'Stock lending monthly interest payment',
    merchantClean: 'Stock lending monthly interest payment',
    amount: 0.01,
  });
  assert.equal(out[0].fields.txnType, 'interest');
});

// === Bug-driven additions from 2026-05-23 prod audit ===
// 506 of 1391 prod txns landed as 'unknown'. These tests cover the patterns
// that were missing (crypto staking rewards/fees, stock-lending loan
// termination, WS chequing transfers) plus the dividend sign bug where
// negative-amount cash dividends fell through to 'purchase'.

test('reward: crypto staking rewards earned (negative-amount WS narrative)', () => {
  const out = runDetectTypeStage({
    merchantRaw: '0.0015954570 of DOT rewards earned',
    merchantClean: '0.0015954570 of DOT rewards earned',
    amount: -0.012,
  });
  assert.equal(out[0].fields.txnType, 'reward');
});

test('reward: ETH rewards earned', () => {
  const out = runDetectTypeStage({
    merchantRaw: '0.0000214112 of ETH rewards earned',
    merchantClean: '0.0000214112 of ETH rewards earned',
    amount: -0.08,
  });
  assert.equal(out[0].fields.txnType, 'reward');
});

test('fee: staking reward fee without trailing "fee" (Fee paid on X staking reward:)', () => {
  const out = runDetectTypeStage({
    merchantRaw: 'Fee paid on DOT-Polkadot staking reward: 0.0005020227',
    merchantClean: 'Fee paid on DOT-Polkadot staking reward: 0.0005020227',
    amount: -0.004,
  });
  assert.equal(out[0].fields.txnType, 'fee');
});

test('investment: stock-lending loan terminated', () => {
  const out = runDetectTypeStage({
    merchantRaw: 'DOO - BRP Inc: Loan of 3.0000 shares terminated (executed at 2025-10-10)',
    merchantClean: 'DOO - BRP Inc: Loan of 3.0000 shares terminated (executed at 2025-10-10)',
    amount: 0,
  });
  assert.equal(out[0].fields.txnType, 'investment');
});

test('investment: stock-lending loan created (counterpart of terminated)', () => {
  const out = runDetectTypeStage({
    merchantRaw: 'XEQT - iShares Core Equity ETF Portfolio: Loan of 2.0000 shares created (executed at 2026-01-21)',
    merchantClean: 'XEQT - iShares Core Equity ETF Portfolio: Loan of 2.0000 shares created (executed at 2026-01-21)',
    amount: 0,
  });
  assert.equal(out[0].fields.txnType, 'investment');
});

test('transfer: WS chequing "From chequing account"', () => {
  const out = runDetectTypeStage({
    merchantRaw: 'From chequing account',
    merchantClean: 'From chequing account',
    amount: 500,
  });
  assert.equal(out[0].fields.txnType, 'transfer');
});

test('transfer: bare "Deposit" narrative + positive amount', () => {
  const out = runDetectTypeStage({
    merchantRaw: 'Deposit',
    merchantClean: 'Deposit',
    amount: 200,
  });
  assert.equal(out[0].fields.txnType, 'transfer');
});

test('dividend: negative-amount cash dividend distribution (WS sign bug)', () => {
  // Regression for 2026-05-23 finding: ~20 VFV/XEQT/DOO "Cash dividend
  // distribution" rows imported with negative amount fell through to
  // 'purchase' because the rule required positive sign. The literal phrase
  // is unambiguous; sign should not gate it.
  const out = runDetectTypeStage({
    merchantRaw: 'VFV - Vanguard S&P 500 Index ETF: Cash dividend distribution, received on 2025-10-07',
    merchantClean: 'VFV - Vanguard S&P 500 Index ETF: Cash dividend distribution, received on 2025-10-07',
    amount: -42.17,
  });
  assert.equal(out[0].fields.txnType, 'dividend');
});

test('investment: WS active "Shares on loan" state record', () => {
  // Distinct from "Loan of X shares terminated/created" — this is the
  // ongoing-state ledger entry while shares are out on loan.
  const out = runDetectTypeStage({
    merchantRaw: 'XEQT - iShares Core Equity ETF Portfolio: 2.0000 Shares on loan (executed at 2025-09-10)',
    merchantClean: 'XEQT - iShares Core Equity ETF Portfolio: 2.0000 Shares on loan (executed at 2025-09-10)',
    amount: 0,
  });
  assert.equal(out[0].fields.txnType, 'investment');
});

test('investment: WS "Staked X of TOKEN" crypto staking initiation', () => {
  const out = runDetectTypeStage({
    merchantRaw: 'Staked 0.0544286100 of ETH-Ethereum',
    merchantClean: 'Staked 0.0544286100 of ETH-Ethereum',
    amount: 0,
  });
  assert.equal(out[0].fields.txnType, 'investment');
});

// === Income detection (2026-06-01) ===
// Employer payroll / external direct deposits must classify as 'income', not
// 'transfer'. The hard part: prod merchant_raw is truncated at 35 chars, so
// "Direct deposit from ADAMS GREENE HO" (income) and "Direct deposit from ADAMS
// CONNOR DO" (a self-deposit from the account owner's own name) are both
// marker-less name strings. The discriminator is own-name exclusion against the
// household members' names — money via the direct-deposit/payroll rail from
// someone who is NOT you is income; from your own name it is a self transfer.

const HH_MEMBERS = ['Connor Adams', 'LingLing'];

test('income: direct deposit from an external company (CDG LABS INC)', () => {
  const out = runDetectTypeStage({
    merchantRaw: 'Direct deposit from CDG LABS INC',
    merchantClean: 'Direct deposit from CDG LABS INC',
    amount: 10726.4,
    ownerNames: HH_MEMBERS,
  });
  assert.equal(out[0].fields.txnType, 'income');
  assert.equal(out[0].confidence, 'high');
});

test('transfer: direct deposit from the account owner\'s own name is a self-deposit, not income', () => {
  // "ADAMS CONNOR" is member "Connor Adams" surname-first — a full member-name
  // match — so it stays a transfer even though it rides the direct-deposit rail.
  const out = runDetectTypeStage({
    merchantRaw: 'Direct deposit from ADAMS CONNOR DO',
    merchantClean: 'Direct deposit from ADAMS CONNOR DO',
    amount: 3977.31,
    ownerNames: HH_MEMBERS,
  });
  assert.equal(out[0].fields.txnType, 'transfer');
});

test('income: explicit payroll narrative', () => {
  const out = runDetectTypeStage({
    merchantRaw: 'PAYROLL DEPOSIT',
    merchantClean: 'PAYROLL DEPOSIT',
    amount: 3200,
    ownerNames: HH_MEMBERS,
  });
  assert.equal(out[0].fields.txnType, 'income');
});

test('income: explicit salary narrative', () => {
  const out = runDetectTypeStage({
    merchantRaw: 'ACME CORP SALARY',
    merchantClean: 'ACME CORP SALARY',
    amount: 4100,
    ownerNames: HH_MEMBERS,
  });
  assert.equal(out[0].fields.txnType, 'income');
});

test('income: direct deposit is income even without owner names (default external)', () => {
  const out = runDetectTypeStage({
    merchantRaw: 'Direct deposit from CDG LABS INC',
    merchantClean: 'Direct deposit from CDG LABS INC',
    amount: 10726.4,
  });
  assert.equal(out[0].fields.txnType, 'income');
});

test('transfer: negative-amount direct deposit is not income (positive-only guard)', () => {
  const out = runDetectTypeStage({
    merchantRaw: 'Direct deposit from CDG LABS INC',
    merchantClean: 'Direct deposit from CDG LABS INC',
    amount: -10726.4,
    ownerNames: HH_MEMBERS,
  });
  assert.equal(out[0].fields.txnType, 'transfer');
});

test('transfer: direct deposit from an own-account word stays transfer', () => {
  const out = runDetectTypeStage({
    merchantRaw: 'Direct deposit from chequing account',
    merchantClean: 'Direct deposit from chequing account',
    amount: 500,
    ownerNames: HH_MEMBERS,
  });
  assert.equal(out[0].fields.txnType, 'transfer');
});

test('transfer: Interac e-Transfer Received is a transfer, not income', () => {
  const out = runDetectTypeStage({
    merchantRaw: 'Interac e-Transfer® Received',
    merchantClean: 'Interac e-Transfer Received',
    amount: 1500,
    ownerNames: HH_MEMBERS,
  });
  assert.equal(out[0].fields.txnType, 'transfer');
});

test('unknown: positive investment "Contribution" is not income', () => {
  const out = runDetectTypeStage({
    merchantRaw: 'Contribution (executed at 2025-12-18)',
    merchantClean: 'Contribution (executed at 2025-12-18)',
    amount: 9000,
    ownerNames: HH_MEMBERS,
  });
  assert.equal(out[0].fields.txnType, 'unknown');
});

// === RBC internal-transfer patterns (2026-06-01) ===
// RBC business statements describe internal transfers with narratives that do
// NOT match the existing "transfer to/from/in/out" regex, so they fell through
// to 'purchase'. These tests pin the targeted patterns added for Fix 1.

test('transfer: RBC "Online transfer sent" is a transfer (not a purchase)', () => {
  // RBC chequing → WS: "Online transfer sent - 6113 Connor Adams"
  const out = runDetectTypeStage({
    merchantRaw: 'Online transfer sent - 6113 Connor Adams',
    merchantClean: 'Online transfer sent - 6113 Connor Adams',
    amount: -7000,
  });
  assert.equal(out[0].fields.txnType, 'transfer');
  assert.equal(out[0].confidence, 'high');
});

test('transfer: RBC "Investment WS Investments" (Wealthsimple funding) is a transfer', () => {
  // RBC → Wealthsimple investment funding: unambiguously internal money movement.
  const out = runDetectTypeStage({
    merchantRaw: 'Investment WS Investments',
    merchantClean: 'Investment WS Investments',
    amount: -7000,
  });
  assert.equal(out[0].fields.txnType, 'transfer');
  assert.equal(out[0].confidence, 'high');
});

test('NOT transfer: "Misc Payment CDG LABS INC" stays non-transfer (income-eligible)', () => {
  // Corporate revenue inflow must NOT be classified as transfer.
  // Mis-tagging it would exclude it from income reporting.
  const out = runDetectTypeStage({
    merchantRaw: 'Misc Payment CDG LABS INC',
    merchantClean: 'Misc Payment CDG LABS INC',
    amount: 5000,
    ownerNames: HH_MEMBERS,
  });
  assert.notEqual(out[0].fields.txnType, 'transfer');
});

test('purchase: a normal coffee purchase still classifies as purchase', () => {
  // Regression guard: adding RBC patterns must not affect the purchase fallback.
  const out = runDetectTypeStage({
    merchantRaw: 'TIM HORTONS #1234',
    merchantClean: 'Tim Hortons',
    amount: -3.75,
  });
  assert.equal(out[0].fields.txnType, 'purchase');
});

// === Additional internal-money-movement patterns (2026-06-03) ===
// Common bank narratives for account-to-account transfers and credit-card /
// loan bill payments that did NOT match any existing PATTERN and so fell
// through to the negative-default 'purchase' (or positive 'unknown'),
// inflating dashboard totalSpend. Each phrase below is unambiguous regardless
// of sign — these are exclusively internal money movement, never spend.

test('transfer: "ONLINE BANKING TRANSFER - 9865" is a transfer', () => {
  const out = runDetectTypeStage({
    merchantRaw: 'ONLINE BANKING TRANSFER - 9865',
    merchantClean: 'ONLINE BANKING TRANSFER - 9865',
    amount: -2447.88,
  });
  assert.equal(out[0].fields.txnType, 'transfer');
});

test('transfer: "Sent money to <person>" is a transfer', () => {
  const out = runDetectTypeStage({
    merchantRaw: 'Sent money to Connor Adams',
    merchantClean: 'Sent money to Connor Adams',
    amount: -5000,
  });
  assert.equal(out[0].fields.txnType, 'transfer');
});

test('transfer: "Received money from <X>" is a transfer', () => {
  const out = runDetectTypeStage({
    merchantRaw: 'Received money from RBC Bank (Georgi)',
    merchantClean: 'Received money from RBC Bank (Georgi)',
    amount: 41024.86,
  });
  assert.equal(out[0].fields.txnType, 'transfer');
});

test('transfer: "Topped up account" is a transfer', () => {
  const out = runDetectTypeStage({
    merchantRaw: 'Topped up account',
    merchantClean: 'Topped up account',
    amount: 25758,
  });
  assert.equal(out[0].fields.txnType, 'transfer');
});

test('payment: "ONLINE BANKING PAYMENT - 3380 BMO MASTERCD" is a payment', () => {
  const out = runDetectTypeStage({
    merchantRaw: 'ONLINE BANKING PAYMENT - 3380 BMO MASTERCD',
    merchantClean: 'ONLINE BANKING PAYMENT - 3380 BMO MASTERCD',
    amount: -9351.93,
  });
  assert.equal(out[0].fields.txnType, 'payment');
});

test('payment: "Online bill payment for CIBC MASTERCARD" is a payment', () => {
  const out = runDetectTypeStage({
    merchantRaw: 'Online bill payment for CIBC MASTERCARD ...',
    merchantClean: 'Online bill payment for CIBC MASTERCARD ...',
    amount: -4049,
  });
  assert.equal(out[0].fields.txnType, 'payment');
});

test('payment: "MISC PAYMENT AMEX BILL PYMT" is a payment', () => {
  const out = runDetectTypeStage({
    merchantRaw: 'MISC PAYMENT AMEX BILL PYMT',
    merchantClean: 'MISC PAYMENT AMEX BILL PYMT',
    amount: -64163.96,
  });
  assert.equal(out[0].fields.txnType, 'payment');
});

test('GUARD: normal purchase "TIM HORTONS #123" stays purchase', () => {
  const out = runDetectTypeStage({
    merchantRaw: 'TIM HORTONS #123',
    merchantClean: 'TIM HORTONS #123',
    amount: -4.5,
  });
  assert.equal(out[0].fields.txnType, 'purchase');
});

test('GUARD: "E-TRANSFER SENT BET365" stays purchase (not over-broadened)', () => {
  // Intentionally NOT reclassified — bare "e-transfer sent" is ambiguous
  // (gambling deposits, paying a person for goods), so it is deferred.
  const out = runDetectTypeStage({
    merchantRaw: 'E-TRANSFER SENT BET365',
    merchantClean: 'E-TRANSFER SENT BET365',
    amount: -100,
  });
  assert.equal(out[0].fields.txnType, 'purchase');
});

// === Government benefit income + WS deposit/correction (2026-06-06) ===
// Net-spend audit: these positive inflows carried txnType='unknown' and, before
// the classifier harden, deflated net spend via the 'credit' bucket. Government
// benefits are external INCOME; Wealthsimple "Deposit (executed)" / "Cash
// correction" are internal account funding (TRANSFER).

test('income: EI CANADA government benefit deposit', () => {
  const out = runDetectTypeStage({
    merchantRaw: 'EI CANADA',
    merchantClean: 'EI CANADA',
    amount: 2000,
    ownerNames: HH_MEMBERS,
  });
  assert.equal(out[0].fields.txnType, 'income');
  assert.equal(out[0].confidence, 'high');
});

test('income: employment insurance benefit', () => {
  const out = runDetectTypeStage({
    merchantRaw: 'EMPLOYMENT INSURANCE BENEFIT',
    merchantClean: 'EMPLOYMENT INSURANCE BENEFIT',
    amount: 638,
    ownerNames: HH_MEMBERS,
  });
  assert.equal(out[0].fields.txnType, 'income');
});

test('income: CRA "Canada PRO" benefit deposit', () => {
  const out = runDetectTypeStage({
    merchantRaw: 'CANADA PRO DEPOSIT',
    merchantClean: 'CANADA PRO DEPOSIT',
    amount: 257.5,
    ownerNames: HH_MEMBERS,
  });
  assert.equal(out[0].fields.txnType, 'income');
});

test('income: GST/HST credit', () => {
  const out = runDetectTypeStage({
    merchantRaw: 'CANADA GST/HST CREDIT',
    merchantClean: 'CANADA GST/HST CREDIT',
    amount: 122,
    ownerNames: HH_MEMBERS,
  });
  assert.equal(out[0].fields.txnType, 'income');
});

test('GUARD: "CANADA GOOSE" purchase is not a government benefit', () => {
  // The brand shares the "canada" prefix; the benefit regex must require a
  // specific benefit word after "canada", so a clothing purchase stays purchase.
  const out = runDetectTypeStage({
    merchantRaw: 'CANADA GOOSE #12 TORONTO',
    merchantClean: 'Canada Goose',
    amount: -850,
    ownerNames: HH_MEMBERS,
  });
  assert.equal(out[0].fields.txnType, 'purchase');
});

test('transfer: WS "Deposit (executed at ...)" is a transfer', () => {
  const out = runDetectTypeStage({
    merchantRaw: 'Deposit (executed at 2026-03-17)',
    merchantClean: 'Deposit (executed at 2026-03-17)',
    amount: 6000,
  });
  assert.equal(out[0].fields.txnType, 'transfer');
});

test('transfer: WS "Cash correction (executed at ...)" is a transfer', () => {
  const out = runDetectTypeStage({
    merchantRaw: 'Cash correction (executed at 2026-02-05)',
    merchantClean: 'Cash correction (executed at 2026-02-05)',
    amount: 2525,
  });
  assert.equal(out[0].fields.txnType, 'transfer');
});

test('GUARD: WS "Contribution (executed at ...)" stays unknown (deposit pattern must not swallow it)', () => {
  const out = runDetectTypeStage({
    merchantRaw: 'Contribution (executed at 2025-12-18)',
    merchantClean: 'Contribution (executed at 2025-12-18)',
    amount: 9000,
    ownerNames: HH_MEMBERS,
  });
  assert.equal(out[0].fields.txnType, 'unknown');
});

// === Spend-inflation fix (2026-06-08) ===
// 37 transactions ($46K) over 6 months were misclassified as 'purchase' —
// WS Cash withdrawals, e-transfers to own WS account, gold/investment buys,
// and loan interest. These patterns are unambiguous; generic ATM withdrawals
// and person-to-person e-transfers remain deliberately deferred.

test('transfer: WS Cash "Withdrawal (executed at YYYY-MM-DD)" is a transfer', () => {
  const out = runDetectTypeStage({
    merchantRaw: 'Withdrawal (executed at 2026-03-18)',
    merchantClean: 'Withdrawal (executed at 2026-03-18)',
    amount: -10960.52,
  });
  assert.equal(out[0].fields.txnType, 'transfer');
});

test('transfer: e-transfer to own Wealthsimple Cash account', () => {
  const out = runDetectTypeStage({
    merchantRaw: 'E-TRANSFER SENT WEALTHSIMPLE CASH 93LJEX',
    merchantClean: 'E-TRANSFER SENT WEALTHSIMPLE CASH 93LJEX',
    amount: -1000,
  });
  assert.equal(out[0].fields.txnType, 'transfer');
});

test('investment: WS physically-backed gold purchase', () => {
  const out = runDetectTypeStage({
    merchantRaw: 'GOLD - Physically backed gold: Bought 0.4769 ounces at $7266.17 per ounce (executed at 2026-03-05)',
    merchantClean: 'GOLD - Physically backed gold: Bought 0.4769 ounces at $7266.17 per ounce (executed at 2026-03-05)',
    amount: -3500,
  });
  assert.equal(out[0].fields.txnType, 'investment');
});

test('investment: generic "INVESTMENT PURCHASE" brokerage line', () => {
  const out = runDetectTypeStage({
    merchantRaw: 'INVESTMENT PURCHASE',
    merchantClean: 'INVESTMENT PURCHASE',
    amount: -1500,
  });
  assert.equal(out[0].fields.txnType, 'investment');
});

test('fee: "LOAN INTEREST" is a fee, not a purchase', () => {
  const out = runDetectTypeStage({
    merchantRaw: 'LOAN INTEREST',
    merchantClean: 'LOAN INTEREST',
    amount: -80.9,
  });
  assert.equal(out[0].fields.txnType, 'fee');
});

test('GUARD: "ATM WITHDRAWAL" stays purchase (ambiguous cash-spending)', () => {
  const out = runDetectTypeStage({
    merchantRaw: 'ATM WITHDRAWAL - KF457038',
    merchantClean: 'ATM WITHDRAWAL - KF457038',
    amount: -90,
  });
  assert.equal(out[0].fields.txnType, 'purchase');
});

test('GUARD: "E-TRANSFER SENT STEPHEN" stays purchase (person-to-person, ambiguous)', () => {
  const out = runDetectTypeStage({
    merchantRaw: 'E-TRANSFER SENT STEPHEN 8NB7UU',
    merchantClean: 'E-TRANSFER SENT STEPHEN 8NB7UU',
    amount: -6700,
  });
  assert.equal(out[0].fields.txnType, 'purchase');
});

// === Card-statement bill payments still inflating spend (#558, 2026-06-15) ===
// The transfer/payment PATTERNS are already sign-agnostic (a negative
// "ONLINE BANKING TRANSFER" / "MISC PAYMENT AMEX" already classifies). Two
// residual gaps leaked outbound statement payments into spend:
//   1. The "(LOAN)" parenthesized variant of "online banking loan payment".
//   2. Card-statement bill payments naming a card network ("BILL PAYMENT CIBC
//      VISA") — payments OUT to clear a card balance, never consumption.
// CRITICALLY, a BARE "bill payment" / "pre-authorized payment" with NO card
// network (e.g. "Hydro bill payment", "pre-authorized payment ROGERS") is a
// UTILITY / subscription paid to a merchant = genuine spend, and must stay
// 'purchase'. The card-network qualifier is the precision signal.

test('payment: "ONLINE BANKING (LOAN) PAYMENT" with parens is a payment', () => {
  // The existing /online banking (?:loan )?payment/ regex expects a literal
  // space, so the parenthesized "(LOAN)" variant fell through to purchase.
  const out = runDetectTypeStage({
    merchantRaw: 'ONLINE BANKING (LOAN) PAYMENT - 1234',
    merchantClean: 'ONLINE BANKING (LOAN) PAYMENT - 1234',
    amount: -500,
  });
  assert.equal(out[0].fields.txnType, 'payment');
});

test('payment: "BILL PAYMENT CIBC VISA" (card-statement) is a payment', () => {
  const out = runDetectTypeStage({
    merchantRaw: 'BILL PAYMENT CIBC VISA',
    merchantClean: 'BILL PAYMENT CIBC VISA',
    amount: -1200,
  });
  assert.equal(out[0].fields.txnType, 'payment');
});

test('payment: "WEB PAYMENT TD MASTERCARD" (card-statement) is a payment', () => {
  const out = runDetectTypeStage({
    merchantRaw: 'WEB PAYMENT TD MASTERCARD',
    merchantClean: 'WEB PAYMENT TD MASTERCARD',
    amount: -800,
  });
  assert.equal(out[0].fields.txnType, 'payment');
});

test('payment: "PRE-AUTHORIZED PAYMENT AMEX" (card-statement) is a payment', () => {
  const out = runDetectTypeStage({
    merchantRaw: 'PRE-AUTHORIZED PAYMENT AMEX',
    merchantClean: 'PRE-AUTHORIZED PAYMENT AMEX',
    amount: -2959.34,
  });
  assert.equal(out[0].fields.txnType, 'payment');
});

test('GUARD: "Hydro bill payment" stays purchase (utility = genuine spend)', () => {
  // A utility bill paid to a merchant is consumption, NOT an internal
  // statement payment. No card-network token → must stay spend. Mirrors the
  // wsSpendDashboard integration fixture row that must count as $150 spend.
  const out = runDetectTypeStage({
    merchantRaw: 'Hydro bill payment',
    merchantClean: 'Hydro bill payment',
    amount: -150,
  });
  assert.equal(out[0].fields.txnType, 'purchase');
});

test('GUARD: "PRE-AUTHORIZED PAYMENT ROGERS" stays purchase (subscription, no card network)', () => {
  const out = runDetectTypeStage({
    merchantRaw: 'PRE-AUTHORIZED PAYMENT ROGERS',
    merchantClean: 'PRE-AUTHORIZED PAYMENT ROGERS',
    amount: -95.5,
  });
  assert.equal(out[0].fields.txnType, 'purchase');
});

test('GUARD: "INTERAC PURCHASE STARBUCKS" stays purchase (not a payment)', () => {
  // The new bill-payment phrasings must NOT broaden into a bare /payment/
  // match — a normal card purchase has no "bill/web/pre-authorized payment"
  // phrase and must remain spend.
  const out = runDetectTypeStage({
    merchantRaw: 'INTERAC PURCHASE STARBUCKS #482',
    merchantClean: 'Starbucks',
    amount: -6.45,
  });
  assert.equal(out[0].fields.txnType, 'purchase');
});

// ---------------------------------------------------------------------------
// Pre-authorized debits that name a card network are card payments.
//
// The broad transfer rule matches `pre-?authorized (?:debit|credit)`, so it
// claimed "Pre-authorized Debit to AMEX BILL PYMT" before the `amex bill pymt`
// payment rule 37 lines below it could ever run. Prod shows the split that
// caused: 38 rows on that one Wealthsimple narrative typed `transfer`, against
// 65 RBC/CIBC card payments — whose narratives happen to miss the transfer
// rule — correctly typed `payment`.
//
// The card-network token stays the precision signal. An unqualified
// pre-authorized debit is a utility or subscription, and a debit-card purchase
// is not a card payment at all.
// ---------------------------------------------------------------------------

test('payment: pre-authorized debit naming a card network is a card payment', () => {
  const out = runDetectTypeStage({
    merchantRaw: 'Pre-authorized Debit to AMEX BILL PYMT',
    merchantClean: 'Pre-authorized Debit to AMEX BILL PYMT',
    amount: -11922.9,
  });
  assert.equal(out[0].fields.txnType, 'payment');
  assert.equal(out[0].confidence, 'high');
});

test('payment: the same rule covers other card networks', () => {
  for (const raw of [
    'Pre-authorized Debit to VISA BILL PYMT',
    'Pre-authorized Debit to MASTERCARD',
    'Preauthorized debit - CREDIT CARD',
  ]) {
    const out = runDetectTypeStage({ merchantRaw: raw, merchantClean: raw, amount: -500 });
    assert.equal(out[0].fields.txnType, 'payment', raw);
  }
});

test('transfer: a pre-authorized debit with no card network stays a transfer', () => {
  // Utilities and subscriptions are genuine spend, never a card payment. The
  // existing broad transfer rule keeps them; only the network token promotes.
  const out = runDetectTypeStage({
    merchantRaw: 'Pre-authorized Debit to ROGERS',
    merchantClean: 'Pre-authorized Debit to ROGERS',
    amount: -95.4,
  });
  assert.equal(out[0].fields.txnType, 'transfer');
});

test('purchase: a debit-card purchase naming a network is not a card payment', () => {
  // Real prod row. "VISA DEBIT PURCHASE" carries both a network token and the
  // word "debit", but no "pre-authorized" — it is spend and must stay spend.
  const out = runDetectTypeStage({
    merchantRaw: 'VISA DEBIT PURCHASE - 1253 FTX BLOCKFOLIO',
    merchantClean: 'VISA DEBIT PURCHASE - 1253 FTX BLOCKFOLIO',
    amount: -250,
  });
  assert.equal(out[0].fields.txnType, 'purchase');
});

test('refund: a reversed card bill payment is still a refund', () => {
  // Real prod row. The refund rule sits above every payment rule and must
  // keep winning.
  const out = runDetectTypeStage({
    merchantRaw: 'BILL PAYMENT REVERSAL - 7009 CAPITAL ONE M/C',
    merchantClean: 'BILL PAYMENT REVERSAL - 7009 CAPITAL ONE M/C',
    amount: 300,
  });
  assert.equal(out[0].fields.txnType, 'refund');
});

// Bank-account interest credits. Wealthsimple pays these monthly and words
// them "Interest earned" / "Interest received (executed at ...)" — neither of
// which matched the old pattern list, so they imported as txn_type 'unknown'
// and the corp T2 taxed them as ACTIVE BUSINESS INCOME at the small-business
// rate instead of as passive investment income. (Prod txn #12243, 2026-08-01,
// $27.53 on Wealthsimple Corporate Chequing.)
test('interest: bank account interest earned', () => {
  const out = runDetectTypeStage({
    merchantRaw: 'Interest earned',
    merchantClean: 'Interest earned',
    amount: 27.53,
  });
  assert.equal(out[0].fields.txnType, 'interest');
});

test('interest: bank account interest received', () => {
  const out = runDetectTypeStage({
    merchantRaw: 'Interest received (executed at 2026-07-01)',
    merchantClean: 'Interest received (executed at 2026-07-01)',
    amount: 30.91,
  });
  assert.equal(out[0].fields.txnType, 'interest');
});

// Brokerage funding. RBC words a contribution to a Questrade account as a bill
// payment, "ONLINE BANKING PAYMENT - 4503 QUESTRADE", and the generic
// online-banking-payment rule typed all six prod rows `payment`. The other leg
// of four of them is a "Contribution" on the Questrade FHSA, typed `transfer`:
// one event, two types. Questrade is a brokerage with no card to pay off, so a
// payment to it is funding an investment account. Prod stores the cleaned
// merchant truncated to "ONLINE BANKING PAYMENT -", so the payee only appears
// in merchantRaw.
test('transfer: "ONLINE BANKING PAYMENT - 4503 QUESTRADE" funds a brokerage account', () => {
  const out = runDetectTypeStage({
    merchantRaw: 'ONLINE BANKING PAYMENT - 4503 QUESTRADE',
    merchantClean: 'ONLINE BANKING PAYMENT -',
    amount: -250,
  });
  assert.equal(out[0].fields.txnType, 'transfer');
  assert.equal(out[0].confidence, 'high');
});

// The reverse direction: money withdrawn from Questrade lands in RBC chequing
// as "MISC PAYMENT QUESTRADE" (prod #5321, +1,819.40). It was a payment only
// because the misc-payment card rule listed questrade beside the card issuers.
test('transfer: "MISC PAYMENT QUESTRADE" inflow is a brokerage withdrawal', () => {
  const out = runDetectTypeStage({
    merchantRaw: 'MISC PAYMENT QUESTRADE',
    merchantClean: 'MISC PAYMENT QUESTRADE',
    amount: 1819.4,
  });
  assert.equal(out[0].fields.txnType, 'transfer');
});

test('GUARD: card bill payments stay payments next to the brokerage rule', () => {
  for (const merchantRaw of [
    'ONLINE BANKING PAYMENT - 1234 CIBC MASTERCARD',
    'ONLINE BANKING PAYMENT - 5678 CAPITAL ONE M/C',
    'MISC PAYMENT AMEX BILL PYMT',
    'MISC PAYMENT WISE',
    'PAYMENT RECEIVED - THANK YOU',
    'PAYMENT THANK YOU/PAIEMENT MERCI',
    'PAYMENT - THANK YOU / PAIEMENT - MERCI',
  ]) {
    const out = runDetectTypeStage({ merchantRaw, merchantClean: merchantRaw, amount: -500 });
    assert.equal(out[0].fields.txnType, 'payment', merchantRaw);
  }
});

// Wealthsimple is deliberately NOT a brokerage payee here: it also issues a
// credit card, so "ONLINE BANKING PAYMENT - WEALTHSIMPLE" could be a card bill.
// Wealthsimple funding has its own unambiguous narratives ("Investment WS
// Investments", "E-TRANSFER SENT WEALTHSIMPLE CASH"), already typed transfer.
test('GUARD: an online banking payment to Wealthsimple is not assumed to be funding', () => {
  const out = runDetectTypeStage({
    merchantRaw: 'ONLINE BANKING PAYMENT - 9999 WEALTHSIMPLE',
    merchantClean: 'ONLINE BANKING PAYMENT -',
    amount: -500,
  });
  assert.equal(out[0].fields.txnType, 'payment');
});

// The card-side line of a bill payment printed with dashes, sometimes followed
// by statement-footer text the PDF parser glued onto the row (prod 12189,
// 12203, 12383, 12387). Without the dash allowance it read as `unknown`.
test('card payment: "PAYMENT - THANK YOU" with dashes and footer text is a payment', () => {
  for (const merchantRaw of [
    'PAYMENT - THANK YOU',
    'PAYMENT \u2013 THANK YOU',
    'PAYMENT - THANK YOU / PAIEMENT - MERCI',
    'PAYMENT - THANK YOU / PAIEMENT - MERCI PAYMENTS & INTEREST RATES',
    'PAYMENT - THANK YOU / PAIEMENT - MERCI CONTACT US Customer Service / Lost & Stolen 1-800-000-0000',
  ]) {
    const out = runDetectTypeStage({ merchantRaw, merchantClean: merchantRaw, amount: 250 });
    assert.equal(out[0].fields.txnType, 'payment', merchantRaw);
    assert.equal(out[0].confidence, 'high', merchantRaw);
  }
});

test('GUARD: the Questrade brokerage rule still wins over the dash-tolerant payment rule', () => {
  const out = runDetectTypeStage({
    merchantRaw: 'ONLINE BANKING PAYMENT - 4503 QUESTRADE',
    merchantClean: 'ONLINE BANKING PAYMENT - 4503 QUESTRADE',
    amount: -250,
  });
  assert.equal(out[0].fields.txnType, 'transfer');
});

test('GUARD: "thank you" without "payment" is not a card payment', () => {
  const out = runDetectTypeStage({ merchantRaw: 'THANK YOU FOR SHOPPING', merchantClean: 'THANK YOU FOR SHOPPING', amount: -12 });
  assert.notEqual(out[0].fields.txnType, 'payment');
});

// RBC "Find & Save" (NOMI) sweeps a few dollars from chequing into the
// customer's own Find & Save savings account. Prod held 494 chequing rows
// "TO FIND & SAVE" (2019-06 to 2026-04, -26,801.00) typed `purchase` and
// categorised Groceries by the AI fallback, inflating spend. The money never
// leaves the household: it is a transfer, and its category is Transfer.
test('transfer: RBC "TO FIND & SAVE" sweep is a high-confidence transfer categorised Transfer', () => {
  const out = runDetectTypeStage({ merchantRaw: 'TO FIND & SAVE', merchantClean: 'TO FIND & SAVE', amount: -17 });
  assert.equal(out[0].fields.txnType, 'transfer');
  assert.equal(out[0].confidence, 'high');
  assert.equal(out[0].fields.autoCategory, 'Transfer');
});

test('transfer: the Find & Save return leg in both prod casings is a transfer categorised Transfer', () => {
  for (const merchantRaw of ['AUTO TRANSFER FROM FIND & SAVE', 'Auto transfer from Find & Save']) {
    const out = runDetectTypeStage({ merchantRaw, merchantClean: merchantRaw, amount: 120.5 });
    assert.equal(out[0].fields.txnType, 'transfer', merchantRaw);
    assert.equal(out[0].confidence, 'high', merchantRaw);
    assert.equal(out[0].fields.autoCategory, 'Transfer', merchantRaw);
  }
});

test('GUARD: only the Find & Save rule carries a category; other transfer rules stay type-only', () => {
  // An Interac e-transfer can be paying a person for goods, so it must stay in
  // review rather than be auto-filed as Transfer.
  const out = runDetectTypeStage({
    merchantRaw: 'INTERAC E-TRANSFER SENT JOHN',
    merchantClean: 'INTERAC E-TRANSFER SENT JOHN',
    amount: -40,
  });
  assert.equal(out[0].fields.txnType, 'transfer');
  assert.equal('autoCategory' in out[0].fields, false);
});

test('GUARD: a grocery store with "save" in its name is still a purchase', () => {
  for (const merchantRaw of ['SAVE ON FOODS #2231', 'SAVE-ON-FOODS', 'FIND IT FAST']) {
    const out = runDetectTypeStage({ merchantRaw, merchantClean: merchantRaw, amount: -54.12 });
    assert.equal(out[0].fields.txnType, 'purchase', merchantRaw);
  }
});

test('GUARD: Questrade and dashed card-payment rules are unchanged by the Find & Save rule', () => {
  const questrade = runDetectTypeStage({
    merchantRaw: 'ONLINE BANKING PAYMENT - 4503 QUESTRADE',
    merchantClean: 'ONLINE BANKING PAYMENT -',
    amount: -250,
  });
  assert.equal(questrade[0].fields.txnType, 'transfer');
  assert.equal('autoCategory' in questrade[0].fields, false);
  const dashed = runDetectTypeStage({
    merchantRaw: 'PAYMENT - THANK YOU / PAIEMENT - MERCI',
    merchantClean: 'PAYMENT - THANK YOU / PAIEMENT - MERCI',
    amount: 250,
  });
  assert.equal(dashed[0].fields.txnType, 'payment');
});

// ─── entity-aware rules: who owns the receiving account ─────────────────────

const CORP = { kind: 'corp' as const, legalName: 'CDG LABS INC.', householdEntityNames: ['CDG LABS INC.'] };
const PERSONAL = { kind: 'personal' as const, legalName: 'Personal', householdEntityNames: ['CDG LABS INC.'] };
const OWNERS = ['Connor Adams'];

function typeOf(merchantRaw: string, amount: number, accountEntity: typeof CORP | typeof PERSONAL | null) {
  return runDetectTypeStage({ merchantRaw, merchantClean: merchantRaw, amount, ownerNames: OWNERS, accountEntity })[0];
}

test('entity: a deposit from the company into its own account is a transfer', () => {
  // Prod 2867 / 2869 / 11614 / 11615 / 12009: Wise Corporate CAD → WS Corporate Chequing.
  for (const raw of ['Direct deposit from CDG LABS INC', 'Direct deposit from CDG LABS IN', 'Misc Payment CDG LABS INC']) {
    const s = typeOf(raw, 7229.27, CORP);
    assert.equal(s.fields.txnType, 'transfer', raw);
    assert.equal(s.confidence, 'high', raw);
  }
});

test('entity: the same deposit into the owner\'s PERSONAL account stays income (salary / dividends)', () => {
  assert.equal(typeOf('Direct deposit from CDG LABS INC', 5000, PERSONAL).fields.txnType, 'income');
});

test('entity: a client paying the company is income', () => {
  for (const raw of [
    'Received money from WANDERCOM with reference INV-12',
    'Received money from AURELIUS TECHNOL',
    'Received money from RIPPLING PAYMENTS INC.',
  ]) {
    const s = typeOf(raw, 4200, CORP);
    assert.equal(s.fields.txnType, 'income', raw);
    assert.equal(s.confidence, 'high', raw);
  }
});

test('entity: the household paying the company is not revenue', () => {
  assert.equal(typeOf('Received money from Connor Adams', 1000, CORP).fields.txnType, 'transfer', 'owner funding');
  assert.equal(typeOf('Received money from CDG Labs Inc.', 1000, CORP).fields.txnType, 'transfer', 'company to itself');
});

test('entity: "received money from" on a personal account stays a transfer', () => {
  assert.equal(typeOf('Received money from Jane Doe', 50, PERSONAL).fields.txnType, 'transfer');
});

test('entity: outflows and unknown entities are untouched', () => {
  assert.equal(typeOf('Sent money to CDG Labs Inc.', -7229.27, CORP).fields.txnType, 'transfer');
  assert.equal(typeOf('Direct deposit from CDG LABS INC', 100, null).fields.txnType, 'income', 'no entity → old behaviour');
  assert.equal(typeOf('Received money from WANDERCOM', 100, null).fields.txnType, 'transfer', 'no entity → old behaviour');
});

test('entity: an external misc payment onto a corp account is not assumed to be revenue', () => {
  assert.notEqual(typeOf('MISC PAYMENT CANADA REVENUE AGENCY', 812, CORP).fields.txnType, 'income');
});

test('bare "Interest" / "Dividend" inflows are passive income, outflows are not', () => {
  const t = (merchantRaw: string, amount: number) =>
    runDetectTypeStage({ merchantRaw, merchantClean: merchantRaw, amount })[0];
  assert.equal(t('Interest', 10.78).fields.txnType, 'interest');
  assert.equal(t('Interest', 10.78).confidence, 'high');
  assert.equal(t('Dividend', 81.89).fields.txnType, 'dividend');
  assert.notEqual(t('Interest', -12).fields.txnType, 'interest', 'a bare interest debit may be a loan charge');
  assert.notEqual(t('Dividend', -5).fields.txnType, 'dividend');
});

test('GUARD: the Find & Save rule still decides its narrative on a personal or corp account', () => {
  for (const entity of [PERSONAL, CORP]) {
    for (const [raw, amount] of [['TO FIND & SAVE', -17], ['AUTO TRANSFER FROM FIND & SAVE', 120.5]] as const) {
      const s = typeOf(raw, amount, entity);
      assert.equal(s.fields.txnType, 'transfer', `${raw} on ${entity.kind}`);
      assert.equal(s.fields.autoCategory, 'Transfer', `${raw} on ${entity.kind}`);
    }
  }
});

// Money drawn from a line of credit into the owner's chequing. Typed `purchase`
// by the sign, every draw was counted as spend, and again when it was spent.
test('transfer: a "WWW TFR" draw or repayment on a credit line is a transfer', () => {
  for (const [raw, amount] of [['WWW TFR TIN0-00000', -900], ['WWW TFR TIN0-00000', 900], ['www tfr tin0-1', -20]] as const) {
    const s = typeOf(raw, amount, PERSONAL);
    assert.equal(s.fields.txnType, 'transfer', raw);
    assert.equal(s.confidence, 'high', raw);
  }
});

test('GUARD: a bare "Withdrawal" from a credit line stays a purchase (cash that never lands anywhere)', () => {
  assert.equal(typeOf('Withdrawal', -300, PERSONAL).fields.txnType, 'purchase');
});

test('payment: a bare "Credit Payment" going out pays the card bill', () => {
  const s = typeOf('Credit Payment', -750, PERSONAL);
  assert.equal(s.fields.txnType, 'payment');
  assert.equal(s.confidence, 'high');
});

test('GUARD: "Credit Payment" only counts bare and going out', () => {
  assert.notEqual(typeOf('Credit Payment', 750, PERSONAL).fields.txnType, 'payment');
  assert.equal(typeOf('CREDIT PAYMENT PLAN GYM', -45, PERSONAL).fields.txnType, 'purchase');
});

test('income: a payroll provider paying in is pay on any account', () => {
  for (const raw of [
    'Received money from GUSTO PAYMENTS INC. with reference 000',
    'Direct deposit from WAGEPOINT',
    'MISC PAYMENT CERIDIAN',
    // Providers put the employee's name in the reference.
    `Direct deposit from DEEL INC ${OWNERS[0]}`,
  ]) {
    for (const entity of [PERSONAL, CORP, null]) {
      const s = typeOf(raw, 3100, entity);
      assert.equal(s.fields.txnType, 'income', raw);
      assert.equal(s.confidence, 'high', raw);
    }
  }
});

test('GUARD: only the payer named by the narrative makes it pay', () => {
  assert.equal(typeOf('Received money from Jane Doe for the gusto poster', 50, PERSONAL).fields.txnType, 'transfer');
  assert.equal(typeOf('GUSTO PAYMENTS INC', -35, PERSONAL).fields.txnType, 'purchase', 'paying the provider is spend');
});

// Without a category of its own the row went to the AI fallback, which filed pay
// under "Transfer" or "Payment".
test('income carries the Income category', () => {
  for (const [raw, entity] of [
    ['PAYROLL DEPOSIT ACME', PERSONAL],
    ['Direct deposit from ACME WIDGETS', PERSONAL],
    ['Received money from GUSTO PAYMENTS INC.', PERSONAL],
    ['Received money from WANDERCOM', CORP],
  ] as const) {
    assert.equal(typeOf(raw, 2000, entity).fields.autoCategory, 'Income', raw);
  }
  assert.equal(typeOf('Received money from Jane Doe', 50, PERSONAL).fields.autoCategory, undefined);
});
