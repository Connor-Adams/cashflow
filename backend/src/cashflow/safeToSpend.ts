/**
 * Safe-to-spend calculation (issue #199).
 *
 * Formula (single currency). Accounts and their transactions are the ones the
 * viewer may see; planned events, subscriptions and goals have no owner and are
 * the household's:
 *
 *   safe_to_spend =
 *     current_available_cash
 *     - upcoming_required_expenses        (planned-event outflows in the window)
 *     - required_savings_contributions    (sum of FinancialGoal required monthly)
 *     - expected_credit_card_payments     (sum of CC balances, sign-flipped)
 *     - minimum_buffer                    (user-configured floor)
 *
 * The math is split between a pure `composeSafeToSpend` (so tests can hit it
 * without a DB) and a thin orchestrator `computeSafeToSpend` that pulls the
 * inputs. Result always returns the full breakdown — the UI shows it on
 * click and we want clients to render without a follow-up request.
 */
import { Op, type WhereOptions } from 'sequelize';
import { visibleToViewer } from '../auth/scope';
import {
  Account,
  Entity,
  FinancialGoal,
  CashflowSettings,
  LiabilityAccount,
  Transaction,
} from '../models';
import type { PlannedEvent } from '../models/PlannedEvent';
import { normalizeMerchantName } from '../subscriptions/detect';
import {
  creditCardReservation,
  isCardPaymentInflow,
  isStatementStale,
} from './creditCardReservation';
import { CASHFLOW_SETTINGS_DEFAULTS } from '../models/CashflowSettings';
import { balanceAtDate } from '../networth/balanceAtDate';
import { loadLiabilities, toDebtInputs } from '../debt/loadLiabilities';
import {
  composeSurplus,
  selectTopGoal,
  DEFAULT_ASSUMED_ANNUAL_RETURN_RATE,
  DEFAULT_SURPLUS_HORIZON_YEARS,
} from './surplus';
import type { Surplus } from '@cashflow/shared';
import {
  gatherPlannedOccurrences,
  resolveForecastCurrency,
} from '../forecast/gatherOccurrences';
import { projectGoal } from '../goals/projection';
import {
  detectRecurringIncome,
  projectRecurringIncome,
  type IncomeTxn,
} from './recurringIncome';
import { projectOwnerDrawIncome, type OwnerDraw } from './ownerDraws';
import { toUnits, fromUnits } from '../util/numbers';

/** History window scanned for recurring-income detection. */
const INCOME_LOOKBACK_DAYS = 180;

/**
 * History window averaged for owner-draw income (#990). Shorter than the
 * paycheck lookback on purpose: a draw average should track how much the
 * owner is currently paying themselves, not smooth over half a year.
 */
const OWNER_DRAW_LOOKBACK_DAYS = 90;

/**
 * History window scanned to infer which merchants are funded by a credit card.
 * Matches the recurring-detector window (routes/recurring.ts) so a subscription
 * and its funding-account inference are derived from the same span of charges.
 */
const CARD_FUNDING_LOOKBACK_DAYS = 180;

/** Transaction types that are positive but never count as recurring income. */
const INCOME_EXCLUDED_TXN_TYPES = new Set([
  'transfer',
  'payment',
  'refund',
  'reward',
  'investment',
  'dividend',
]);

/** Cash-bearing account types — match the forecast engine's exclusion list. */
const CASH_EXCLUDED_TYPES = new Set(['investment', 'credit_card', 'loan']);

/** Credit-card account types — used to size the expected-payments deduction. */
const CREDIT_CARD_TYPES = new Set(['credit_card']);

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * Safe-to-spend is a PERSONAL liquidity figure: corporate-entity accounts hold
 * business money the user can't personally spend. Returns the set of `corp`-kind
 * tax-entity ids for the household so the cash/CC/currency steps can drop any
 * account tagged to one. Accounts with a null `entityId` are treated as personal
 * (the Account create-hook defaults new accounts to the personal entity).
 */
export async function getCorpEntityIds(
  householdId: number,
): Promise<Set<number>> {
  const corps = await Entity.findAll({
    where: { householdId, kind: 'corp' },
    attributes: ['id'],
  });
  return new Set(corps.map((e) => e.id));
}

/** True when an account belongs to a corporate tax entity (so: not personal). */
function isCorpAccount(
  account: Account,
  corpEntityIds: ReadonlySet<number>,
): boolean {
  return account.entityId != null && corpEntityIds.has(account.entityId);
}

