// Intentional frontend API-type barrel: a complete mirror of @cashflow/shared (imported by 100+ files).
// Not every re-exported type has a frontend consumer yet, and names like Label also exist as the
// backend model / UI component, so cross-package overlap is expected for this barrel.
// fallow-ignore-file unused-type
// fallow-ignore-file duplicate-export
export type {
  Account,
  AccountType,
  AccountMergeResult,
  AcbRealizedEvent,
  AcbResult,
  AcbTimelineState,
  AllocationByAccount,
  AllocationByAssetType,
  AllocationBySecurity,
  AuthUser,
  BySecurityAccountBreakdown,
  BySecurityRow,
  Category,
  CategoryTreeNode,
  ResolvedCategoryPath,
  Label,
  TransactionLabelRef,
  Contact,
  EnrichmentBackfillProgress,
  EnrichmentCoverage,
  EnrichmentSignal,
  EnrichmentStats,
  ExplanationSource,
  ManualEditAttribution,
  AiSuggestionAttribution,
  AppliedRuleAttribution,
  CategoryExplanation,
  SplitExplanation,
  BusinessExplanation,
  NotesExplanation,
  ReviewExplanation,
  TransactionExplanation,
  HoldingSnapshot,
  IncomeAccountRow,
  IncomeMonthRow,
  IncomeSecurityRow,
  IncomeTotalsRow,
  InvestmentActivity,
  PortfolioAllocation,
  PortfolioByAccountType,
  PortfolioByAccountTypeBucket,
  PortfolioByAccountTypeHarvestCandidate,
  PortfolioByAccountTypeRow,
  PortfolioByAccountTypeWarning,
  PortfolioBySecurity,
  PortfolioForwardIncome,
  PortfolioForwardIncomeAssetBucket,
  PortfolioForwardIncomeCadence,
  PortfolioForwardIncomeHoldingWithoutHistory,
  PortfolioForwardIncomeNextExDivEntry,
  PortfolioForwardIncomeRow,
  PortfolioForwardIncomeTaxBucket,
  PortfolioForwardIncomeUpcomingEntry,
  PortfolioIncome,
  PortfolioPerformance,
  PortfolioPerformanceByAccount,
  PortfolioPerformanceCaveats,
  PortfolioPerformancePoint,
  PortfolioPerformanceRange,
  PortfolioPerformanceStats,
  PortfolioLatestPrice,
  PortfolioPerAccountDetail,
  PortfolioRealized,
  PortfolioSecurityActivity,
  PortfolioSecurityCombined,
  PortfolioSecurityDetail,
  PortfolioSecurityHeader,
  PortfolioSecurityHolding,
  PortfolioSecurityListItem,
  PortfolioSecuritiesResponse,
  CorporateActionType,
  CreateCorporateActionRequest,
  CreatedActivity,
  CreateCorporateActionResponse,
  PortfolioSparklinePoint,
  PortfolioSparklines,
  PortfolioSummary,
  RealizedEvent,
  RealizedSecurityRow,
  RealizedTotalsRow,
  Rule,
  RuleAction,
  TxnTypeValue,
  Paginated,
  RollupRow,
  Security,
  SecurityPrice,
  StatementPreview,
  AccountStatement,
  StatementReconciliation,
  StatementTransaction,
  StatementDetailResponse,
  StatementListResponse,
  ItemizedSummary,
  Transaction,
  TransactionStatus,
  TransferPurpose,
  DebtPayoffStrategy,
  DebtLiability,
  DebtLiabilityProfile,
  PayoffMonthDebtLine,
  PayoffMonth,
  PayoffScheduledPayment,
  DebtPayoffPlan,
  DebtPayoffComparison,
  DebtOverview,
  DebtPayoffScenario,
  DebtScenarioResponse,
  DividendReconciliationStatus,
  DividendReconciliationRow,
  DividendUpcomingRow,
  DividendListResponse,
  DividendCandidate,
  DividendCandidatesResponse,
  CardPaymentStrategy,
  CardAutopayType,
  CreditCard,
  CreditCardsOverview,
  CreditCardProfile,
  CreditUtilizationByCurrency,
  CardPaymentPlannedEvent,
  CardSafeToSpendImpact,
  CreditCardPaymentResponse,
} from '@cashflow/shared'

/** Response item from GET /api/recurring — one detected recurring merchant. */
export type RecurringItem = {
  merchant: string
  currency: string
  cadence: 'monthly' | 'weekly'
  occurrences: number
  avgAmount: number
  amountStability: number
  lastSeen: string
  nextExpected: string
  category: string | null
}

/** Response shape for GET /api/recurring. */
export type RecurringResponse = {
  items: RecurringItem[]
  windowDays: number
  minOccurrences: number
}

/** Lifecycle state of a subscription row in the optimizer. */
export type SubscriptionStatus =
  | 'active'
  | 'cancelled'
  | 'ignored'
  | 'unknown'

/** Billing cadence of a subscription (Cashflow #291 — user-editable). */
export type SubscriptionCadence =
  | 'weekly'
  | 'monthly'
  | 'quarterly'
  | 'semiannual'
  | 'annual'

/** One row of the /api/subscriptions response. */
export type Subscription = {
  id: number
  householdId: number
  merchantName: string
  normalizedName: string
  amount: string
  currency: string
  cadence: SubscriptionCadence
  lastChargeDate: string
  nextExpectedDate: string | null
  status: SubscriptionStatus
  category: string | null
  annualizedCost: string
  priceChangeDetected: boolean
  pendingPriceChange: {
    id: number
    prevCents: number
    newCents: number
    pctChange: string
    detectedOn: string
  } | null
  cancellationUrl: string | null
  notes: string | null
  createdAt: string
  updatedAt: string
}

/** Response shape for GET /api/subscriptions. */
export type SubscriptionsResponse = {
  items: Subscription[]
}

/** PATCH /api/subscriptions/:id request body — only user-curated fields. */
export type SubscriptionPatch = {
  status?: SubscriptionStatus
  cadence?: SubscriptionCadence
  cancellationUrl?: string | null
  notes?: string | null
}

/** Allowed cancel-impact forecast horizons (months). */
export type CancelImpactHorizon = 6 | 12 | 24

/** Response shape for GET /api/subscriptions/:id/cancel-impact. */
export type CancelImpact = {
  /** Projected total spend over the horizon (== potential savings). */
  amount: number
  currency: string
  /** Number of expected occurrences inside the horizon. Fractional when a
   *  cadence period only partially fits the horizon (annual over 6 months
   *  → 0.5 expected renewals). */
  count: number
  horizonMonths: number
}

/** Response shape for GET /api/subscriptions/summary. */
export type SubscriptionsSummary = {
  totals: {
    active: number
    ignored: number
    cancelled: number
    unknown: number
    priceChangeDetected: number
  }
  byCurrency: Array<{
    currency: string
    activeCount: number
    monthlyCost: number
    annualCost: number
  }>
}

// -------- Money leaks dashboard (GET /api/money-leaks) -----------------
// Mirrors backend/src/money_leaks/detect.ts. Each leak row is detector
// output; identityKey + leakType are stable across reads so the UI can
// post dismissals without round-tripping through a numeric leak id.

