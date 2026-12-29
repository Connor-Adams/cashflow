export type PositiveFlowKind = 'payment' | 'credit';
export type PositiveBucket = 'payment' | 'credit' | 'skip';

const PAYMENT_PATTERNS = [
  /\bonline payment\b/,
  /\bpayment received\b/,
  /\bpayment thank you\b/,
  /\bautopay\b/,
  /\bauto pay\b/,
  /\btransfer\b/,
  /\be-?transfer\b/,
  /\bach\b/,
  /\bbill payment\b/,
  /\bweb payment\b/,
  /\bpre-authorized payment\b/,
  /\bpayment\b/,
];

/**
 * Other wordings of a payment received. Only for money in: on money out these
 * are bills ("MORTGAGE PYMT"), and `classifyPositiveFlow` is also asked about
 * those, by the recurring-charge detection.
 */
const RECEIVED_PAYMENT_PATTERNS = [...PAYMENT_PATTERNS, /\bpaiement\b/, /\bpymt\b/];

const CREDIT_PATTERNS = [
  /\brefund\b/,
  /\breturn(?:ed)?\b/,
  /\breversal\b/,
  /\bstatement credit\b/,
  /\breward\b/,
  /\bcash ?back\b/,
  /\badjustment\b/,
  /\breimbursement\b/,
];

/**
 * Transaction.txnType values that DO NOT contribute to spend totals.
 *
 * Includes money-movement flows (transfer/investment/dividend), statement
 * payments, refunds, rewards, and historical income. `purchase`, `fee`,
 * `interest`, `unknown`, and null still count as spend so legitimate
 * negative-amount transactions aren't silently lost.
 */
export const NON_SPEND_TXN_TYPES: ReadonlySet<string> = new Set([
  'transfer',
  'investment',
  'dividend',
  'payment',
  'refund',
  'reward',
  'income',
]);

/**
 * Subset of NON_SPEND_TXN_TYPES that should ALSO be excluded from the
 * by-category / by-month / by-split / by-business breakdowns AND from the
 * headline positive-amount aggregation. These rows represent money flows
 * that don't belong to any spend category and aren't a credit against one
 * (you can't categorize a brokerage BUY as "Groceries" and a positive
 * AFT_IN deposit isn't a refund). Refunds, rewards, and statement credits
 * stay categorical because they net against category spend meaningfully.
 */
export const NON_CATEGORICAL_TXN_TYPES: ReadonlySet<string> = new Set([
  'transfer',
  'investment',
  'dividend',
]);

/**
 * People tags (Transaction.counterpartyRole) that make a row money owed: cash
 * lent to someone, or cash they paid back. It changes a balance and is neither
 * spend nor income (2026-06-18 peer-lending design, decision 5). The bank words
 * these rows like any e-transfer, so txnType alone cannot tell.
 */
export const MONEY_OWED_ROLES: ReadonlySet<string> = new Set(['loan', 'repayment']);

function isMoneyOwed(counterpartyRole: string | null | undefined): boolean {
  return counterpartyRole != null && MONEY_OWED_ROLES.has(counterpartyRole);
}

/**
 * True when a row's amount must not contribute to spend totals. Pass the row's
 * `counterpartyRole` too: without it a loan to a person counts as spend.
 */
export function isNonSpend(
  txnType: string | null | undefined,
  accountType: string | null | undefined,
  counterpartyRole?: string | null,
): boolean {
  if (txnType && NON_SPEND_TXN_TYPES.has(txnType)) return true;
  return accountType === 'investment' || isMoneyOwed(counterpartyRole);
}

/** True when a row is purely money-movement / brokerage flow with no category. */
export function isNonCategorical(
  txnType: string | null | undefined,
  accountType: string | null | undefined,
  counterpartyRole?: string | null,
): boolean {
  if (txnType && NON_CATEGORICAL_TXN_TYPES.has(txnType)) return true;
  return accountType === 'investment' || isMoneyOwed(counterpartyRole);
}