export type SafeToSpendBreakdown = {
  currentCash: number;
  /**
   * Total income expected inside the window — added back. The sum of
   * `recurringIncome` and `ownerDrawIncome`, which explain where it came from.
   */
  expectedIncome: number;
  /** Recurring-paycheck share of `expectedIncome` (#970). */
  recurringIncome: number;
  /** Owner-draw (corp -> personal distribution) share of `expectedIncome` (#990). */
  ownerDrawIncome: number;
  upcomingRequiredExpenses: number;
  requiredSavingsContributions: number;
  expectedCreditCardPayments: number;
  minimumBuffer: number;
  /**
   * Names of cards whose reserved statement is more than one billing cycle old
   * — a newer statement has not been imported, so that reservation may be out
   * of date. Empty when every reserved statement is current.
   */
  staleCreditCardStatements: string[];
};

export type SafeToSpendResult = {
  currency: string;
  asOfDate: string;
  windowDays: number;
  windowEndDate: string;
  /** Final number (currentCash minus all deductions). May be negative. */
  value: number;
  /** True when value < 0 — convenience flag for the UI warning state. */
  isNegative: boolean;
  breakdown: SafeToSpendBreakdown;
  /** Mirror of the booleans applied to this calculation. */
  settings: {
    minimumCashBuffer: string;
    safeToSpendWindowDays: number;
    includeCreditCardBalance: boolean;
    includeGoalContributions: boolean;
  };
};

export type SafeToSpendSettingsLike = {
  minimumCashBuffer: string;
  safeToSpendWindowDays: number;
  includeCreditCardBalance: boolean;
  includeGoalContributions: boolean;
};

/**
 * Pure composer — no DB. Takes already-collected inputs, applies the
 * include-* toggles, sums, and rounds. Exported so unit tests can exercise
 * the math without touching sequelize.
 */
export function composeSafeToSpend(input: {
  currency: string;
  asOfDate: string;
  windowDays: number;
  windowEndDate: string;
  currentCash: number;
  /** Recurring-paycheck leg (#970). Non-finite or negative values clamp to 0. */
  recurringIncome?: number;
  /** Owner-draw leg (#990). Non-finite or negative values clamp to 0. */
  ownerDrawIncome?: number;
  upcomingRequiredExpenses: number;
  requiredSavingsContributions: number;
  expectedCreditCardPayments: number;
  minimumBuffer: number;
  /** Cards whose reserved statement is stale (see the breakdown field). */
  staleCreditCardStatements?: string[];
  settings: SafeToSpendSettingsLike;
}): SafeToSpendResult {
  const goalContrib = input.settings.includeGoalContributions
    ? input.requiredSavingsContributions
    : 0;
  const ccPayments = input.settings.includeCreditCardBalance
    ? input.expectedCreditCardPayments
    : 0;
  // Income can only ever add. A non-finite or negative leg is a detector bug,
  // not a reason to silently deduct from what the user can spend.
  const recurringIncome = clampIncome(input.recurringIncome);
  const ownerDrawIncome = clampIncome(input.ownerDrawIncome);
  const expectedIncome = recurringIncome + ownerDrawIncome;

  const value = round2(
    input.currentCash +
      expectedIncome -
      input.upcomingRequiredExpenses -
      goalContrib -
      ccPayments -
      input.minimumBuffer,
  );

  return {
    currency: input.currency,
    asOfDate: input.asOfDate,
    windowDays: input.windowDays,
    windowEndDate: input.windowEndDate,
    value,
    isNegative: value < 0,
    breakdown: {
      currentCash: round2(input.currentCash),
      expectedIncome: round2(expectedIncome),
      recurringIncome: round2(recurringIncome),
      ownerDrawIncome: round2(ownerDrawIncome),
      upcomingRequiredExpenses: round2(input.upcomingRequiredExpenses),
      requiredSavingsContributions: round2(goalContrib),
      expectedCreditCardPayments: round2(ccPayments),
      minimumBuffer: round2(input.minimumBuffer),
      staleCreditCardStatements: [...(input.staleCreditCardStatements ?? [])],
    },
    settings: { ...input.settings },
  };
}

function round2(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100) / 100;
}

/** An income leg, floored at 0 — income adds or does nothing, never subtracts. */
function clampIncome(n: number | undefined): number {
  return Number.isFinite(n) && n! > 0 ? n! : 0;
}