/** Money-leak type emitted by the detectors. New types must be added in
 *  lockstep with MONEY_LEAK_TYPES on the backend. */
export type MoneyLeakType =
  | 'subscription_price_increase'
  | 'small_subscription'
  | 'recurring_fee'
  | 'duplicate_service'
  | 'delivery_fee_high'

export type MoneyLeakSeverity = 'low' | 'medium' | 'high'

/** One leak row as returned by GET /api/money-leaks. */
export type MoneyLeakItem = {
  leakType: MoneyLeakType
  identityKey: string
  title: string
  description: string
  currency: string
  monthlyImpact: number
  annualImpact: number
  severity: MoneyLeakSeverity
  meta: Record<string, unknown>
}

/** Response shape for GET /api/money-leaks. */
export type MoneyLeaksResponse = {
  items: MoneyLeakItem[]
  totals: {
    byCurrency: Array<{
      currency: string
      monthlyImpact: number
      annualImpact: number
      count: number
    }>
  }
}

/** One persisted dismissal row as returned by GET /api/money-leaks/dismissed. */
export type MoneyLeakDismissal = {
  id: number
  leakType: MoneyLeakType
  identityKey: string
  snapshot: Record<string, unknown> | null
  createdAt: string
  updatedAt: string
}

/** Response shape for GET /api/money-leaks/dismissed. */
export type MoneyLeakDismissedResponse = {
  items: MoneyLeakDismissal[]
}

// -------- Explain this month report (GET /api/reports/explain-month) ----
// Mirrors backend/src/summary/explainMonth.ts. The deterministic engine
// produces a month-over-month breakdown by currency plus a flat list of
// findings (spend changes, missing receipts, subscription changes, review
// backlog, business summary). The aiSummary field is filled in by the
// route when `ai=true` and OpenAI is configured; otherwise it stays null and
// aiSummaryStatus says why (not requested, not configured, or the call failed).

export type ExplainMonthFindingKind =
  | 'spend_change'
  | 'missing_receipt'
  | 'subscription_change'
  | 'review_needed'
  | 'business_summary'

export type ExplainMonthSeverity = 'low' | 'medium' | 'high'

/** Filter payload backing each finding — the page translates it into the
 *  TransactionsPage URL params it natively understands. */
export type ExplainMonthTransactionFilter = {
  dateFrom?: string
  dateTo?: string
  category?: string
  merchant?: string
  businessOnly?: boolean
  reviewFlag?: boolean
  currency?: string
}

export type ExplainMonthFinding = {
  id: string
  kind: ExplainMonthFindingKind
  title: string
  summary: string
  currency: string
  monthlyImpact: number
  severity: ExplainMonthSeverity
  supportingTransactionIds: number[]
  transactionFilter: ExplainMonthTransactionFilter
  meta: Record<string, unknown>
}

export type ExplainMonthCategoryDelta = {
  category: string
  current: number
  previous: number
  delta: number
  deltaPct: number | null
}

export type ExplainMonthMonthOverMonth = {
  currency: string
  currentSpend: number
  previousSpend: number
  spendDelta: number
  currentIncome: number
  previousIncome: number
  incomeDelta: number
  netCurrent: number
  netPrevious: number
  netDelta: number
  byCategory: ExplainMonthCategoryDelta[]
}

export type ExplainMonthResponse = {
  month: string
  previousMonth: string
  monthOverMonth: ExplainMonthMonthOverMonth[]
  findings: ExplainMonthFinding[]
  aiSummary: string | null
  aiSummaryStatus: ExplainMonthAiSummaryStatus
}

export type ExplainMonthAiSummaryStatus = 'not_requested' | 'ok' | 'not_configured' | 'failed'

// --- Lifestyle inflation tracker (GET /api/reports/lifestyle-inflation) ---
// Tracks whether spending growth is outpacing income growth over a rolling
// window of months. See backend/src/summary/lifestyleInflation.ts (Cashflow #245).

export type LifestyleScope = 'personal' | 'shared' | 'business' | 'all'

export type LifestyleInflationSeverity = 'low' | 'medium' | 'high'

/** One month of aggregated totals for a single currency. */
export type LifestyleMonthlyPoint = {
  month: string
  income: number
  spend: number
  /** income - spend; can be negative. */
  savings: number
}

/** First-half vs second-half averages for a metric over the window. */
export type LifestyleHalfAverages = {
  firstHalfAvg: number
  secondHalfAvg: number
  /** secondHalfAvg - firstHalfAvg. */
  delta: number
}

/** A category's contribution to spend growth. */
export type LifestyleCategoryDriver = {
  category: string
  firstHalfAvg: number
  secondHalfAvg: number
  delta: number
  deltaPct: number | null
}

/** Warning surfaced when spend growth materially outpaces income growth. */
export type LifestyleInflationInsight = {
  kind: 'lifestyle_inflation'
  currency: string
  severity: LifestyleInflationSeverity
  title: string
  summary: string
  /** spendGrowthPct - incomeGrowthPct, in percentage points. */
  gapPct: number
  meta: Record<string, unknown>
}

export type LifestyleCurrencyTrend = {
  currency: string
  series: LifestyleMonthlyPoint[]
  spendGrowth: LifestyleHalfAverages
  incomeGrowth: LifestyleHalfAverages
  savingsGrowth: LifestyleHalfAverages
  spendGrowthPct: number | null
  incomeGrowthPct: number | null
  savingsGrowthPct: number | null
  spendOutpacingIncome: boolean
  categoryDrivers: LifestyleCategoryDriver[]
  insight: LifestyleInflationInsight | null
}

export type LifestyleInflationResponse = {
  anchorMonth: string
  scope: LifestyleScope
  currency: string | null
  windowMonths: string[]
  byCurrency: LifestyleCurrencyTrend[]
}

// --- Savings rate dashboard (GET /api/reports/savings-rate) ---
// Tracks the user's "true" savings rate over a rolling window: of the income
// that came in, what fraction was kept as cash savings, investment
// contributions, and debt-principal paydown rather than spent. See
// backend/src/summary/savingsRate.ts (Cashflow #246). Scope is the same
// personal/shared/business/all dimension as the other reports.

/** One month of savings-rate components for a single currency. */
export type SavingsRateMonthlyPoint = {
  month: string
  income: number
  spending: number
  savings: number
  investments: number
  debtPrincipal: number
  /** (savings + [investments] + [debtPrincipal]) / income, as a percentage.
   *  Null when the month had no income (avoids divide-by-zero). */
  savingsRatePct: number | null
}

/** Window-level totals for a currency, plus the overall savings rate. */
export type SavingsRateTotals = {
  income: number
  spending: number
  savings: number
  investments: number
  debtPrincipal: number
  /** Savings rate on the window totals; null when total income is zero. */
  savingsRatePct: number | null
}

export type SavingsRateCurrencySummary = {
  currency: string
  series: SavingsRateMonthlyPoint[]
  totals: SavingsRateTotals
}