function normalizeText(parts: Array<string | null | undefined>): string {
  return parts
    .filter((part) => part != null && part !== '')
    .join(' ')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/**
 * Merchant-text match: 'credit' for an explicit refund/credit keyword,
 * 'payment' for a statement-payment keyword, or null when neither fires.
 * Returning null (rather than a default) lets each caller pick its own default
 * for an unsignaled positive — both classifyPositiveFlow and
 * classifyPositiveAmount default to 'skip'.
 */
function matchPositiveText(input: {
  merchantRaw?: string | null;
  merchantClean?: string | null;
  category?: string | null;
}, paymentPatterns: readonly RegExp[] = PAYMENT_PATTERNS): PositiveFlowKind | null {
  const text = normalizeText([
    input.merchantRaw,
    input.merchantClean,
    input.category,
  ]);
  if (!text) return null;
  // Refund/reversal/credit signals are explicit user-money-back intent and
  // override payment-substring matches like /\bpayment\b/. A row "PAYMENT
  // REVERSAL" matches both pattern sets — the reversal must win.
  if (CREDIT_PATTERNS.some((re) => re.test(text))) return 'credit';
  if (paymentPatterns.some((re) => re.test(text))) return 'payment';
  return null;
}

/**
 * Merchant-text-only classifier. Used as a fallback when txnType is missing
 * or ambiguous. Defaults to 'skip' for unrecognized positive deposits so they
 * contribute to nothing rather than deflating net spend as false credits.
 */
export function classifyPositiveFlow(input: {
  merchantRaw?: string | null;
  merchantClean?: string | null;
  category?: string | null;
}): PositiveBucket {
  return matchPositiveText(input) ?? 'skip';
}

/** The template a bank feed sends in place of a description it does not have. */
const BLANK_DESCRIPTION_RE = /^enter transaction description\b/;
/** A bill payment that names the account it came from: "From chequing account". */
const FROM_OWN_ACCOUNT_RE = /\btfr\b|\bfrom (?:\w+ )?(?:chequing|checking|savings|account)\b/;

/**
 * An untyped credit on a card that names a merchant. Only two things put money
 * on a card: paying the bill and a merchant giving money back. A bill payment
 * is worded as one (matched before this is asked) or names the account it came
 * from, so a named merchant is a refund. The description must exist: a feed that
 * sends its blank template sends it for bill payments too.
 */
function isCardMerchantCredit(input: {
  txnType?: string | null;
  accountType?: string | null;
  merchantRaw?: string | null;
  merchantClean?: string | null;
}): boolean {
  if (input.accountType !== 'credit_card') return false;
  if (input.txnType && input.txnType !== 'unknown') return false;
  const description = normalizeText([input.merchantRaw, input.merchantClean]);
  return description !== '' && !BLANK_DESCRIPTION_RE.test(description) && !FROM_OWN_ACCOUNT_RE.test(description);
}

/**
 * Authoritative router for a positive-amount row's contribution to the
 * dashboard's three positive buckets: totalPayments, totalCredits, or
 * none-of-the-above ('skip', for transfer/investment/dividend flows that
 * aren't consumption, refund, or income in any meaningful sense).
 *
 * Resolution order:
 *   1. Investment account, non-categorical txnType or a loan/repayment → 'skip'
 *      (matches the negative-side `isNonCategorical` filter so the headline
 *       reconciles with the per-category breakdowns).
 *   2. txnType='payment' → 'payment' (statement payment landing positive).
 *   3. txnType ∈ {refund, reward, income} → 'credit' (intent is explicit).
 *   4. Else → merchant-text fallback via classifyPositiveFlow.
 *   5. Else an untyped merchant credit on a card → 'credit'.
 */
export function classifyPositiveAmount(input: {
  txnType?: string | null;
  accountType?: string | null;
  merchantRaw?: string | null;
  merchantClean?: string | null;
  category?: string | null;
  counterpartyRole?: string | null;
}): PositiveBucket {
  if (isNonCategorical(input.txnType, input.accountType, input.counterpartyRole)) return 'skip';
  if (input.txnType === 'payment') return 'payment';
  if (
    input.txnType === 'refund' ||
    input.txnType === 'reward' ||
    input.txnType === 'income'
  ) {
    return 'credit';
  }
  // No explicit money-back/payment txnType. A refund/payment KEYWORD still
  // routes via merchant text; but an unsignaled positive inflow (deposit,
  // transfer, government benefit, loan-principal movement) is NOT a refund
  // against spend — default to 'skip' so it contributes to nothing rather than
  // deflating net spend (= totalSpend - totalCredits). This is the fix for the
  // ~$108k Net understatement from txnType='unknown' deposits.
  return (
    matchPositiveText(input, RECEIVED_PAYMENT_PATTERNS) ??
    (isCardMerchantCredit(input) ? 'credit' : 'skip')
  );
}

/**
 * Where a signed row lands in the dashboard headline:
 *   - 'spend'   → totalSpend (negative, not non-spend)
 *   - 'credit'  → totalCredits (positive refund/reward/credit keyword)
 *   - 'income'  → totalIncome (positive txnType='income')
 *   - 'payment' → totalPayments (positive statement payment)
 *   - 'skip'    → nothing (negative non-spend, a loan or its repayment,
 *                 unsignaled positive, zero)
 *
 * netSpend = Σspend − Σcredit, so only 'spend' and 'credit' rows count toward
 * it. Every breakdown that claims to decompose the headline (by category,
 * business/personal, monthly activity, owed-back) must gate on THIS so it
 * reconciles — see `countsTowardNetSpend`.
 */
export type FlowBucket = 'spend' | 'credit' | 'income' | 'payment' | 'skip';

export function classifyFlow(input: {
  amount: number;
  txnType?: string | null;
  accountType?: string | null;
  merchantRaw?: string | null;
  merchantClean?: string | null;
  category?: string | null;
  counterpartyRole?: string | null;
}): FlowBucket {
  if (input.amount < 0) {
    return isNonSpend(input.txnType, input.accountType, input.counterpartyRole) ? 'skip' : 'spend';
  }
  if (input.amount > 0) {
    const bucket = classifyPositiveAmount(input);
    if (bucket === 'credit' && input.txnType === 'income') return 'income';
    return bucket;
  }
  return 'skip';
}

/** True when the flow contributes to headline netSpend (spend or credit). */
export function countsTowardNetSpend(flow: FlowBucket): boolean {
  return flow === 'spend' || flow === 'credit';
}
