import type { Signal, TxnType } from './types';

/**
 * A bill-payment-worded narrative naming a brokerage (see the PATTERNS entry
 * that uses it). Exported so the historical re-type
 * (retypeBrokerageFunding.ts) can scope itself to exactly this rule.
 */
export const BROKERAGE_PAYMENT_RE =
  /\b(?:online banking|online|misc|bill|web)\s+payment\b[^.]{0,40}\bquestrade\b/i;

/**
 * RBC "Find & Save" (NOMI): an automatic sweep from chequing into the
 * customer's own Find & Save savings account, and the occasional sweep back.
 * Prod narratives, all on RBC Day to Day Banking: "TO FIND & SAVE" (the
 * outflow, 495 rows 2019-06 to 2026-04), "AUTO TRANSFER FROM FIND & SAVE" and
 * "Auto transfer from Find & Save" (the return). The `to|from` anchor keeps a
 * bare "save" (Save-On-Foods) or "find" out. Exported so the historical
 * re-type (retypeFindAndSave.ts) scopes itself to exactly this rule.
 */
export const FIND_AND_SAVE_RE = /\b(?:to|from)\s+find\s*&\s*save\b/i;

// Order matters: patterns are tried top-down and the first match wins.
// `dividend` and `investment` must come BEFORE the generic positive/negative
// fallbacks below; `transfer` and `fee` come before the broader
// `purchase` default. The Wealthsimple-specific cues (Pre-authorized Debit,
// Cash sent, Subscription fee, Cash dividend distribution, "Bought N shares")
// were added when the bundle importer started routing the same descriptions
// through the regular /upload path — without them, every WS BUY/AFT_OUT/FEE
// row would default to 'purchase' and bloat the dashboard totalSpend metric.
//
// `category` is set only where the narrative alone settles the category too.
// It rides on a high-confidence non-AI signal, so the row clears review and
// never reaches the AI fallback. Most transfer rules deliberately leave it
// unset: an Interac e-transfer can be paying a person for goods and must stay
// in review.
type Pattern = {
  type: TxnType;
  re: RegExp;
  requireSign?: 'positive' | 'negative';
  category?: string;
};
const PATTERNS: Pattern[] = [
  // RBC Find & Save sweep (see FIND_AND_SAVE_RE). First so no merchant-shaped
  // rule below can claim it. The AI fallback had filed all 495 prod outflows
  // under Groceries (it reads "SAVE" as a grocer), and the sign-based default
  // typed them `purchase`, so they counted as spend.
  { type: 'transfer', re: FIND_AND_SAVE_RE, category: 'Transfer' },
  { type: 'refund', re: /\b(refund|return(?:ed)?|reversal|chargeback)\b/i, requireSign: 'positive' },
  // Brokerage funding/withdrawal worded as a bill payment. RBC renders a
  // contribution to a Questrade account as "ONLINE BANKING PAYMENT - 4503
  // QUESTRADE" and money coming back as "MISC PAYMENT QUESTRADE". A brokerage
  // has no balance owing to pay off, so this is money moving between the
  // household's own accounts: a transfer, not a card payment. In prod the
  // other leg is a "Contribution" on the Questrade FHSA, already `transfer`.
  // It sits above every payment rule because each of them would otherwise
  // claim the narrative first.
  //
  // Payee list = brokerages seen in prod payment narratives, nothing more.
  // Wealthsimple is deliberately absent: it also issues a credit card, so a
  // bill payment to it may be a genuine card payment; its funding narratives
  // ("Investment WS Investments", "E-TRANSFER SENT WEALTHSIMPLE CASH") are
  // matched by their own transfer rules below.
  { type: 'transfer', re: BROKERAGE_PAYMENT_RE },
  // "payment thank you" allows a dash between the words: the card-side line of a
  // bill payment is also printed "PAYMENT - THANK YOU / PAIEMENT - MERCI", and
  // without the dash that form fell through to `unknown`.
  { type: 'payment', re: /\b(online payment|payment received|payment\s*[-\u2013\u2014]?\s*thank you|autopay|statement credit)\b/i },
  // Dividend: cash dividend distributions from holdings. Sign-agnostic — the
  // WS bundle imports these with negative amount on the position leg, so a
  // positive-only rule loses ~20 rows to 'purchase' default.
  { type: 'dividend', re: /\bcash dividend distribution\b/i },
  // Investment: BUY/SELL cash legs and stock-lending loan creation/termination
  // from invest statements. The phrases are unambiguous regardless of sign —
  // buys come in negative, sells positive, lending legs come in at zero.
  { type: 'investment', re: /\b(bought|sold)\s+[\d.]+\s+shares\b/i },
  { type: 'investment', re: /\bloan of\s+[\d.]+\s+shares\s+(?:terminated|created)\b/i },
  // "X.X Shares on loan" — active share-lending state ledger entry, distinct
  // from the loan terminated/created state transitions above.
  { type: 'investment', re: /\b[\d.]+\s+shares\s+on\s+loan\b/i },
  // "Staked X of TOKEN-Name" — crypto staking initiation; counterpart to the
  // "X of TOKEN rewards earned" reward pattern below.
  { type: 'investment', re: /\bstaked\s+[\d.]+\s+of\s+[\w-]+/i },
  // Fee: must come BEFORE the reward 'rewards earned' pattern so
  // "Fee paid on ... staking reward" doesn't get mis-routed to reward.
  {
    type: 'fee',
    re: /\b(annual fee|monthly fee|service fee|nsf fee|late fee|atm fee|fx fee|foreign transaction fee|subscription fee|staking reward fee|fee paid on [^.]{0,60}staking reward|wealthsimple[^.]{0,40}fee)\b/i,
  },
  // Reward: crypto staking rewards earned. Sign-agnostic — WS bundle imports
  // these with negative amount on the position leg.
  { type: 'reward', re: /\bof\s+\w+\s+rewards?\s+earned\b/i },
  // A pre-authorized debit that NAMES A CARD NETWORK is a bill payment against
  // that card, not internal money movement. This must sit ABOVE the broad
  // transfer rule that follows: its `pre-?authorized (?:debit|credit)`
  // alternative would otherwise claim the row first, leaving the `amex bill
  // pymt` payment rule further down unreachable. That is exactly what prod
  // records — 38 rows on the one Wealthsimple narrative "Pre-authorized Debit
  // to AMEX BILL PYMT" typed `transfer`, while the 65 RBC/CIBC card payments,
  // whose narratives miss the transfer rule, are typed `payment`.
  //
  // The network token is the precision signal, same as for the bill-payment
  // rule further down: an UNQUALIFIED pre-authorized debit is a utility or
  // subscription (genuine spend) and deliberately does not match. The
  // "pre-authorized" qualifier is equally load-bearing — "VISA DEBIT PURCHASE
  // - FTX BLOCKFOLIO" names a network and says "debit", but it is card spend.
  {
    type: 'payment',
    re: /\bpre-?authorized debit\b[^.]{0,40}\b(amex|american express|visa|mastercard|master ?card|discover|credit ?card)\b/i,
  },
  {
    type: 'transfer',
    re: /\b(transfer (?:to|from|in|out)|wire transfer|interac e?-?transfer|pre-?authorized (?:debit|credit)|cash (?:sent|received)|direct deposit|from chequing account|eft (?:in|out)|aft)\b/i,
  },
  // RBC internal-transfer narratives: "Online transfer sent - 6113 Connor Adams"
  // and "Online transfer received". The existing pattern above only matches
  // "transfer to/from/in/out", so "Online transfer sent" fell through to
  // 'purchase'. "Online transfer sent|received" is unambiguous — RBC uses it
  // exclusively for account-to-account funds movement.
  { type: 'transfer', re: /\bonline transfer (?:sent|received)\b/i },
  // RBC credit line: a draw moved to the owner's chequing by online banking reads
  // "WWW TFR TIN0-...". Cash taken from the line reads "Withdrawal" instead and
  // stays a purchase: it never lands in another account, so the draw is the only
  // record of it being spent.
  { type: 'transfer', re: /\bwww tfr\b/i },
  // Additional internal-money-movement narratives (2026-06-03). These bank
  // descriptions for account-to-account moves and credit-card / loan bill
  // payments did NOT match any pattern above and fell through to the
  // negative-default 'purchase' (or positive 'unknown'), inflating dashboard
  // totalSpend. Each phrase is unambiguous regardless of sign — internal
  // movement, never spend — so they are intentionally sign-agnostic. We do NOT
  // add a bare "e-transfer sent" or "^withdrawal" rule: those are genuinely
  // ambiguous (gambling deposits, cash spent, paying a person for goods) and
  // are deliberately deferred.
  { type: 'transfer', re: /\bonline banking transfer\b/i },
  { type: 'transfer', re: /\bsent money to\b/i },
  { type: 'transfer', re: /\breceived money from\b/i },
  { type: 'transfer', re: /\btopped up account\b/i },
  // Wealthsimple cash-account ledger entries — internal funding / adjustments,
  // not spend or income. "Deposit (executed at ...)" is a cash deposit; "Cash
  // correction" a balance adjustment. Narrow regexes: the "(executed" anchor
  // keeps "Deposit (executed)" from catching "Direct deposit" (income, handled
  // above) or a bare "term deposit", and excludes "Contribution (executed at)"
  // which intentionally stays 'unknown'.
  { type: 'transfer', re: /\bdeposit \(executed\b/i },
  { type: 'transfer', re: /\bcash correction\b/i },
  // Allow the parenthesized "(LOAN)" variant — RBC/CIBC render this both as
  // "ONLINE BANKING LOAN PAYMENT" and "ONLINE BANKING (LOAN) PAYMENT", and the
  // bare-space-only regex missed the latter, leaking it to the 'purchase'
  // default and inflating spend. Unambiguously a bank-internal loan/statement
  // payment (#558).
  { type: 'payment', re: /\bonline banking (?:\(?loan\)? )?payment\b/i },
  { type: 'payment', re: /\bonline bill payment for\b/i },
  { type: 'payment', re: /\bamex bill pymt\b/i },
  { type: 'payment', re: /\bmisc payment\b.*\b(amex|visa|mastercard|wise|bmo)\b/i },
  // Card-statement bill payments where a card network is named in the narrative
  // (#558). "BILL PAYMENT CIBC VISA", "WEB PAYMENT TD MASTERCARD", "PRE-AUTHORIZED
  // PAYMENT AMEX" are payments OUT to clear a card balance, never consumption.
  // The card-network qualifier is the precision signal: a BARE "bill payment"
  // (e.g. "Hydro bill payment", "pre-authorized payment ROGERS") is a UTILITY /
  // subscription paid to a merchant = genuine spend, so we deliberately do NOT
  // match it. Without a network token, the row stays 'purchase'.
  {
    type: 'payment',
    re: /\b(?:bill payment|web payment|pre-?authorized payment)\b.*\b(amex|visa|mastercard|master ?card|discover|credit ?card)\b/i,
  },
  // RBC → Wealthsimple investment funding: "Investment WS Investments".
  // This phrase is not a securities BUY (no "bought N shares"), so it is safe
  // to match before the negative fallback. The existing `investment` patterns
  // only match "bought/sold N shares" and "loan of N shares", not this phrase.
  // We match the full phrase (not bare "investment") to avoid false-positives
  // on other "investment" narratives like "Investment advisor fee".
  { type: 'transfer', re: /\binvestment\s+ws\s+investments\b/i },
  // WS Cash withdrawal: "Withdrawal (executed at YYYY-MM-DD)". Distinct from a
  // generic ATM withdrawal (which remains ambiguous — could be cash-spending).
  { type: 'transfer', re: /\bwithdrawal\s+\(executed at\b/i },
  // E-transfer to own Wealthsimple Cash account — account funding, not spend.
  // Generic "E-TRANSFER SENT <person>" remains deliberately deferred (ambiguous).
  { type: 'transfer', re: /\be-transfer sent wealthsimple\b/i },
  // WS physically-backed gold purchase: "GOLD - Physically backed gold: Bought".
  { type: 'investment', re: /\bgold\s*-\s*physically backed gold:\s*bought\b/i },
  // Generic "INVESTMENT PURCHASE" line from brokerage statements.
  { type: 'investment', re: /\binvestment purchase\b/i },
  // Loan interest charges — interest expense, not a purchase.
  { type: 'fee', re: /\bloan interest\b/i },
  // Wise FX conversion: "Converted 5,207.60 USD to 7,084.89 CAD". Both legs of
  // a Wise FX appear on the matching CAD + USD statements with a shared
  // sourceReference; classifying them as transfer lets detectRelationshipsStage
  // pair them via sourceReference (amounts differ across currencies so the
  // amount-equality path can't catch them).
  {
    type: 'transfer',
    re: /\bConverted\s+[\d.,]+\s+[A-Z]{3}\s+to\s+[\d.,]+\s+[A-Z]{3}\b/i,
  },
  // "interest earned"/"interest received" are how banks word a credit-interest
  // payout (Wealthsimple pays chequing interest monthly this way). Without them
  // the row imports as 'unknown' and the corp T2 counts it as active business
  // income instead of passive investment income — a different tax rate.
  // "interest paid" is deliberately NOT here: on a loan or mortgage that is an
  // expense, and typing it 'interest' would net it against investment income.
  { type: 'interest', re: /\b(interest charge|interest on|finance charge|stock lending monthly interest|interest earned|interest received)\b/i },
  { type: 'reward', re: /\b(cash ?back|reward|points redemption)\b/i, requireSign: 'positive' },
];

// Bare-word phrases that don't survive a \b match inside the concatenated
// haystack — checked before PATTERNS as exact-match shortcuts. "Deposit"
// alone is a Wealthsimple deposit ledger entry (treat as transfer); a generic
// \bDeposit\b regex would false-positive on "Direct deposit" or "term deposit".
// "Interest" / "Dividend" alone are how Wealthsimple's 2026-10 export words a
// monthly interest payout on chequing and a fund distribution on an investment
// account (prod 12368/12369 and 12465-12467). Without them both read as
// `unknown`, and the corp T2 counted them as active business revenue — the
// dividend a second time, since the InvestmentActivity ledger already has it.
// Inflows only: a bare "Interest" debit could be a loan charge.
// "Credit Payment" going out is how the Wealthsimple feed words paying the
// Wealthsimple card from chequing. Bare only: "credit payment" inside a longer
// text can be a merchant's instalment plan.
const EXACT_RAW_MATCHES: Array<{ value: string; type: TxnType; requireSign?: Pattern['requireSign'] }> = [
  { value: 'deposit', type: 'transfer' },
  { value: 'interest', type: 'interest', requireSign: 'positive' },
  { value: 'dividend', type: 'dividend', requireSign: 'positive' },
  { value: 'credit payment', type: 'payment', requireSign: 'negative' },
];

// Income: external payroll / direct-deposit inflows. Distinguished from the
// `transfer` pattern below (which also matches "direct deposit") by requiring a
// positive amount and excluding self-deposits. A "direct deposit from <X>"
// where <X> is the account owner's own name or an own-account word is internal
// money movement, not earned income. Bank descriptions are truncated (35-char
// cap in the reference data) so a corporate-entity suffix is not reliably
// present — own-name exclusion against the household members is the precision
// signal that separates "...ADAMS GREENE" (income) from "...ADAMS CONNOR" (the
// owner paying themselves → transfer). A deposit from one of the household's
// own companies depends on which account receives it — see the entity rules
// below: into an account of that same company it is a transfer, into the
// owner's personal account it is salary/dividends and stays income.
const INCOME_WORD_RE = /\b(payroll|salary|paycheque|paycheck)\b/i;
const DIRECT_DEPOSIT_FROM_RE = /\bdirect deposit from\b/i;
const OWN_ACCOUNT_RE =
  /\b(chequing|checking|savings|tfsa|fhsa|rrsp|rrif|rdsp|margin|crypto)\b/i;
// Government benefit inflows — EI, CRA benefits, GST/HST credit, OAS, etc. —
// are external income (positive, taxable or benefit money in), not refunds or
// internal transfers. Confirmed prod narrative: "EI CANADA". Each alternative
// requires a SPECIFIC benefit token (not a bare "canada") so brand names that
// share a prefix — "CANADA GOOSE", "CANADA COMPUTERS" — do not match.
const GOV_BENEFIT_RE =
  /\b(ei canada|employment insurance|canada (?:pro|fed|rit|workers benefit|child benefit|recovery benefit|emergency (?:response|student) benefit)|fed(?:eral)?\s*\/?\s*prov(?:incial)?\s+pymt|canada (?:gst|hst)|gst\/hst credit|old age security|canada pension plan|universal child care benefit)\b/i;

/**
 * A payroll company named as the payer. Wise words it "Received money from
 * <provider>", which on a personal account is otherwise a transfer (as likely a
 * friend repaying), so pay went missing from income. Tied to the payer's
 * position: the provider's name elsewhere in the text proves nothing. It needs
 * no owner-name check, because providers print the employee's name as reference.
 */
const PAYROLL_PROVIDER_INFLOW_RE =
  /\b(?:direct deposit from|received money from|misc payment)\s+(?:rippling|deel|gusto|adp|ceridian|dayforce|payworks|wagepoint|paychex|justworks|trinet|nethris)\b/i;

function tokenizeName(s: string): string[] {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);
}

/**
 * True when the payee text names a household member — every token of some
 * member's name is present in the payee. A token-SUPERSET test (not substring)
 * so a shared surname alone ("ADAMS" in both "Connor Adams" and an external
 * "ADAMS GREENE") does not misclassify external income as a self transfer.
 */
function isOwnNameDeposit(
  payeeTokens: Set<string>,
  ownerNames: string[],
): boolean {
  return ownerNames.some((name) => {
    const memberTokens = tokenizeName(name);
    return memberTokens.length > 0 && memberTokens.every((t) => payeeTokens.has(t));
  });
}

function detectsIncome(
  haystack: string,
  amount: number,
  ownerNames: string[],
): boolean {
  if (amount <= 0) return false;
  if (INCOME_WORD_RE.test(haystack)) return true;
  if (GOV_BENEFIT_RE.test(haystack)) return true;
  if (!DIRECT_DEPOSIT_FROM_RE.test(haystack)) return false;
  if (OWN_ACCOUNT_RE.test(haystack)) return false;
  return !isOwnNameDeposit(new Set(tokenizeName(haystack)), ownerNames);
}

/**
 * Company-form suffixes. Bank narratives truncate ("CDG LABS IN") or drop them,
 * so an entity is matched on its distinctive tokens only.
 */
const CORP_SUFFIX_TOKENS = new Set([
  'inc', 'incorporated', 'ltd', 'limited', 'corp', 'corporation', 'co', 'company', 'llc', 'ltee', 'ulc',
]);

function entityTokens(legalName: string): string[] {
  return tokenizeName(legalName).filter((t) => !CORP_SUFFIX_TOKENS.has(t));
}

function namesEntity(payeeTokens: Set<string>, legalName: string): boolean {
  const tokens = entityTokens(legalName);
  return tokens.length > 0 && tokens.every((t) => payeeTokens.has(t));
}

/** "Direct deposit from X" / "Received money from X" / "Misc payment X": an inflow naming its payer. */
const PAYER_NAMED_INFLOW_RE = /\b(direct deposit from|received money from|misc payment)\b/i;
/**
 * Wise's wording for every incoming payment. The client-receipt rule keys on
 * this alone: "direct deposit from <external>" is already income under the
 * owner-name rule, and an external "misc payment" onto a corp account is as
 * likely a CRA refund as revenue.
 */
const RECEIVED_MONEY_FROM_RE = /\breceived money from\b/i;

/** The tax entity that owns the account a row sits on. */
export interface AccountEntityContext {
  kind: 'personal' | 'corp';
  /** The entity's legal name (for a corp, e.g. "CDG LABS INC."). */
  legalName: string;
  /**
   * Every household company's legal name, the account's own included. A payer
   * matching one of these, or an owner name, is the household paying itself.
   */
  householdEntityNames: string[];
}

/**
 * Money arriving on an account from the very entity that owns it — e.g. the
 * corp's Wise account sending to the corp's Wealthsimple chequing, which reads
 * "Direct deposit from CDG LABS INC". That is the entity moving its own money,
 * whatever the detector would otherwise make of a "direct deposit from".
 * Personal accounts are covered by the owner-name rule instead.
 */
function isSameEntityInflow(haystack: string, amount: number, entity: AccountEntityContext | null): boolean {
  if (amount <= 0 || entity == null || entity.kind !== 'corp') return false;
  if (!PAYER_NAMED_INFLOW_RE.test(haystack)) return false;
  return namesEntity(new Set(tokenizeName(haystack)), entity.legalName);
}

/**
 * A client paying a company: an inflow onto a corp account naming a payer that
 * is neither a household member nor any household company. Wise words every
 * receipt "Received money from <payer>", which the generic transfer rule would
 * otherwise claim. Corp accounts only — on a personal account "received money
 * from <person>" is as likely a friend repaying as income, and stays a transfer.
 */
function isCorpExternalReceipt(
  haystack: string,
  amount: number,
  entity: AccountEntityContext | null,
  ownerNames: string[],
): boolean {
  if (amount <= 0 || entity == null || entity.kind !== 'corp') return false;
  if (!RECEIVED_MONEY_FROM_RE.test(haystack)) return false;
  const tokens = new Set(tokenizeName(haystack));
  if (isOwnNameDeposit(tokens, ownerNames)) return false;
  return !entity.householdEntityNames.some((name) => namesEntity(tokens, name));
}

/**
 * The type the entity rules alone assign a row, or null when neither fires:
 * `transfer` for an inflow from the entity that owns the account, `income` for a
 * client receipt into a corp account. Shared with the historical re-type
 * (retypeEntityFlows.ts) so it cannot drift from what imports and the nightly
 * backfill decide.
 */
export function entityFlowType(input: {
  merchantRaw: string;
  merchantClean: string;
  amount: number;
  ownerNames?: string[];
  accountEntity?: AccountEntityContext | null;
}): 'transfer' | 'income' | null {
  const haystack = `${input.merchantRaw} ${input.merchantClean}`.trim();
  const entity = input.accountEntity ?? null;
  if (isSameEntityInflow(haystack, input.amount, entity)) return 'transfer';
  if (detectsIncome(haystack, input.amount, input.ownerNames ?? [])) return null;
  if (isCorpExternalReceipt(haystack, input.amount, entity, input.ownerNames ?? [])) return 'income';
  return null;
}

export interface DetectTypeInput {
  merchantRaw: string;
  merchantClean: string;
  amount: number;
  /**
   * Owner-side names for the household — member User display names plus any
   * partner Contact names (see loadHouseholdOwnerNames). Used to tell an external
   * payroll direct deposit (income) apart from a self-deposit made under an
   * owner's or partner's own name (transfer). Optional: when omitted, any
   * "direct deposit from <X>" that isn't an own-account movement is treated as
   * external income.
   */
  ownerNames?: string[];
  /**
   * The tax entity that owns the row's account. Lets a deposit from a household
   * company be told apart by WHERE it lands: same company → transfer; the
   * owner's personal account → income. Optional; without it neither entity rule
   * fires and behaviour is unchanged.
   */
  accountEntity?: AccountEntityContext | null;
}

function typed(txnType: TxnType, confidence: Signal['confidence'], rationale: string): Signal[] {
  return [{ source: 'type-detect', confidence, fields: { txnType }, rationale }];
}

/** Income settles the category too; left open, the AI fallback filed pay as "Transfer" or "Payment". */
function income(rationale: string): Signal[] {
  return [{ source: 'type-detect', confidence: 'high', fields: { txnType: 'income', autoCategory: 'Income' }, rationale }];
}

/** First narrative pattern that matches, honouring its sign requirement. */
function matchPattern(haystack: string, amount: number): Pattern | null {
  return PATTERNS.find((p) => p.re.test(haystack) && signAllows(p.requireSign, amount)) ?? null;
}

function signAllows(requireSign: Pattern['requireSign'], amount: number): boolean {
  if (requireSign === 'positive') return amount > 0;
  if (requireSign === 'negative') return amount < 0;
  return true;
}

function patternSignal(p: Pattern): Signal {
  const fields: Signal['fields'] = { txnType: p.type };
  if (p.category != null) fields.autoCategory = p.category;
  return { source: 'type-detect', confidence: 'high', fields, rationale: `narrative matched ${p.type}` };
}

export function runDetectTypeStage(input: DetectTypeInput): Signal[] {
  const haystack = `${input.merchantRaw} ${input.merchantClean}`.trim();
  const ownerNames = input.ownerNames ?? [];
  const entity = input.accountEntity ?? null;

  const trimmedRaw = input.merchantRaw.trim().toLowerCase();
  const exact = EXACT_RAW_MATCHES.find(
    (m) => m.value === trimmedRaw && signAllows(m.requireSign, input.amount),
  );
  if (exact) return typed(exact.type, 'high', `narrative matched ${exact.type} (bare ${exact.value})`);

  // Order matters: a company moving its own money is decided before the
  // external-direct-deposit income rule could claim it.
  if (isSameEntityInflow(haystack, input.amount, entity)) {
    return typed('transfer', 'high', 'inflow from the entity that owns this account (internal move)');
  }
  if (input.amount > 0 && PAYROLL_PROVIDER_INFLOW_RE.test(haystack)) {
    return income('paid by a payroll provider');
  }
  if (detectsIncome(haystack, input.amount, ownerNames)) {
    return income('narrative matched income (payroll / government benefit / external direct deposit)');
  }
  if (isCorpExternalReceipt(haystack, input.amount, entity, ownerNames)) {
    return income('receipt from an external payer into a corporate account');
  }

  const pattern = matchPattern(haystack, input.amount);
  if (pattern) return [patternSignal(pattern)];

  return input.amount < 0
    ? typed('purchase', 'medium', 'negative amount with no narrative cue')
    : typed('unknown', 'low', 'positive amount with no narrative cue');
}