export type SavingsRateResponse = {
  anchorMonth: string
  scope: LifestyleScope
  currency: string | null
  windowMonths: string[]
  includeInvestments: boolean
  includeDebtPrincipal: boolean
  byCurrency: SavingsRateCurrencySummary[]
}

/** Direction of a partner-balance settlement record. */
export type PartnerSettlementDirection = 'i_paid_partner' | 'partner_paid_me'

/** A single settlement row as returned by /api/settlements. */
export type PartnerSettlement = {
  id: number
  householdId: number
  contactId: number
  contactName: string | null
  direction: PartnerSettlementDirection
  currency: string
  amount: string
  settledDate: string
  notes: string | null
  createdAt: string
  updatedAt: string
}

/** Response shape for GET /api/settlements. */
export type PartnerSettlementsResponse = {
  data: PartnerSettlement[]
}

/** POST /api/settlements body shape. */
export type PartnerSettlementInput = {
  contactId: number
  direction: PartnerSettlementDirection
  currency: string
  amount: number
  settledDate: string
  notes?: string | null
}

// ---------- Partner Fairness Dashboard (GET /api/partner/*) -----------------
// Mirrors backend/src/summary/partnerFairness.ts. The backend uses the
// single-payer model where `partnerShare` on each transaction is what the
// partner owes me back; `balance` follows the same sign convention as
// /api/summary/partner: positive → partner owes me, negative → I owe partner.

/** One bucket of the per-currency category breakdown. */
export type PartnerFairnessCategoryBreakdown = {
  category: string
  sharedSpend: number
  myShare: number
  partnerShare: number
  transactionCount: number
}

/** One of the largest shared transactions surfaced by /partner/fairness. */
export type PartnerFairnessLargestTransaction = {
  txnId: number
  date: string
  merchant: string
  category: string | null
  amount: number
  myShare: number
  partnerShare: number
  ownershipType: string
  ownershipContactId: number | null
  contactName: string | null
}

/** Per-currency fairness summary. */
export type PartnerFairnessByCurrency = {
  currency: string
  sharedSpendTotal: number
  myShareTotal: number
  partnerShareTotal: number
  sharedTransactionCount: number
  currentMonthSharedSpend: number
  /**
   * #375 — sum of positive-amount rows whose counterparty Contact has
   * `isPartner=true`.
   */
  partnerInflows: number
  /**
   * #375 — sum of positive-amount rows whose counterparty is null or a
   * non-partner Contact (friend repaying lunch, side gig, family gift).
   */
  nonPartnerInflows: number
  /** Direct partner transfers folded into balance (in = partner sent you, out = you sent partner). */
  partnerTransfers: { in: number; out: number }
  balance: number
  direction: 'partner_owes_me' | 'i_owe_partner' | 'even'
  paidMore: { youCovered: number; partnerCovered: number }
  categoryBreakdown: PartnerFairnessCategoryBreakdown[]
  largestShared: PartnerFairnessLargestTransaction[]
}

/** A payback movement shown in a contact's history (display-only; already counted in balance). */
export type PaybackEntry = {
  source: 'transfer' | 'settlement'
  date: string
  amount: number
  currency: string
  direction: 'partner_paid_me' | 'i_paid_partner'
  note: string | null
  txnId: number | null
}

/** Per-contact fairness bucket. */
export type PartnerFairnessContact = {
  contactId: number | null
  contactName: string
  isPartner: boolean
  byCurrency: PartnerFairnessByCurrency[]
  paybacks: PaybackEntry[]
}

/** Response shape for GET /api/partner/fairness. */
export type PartnerFairnessResponse = {
  contacts: PartnerFairnessContact[]
  /**
   * #375 — echo of the toggle state the rollup was computed with. The
   * frontend uses this to keep the local switch in sync after a navigation
   * that bypasses the settings round-trip.
   */
  excludeNonPartnerInflows: boolean
}

/** One point in the historical fairness trend. */
export type PartnerFairnessMonthlyPoint = {
  /** YYYY-MM */
  month: string
  currency: string
  sharedSpend: number
  myShare: number
  partnerShare: number
  settlementDelta: number
  netDelta: number
  cumulativeBalance: number
}

export type PartnerFairnessMonthlyContact = {
  contactId: number | null
  contactName: string
  isPartner: boolean
  points: PartnerFairnessMonthlyPoint[]
}

/** Response shape for GET /api/partner/monthly. */
export type PartnerFairnessMonthlyResponse = {
  contacts: PartnerFairnessMonthlyContact[]
  /** #375 — echo of the toggle state used to compute the trend. */
  excludeNonPartnerInflows: boolean
}

/** One settlement recommendation per currency. */
export type PartnerSettlementRecommendation = {
  currency: string
  amount: number
  direction: 'partner_pays_you' | 'you_pay_partner' | 'none'
  outstandingBalance: number
}

export type PartnerSettlementRecommendationContact = {
  contactId: number | null
  contactName: string
  recommendations: PartnerSettlementRecommendation[]
}

/** Response shape for GET /api/partner/settlement-recommendation. */
export type PartnerSettlementRecommendationResponse = {
  contacts: PartnerSettlementRecommendationContact[]
  /** #375 — echo of the toggle state used to compute the recommendation. */
  excludeNonPartnerInflows: boolean
}

// ---- Sankey visualization (issue #224) ---------------------------------

/** Classification of a node in the Sankey diagram — drives coloring. */
export type SankeyNodeKind =
  | 'income'
  | 'category'
  | 'business'
  | 'savings'
  | 'uncategorized'
  /** The owner-draws waypoint between corporate revenue and personal spend. */
  | 'draws'
  /** Terminal node carrying income that was not spent. */
  | 'surplus'

export type SankeyNode = {
  name: string
  kind: SankeyNodeKind
}

export type SankeyLink = {
  source: number
  target: number
  value: number
}

/** Response shape for GET /api/summary/sankey. */
export type SankeyResponse = {
  currency: string | null
  totalIncome: number
  totalSpend: number
  /** totalIncome - totalSpend. Negative when spend exceeds observed income. */
  surplus: number
  /**
   * True when the chart closes: inflow = outflow + surplus. False means
   * observed spend exceeds observed income — a classification gap worth
   * surfacing rather than hiding.
   */
  balanced: boolean
  transactionCount: number
  nodes: SankeyNode[]
  links: SankeyLink[]
  /** Every currency the household has at least one visible txn in. */
  availableCurrencies: string[]
  dateRange: { from: string | null; to: string | null }
}

export type SankeyDrilldownTransaction = {
  id: number
  date: string
  currency: string
  amount: number
  merchant: string
  finalCategory: string | null
  finalBusiness: boolean
  txnType: string | null
}

/** Response shape for GET /api/summary/sankey/source-transactions. */
export type SankeyDrilldownResponse = {
  edge: { source: number; target: number }
  transactionCount: number
  truncated: boolean
  transactions: SankeyDrilldownTransaction[]
}

/**
 * Filter shape shared by GET /api/transactions, its /export and POST
 * /api/transactions/bulk-patch-filter. Field names match the backend query
 * helper, which refuses any it does not know. Built only by
 * `buildTransactionFilter` in pages/transactionsFilter.ts.
 */