/** Nominal days per month used to prorate monthly amounts to the window. */
const DAYS_PER_MONTH = 30;

/**
 * Prorate a per-MONTH amount down to the safe-to-spend window. A 14-day
 * window reserves ~14/30 of the monthly figure, matching how upcoming
 * expenses only reflect their in-window occurrences — otherwise a short
 * window would still subtract a full month of goal contributions and
 * understate safe-to-spend. Exported for unit coverage. Non-positive
 * windows clamp to 0.
 */
export function proRateMonthlyToWindow(
  monthlyAmount: number,
  windowDays: number,
): number {
  if (!Number.isFinite(monthlyAmount) || !Number.isFinite(windowDays)) return 0;
  if (windowDays <= 0) return 0;
  return (monthlyAmount * windowDays) / DAYS_PER_MONTH;
}

/** Whole days from `start` to `end`; negative when `end` precedes `start`. */
function daysBetweenIso(start: string, end: string): number {
  const toMs = (iso: string): number => {
    const [y, m, d] = iso.split('-').map((p) => parseInt(p, 10));
    return Date.UTC(y, m - 1, d);
  };
  return (toMs(end) - toMs(start)) / MS_PER_DAY;
}

function addDaysIso(iso: string, days: number): string {
  const [y, m, d] = iso.split('-').map((p) => parseInt(p, 10));
  const ms = Date.UTC(y, m - 1, d) + days * MS_PER_DAY;
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * Resolve which currency to compute against when the caller omits one.
 * Picks the currency with the largest absolute cash balance across the
 * household's eligible (non-investment, non-credit-card, non-loan) accounts.
 * Falls back to CAD when the household has no cash on hand yet.
 *
 * Delegates the largest-abs/CAD-tiebreak algorithm to the shared
 * `resolveForecastCurrency` (#404); the only safe-to-spend-specific input is
 * the cash exclusion set, which is wider than the forecast route's.
 */
export async function resolveDefaultCurrency(
  householdId: number,
  asOfDate: string,
  viewerUserId?: number,
): Promise<string> {
  const corpEntityIds = await getCorpEntityIds(householdId);
  return resolveForecastCurrency(
    householdId,
    asOfDate,
    CASH_EXCLUDED_TYPES,
    corpEntityIds,
    viewerUserId,
  );
}

/** The household's accounts that `viewerUserId` may see; all of them without one. */
function loadAccounts(householdId: number, viewerUserId: number | undefined): Promise<Account[]> {
  return Account.findAll({
    where: { householdId, ...visibleToViewer(viewerUserId, 'ownerUserId') } as WhereOptions,
  });
}

/**
 * Compute current cash for the given currency. Sums `balanceAtDate` over
 * the household's non-investment, non-credit-card accounts, filtered to
 * the requested currency.
 */
export async function getCurrentCash(
  householdId: number,
  currency: string,
  asOfDate: string,
  corpEntityIds: ReadonlySet<number> = new Set(),
  viewerUserId?: number,
): Promise<number> {
  const accounts = await loadAccounts(householdId, viewerUserId);
  let totalU = 0;
  for (const acc of accounts) {
    if (CASH_EXCLUDED_TYPES.has(acc.accountType)) continue;
    if (isCorpAccount(acc, corpEntityIds)) continue;
    if (acc.closedAt && acc.closedAt <= asOfDate) continue;
    const bal = await balanceAtDate(acc, asOfDate);
    for (const { currency: ccy, amount } of bal) {
      if (ccy === currency) totalU += toUnits(amount);
    }
  }
  return fromUnits(totalU);
}

/** The two independent sources safe-to-spend's income leg is built from. */
export type IncomeLegs = {
  /** Recurring paychecks projected into the window (#970). */
  recurringIncome: number;
  /** Trailing-average corp -> personal owner draws prorated to the window (#990). */
  ownerDrawIncome: number;
};

/**
 * Both income legs, from one pass over the household's personal cash inflows.
 *
 * Two detectors, two shapes of income:
 *
 * - **Recurring paycheck** — stable amount, recognised cadence. Scans the last
 *   `INCOME_LOOKBACK_DAYS` and sums the stream occurrences landing inside
 *   [asOfDate, windowEndDate]. Conservative on purpose: over-counting income
 *   tells the user they can spend money they don't have.
 * - **Owner draw** (#990) — a personal inflow whose `linkedTransactionId`
 *   resolves to a transaction in a *corp*-entity account. That crossing of the
 *   entity boundary is a distribution, i.e. personal income; averaged over
 *   `OWNER_DRAW_LOOKBACK_DAYS` because draws are lumpy in both amount and
 *   timing and will never fit a cadence.
 *
 * The legs are **disjoint by construction**: a corp-linked inflow is removed
 * from the paycheck detector's input before detection runs, so an inflow can
 * only ever be counted once. They compose — a salaried user scores 0 draws, an
 * owner-operator scores 0 paychecks, and someone with both gets both.
 *
 * Corporate-entity accounts, non-income positive types (transfers, refunds,
 * card payments…) and other currencies are excluded from the paycheck leg;
 * corp accounts and other currencies from the draw leg. An inflow linked to
 * another *personal* account is an internal shuffle and counts as neither; an
 * *unlinked* transfer inflow is a coverage gap (the corp side was not
 * imported) and is deliberately not counted.
 */
export async function getIncomeLegs(
  householdId: number,
  currency: string,
  asOfDate: string,
  windowEndDate: string,
  corpEntityIds: ReadonlySet<number> = new Set(),
  viewerUserId?: number,
): Promise<IncomeLegs> {
  const accounts = await loadAccounts(householdId, viewerUserId);
  const eligible = accounts.filter(
    (acc) =>
      !CASH_EXCLUDED_TYPES.has(acc.accountType) &&
      !isCorpAccount(acc, corpEntityIds) &&
      !(acc.closedAt && acc.closedAt <= asOfDate),
  );
  if (eligible.length === 0) {
    return { recurringIncome: 0, ownerDrawIncome: 0 };
  }

  const lookback = Math.max(INCOME_LOOKBACK_DAYS, OWNER_DRAW_LOOKBACK_DAYS);
  const fromDate = addDaysIso(asOfDate, -lookback);
  const { Transaction } = await import('../models');
  const rows = await Transaction.findAll({
    where: {
      accountId: { [Op.in]: eligible.map((a) => a.id) },
      currency,
      date: { [Op.gt]: fromDate, [Op.lte]: asOfDate },
    },
    attributes: [
      'date',
      'amount',
      'txnType',
      'merchantClean',
      'merchantRaw',
      'linkedTransactionId',
    ],
  });

  const inflows = rows.filter((r) => Number(r.amount) > 0);
  const corpLinkedIds = await resolveCorpLinkedTxnIds(
    inflows.map((r) => r.linkedTransactionId),
    householdId,
    corpEntityIds,
  );

  const txns: IncomeTxn[] = [];
  const draws: OwnerDraw[] = [];
  for (const r of inflows) {
    const amount = Number(r.amount);
    if (
      r.linkedTransactionId != null &&
      corpLinkedIds.has(r.linkedTransactionId)
    ) {
      // A draw. Kept out of the paycheck detector so it cannot be counted twice.
      draws.push({ date: r.date, amount });
      continue;
    }
    if (r.txnType && INCOME_EXCLUDED_TXN_TYPES.has(r.txnType)) continue;
    const merchant = (r.merchantClean || r.merchantRaw || '').trim();
    if (!merchant) continue;
    txns.push({ date: r.date, amount, merchant });
  }

  const streams = detectRecurringIncome(txns, asOfDate);
  return {
    recurringIncome: projectRecurringIncome(streams, asOfDate, windowEndDate),
    ownerDrawIncome: projectOwnerDrawIncome(
      draws,
      asOfDate,
      OWNER_DRAW_LOOKBACK_DAYS,
      daysBetweenIso(asOfDate, windowEndDate),
    ),
  };
}

/**
 * Of the given `linkedTransactionId`s, the subset whose transaction sits in a
 * corp-entity account of this household — i.e. the links that mark their
 * personal counterpart as an owner draw. Ids pointing at a personal account
 * are omitted. The corp account may be private to another member: only whether
 * the link crosses into a corp matters, and nothing of that side is returned.
 */
async function resolveCorpLinkedTxnIds(
  linkedIds: readonly (number | null)[],
  householdId: number,
  corpEntityIds: ReadonlySet<number>,
): Promise<Set<number>> {
  const ids = [...new Set(linkedIds.filter((id): id is number => id != null))];
  if (ids.length === 0 || corpEntityIds.size === 0) return new Set();

  const corpAccounts = await Account.findAll({
    where: { householdId, entityId: { [Op.in]: [...corpEntityIds] } },
    attributes: ['id'],
  });
  const corpAccountIds = new Set(corpAccounts.map((a) => a.id));
  if (corpAccountIds.size === 0) return new Set();

  const { Transaction } = await import('../models');
  const linked = await Transaction.findAll({
    where: { id: { [Op.in]: ids } },
    attributes: ['id', 'accountId'],
  });
  return new Set(
    linked.filter((t) => corpAccountIds.has(t.accountId)).map((t) => t.id),
  );
}

/**
 * Sum required expense planned-events (type=expense) inside
 * [asOfDate, windowEndDate], in the requested currency, scoped to the
 * household. `debt_payment` is handled separately by the credit-card branch
 * (`expectedCreditCardPayments`) so we don't double-count.
 *
 * Both ordinary planned events and subscription-kind expectations count.
 * Subscriptions carry a `cadence` + `nextExpectedDate` instead of a
 * recurrenceRule, so we synthesize a rule for them — mirrors the forecast
 * route (routes/forecast.ts), which fixed the same exclusion for the chart.
 *
 * The amount of each row is multiplied by the number of occurrences that
 * fall inside the window (per `expandRecurrence`) — a weekly subscription
 * within a 30-day window contributes ~4x its single-row amount.
 */
export async function getUpcomingRequiredExpenses(
  householdId: number,
  currency: string,
  asOfDate: string,
  windowEndDate: string,
): Promise<number> {
  // Shared occurrence pipeline (#404): the PlannedEvent query +
  // subscription-RRULE synth + expandRecurrence loop lives in one place.
  // Each expense row contributes amount × (its in-window occurrence count).
  const occurrences = await gatherPlannedOccurrences({
    householdId,
    currency,
    from: asOfDate,
    to: windowEndDate,
    typeFilter: 'expense',
  });

  // A subscription expectation is DETECTED from card/bank charges — its future
  // occurrences are only a *cash* outflow in this window when the charge hits a
  // bank account. When it lands on a credit card, that spend rolls into the card
  // balance the expected-credit-card-payment leg already reserves; counting the
  // projected occurrence here too double-reserves the same recurring charge. The
  // #199 double-count guard only excluded `debt_payment`-type events and missed
  // this, because subscriptions store no funding account (detection groups by
  // merchant only). Infer it: drop any subscription whose merchant is charged to
  // one of the household's cards. Ordinary planned events and bank-funded
  // subscriptions are unaffected.
  const cardFundedMerchants = await getCardFundedMerchantKeys(
    householdId,
    asOfDate,
  );

  let totalU = 0;
  for (const { row } of occurrences) {
    if (row.kind === 'subscription' && isCardFunded(row, cardFundedMerchants)) {
      continue;
    }
    const amount = Number(row.amount);
    if (!Number.isFinite(amount)) continue;
    totalU += toUnits(amount);
  }
  return fromUnits(totalU);
}

/** True when a subscription row's merchant is charged to a credit card. */
function isCardFunded(
  row: PlannedEvent,
  cardFundedMerchants: ReadonlySet<string>,
): boolean {
  if (cardFundedMerchants.size === 0) return false;
  return cardFundedMerchants.has(normalizeMerchantName(row.normalizedName ?? row.name));
}

/**
 * Normalized merchant keys whose charges land on one of the household's
 * credit-card accounts within the last CARD_FUNDING_LOOKBACK_DAYS. Keys are
 * derived exactly as subscription `normalizedName` is (merchantClean ?? raw,
 * `normalizeMerchantName`) so a card-funded subscription matches by equality.
 * Empty set when the household has no cards (or no in-window card charges), so
 * the required-expense leg is unchanged for card-free households.
 *
 * Household-wide on purpose, unlike the cash and card legs: a subscription paid
 * with the other member's private card costs the viewer no cash either. The
 * keys only drop rows from a sum; they never reach a response.
 */
export async function getCardFundedMerchantKeys(
  householdId: number,
  asOfDate: string,
): Promise<Set<string>> {
  const accounts = await Account.findAll({ where: { householdId } });
  const cardIds = accounts
    .filter((a) => CREDIT_CARD_TYPES.has(a.accountType))
    .map((a) => a.id);
  if (cardIds.length === 0) return new Set();

  const fromDate = addDaysIso(asOfDate, -CARD_FUNDING_LOOKBACK_DAYS);
  const rows = await Transaction.findAll({
    where: {
      accountId: { [Op.in]: cardIds },
      // Charges leave a card as a negative amount (codebase convention); credits
      // and inbound payments are positive and never fund a subscription.
      amount: { [Op.lt]: 0 },
      date: { [Op.gt]: fromDate, [Op.lte]: asOfDate },
    },
    attributes: ['merchantClean', 'merchantRaw'],
  });

  const keys = new Set<string>();
  for (const r of rows) {
    const merchant =
      (r.merchantClean ?? '').trim() || (r.merchantRaw ?? '').trim();
    if (merchant) keys.add(normalizeMerchantName(merchant));
  }
  return keys;
}

/**
 * Sum required monthly contributions from active financial goals in the
 * requested currency. For each goal we run `projectGoal` to derive
 * `requiredMonthlyContribution`, then fall back to the user-declared
 * `monthlyContribution` if the projection didn't compute one (e.g. no
 * targetDate). Goals without either are skipped — they're treated as
 * passive savings, not forced expenses.
 *
 * The summed monthly figure is prorated to `windowDays` so it lines up with
 * the window-scoped upcoming-expenses total — a 14-day window only reserves
 * ~14/30 of a month of contributions, not a whole month.
 */
export async function getRequiredSavingsContributions(
  householdId: number,
  currency: string,
  asOfDate: string,
  windowDays: number,
): Promise<number> {
  const rows = await FinancialGoal.findAll({
    where: { householdId, status: 'active', currency },
  });
  let totalU = 0;
  for (const row of rows) {
    const projection = projectGoal({
      targetAmount: String(row.targetAmount),
      currentAmount: String(row.currentAmount),
      targetDate: row.targetDate,
      monthlyContribution:
        row.monthlyContribution == null ? null : String(row.monthlyContribution),
      today: asOfDate,
    });
    const required = projection.requiredMonthlyContribution;
    if (required != null) {
      totalU += toUnits(Number(required));
      continue;
    }
    // No projection (no targetDate). Fall back to the user-declared
    // monthly contribution as the floor.
    if (row.monthlyContribution != null) {
      const n = Number(row.monthlyContribution);
      if (Number.isFinite(n) && n > 0) totalU += toUnits(n);
    }
  }
  return proRateMonthlyToWindow(fromUnits(totalU), windowDays);
}

/** The credit-card leg of safe-to-spend, plus which reserved statements are stale. */
export type CreditCardPaymentsLeg = {
  total: number;
  staleCreditCardStatements: string[];
};

/**
 * Sum the cash safe-to-spend should reserve for credit-card payments in the
 * requested currency. Per card we reserve the *statement balance* (what is
 * billed and due) less any payments into the card dated after the statement
 * date, gated by the card's due day so a balance due next cycle is not
 * reserved this window — see `creditCardReservation`. When no statement data
 * is captured we fall back to the full current running balance (sign-flipped
 * from the negative charge balance) so we never under-reserve. Positive
 * (credit) balances contribute 0. Cards whose reserved statement is more than
 * one billing cycle old are named in `staleCreditCardStatements`.
 */
export async function getExpectedCreditCardPayments(
  householdId: number,
  currency: string,
  asOfDate: string,
  windowEndDate: string,
  corpEntityIds: ReadonlySet<number> = new Set(),
  viewerUserId?: number,
): Promise<CreditCardPaymentsLeg> {
  const accounts = await loadAccounts(householdId, viewerUserId);
  const cards = accounts.filter(
    (acc) =>
      CREDIT_CARD_TYPES.has(acc.accountType) &&
      !isCorpAccount(acc, corpEntityIds) &&
      !(acc.closedAt && acc.closedAt <= asOfDate),
  );
  if (cards.length === 0) return { total: 0, staleCreditCardStatements: [] };

  const profiles = await LiabilityAccount.findAll({
    where: { accountId: { [Op.in]: cards.map((c) => c.id) } },
  });
  const profileByAccount = new Map(profiles.map((p) => [p.accountId, p]));
  const paymentsByAccount = await getCardPaymentsSinceStatement(
    profiles,
    currency,
    asOfDate,
  );

  let totalU = 0;
  const staleCreditCardStatements: string[] = [];
  for (const acc of cards) {
    const profile = profileByAccount.get(acc.id);
    const statementBalance = statementBalanceIn(profile, acc, currency);
    const reservation = creditCardReservation(
      {
        currentBalanceOwed: await cardOwedAt(acc, currency, asOfDate),
        statementBalance,
        dueDay: profile?.dueDay ?? null,
        paymentsSinceStatement: paymentsByAccount.get(acc.id) ?? 0,
      },
      asOfDate,
      windowEndDate,
    );
    totalU += toUnits(reservation);
    if (statementBalance != null && isStatementStale(profile?.statementDate ?? null, asOfDate)) {
      staleCreditCardStatements.push(acc.name);
    }
  }
  return { total: fromUnits(totalU), staleCreditCardStatements };
}

/** Magnitude owed on a card in `currency` at `asOfDate` (0 for a credit balance). */
async function cardOwedAt(acc: Account, currency: string, asOfDate: string): Promise<number> {
  let owedU = 0;
  for (const { currency: ccy, amount } of await balanceAtDate(acc, asOfDate)) {
    if (ccy === currency && amount < 0) owedU += toUnits(-amount);
  }
  return fromUnits(owedU);
}

/**
 * The card's stored statement balance, or null when none is captured. It lives
 * in the account's default currency, so a request in any other currency gets
 * null and falls back to the live balance.
 */
function statementBalanceIn(
  profile: LiabilityAccount | undefined,
  acc: Account,
  currency: string,
): number | null {
  if (profile?.statementBalance == null || acc.defaultCurrency !== currency) return null;
  return Number(profile.statementBalance);
}

/**
 * Per card, the sum of payments into it (see `isCardPaymentInflow`) dated
 * strictly after its stored statement date and on or before `asOfDate`, in the
 * requested currency. Cards without a statement date contribute nothing — with
 * no cut date there is no way to tell which payments the bill already reflects.
 */
async function getCardPaymentsSinceStatement(
  profiles: readonly LiabilityAccount[],
  currency: string,
  asOfDate: string,
): Promise<Map<number, number>> {
  const statementDateByAccount = new Map<number, string>();
  for (const p of profiles) {
    if (p.statementDate != null) statementDateByAccount.set(p.accountId, p.statementDate);
  }
  const out = new Map<number, number>();
  if (statementDateByAccount.size === 0) return out;

  const earliest = [...statementDateByAccount.values()].sort()[0];
  const rows = await Transaction.findAll({
    where: {
      accountId: { [Op.in]: [...statementDateByAccount.keys()] },
      currency,
      amount: { [Op.gt]: 0 },
      date: { [Op.gt]: earliest, [Op.lte]: asOfDate },
    },
    attributes: ['accountId', 'date', 'amount', 'txnType', 'merchantRaw', 'merchantClean', 'finalCategory'],
  });
  const totalsU = new Map<number, number>();
  for (const r of rows) {
    const cut = statementDateByAccount.get(r.accountId);
    if (cut == null || r.date <= cut) continue;
    const amount = Number(r.amount);
    const isPayment = isCardPaymentInflow({
      amount,
      txnType: r.txnType,
      merchantRaw: r.merchantRaw,
      merchantClean: r.merchantClean,
      category: r.finalCategory,
    });
    if (!isPayment) continue;
    totalsU.set(r.accountId, (totalsU.get(r.accountId) ?? 0) + toUnits(amount));
  }
  for (const [accountId, u] of totalsU) out.set(accountId, fromUnits(u));
  return out;
}

/** Lazy-load (or default) the user's settings row. */
export async function loadSettingsOrDefaults(
  userId: number,
): Promise<SafeToSpendSettingsLike> {
  const row = await CashflowSettings.findOne({ where: { userId } });
  if (!row) return { ...CASHFLOW_SETTINGS_DEFAULTS };
  return {
    minimumCashBuffer: String(row.minimumCashBuffer),
    safeToSpendWindowDays: row.safeToSpendWindowDays,
    includeCreditCardBalance: row.includeCreditCardBalance,
    includeGoalContributions: row.includeGoalContributions,
  };
}

/**
 * Top-level orchestrator. Pulls inputs from the DB and feeds them into
 * `composeSafeToSpend`. Currency may be omitted — `resolveDefaultCurrency`
 * picks the largest cash currency among the accounts counted.
 */
export async function computeSafeToSpend(params: {
  /** Whose settings (buffer, window, toggles) apply. */
  userId: number;
  householdId: number;
  /** Whose accounts to count; everybody's when left out (superadmin). */
  viewerUserId?: number;
  currency?: string | null;
  asOfDate: string;
}): Promise<SafeToSpendResult> {
  const settings = await loadSettingsOrDefaults(params.userId);

  const currency =
    params.currency ??
    (await resolveDefaultCurrency(params.householdId, params.asOfDate, params.viewerUserId));

  const windowDays = settings.safeToSpendWindowDays;
  const windowEndDate = addDaysIso(params.asOfDate, windowDays);

  // Safe-to-spend is personal liquidity: drop corporate-entity accounts from
  // the cash + credit-card legs. Computed once and shared across both.
  const corpEntityIds = await getCorpEntityIds(params.householdId);

  const [
    currentCash,
    incomeLegs,
    upcomingRequiredExpenses,
    requiredSavingsContributions,
    creditCardLeg,
  ] = await Promise.all([
    getCurrentCash(params.householdId, currency, params.asOfDate, corpEntityIds, params.viewerUserId),
    getIncomeLegs(
      params.householdId,
      currency,
      params.asOfDate,
      windowEndDate,
      corpEntityIds,
      params.viewerUserId,
    ),
    getUpcomingRequiredExpenses(
      params.householdId,
      currency,
      params.asOfDate,
      windowEndDate,
    ),
    getRequiredSavingsContributions(
      params.householdId,
      currency,
      params.asOfDate,
      windowDays,
    ),
    getExpectedCreditCardPayments(
      params.householdId,
      currency,
      params.asOfDate,
      windowEndDate,
      corpEntityIds,
      params.viewerUserId,
    ),
  ]);

  return composeSafeToSpend({
    currency,
    asOfDate: params.asOfDate,
    windowDays,
    windowEndDate,
    currentCash,
    recurringIncome: incomeLegs.recurringIncome,
    ownerDrawIncome: incomeLegs.ownerDrawIncome,
    upcomingRequiredExpenses,
    requiredSavingsContributions,
    expectedCreditCardPayments: creditCardLeg.total,
    staleCreditCardStatements: creditCardLeg.staleCreditCardStatements,
    minimumBuffer: Number(settings.minimumCashBuffer),
    settings,
  });
}

/**
 * Read the user's assumed annual return rate (#654), falling back to the
 * default when no settings row exists or the value is non-finite/out-of-range.
 * Returned as a decimal (0.05 == 5%).
 */
export async function loadAssumedAnnualReturnRate(
  userId: number,
): Promise<number> {
  const row = await CashflowSettings.findOne({ where: { userId } });
  const raw =
    row != null
      ? Number(row.assumedAnnualReturnRate)
      : Number(CASHFLOW_SETTINGS_DEFAULTS.assumedAnnualReturnRate);
  if (!Number.isFinite(raw)) return DEFAULT_ASSUMED_ANNUAL_RETURN_RATE;
  return raw;
}

/**
 * Surplus decision hub (#654). Given an already-computed safe-to-spend result,
 * derive the investable surplus, the top active goal in the same currency, and
 * the payoff-vs-invest comparison against the in-currency debts the viewer sees.
 *
 * DB-aware orchestrator: loads goals + liabilities + the assumed-return setting,
 * then defers to the pure `composeSurplus`. Records nothing and moves no money.
 */
export async function computeSurplus(params: {
  userId: number;
  householdId: number;
  /** See {@link computeSafeToSpend}. */
  viewerUserId?: number;
  asOfDate: string;
  result: SafeToSpendResult;
}): Promise<Surplus> {
  const currency = params.result.currency;

  const [goals, liabilities, assumedAnnualReturnRate] = await Promise.all([
    FinancialGoal.findAll({
      where: { householdId: params.householdId, status: 'active', currency },
    }),
    loadLiabilities(
      params.householdId,
      params.asOfDate,
      undefined,
      visibleToViewer(params.viewerUserId, 'ownerUserId'),
    ),
    loadAssumedAnnualReturnRate(params.userId),
  ]);

  const topGoal = selectTopGoal(
    goals.map((g) => ({
      id: g.id,
      name: g.name,
      currency: g.currency,
      priority: g.priority,
      targetDate: g.targetDate,
    })),
  );

  // Scope debts to the surplus currency — other currencies don't contribute.
  const debts = toDebtInputs(liabilities.filter((l) => l.currency === currency));

  return composeSurplus({
    safeToSpendValue: params.result.value,
    buffer: params.result.breakdown.minimumBuffer,
    currency,
    topGoal,
    debts,
    assumedAnnualReturnRate,
    horizonYears: DEFAULT_SURPLUS_HORIZON_YEARS,
  });
}