export type TransactionFilterPayload = {
  accountId?: string
  reviewFlag?: boolean
  currency?: string
  category?: string
  merchant?: string
  importBatch?: string
  dateFrom?: string
  dateTo?: string
  status?: import('@cashflow/shared').TransactionStatus
  /** Comma-separated transaction ids. */
  ids?: string
  /** Comma-separated label ids; a row matches if it has any of them. */
  labels?: string
  autoSource?: string
  autoConfidence?: string
  txnType?: string
  merchantCanonical?: string
}

/**
 * Patch shape for transaction bulk operations. Mirrors the per-row PATCH
 * body but limited to fields a household-wide override can sensibly set.
 */
export type TransactionBulkPatch = {
  /** By id, never by the picker's "Parent / Child" path. */
  categoryOverrideId?: number | null
  businessOverride?: boolean
  splitOverride?: 'me' | 'partner' | 'shared'
  pctMeOverride?: number
  pctPartnerOverride?: number
  ownershipType?: 'me' | 'partner' | 'shared' | 'contact'
  ownershipContactId?: number | null
  reviewFlag?: boolean
}

/** Request body for POST /api/transactions/bulk-patch-filter. */
export type BulkPatchFilterRequest = {
  filter: TransactionFilterPayload
  /** Rows the user confirmed. The server refuses with 409 if it finds another number. */
  expectedCount: number
  patch: TransactionBulkPatch
}

/** Success body for POST /api/transactions/bulk-patch-filter. */
export type BulkPatchFilterResponse = {
  updated: number
  ids: number[]
}

/** Supported budget recurrence periods (matches BUDGET_TARGET_PERIODS on the server). */
export type BudgetPeriod = 'monthly' | 'weekly' | 'annual'

/**
 * Budget scope vocabulary. Cashflow's transaction model splits these
 * across visibility / ownership / business flags; the server maps a
 * `scope` value back to that combination when computing spend.
 */
export type BudgetScope = 'personal' | 'partner' | 'business' | 'household'

/**
 * One row from GET /api/budgets. Mirrors the BudgetTarget serializer in
 * backend/src/routes/budgets.ts — `amount` arrives as a string (decimal)
 * because the column is DECIMAL(14,4) and we want lossless transport. UI
 * code that needs arithmetic must coerce with `Number(...)`.
 *
 * `category` is `null` for "overall" budgets that aggregate every category
 * sharing the budget's currency.
 */
export type Budget = {
  id: number
  householdId: number
  category: string | null
  currency: string
  amount: string
  period: BudgetPeriod
  scope: BudgetScope
  rolloverEnabled: boolean
  /**
   * When true (issue #215) the budget's progress route subtracts the
   * linked-original-purchase amount of every refund that lands in the
   * current period — so a $200 jacket that was refunded in the same
   * window contributes $0 to the budget.
   */
  excludeRefundedPurchases: boolean
  /**
   * Percentages (1–500) at which the daily `budget_breach_check` cron fires
   * a proactive in-app notification (issue #268). Defaults to
   * `[80, 100, 120]`; an empty array disables alerts entirely for this
   * budget. Validated server-side: integers, 1≤n≤500, dedup+sort ascending.
   */
  alertThresholds: number[]
  createdAt: string
  updatedAt: string
}

/** Response shape for GET /api/budgets. */
export type BudgetsResponse = {
  data: Budget[]
}

/**
 * The "pacing state" classification surfaced by /api/budgets/status —
 * compares percentUsed against periodElapsedPercent. See backend
 * `pacingState` for the thresholds.
 */
export type BudgetPacingState = 'on-pace' | 'ahead' | 'behind' | 'over'

/**
 * One row from GET /api/budgets/progress and /api/budgets/status — combines
 * a budget with current spend for the active period. Amounts here are
 * pre-coerced to numbers by the backend so UI code can format/compare
 * directly. The pacing fields (`periodElapsedPercent` and `pacingState`)
 * are populated by both endpoints.
 */
export type BudgetProgress = {
  budgetId: number
  category: string | null
  currency: string
  /**
   * What the budget allows this period. For a rollover budget this is
   * `baseTarget + carriedIn`, so it is the number to show the user as "of X" —
   * it is what they can actually spend. Equals `baseTarget` when there is no
   * carry.
   */
  target: number
  /**
   * The configured `amount`, before any rollover carry. Optional only to
   * tolerate a frontend deployed ahead of the backend that adds it.
   */
  baseTarget?: number
  /**
   * Signed remainder carried in from this budget's completed prior periods when
   * `rolloverEnabled` is set: positive is unspent surplus, negative is an
   * overspend carried forward as a reduction. Unclamped, so `target` can be
   * zero or negative. Always 0 when rollover is off.
   */
  carriedIn?: number
  spent: number
  remaining: number
  /**
   * Spend as a percentage of `target` (the carry-adjusted one). When `target` is
   * zero or negative — only reachable on a rollover budget carrying a period or
   * more of debt — the backend reports `100 + (spent / baseTarget) * 100`
   * instead, so the value stays monotone in spend. It can exceed 100 and, on a
   * heavily funded envelope, is simply small.
   */
  percentUsed: number
  periodStart: string
  periodEnd: string
  scope: BudgetScope
  period: BudgetPeriod
  rolloverEnabled: boolean
  /** Mirror of `Budget.excludeRefundedPurchases` for issue #215. */
  excludeRefundedPurchases?: boolean
  periodElapsedPercent: number
  pacingState: BudgetPacingState
}

/** Response shape for GET /api/budgets/progress. */
export type BudgetProgressResponse = {
  items: BudgetProgress[]
}

/** Response shape for GET /api/budgets/status — identical to /progress. */
export type BudgetStatusResponse = BudgetProgressResponse

/** POST/PUT /api/budgets body shape. */
export type BudgetInput = {
  category: string | null
  currency: string
  amount: number
  period?: BudgetPeriod
  scope?: BudgetScope
  rolloverEnabled?: boolean
  excludeRefundedPurchases?: boolean
  /**
   * See `Budget.alertThresholds` for the contract. Omitting the field keeps
   * the existing value on update, or applies server defaults on create.
   */
  alertThresholds?: number[]
}

/** One row in the GET /api/budgets/:id/exclusions response. */
export type BudgetExclusion = {
  id: number
  budgetId: number
  transactionId: number
  createdAt: string
}

export type BudgetExclusionsResponse = {
  data: BudgetExclusion[]
}

/**
 * Issue #215: response from GET /api/transactions/:id/refund-details.
 *
 * When `linked` is true and `original` is non-null, the refund row is
 * tied to an accessible original purchase the frontend can render inline.
 * `linked` true with `original` null means the link exists but the
 * original lies outside the caller's visible scope (still surfaced so the
 * UI shows "Linked to original you don't have access to" rather than
 * hallucinating an unlinked state).
 *
 * `partial` is true when |refund amount| < |original amount| (the refund
 * only returned part of the purchase).
 */
export type RefundDetailsResponse = {
  refundId: number
  linked: boolean
  partial: boolean | null
  original: {
    id: number
    date: string
    merchantClean: string
    merchantCanonical: string | null
    amount: number
    currency: string
    finalCategory: string | null
  } | null
}

/**
 * Issue #215: one row from GET /api/transactions/refund-suggestions, the
 * review queue. `linkedOriginal` is set when the refund has an auto-linked
 * original. `suggestions` contains any medium-confidence canonical-brand
 * matches the detector flagged for review. The UI uses both to render a
 * "confirm this match" / "switch to suggestion" / "unlink" affordance.
 */
export type RefundSuggestionRow = {
  refundId: number
  refundDate: string
  refundMerchantClean: string
  refundAmount: number
  refundCurrency: string
  autoSource: string | null
  autoConfidence: 'high' | 'medium' | 'low' | null
  reviewFlag: boolean
  linkedOriginal: {
    id: number
    date: string
    merchantClean: string
    amount: number
    currency: string
    finalCategory: string | null
  } | null
  suggestions: Array<{
    originalId: number
    originalDate: string
    originalMerchantClean: string
    originalAmount: number
    originalCurrency: string
    originalFinalCategory: string | null
    rationale: string | null
  }>
}

export type RefundSuggestionsResponse = {
  data: RefundSuggestionRow[]
}

/**
 * Planned financial event kind. Mirrors `PlannedEventType` in the backend
 * model. Drives forecast direction (income flows in, expense/debt_payment
 * flow out, transfer/settlement are intra-system, savings is goal-directed).
 */
export type PlannedEventType =
  | 'income'
  | 'expense'
  | 'transfer'
  | 'settlement'
  | 'debt_payment'
  | 'savings'

/**
 * Where a planned event came from. `manual` is user-authored; the others
 * are system-generated and should typically be treated as read-only in the
 * UI until the originating subsystem is refactored.
 */
export type PlannedEventSource =
  | 'manual'
  | 'recurring_detection'
  | 'settlement'
  | 'debt'
  | 'goal'
  | 'system'

/**
 * Lifecycle. `planned` is the default; `posted` means the event has been
 * matched to an actual transaction via `linkedTransactionId`; `skipped` and
 * `ignored` distinguish one-time skip from a hard dismiss.
 */
export type PlannedEventStatus = 'planned' | 'posted' | 'skipped' | 'ignored'

/**
 * One row from GET /api/planned-events. Mirrors the PlannedEvent serializer
 * in `backend/src/routes/plannedEvents.ts` — `amount` arrives as a string
 * (DECIMAL(14,4)) for lossless transport; coerce with `Number(...)` for
 * arithmetic.
 */
export type PlannedEvent = {
  id: number
  userId: number
  householdId: number
  accountId: number | null
  type: PlannedEventType
  name: string
  amount: string
  currency: string
  /** YYYY-MM-DD. */
  expectedDate: string
  /** Optional RRULE or JSON blob; null = one-off. */
  recurrenceRule: string | null
  source: PlannedEventSource
  status: PlannedEventStatus
  linkedTransactionId: number | null
  notes: string | null
  createdAt: string
  updatedAt: string
}

/** Response shape for GET /api/planned-events. */
export type PlannedEventsResponse = {
  data: PlannedEvent[]
}

/** POST /api/planned-events body shape. */
export type PlannedEventInput = {
  type: PlannedEventType
  name: string
  amount: number
  currency: string
  expectedDate: string
  accountId?: number | null
  recurrenceRule?: string | null
  source?: PlannedEventSource
  status?: PlannedEventStatus
  linkedTransactionId?: number | null
  notes?: string | null
}

/** PUT /api/planned-events/:id body shape — every field optional. */
export type PlannedEventPatch = Partial<PlannedEventInput>

/**
 * One event row from GET /api/calendar/events. Mirrors `CalendarEventResponse`
 * in `backend/src/routes/calendar.ts`. A single `id` may appear multiple
 * times when its `recurrenceRule` produces multiple occurrences inside the
 * requested window — each occurrence has its own `eventDate`.
 */
export type CalendarEvent = {
  id: number
  /** Concrete YYYY-MM-DD this occurrence lands on. */
  eventDate: string
  type: PlannedEventType
  /** Human-readable label e.g. "Debt payment". */
  kindLabel: string
  /** Tailwind palette key e.g. "emerald". */
  categoryColor: string
  name: string
  /** DECIMAL string — coerce with Number() for arithmetic. */
  amount: string
  currency: string
  status: PlannedEventStatus
  /** Original anchor date; same as eventDate for non-recurring rows. */
  anchorDate: string
  recurrenceRule: string | null
  accountId: number | null
  linkedTransactionId: number | null
  notes: string | null
}

/** Response shape for GET /api/calendar/events. */
export type CalendarEventsResponse = {
  /** Echoed YYYY-MM-DD window start (clamped/defaulted server-side). */
  from: string
  /** Echoed YYYY-MM-DD window end. */
  to: string
  events: CalendarEvent[]
}

/**
 * Frontend mirror of backend `EVENT_CATEGORY_COLOR`. Tailwind v4 JIT needs
 * literal class names, so we store fully qualified Tailwind classes per
 * type for backgrounds, text, and dot accents. Backend ships the palette
 * key (`emerald`); we map it to ready-to-use class strings here.
 */
export const CALENDAR_EVENT_BG_CLASS: Record<PlannedEventType, string> = {
  income: 'bg-success-bg text-success-foreground',
  expense: 'bg-danger-bg text-danger',
  transfer: 'bg-info-bg text-info-foreground',
  settlement: 'bg-warning-bg text-warning-foreground',
  debt_payment: 'bg-danger-bg text-danger',
  savings: 'bg-success-bg text-success',
}

export const CALENDAR_EVENT_DOT_CLASS: Record<PlannedEventType, string> = {
  income: 'bg-positive',
  expense: 'bg-danger',
  transfer: 'bg-info',
  settlement: 'bg-warning',
  debt_payment: 'bg-danger',
  savings: 'bg-positive',
}

/**
 * Financial goal lifecycle (issue #203). Mirrors backend FinancialGoalStatus.
 * - active: in progress, contributions count
 * - paused: user temporarily disabled contributions
 * - completed: archived, hidden from active views by default
 */
export type FinancialGoalStatus = 'active' | 'paused' | 'completed'

/**
 * One row from GET /api/goals. Mirrors the FinancialGoal serializer in
 * `backend/src/routes/goals.ts` — `targetAmount`, `currentAmount`, and
 * `monthlyContribution` arrive as strings (DECIMAL(14,4)) for lossless
 * transport; coerce with `Number(...)` for arithmetic.
 */
export type FinancialGoal = {
  id: number
  userId: number
  householdId: number
  name: string
  targetAmount: string
  currentAmount: string
  currency: string
  /** YYYY-MM-DD or null when no deadline. */
  targetDate: string | null
  /** User-declared monthly contribution intent; null = derive required. */
  monthlyContribution: string | null
  linkedAccountId: number | null
  priority: number
  status: FinancialGoalStatus
  notes: string | null
  /** Optimistic-lock counter (issue #845); bumps on every save. */
  version: number
  createdAt: string
  updatedAt: string
}

/** Response shape for GET /api/goals. */
export type FinancialGoalsResponse = {
  data: FinancialGoal[]
}

/** POST /api/goals body shape. */
export type FinancialGoalInput = {
  name: string
  targetAmount: number
  currentAmount?: number
  currency: string
  targetDate?: string | null
  monthlyContribution?: number | null
  linkedAccountId?: number | null
  priority?: number
  status?: FinancialGoalStatus
  notes?: string | null
}

/** PUT /api/goals/:id body shape — every field optional. */
export type FinancialGoalPatch = Partial<FinancialGoalInput>

/**
 * GET /api/goals/:id/projection response. `requiredMonthlyContribution`
 * is the suggested monthly amount to hit `targetDate`; null when the goal
 * has no target_date or is already completed. `projectedCompletionDate` is
 * derived from the user's monthly_contribution intent.
 */
export type GoalProjectionStatus =
  | 'completed'
  | 'on_track'
  | 'ahead'
  | 'behind'
  | 'unfunded'
  | 'active'

/**
 * Forecast-grounded goal status (#653). Classifies a dated goal against the
 * household's *real forecasted free cash*, not the self-reported
 * monthlyContribution. See {@link GoalForecastProjection}.
 */
export type GoalForecastStatus =
  | 'completed'
  | 'on_track'
  | 'at_risk'
  | 'off_track'
  | 'no_deadline'
  | 'cant_validate'

/**
 * Forecast block on GET /api/goals/:id/projection (#653). Grounds the on-track
 * classification in forecasted free cash. `requiredMonthlyContribution` and
 * `projectedCompletionDate` are null when there's no classification to drive
 * (no deadline, completed, or currency mismatch).
 */
export type GoalForecastProjection = {
  /** Forecast currency the classification was computed in. */
  currency: string
  /** Forecasted free cash per month, 4-decimal string. */
  monthlyFreeCash: string
  status: GoalForecastStatus
  requiredMonthlyContribution: string | null
  /** Derived from forecasted free cash, NOT the typed contribution. */
  projectedCompletionDate: string | null
  /** True when the goal currency differs from the forecast currency. */
  currencyMismatch: boolean
}

export type GoalProjectionResponse = {
  goalId: number
  /** YYYY-MM-DD — the date the projection was computed against. */
  today: string
  remainingAmount: string
  progressPercent: number
  monthsRemaining: number | null
  requiredMonthlyContribution: string | null
  projectedCompletionDate: string | null
  status: GoalProjectionStatus
  /** Forecast-grounded validation (#653). */
  forecast: GoalForecastProjection
}

/**
 * Direction of a forecast occurrence — drives sign + colour in the UI.
 * 'neutral' covers intra-household transfers / partner settlements that
 * net to zero at the household level.
 */
export type ForecastEventDirection = 'in' | 'out' | 'neutral'

/**
 * Source of a forecast occurrence row in GET /api/forecast.events.
 * 'planned_event' came from the planned_events table; 'recurring_detection'
 * was inferred from transaction history.
 */
export type ForecastEventSource = 'planned_event' | 'recurring_detection'

/** One projected occurrence inside the forecast window. */
export type ForecastEvent = {
  date: string
  /** Always non-negative; sign comes from `direction`. */
  amount: number
  direction: ForecastEventDirection
  sourceType: ForecastEventSource
  sourceId: number
  sourceName: string
  accountId: number | null
}

/** One daily point on the projected balance line. */
export type ForecastDailyPoint = {
  date: string
  balance: number
}

/** Response shape for GET /api/forecast. */
export type ForecastResponse = {
  currency: string
  /** YYYY-MM-DD inclusive. */
  dateFrom: string
  /** YYYY-MM-DD inclusive. */
  dateTo: string
  openingBalance: number
  projectedClosingBalance: number
  lowestProjectedBalance: number
  lowestProjectedBalanceDate: string | null
  dailyPoints: ForecastDailyPoint[]
  events: ForecastEvent[]
}

export type AppConfig = {
  logoDevToken: string | null;
  quoteProviderConfigured: boolean;
  /** Web-push VAPID public key (issue #651), or null unless push is fully
   *  configured server-side (public AND private key) — the client then treats
   *  push as unavailable (hides "Enable browser alerts", disables the
   *  Settings push toggles). */
  vapidPublicKey: string | null;
  /** True when the server's mailer can deliver email (not the noop driver).
   *  A boolean only — SMTP settings are never sent to the client. When false
   *  the Settings digest Email toggle is disabled. */
  emailConfigured?: boolean;
  /** The household's money unit (server DEFAULT_CURRENCY, e.g. "CAD"). Used
   *  to label money settings. Optional so the fail-open fallback omits it. */
  defaultCurrency?: string;
};

export type BackfillStatus = {
  status: 'fresh' | 'stale' | 'never' | 'in_progress' | 'rate_limited';
  lastFetchedAt: string | null;
  nextRetryAt: string | null;
  coverageDays: number;
};

export type PortfolioSecurityPriceRow = {
  date: string;
  open: number | null;
  high: number | null;
  low: number | null;
  close: number;
  adjClose: number;
  volume: number | null;
};

export type PortfolioSecurityTrade = {
  date: string;
  type: 'buy' | 'sell';
  quantity: number;
  price: number | null;
  accountName: string;
};

export type PortfolioSecurityPrices = {
  securityId: number;
  symbol: string;
  currency: string;
  range: '1m' | '3m' | '1y' | '5y' | 'all';
  rows: PortfolioSecurityPriceRow[];
  trades: PortfolioSecurityTrade[];
  backfill: BackfillStatus;
};

export type PortfolioSecurityDividendEvent = {
  exDividendDate: string;
  paymentDate: string | null;
  recordDate: string | null;
  amount: number;
  currency: string;
};

export type PortfolioSecurityDividends = {
  securityId: number;
  currency: string;
  events: PortfolioSecurityDividendEvent[];
  backfill: BackfillStatus;
};

export type PortfolioSecurityOverview = {
  securityId: number;
  sector: string | null;
  industry: string | null;
  country: string | null;
  exchange: string | null;
  description: string | null;
  exDividendDate: string | null;
  recommendationKey: string | null;
  financialCurrency: string | null;
  regularMarketPrice: number | null;
  previousClose: number | null;
  marketCap: number | null;
  trailingPE: number | null;
  forwardPE: number | null;
  trailingEps: number | null;
  forwardEps: number | null;
  beta: number | null;
  dayLow: number | null;
  dayHigh: number | null;
  fiftyTwoWeekLow: number | null;
  fiftyTwoWeekHigh: number | null;
  fiftyDayAverage: number | null;
  twoHundredDayAverage: number | null;
  volume: number | null;
  averageVolume: number | null;
  averageVolume10days: number | null;
  sharesOutstanding: number | null;
  priceToBook: number | null;
  bookValue: number | null;
  dividendRate: number | null;
  dividendYield: number | null;
  fiveYearAvgDividendYield: number | null;
  payoutRatio: number | null;
  totalRevenue: number | null;
  revenuePerShare: number | null;
  grossMargins: number | null;
  operatingMargins: number | null;
  profitMargins: number | null;
  ebitdaMargins: number | null;
  returnOnAssets: number | null;
  returnOnEquity: number | null;
  totalCash: number | null;
  totalDebt: number | null;
  debtToEquity: number | null;
  freeCashflow: number | null;
  operatingCashflow: number | null;
  targetMeanPrice: number | null;
  targetHighPrice: number | null;
  targetLowPrice: number | null;
  recommendationMean: number | null;
  numberOfAnalystOpinions: number | null;
  // Crypto
  circulatingSupply: number | null;
  volume24Hr: number | null;
  cryptoStartDate: string | null;
  fromCurrency: string | null;
  // Fund / ETF
  fundFamily: string | null;
  fundCategory: string | null;
  fundLegalType: string | null;
  fundExpenseRatio: number | null;
  fundTotalAssets: number | null;
  fundYield: number | null;
  topHoldings: Array<{
    symbol: string | null;
    name: string | null;
    percent: number | null;
  }> | null;
  sectorWeightings: Record<string, number> | null;
  bondPosition: number | null;
  stockPosition: number | null;
  cashPosition: number | null;
  trailingReturn1y: number | null;
  trailingReturn3y: number | null;
  trailingReturn5y: number | null;
  trailingReturn10y: number | null;
  trailingReturnYtd: number | null;
  // Earnings forecast
  nextEarningsDate: string | null;
  nextEarningsIsEstimate: boolean | null;
  earningsEpsAvg: number | null;
  earningsEpsLow: number | null;
  earningsEpsHigh: number | null;
  earningsRevenueAvg: number | null;
  earningsRevenueLow: number | null;
  earningsRevenueHigh: number | null;
  earningsHistory: Array<{
    period: string | null;
    quarter: string | null;
    epsActual: number | null;
    epsEstimate: number | null;
    epsDifference: number | null;
    surprisePercent: number | null;
  }> | null;
  recommendationTrend: Array<{
    period: string | null;
    strongBuy: number | null;
    buy: number | null;
    hold: number | null;
    sell: number | null;
    strongSell: number | null;
  }> | null;
  upgradeDowngradeHistory: Array<{
    date: string | null;
    firm: string | null;
    fromGrade: string | null;
    toGrade: string | null;
    action: string | null;
  }> | null;
  metadataFetchedAt: string | null;
  backfill: BackfillStatus;
};

export type PortfolioSecurityNews = {
  securityId: number;
  items: Array<{
    uuid: string;
    title: string;
    publisher: string;
    link: string;
    publishedAt: string;
    thumbnailUrl: string | null;
    relatedTickers: string[];
  }>;
};

export type NetWorthBreakdownRow = {
  source: 'account' | 'portfolio';
  accountId: number | null;
  label: string;
  currency: string;
  native: number | null;
  cadValue: number | null;
  openingBalanceSet: boolean;
  /** Stored opening balance and its date; null except on the account's default-currency row. */
  openingBalance: number | null;
  openingBalanceDate: string | null;
  dataQualityWarning?: 'asset_balance_negative';
};

export type NetWorthGap =
  | { date: string; currency: string; reason: 'fx_rate_unavailable' }
  | { date: string; currency: string; reason: 'price_unavailable'; securityId: number };

export type NetWorthCurrent = {
  asOf: string;
  baseCurrency: 'CAD';
  total: number;
  assetsTotal: number;
  liabilitiesTotal: number;
  breakdown: { assets: NetWorthBreakdownRow[]; liabilities: NetWorthBreakdownRow[] };
  fxRatesUsed: { from: string; to: 'CAD'; rate: number; ratedDate: string }[];
  partial: boolean;
  gaps: NetWorthGap[];
};

export type NetWorthSeriesPoint = {
  date: string;
  total: number;
  assetsTotal: number;
  liabilitiesTotal: number;
};

export type NetWorthSeries = {
  baseCurrency: 'CAD';
  granularity: 'monthly' | 'daily';
  points: NetWorthSeriesPoint[];
  partial: boolean;
  gaps: NetWorthGap[];
};

export type AuditLogEntry = {
  id: number;
  action: string;
  entityType: string;
  entityId: number | null;
  actorUserId: number | null;
  actorDisplayName: string | null;
  actorEmail: string | null;
  summary: string | null;
  before: unknown | null;
  after: unknown | null;
  metadata: unknown | null;
  createdAt: string;
};

export type AuditLogResponse = {
  total: number;
  limit: number;
  offset: number;
  items: AuditLogEntry[];
};

/**
 * Per-user safe-to-spend knobs (issue #199). Returned by both GET and
 * PATCH /api/settings/cashflow.
 */
export type CashflowSettings = {
  /** DECIMAL(14,4) string. */
  minimumCashBuffer: string;
  safeToSpendWindowDays: number;
  includeCreditCardBalance: boolean;
  includeGoalContributions: boolean;
  /**
   * Threshold for the "promote counterparty to Contact" suggestion (#373).
   * Surfaces a suggestion when un-linked counterparty_raw recurs >= N
   * times in the trailing 90 days. Default 3, bounded 2..50.
   */
  counterpartyPromotionThreshold: number;
  /** #375 — Partner Fairness "exclude non-partner inflows" toggle. */
  excludeNonPartnerInflows: boolean;
  /**
   * #654 — assumed annual return rate (decimal string, e.g. "0.0500" for 5%)
   * used by the safe-to-spend surplus "pay off debt vs. invest it" calc.
   * Optional so older clients/responses without it still type-check.
   */
  assumedAnnualReturnRate?: string;
  /**
   * #244 — DECIMAL(14,4) string. Debits at or above this absolute amount are
   * flagged for large-purchase review; 0 flags every debit. Optional so older
   * fixtures without it still type-check.
   */
  largePurchaseThreshold?: string;
  /**
   * #259 — ISO8601 timestamp the user dismissed/completed first-run
   * onboarding, or null if they never did. The onboarding gate reads this
   * (with the active-account count) to decide whether to show the wizard.
   */
  onboardingDismissedAt: string | null;
};

export type SafeToSpendBreakdown = {
  currentCash: number;
  /**
   * Total income expected inside the window — added back. The sum of
   * `recurringIncome` and `ownerDrawIncome`, which explain where it came from.
   */
  expectedIncome: number;
  /** Recurring-paycheck share of `expectedIncome` (#970). */
  recurringIncome: number;
  /** Owner-draw (corp → personal distribution) share of `expectedIncome` (#990). */
  ownerDrawIncome: number;
  upcomingRequiredExpenses: number;
  requiredSavingsContributions: number;
  expectedCreditCardPayments: number;
  /**
   * Names of cards whose reserved statement is more than one billing cycle old
   * (a newer statement hasn't been imported). Empty when all are current.
   */
  staleCreditCardStatements: string[];
  minimumBuffer: number;
};

/** #654 — the top active goal the surplus could be put toward, or null. */
export type SurplusTopGoal = {
  id: number;
  name: string;
  currency: string;
};

/** #654 — recommendation from the payoff-vs-invest comparison. */
export type SurplusRecommendation = 'payoff' | 'invest' | 'tie';

/** #654 — static "pay off debt vs. invest the surplus" comparison. */
export type SurplusPayoffVsInvest = {
  /** Interest avoided by throwing the surplus at debt (from the payoff engine). */
  interestSaved: number;
  /** Growth from investing the surplus one-time over the horizon. */
  investGain: number;
  assumedAnnualReturnRate: number;
  horizonYears: number;
  recommendation: SurplusRecommendation;
};

/**
 * #654 — the actionable surplus block. Safe-to-spend is already net of the
 * minimum buffer, so `amount` (max(0, value)) is genuinely spendable beyond it.
 */
export type Surplus = {
  amount: number;
  buffer: number;
  topGoal: SurplusTopGoal | null;
  /** null when the household has no debt in the surplus currency. */
  payoffVsInvest: SurplusPayoffVsInvest | null;
};

/** Response shape for GET /api/forecast/safe-to-spend. */
export type SafeToSpendResponse = {
  currency: string;
  asOfDate: string;
  windowDays: number;
  windowEndDate: string;
  value: number;
  isNegative: boolean;
  breakdown: SafeToSpendBreakdown;
  settings: CashflowSettings;
  /** #654 — surplus decision hub. Present on the safe-to-spend response. */
  surplus: Surplus;
};

// --- FX & currency intelligence (issue #221) -------------------------------

export type CurrencyExposureRow = {
  currency: string;
  transactionCount: number;
  sumNative: number;
  absSumNative: number;
  cadEquivalent: number | null;
  shareOfTotal: number;
  fxRate: number | null;
  ratedDate: string | null;
};

export type CurrencyExposureResponse = {
  reportingCurrency: string;
  asOf: string;
  totalCadEquivalent: number;
  byCurrency: CurrencyExposureRow[];
  gaps: Array<{ currency: string; reason: 'fx_rate_unavailable' }>;
};

export type FxFeeRow = {
  transactionId: number;
  accountId: number;
  accountName: string | null;
  date: string;
  merchant: string;
  currency: string;
  amount: number;
  reason: string;
  confidence: 'high' | 'medium' | 'low' | null;
};

export type FxFeesResponse = {
  fees: FxFeeRow[];
  total: number;
  limit: number;
};

export type EffectiveRateRow = {
  transactionId: number;
  accountId: number;
  date: string;
  merchant: string;
  fromCurrency: string;
  toCurrency: string;
  nativeAmount: number;
  effectiveRate: number;
  source: 'linked_transaction' | 'paired_transfer';
  counterpartyTransactionId: number;
};

export type EffectiveRatesResponse = {
  rates: EffectiveRateRow[];
  total: number;
  limit: number;
};

export type FxReportingMetric = {
  key: string;
  normalized: number;
  partial: boolean;
  contributions: Array<{
    currency: string;
    native: number;
    normalized: number | null;
    fxRate: number | null;
    ratedDate: string | null;
  }>;
};

export type FxReportingResponse = {
  reportingCurrency: string;
  asOf: string;
  metrics: FxReportingMetric[];
  fxRatesUsed: Array<{ from: string; to: string; rate: number; ratedDate: string }>;
  gaps: Array<{ currency: string; reason: 'fx_rate_unavailable' }>;
  transactionCountByCurrency: Record<string, number>;
};

// ---- Notifications (issue #266) -----------------------------------------

export type NotificationSeverity = 'info' | 'warn' | 'critical';

export type Notification = {
  id: number;
  type: string;
  severity: NotificationSeverity;
  title: string;
  body: string;
  dataJson: Record<string, unknown> | null;
  readAt: string | null;
  createdAt: string;
};

export type NotificationsListResponse = {
  data: Notification[];
};

export type NotificationUnreadCountResponse = {
  count: number;
};

export type NotificationPreference = {
  type: string;
  channelInApp: boolean;
  channelEmail: boolean;
  /** Web-push channel (issue #651). */
  channelPush: boolean;
  /** 0=Sun … 6=Sat; only meaningful for `digest.weekly` (issue #796). */
  digestDayOfWeek: number;
};

export type NotificationPreferencesListResponse = {
  data: NotificationPreference[];
};

// ---- Weekly digest payload (issue #796) ---------------------------------
// Shape of `Notification.dataJson` for `type='digest.weekly'`. Every field is
// optional on read so a digest persisted before #796 degrades to the headline
// without throwing.

export type DigestCategoryDelta = {
  category: string;
  currency: string;
  total: number;
  priorTotal: number;
  delta: number;
};

export type DigestInsight = {
  id: number;
  type: string;
  severity: string;
  title: string;
};

export type DigestUpcomingExpectation = {
  id: number;
  name: string;
  dueDate: string;
  amount: number;
  currency: string;
};

export type WeeklyDigestPayload = {
  weekStart?: string;
  weekEnd?: string;
  currency?: string;
  totalSpend?: number;
  priorTotalSpend?: number;
  totalIncome?: number;
  priorTotalIncome?: number;
  netChange?: number;
  topCategory?: string | null;
  categoryDeltas?: DigestCategoryDelta[];
  openInsightCount?: number;
  topInsights?: DigestInsight[];
  upcomingExpectations?: DigestUpcomingExpectation[];
  link?: string;
};

/** Local-first encrypted sync foundation (#239). */
export type SyncBackupResponse = {
  bundle: string;
  bundleVersion: number;
  schemaVersion: number;
  createdAt: string;
  origin: string;
  bundleBytes: number;
  rowCount: number;
  tableCounts: Record<string, number>;
};

export type SyncRestorePreviewResponse = {
  sourceHouseholdId: number | null;
  createdAt: string;
  origin: string;
  schemaVersion: number;
  bundleBytes: number;
  rowCount: number;
  tableCounts: Record<string, number>;
};

// ---- Data exports (issue #302) -------------------------------------------

export type DataExportStatus = 'queued' | 'running' | 'ready' | 'failed';

export type DataExport = {
  id: number;
  status: DataExportStatus;
  requestedAt: string;
  readyAt: string | null;
  expiresAt: string | null;
  byteSize: number | null;
  errorMessage: string | null;
  /** Signed download path without a host: prefix it with apiBase(). Present only when status=ready */
  downloadUrl: string | null;
};

export type DataExportsListResponse = {
  data: DataExport[];
};

export type RequestDataExportResponse = {
  exportId: number;
  status: DataExportStatus;
};

export type RequestDataExportError = {
  error: 'EXPORT_IN_FLIGHT';
  message: string;
  exportId: number;
};

export type SyncRestoreResponse = {
  inserted: Record<string, number>;
  skipped: Record<string, number>;
  sourceHouseholdId: number | null;
  createdAt: string;
};

export type SyncHistoryEntry = {
  id: number;
  kind: 'backup' | 'restore';
  bundleVersion: number;
  schemaVersion: number;
  bundleBytes: number;
  tableCounts: Record<string, number>;
  createdAt: string;
};

export type SyncHistoryResponse = {
  data: SyncHistoryEntry[];
};
