/** API DTOs shared by backend serialization and frontend consumers. */

export type Account = {
  id: number
  name: string
  owner: string
  householdId: number | null
  ownerUserId: number | null
  visibility: 'private' | 'shared'
  accountType: AccountType
  shortCode: string | null
  defaultCurrency: string | null
  closedAt: string | null
  /** Credit limit (#437). Set for revolving credit (credit cards and `loan`
   *  lines of credit); null otherwise. */
  creditLimit?: number | null
  /** Current owed balance, derived from the transaction stream. Revolving
   *  credit only (credit cards / lines of credit). Positive number. Null for
   *  non-revolving accounts. */
  currentBalance?: number | null
  /** currentBalance / creditLimit × 100, or null when either is missing or
   *  the account is closed. Frontend renders the badge tier from this. */
  utilizationPct?: number | null
  /** Free-form notes (max 4000 chars). Markdown rendered on the detail view. */
  notes?: string | null
  /** Account merge / consolidation (#287). When set, this account is a merged
   *  source: its transactions + planned events were reassigned to the account
   *  with this id, and it is hidden from the default account list. */
  mergedIntoId?: number | null
  /** ISO timestamp the merge happened, or null for an un-merged account. */
  mergedAt?: string | null
}

/** Result of POST /api/accounts/:sourceId/merge-into/:targetId (#287). */
export type AccountMergeResult = {
  source: Account
  target: Account
  movedTransactions: number
  movedPlannedEvents: number
  movedTotal: number
}

/**
 * Classified business purpose of a transfer pair (issue #222).
 *
 * - `owner_draw`: money moved from a business/corp account to a personal account
 *   for the owner's personal use. Treated as draws, not expenses.
 * - `owner_contribution`: money moved from a personal account into a
 *   business/corp account. Equity contribution, not income.
 * - `reimbursement`: business reimbursing a personal account for an
 *   out-of-pocket business expense.
 * - `investment`: cash moving to/from an investment account (e.g. brokerage
 *   funding). Does not contribute to spend or income.
 * - `internal`: money moving between accounts owned by the same entity
 *   (e.g. chequing → savings within the same person/corp).
 * - `income`: money from outside the household landing as a "transfer" by
 *   shape — payroll, dividend received from an external entity, etc. Only
 *   the inbound leg has a counterpart; this is the rare case where the user
 *   forces income classification on a money-movement event.
 */
export type TransferPurpose =
  | 'owner_draw'
  | 'owner_contribution'
  | 'reimbursement'
  | 'investment'
  | 'internal'
  | 'income'

export type AccountType =
  | 'checking'
  | 'savings'
  | 'credit_card'
  | 'investment'
  | 'loan'
  | 'cash'
  | 'other'

export type TransactionStatus = 'pending' | 'posted' | 'cleared'

/**
 * Account statement record (issue #242). One row per statement period
 * (e.g. a single monthly credit-card statement). The reconciliation flow
 * compares `closingBalance` against the per-account sum of transactions
 * in the period window plus `openingBalance`.
 */
export type AccountStatement = {
  id: number
  householdId: number
  accountId: number
  createdByUserId: number | null
  visibility: 'private' | 'shared'
  /** YYYY-MM-DD (inclusive). */
  periodStart: string
  /** YYYY-MM-DD (inclusive). */
  periodEnd: string
  openingBalance: number
  closingBalance: number
  currency: string
  sourceFilename: string | null
  notes: string | null
  /** ISO timestamp; null when not yet reconciled. */
  reconciledAt: string | null
  varianceExplanation: string | null
  createdAt: string
  updatedAt: string
  account?: {
    id: number
    name: string
    shortCode: string | null
    defaultCurrency: string | null
  } | null
}

/**
 * Statement reconciliation math output (issue #242). Returned alongside
 * the statement on detail/patch/reconcile responses so the UI can render
 * variance and balance without re-deriving.
 */
export type StatementReconciliation = {
  expectedClosing: number
  variance: number
  transactionCount: number
  transactionTotal: number
  isBalanced: boolean
}

/** Transaction shape returned inside the statement detail payload. */
export type StatementTransaction = {
  id: number
  date: string
  amount: number
  currency: string
  merchantClean: string
  merchantRaw: string
  finalCategory: string | null
  txnType: string
  linkedTransactionId: number | null
  transferPurpose: TransferPurpose | null
  status: TransactionStatus
}

export type StatementDetailResponse = {
  data: AccountStatement
  reconciliation: StatementReconciliation
  transactions: StatementTransaction[]
}

export type StatementListResponse = {
  data: AccountStatement[]
  page: number
  pageSize: number
  total: number
}

export type ItemizedSummary = {
  itemCount: number
  stragglerCount: number
}

export type Transaction = {
  id: number
  accountId: number
  householdId: number | null
  createdByUserId: number | null
  visibility: 'private' | 'shared'
  ownershipType: 'me' | 'partner' | 'shared' | 'contact'
  ownershipContactId: number | null
  importBatch: string
  date: string
  merchantRaw: string
  merchantClean: string
  amount: number
  currency: string
  notes: string | null
  sourceReference: string | null
  sourceRowFingerprint: string
  status: TransactionStatus
  appliedRuleId: number | null
  autoCategory: string | null
  categoryOverride: string | null
  finalCategory: string | null
  categoryOverrideId: number | null
  finalCategoryId: number | null
  autoBusiness: boolean | null
  businessOverride: boolean | null
  finalBusiness: boolean
  taxTreatmentOverride: TaxTreatment | null
  autoSplitType: string | null
  splitOverride: string | null
  finalSplitType: string
  autoPctMe: number | null
  pctMeOverride: number | null
  finalPctMe: number | null
  autoPctPartner: number | null
  pctPartnerOverride: number | null
  finalPctPartner: number | null
  myShareAmount: number
  partnerShareAmount: number
  businessAmount: number
  reviewFlag: boolean
  reviewedAt: string | null
  /** Canonical brand name when the normalize stage recognised it (e.g. "Amazon", "Netflix") */
  merchantCanonical: string | null
  /** Detected transaction type from narrative + sign */
  txnType: 'purchase' | 'refund' | 'transfer' | 'payment' | 'fee' | 'interest' | 'reward' | 'unknown'
  /** Winning enrichment signal source for the auto_* fields */
  autoSource: string | null
  /** Confidence of the winning enrichment signal */
  autoConfidence: 'high' | 'medium' | 'low' | null
  /** Linked sibling transaction id (refund→original, transfer→sibling) */
  linkedTransactionId: number | null
  /**
   * Classified business purpose of a transfer pair. Set on both sides of a
   * linked transfer. Null until a user (or rule) classifies it.
   * @see issue #222
   */
  transferPurpose: TransferPurpose | null
  /** When the transfer pair was linked (manually or by enrichment). */
  transferLinkedAt: string | null
  /** True when the detect-recurring stage flagged this as a recurring/subscription charge */
  isRecurring: boolean
  /** Count of attached receipt files */
  receiptCount?: number
  /** Receipt extraction mismatches that need review */
  receiptWarnings?: string[]
  /**
   * Deterministic post-import confidence state (#214). NULL on legacy rows
   * imported before the classifier; one of 'clean' | 'needs_review' when
   * populated.
   */
  importConfidence?: 'clean' | 'needs_review' | null
  /**
   * JSON-encoded array of flag tokens fired by the classifier
   * (e.g. ["missing_category","needs_review"]). NULL when no flags fired.
   */
  importConfidenceFlags?: string | null
  /**
   * Source/dest counterparty extracted from the statement line for
   * checking/savings/cash accounts (e.g. "JANE DOE" from
   * "INTERAC E-TFR FROM JANE DOE"). NULL when no pattern matched or the
   * account is out of scope (#372).
   */
  counterpartyRaw: string | null
  /**
   * Optional FK to `contacts.id` when the user has promoted the raw
   * counterparty into a structured Contact. NULL until promoted.
   */
  counterpartyContactId: number | null
  account?: Pick<Account, 'id' | 'name' | 'shortCode'>
  /**
   * Labels applied to this transaction (issue #270). Present on list/detail
   * responses; an empty array when the transaction has no labels.
   */
  labels?: TransactionLabelRef[]
  /** Itemized summary for transactions with line items (e.g. receipts). */
  itemized?: ItemizedSummary | null
}

/**
 * Discrete flag tokens emitted by computeImportConfidence (#214). Frontend
 * uses these to render filter chips in the Review Inbox + tile breakdown on
 * the dashboard.
 */
export const IMPORT_CONFIDENCE_FLAG_TOKENS = [
  'needs_review',
  'missing_category',
  'missing_split',
  'likely_duplicate',
  'possible_refund_pair',
  'missing_receipt',
] as const

export type ImportConfidenceFlagToken =
  (typeof IMPORT_CONFIDENCE_FLAG_TOKENS)[number]

/**
 * One statement whose closing balance disagrees with the app's computed
 * balance at the statement's period end. Balances use the account_statements
 * convention: signed for assets, the amount OWED (positive) for liabilities.
 * `delta` = computed − statement.
 */
export type StatementBalanceMismatch = {
  accountId: number
  accountName: string
  accountType: string
  statementId: number
  /** ISO YYYY-MM-DD — the statement's period end. */
  statementDate: string
  currency: string
  computedBalance: number
  statementBalance: number
  delta: number
}

/** An account with a non-zero opening balance but no opening-balance date. */
export type UndatedOpeningBalance = {
  accountId: number
  accountName: string
  openingBalance: number
  currency: string
}

/**
 * Balance reconciliation result, served on the data-quality surface
 * (GET /api/data-quality → `balanceIntegrity`, and GET /api/data-quality/balances).
 */
export type BalanceIntegrity = {
  /** Statements actually compared (investment and closed accounts are skipped). */
  statementsChecked: number
  statementMismatches: StatementBalanceMismatch[]
  undatedOpeningBalances: UndatedOpeningBalance[]
}

export type ImportHealthResponse = {
  total: number
  clean: number
  needsReview: number
  unknown: number
  /** 0..1 — share of CLASSIFIED rows that are clean. 0 when no classified rows. */
  cleanPercent: number
  byFlag: Partial<Record<ImportConfidenceFlagToken, number>>
  currency: string | null
}

export type EnrichmentSignal = {
  id: number
  transactionId: number
  source: string
  confidence: 'high' | 'medium' | 'low'
  fields: Record<string, unknown>
  rationale: string | null
  createdAt: string
}

/**
 * Per-field explanation of why a transaction has its current category, split,
 * business flag, notes, and review state. Issue #230.
 *
 * The backend route GET /api/transactions/:id/explanation returns this shape.
 * Dates are serialized as ISO-8601 strings over the wire (JSON has no Date).
 */
export type ExplanationSource =
  | 'rule'
  | 'manual'
  | 'ai'
  | 'import-default'
  | 'fallback'

export type ManualEditAttribution = {
  /** ISO-8601 timestamp of the row's most recent update. */
  at: string
  actorUserId: number | null
  actorDisplayName: string | null
}

export type AiSuggestionAttribution = {
  id: number
  /** ISO-8601 timestamp the suggestion was generated. */
  createdAt: string
  status: 'accepted' | 'edited'
  model: string | null
}

export type AppliedRuleAttribution = {
  id: number
  merchantPattern: string
  category: string | null
}

export type CategoryExplanation = {
  source: ExplanationSource
  value: string | null
  message: string
  autoValue?: string | null
  overrideValue?: string | null
  appliedRule?: AppliedRuleAttribution
  aiSuggestion?: AiSuggestionAttribution
  manualEdit?: ManualEditAttribution
  /** Human-readable autoSource token when source is 'import-default'. */
  autoSourceLabel?: string
  /** Free-text rationale carried from the underlying enrichment signal. */
  signalRationale?: string
}

export type SplitExplanation = {
  source: ExplanationSource
  value: string
  message: string
  autoValue?: string | null
  overrideValue?: string | null
  appliedRule?: AppliedRuleAttribution
  aiSuggestion?: AiSuggestionAttribution
  manualEdit?: ManualEditAttribution
  autoSourceLabel?: string
  signalRationale?: string
}

export type BusinessExplanation = {
  source: ExplanationSource
  value: boolean
  message: string
  autoValue?: string | null
  overrideValue?: string | null
  appliedRule?: AppliedRuleAttribution
  aiSuggestion?: AiSuggestionAttribution
  manualEdit?: ManualEditAttribution
  autoSourceLabel?: string
  signalRationale?: string
}

export type NotesExplanation = {
  source: 'manual' | 'none'
  value: string | null
  message: string
  manualEdit?: ManualEditAttribution
}

export type ReviewExplanation = {
  state: 'cleared' | 'needs-review' | 'never-flagged'
  /** ISO-8601 timestamp of the last review-state change, or null. */
  lastChangedAt: string | null
  message: string
}

export type TransactionExplanation = {
  transactionId: number
  category: CategoryExplanation
  split: SplitExplanation
  business: BusinessExplanation
  notes: NotesExplanation
  review: ReviewExplanation
}

export type EnrichmentStats = {
  total: number
  reviewFlagTrue: number
  reviewFlagFalse: number
  reviewedTrue: number
  bySource: Record<string, number>
  byConfidence: Record<string, number>
  byTxnType: Record<string, number>
  isRecurringCount: number
  refundLinkedCount: number
  transferLinkedCount: number
  topCanonicalMerchants: Array<{ name: string; count: number }>
  topRules: Array<{ ruleId: number; pattern: string; category: string | null; count: number }>
  uncategorizedCount: number
  merchantsMissingCanonical: number
  deadRules: Array<{ ruleId: number; pattern: string; category: string | null }>
}

export type EnrichmentCoverage = {
  bucket: 'month' | 'week'
  series: Array<{
    period: string
    total: number
    cleared: number
    withCanonical: number
  }>
}

export type EnrichmentBackfillProgress =
  | {
      kind: 'progress'
      txnId: number
      merchantRaw: string
      merchantClean: string
      merchantCanonical: string | null
      txnType: string
      autoSource: string | null
      autoConfidence: string | null
      reviewFlagCleared: boolean
      signalsCount: number
    }
  | {
      kind: 'summary'
      processed: number
      updated: number
      reviewFlagCleared: number
      signalsWritten: number
      skipped: number
      durationMs: number
      dryRun: boolean
    }
  | { kind: 'error'; message: string; txnId?: number }

/**
 * NDJSON stream events for POST /api/transactions/counterparty/backfill
 * (issue #376). Mirrors EnrichmentBackfillProgress in shape so the UI can
 * reuse the same feed-rendering pattern.
 */
export type CounterpartyBackfillProgress =
  | {
      kind: 'progress'
      txnId: number
      merchantRaw: string
      counterpartyRaw: string | null
    }
  | {
      kind: 'summary'
      processed: number
      extracted: number
      skipped: number
      elapsedMs: number
      dryRun: boolean
    }
  | { kind: 'error'; message: string; txnId?: number }

export type CounterpartyBackfillStatus = {
  running: boolean
  lastRunAt: string | null
  nextAllowedAt: string | null
  lastSummary: {
    processed: number
    extracted: number
    elapsedMs: number
  } | null
  rateLimitMs: number
}

export type Contact = {
  id: number
  householdId: number
  name: string
  notes: string | null
  /**
   * #375 — flags the household's partner Contact. Drives the Partner
   * Fairness dashboard's partner_inflows / non_partner_inflows split.
   */
  isPartner: boolean
  /**
   * True when this contact has been confirmed as the user's own account
   * (e.g. "Connor Adams RBC"). Self-accounts are excluded from the
   * per-person loan ledger and the transfer-link pass.
   */
  isSelf: boolean
}

/**
 * A contact suggested as a potential self-account (the household user's own
 * account appearing as a counterparty). Returned by GET /api/contacts/self-suggestions.
 */
export type SelfSuggestion = {
  id: number
  name: string
  /** Human-readable explanation of why this contact looks like a self-account. */
  reason: string
}

/** Response shape for GET /api/contacts/self-suggestions. */
export type SelfSuggestionsResponse = {
  suggestions: SelfSuggestion[]
}

export const TAX_TREATMENTS = [
  'none',
  'employment_income',
  'donations',
  'rrsp_contribution',
  'fhsa_contribution',
  'eligible_dividend',
  'non_eligible_dividend',
  'salary',
  'loan_advance',
  'loan_repayment',
  'not_income',
  // The corp repaying an owner for a business cost they fronted on a personal
  // card. Not income to the owner (it returns money they already spent) and not
  // an expense to the corp at the moment of repayment — the underlying purchase
  // is what gets deducted, so deducting the transfer as well would double it.
  'expense_reimbursement',
  'rental_income',
  'rental_expense',
  'pension_income',
  'medical_expense',
] as const

export type TaxTreatment = (typeof TAX_TREATMENTS)[number]

export function isTaxTreatment(value: unknown): value is TaxTreatment {
  return (
    typeof value === 'string' &&
    (TAX_TREATMENTS as readonly string[]).includes(value)
  )
}

export type Category = {
  id: number
  householdId: number
  name: string
  icon: string | null
  taxTreatment: TaxTreatment
  createdAt: string
  updatedAt: string
}

export type CategoryTreeNode = {
  id: number
  name: string
  parentId: number | null
  icon: string | null
  taxTreatment: TaxTreatment
  children: CategoryTreeNode[]
}

export type RollupRow = {
  categoryId: number
  currency: string
  name: string
  path: string
  parentId: number | null
  depth: number
  directTotal: number
  rolledTotal: number
}

export type ResolvedCategoryPath = {
  id: number
  name: string | null
  path: string
  createdIds: number[]
}

/**
 * A free-text transaction label (issue #270). Household-scoped, max 32 chars,
 * case-insensitively unique per household. `usageCount` is the number of
 * transactions tagged with it; present on the GET /api/labels list response.
 */
export type Label = {
  id: number
  name: string
  /**
   * Optional chip color (issue #794), a 6-digit hex string (`#RRGGBB`), or
   * `null` for the neutral chip. Always present on the GET /api/labels list.
   */
  color: string | null
  usageCount?: number
}

/** The shape a transaction carries for each applied label (id + name + color). */
export type TransactionLabelRef = {
  id: number
  name: string
  /** Chip color (issue #794): a `#RRGGBB` hex string, or `null` for neutral. */
  color: string | null
}

export type AuthUser = {
  id: number
  email: string
  displayName: string
  globalRole: 'user' | 'superadmin'
  household: {
    id: number
    name: string
    role: string
  } | null
}

/**
 * A rule's composable effect (issue #795). The scalar columns below mirror the
 * `set_category` / `set_business` / `set_split` actions for backward compat;
 * `set_label` / `set_alert` / `set_txn_type` live only in the actions list.
 */
export type RuleAction =
  | { type: 'set_category'; payload: { category: string | null } }
  | { type: 'set_business'; payload: { isBusiness: boolean } }
  | { type: 'set_split'; payload: { splitType: string; pctMe: string | null; pctPartner: string | null } }
  | { type: 'set_label'; payload: { labelId: number } }
  | { type: 'set_alert'; payload: { severity: 'info' | 'warn' | 'critical'; title?: string; body?: string } }
  /**
   * Overrides the transaction's `txnType`. Beware: this field drives whether a
   * row counts as spend at all (`transfer` / `investment` / `dividend` drop out
   * of the dashboard and the Sankey entirely) and feeds the tax engine, so the
   * editor warns on those values.
   */
  | { type: 'set_txn_type'; payload: { txnType: TxnTypeValue } }

/**
 * The `txn_type` vocabulary a rule may assign. Runtime values, not just a type,
 * because both sides need to enumerate them: the backend validates against this
 * set and the editor renders it as a dropdown. One source, so they cannot drift.
 */
export const TXN_TYPE_VALUES = [
  'purchase',
  'income',
  'transfer',
  'payment',
  'refund',
  'reward',
  'fee',
  'interest',
  'dividend',
  'investment',
  'unknown',
] as const

export type TxnTypeValue = (typeof TXN_TYPE_VALUES)[number]

/**
 * The types that REMOVE money from the reports when applied in bulk:
 * `transfer` / `investment` / `dividend` drop out of the dashboard and the
 * cashflow chart entirely, and `payment` / `refund` / `reward` change the
 * net-spend arithmetic. `income` is absent — it adds, never removes.
 *
 * The backend holds the authoritative definition (NON_SPEND_TXN_TYPES minus
 * `income`); this list is asserted equal to it by a backend test, so a change
 * there fails CI rather than silently diverging from what the editor warns
 * about.
 */
export const RISKY_TXN_TYPE_VALUES = [
  'transfer',
  'investment',
  'dividend',
  'payment',
  'refund',
  'reward',
] as const

export type RiskyTxnTypeValue = (typeof RISKY_TXN_TYPE_VALUES)[number]

export type Rule = {
  id: number
  merchantPattern: string
  matchKind: string
  priority: number
  category: string | null
  isBusiness: boolean
  splitType: string
  pctMe: string | null
  pctPartner: string | null
  effectiveFrom: string | null
  effectiveTo: string | null
  actions?: RuleAction[]
  usageCount?: number
  updatedAt?: string
}

export type Paginated<T> = {
  data: T[]
  page: number
  pageSize: number
  total: number
}

export type Security = {
  id: number
  symbol: string
  name: string | null
  assetType: string | null
  currency: string
}

export type SecurityPrice = {
  id: number
  provider: string
  symbol: string
  pricedAt: string
  price: number | null
  currency: string
  fetchedAt: string
}

export type InvestmentActivity = {
  id: number
  accountId: number
  securityId: number | null
  activityType: string
  tradeDate: string
  settlementDate: string | null
  description: string
  quantity: number | null
  price: number | null
  amount: number | null
  fees: number | null
  currency: string
  sourceReference: string | null
  importBatch: string
  security: Security | null
}

export type HoldingSnapshot = {
  id: number
  accountId: number
  securityId: number
  statementDate: string
  quantity: number
  price: number | null
  marketValue: number
  importedMarketValue: number | null
  costBasis: number | null
  unrealizedGainLoss: number | null
  currency: string
  sourceReference: string | null
  importBatch: string
  security: Security | null
  latestPrice: SecurityPrice | null
  todayChangePct: number | null
  thirtyDayReturnPct: number | null
  weightPct: number | null
  yieldOnCostPct: number | null
}

export type StatementPreview = {
  previewToken: string
  fileName: string
  accountId: number
  householdId: number | null
  importBatch: string
  usedParser: 'csv' | 'ofx'
  usedProfileId?: string
  profileInferred?: boolean
  headers?: string[]
  previewRowLimit: number
  transactions: Array<{
    date: string
    merchantRaw: string
    merchantClean: string
    amount: number
    currency: string
    duplicate?: boolean
  }>
  investmentActivities: Array<{
    activityType: string
    tradeDate: string
    description: string
    security: { symbol: string; name: string | null } | null
    quantity: number | null
    price: number | null
    amount: number | null
    currency: string
    duplicate?: boolean
  }>
  holdings: Array<{
    statementDate: string
    security: { symbol: string; name: string | null }
    quantity: number
    price: number | null
    marketValue: number | null
    costBasis: number | null
    unrealizedGainLoss: number | null
    currency: string
    duplicate?: boolean
  }>
  warnings: string[]
  rowErrors: number
  /**
   * `blocking: true` means the statement's own arithmetic did not add up — the
   * parser misread the document, not just one row. `POST /api/import/commit`
   * refuses such a preview with 422 `statement_unreconciled`. The refusal body
   * carries an `acknowledgement` digest derived server-side from the preview
   * token and these blocking errors; the preview token stays valid, and the
   * same token re-submitted with `acceptUnreconciled: "<acknowledgement>"`
   * imports anyway. A bare `true`, or a digest from another preview, is
   * refused — the override acknowledges one specific discrepancy.
   */
  parseErrors: { rowIndex: number; message: string; blocking?: boolean }[]
  duplicateCounts: {
    transactions: number
    investmentActivities: number
    holdings: number
  }
  rows?: Array<
    | {
        rowIndex: number
        ok: true
        mapped: {
          date: string
          merchantClean: string
          amount: number
          currency: string
        }
      }
    | { rowIndex: number; ok: false; error: string }
  >
}

export type PortfolioSummary = {
  accounts: Account[]
  holdings: HoldingSnapshot[]
  totalsByCurrency: Array<{ currency: string; marketValue: number }>
  /** CAD-equivalent unified total via Bank of Canada daily rates. Null when any FX lookup fails. */
  unifiedTotal: {
    baseCurrency: 'CAD'
    marketValue: number
    ratesUsed: Array<{ from: string; to: string; rate: number; ratedDate: string }>
    todayChangePct: number | null
    todayChangeCad: number | null
  } | null
  recentActivities: InvestmentActivity[]
  quoteProvider: string
  quoteConfigured: boolean
}

/**
 * Per-bucket row in the allocation response. Percentages are computed
 * per-currency — never mix CAD and USD into one denominator.
 */
export type AllocationByAssetType = {
  assetType: string
  marketValue: number
  currency: string
  percentage: number
}

export type AllocationBySecurity = {
  securityId: number
  symbol: string
  name: string | null
  marketValue: number
  currency: string
  percentage: number
}

export type AllocationByAccount = {
  accountId: number
  accountName: string
  marketValue: number
  currency: string
  percentage: number
}

/** Response shape for GET /api/portfolio/allocation. */
export type PortfolioAllocation = {
  byAssetType: AllocationByAssetType[]
  bySecurity: AllocationBySecurity[]
  byAccount: AllocationByAccount[]
}

/** One month bucket of dividend + interest income. `month` is YYYY-MM. */
export type IncomeMonthRow = {
  month: string
  currency: string
  dividend: number
  interest: number
  total: number
}

export type IncomeSecurityRow = {
  securityId: number | null
  symbol: string | null
  currency: string
  dividend: number
  interest: number
  total: number
  activityCount: number
}

export type IncomeAccountRow = {
  accountId: number
  accountName: string
  currency: string
  dividend: number
  interest: number
  total: number
}

export type IncomeTotalsRow = {
  currency: string
  dividend: number
  interest: number
  total: number
}

/** Response shape for GET /api/portfolio/income. */
export type PortfolioIncome = {
  byMonth: IncomeMonthRow[]
  bySecurity: IncomeSecurityRow[]
  byAccount: IncomeAccountRow[]
  totals: IncomeTotalsRow[]
}

/** Latest-quote payload nested inside other portfolio DTOs. */
export type PortfolioLatestPrice = {
  price: number
  pricedAt: string
  provider: string
  currency: string
}

/** Per-account contribution to a cross-account aggregate. */
export type BySecurityAccountBreakdown = {
  accountId: number
  accountName: string
  quantity: number
  costBasis: number | null
  marketValue: number
}

export type BySecurityRow = {
  securityId: number
  symbol: string
  name: string | null
  assetType: string | null
  currency: string
  totalQuantity: number
  totalCostBasis: number | null
  totalMarketValue: number
  unrealizedGainLoss: number | null
  accountBreakdown: BySecurityAccountBreakdown[]
  latestPrice: PortfolioLatestPrice | null
  todayChangePct: number | null
  thirtyDayReturnPct: number | null
  weightPct: number | null
  totalReturnPct: number | null
}

/** Response shape for GET /api/portfolio/by-security. */
export type PortfolioBySecurity = {
  rows: BySecurityRow[]
  unifiedTotal: {
    baseCurrency: 'CAD'
    marketValue: number
    ratesUsed: Array<{ from: string; to: string; rate: number; ratedDate: string }>
    todayChangePct: number | null
    todayChangeCad: number | null
  } | null
}

/** Aggregate realized-gain row per currency. */
export type RealizedTotalsRow = {
  currency: string
  realizedGain: number
  eventCount: number
}

export type RealizedSecurityRow = {
  /** Null for an option contract; `symbol` then names the contract. */
  securityId: number | null
  symbol: string
  name: string | null
  currency: string
  realizedGain: number
  eventCount: number
}

export type RealizedEvent = {
  activityId: number
  /** Null for an option contract; `symbol` then names the contract. */
  securityId: number | null
  symbol: string
  tradeDate: string
  qtySold: number
  proceeds: number
  acbAtSale: number
  realizedGain: number
  currency: string
  accountId: number
  accountName: string
}

/** Response shape for GET /api/portfolio/realized. */
export type PortfolioRealized = {
  totals: RealizedTotalsRow[]
  bySecurity: RealizedSecurityRow[]
  events: RealizedEvent[]
  /** Sells in range left out of every figure because no purchase matches them. */
  unmatchedSells: number
}

/** One state in the per-account ACB timeline (after each buy/sell). */
export type AcbTimelineState = {
  asOf: string
  quantity: number
  totalCost: number
  acbPerUnit: number
}

/** One SELL event resolved against weighted-average ACB. */
export type AcbRealizedEvent = {
  activityId: number
  tradeDate: string
  qtySold: number
  proceeds: number
  acbPerUnitAtSale: number
  costRemoved: number
  realizedGain: number
  currency: string
}

export type AcbResult = {
  finalState: AcbTimelineState
  timeline: AcbTimelineState[]
  realizedEvents: AcbRealizedEvent[]
  realizedTotal: number
  currency: string
  warnings: string[]
}

export type PortfolioPerAccountDetail = {
  accountId: number
  accountName: string
  currentQuantity: number
  currentMarketValue: number
  currentCostBasis: number
  currentUnrealizedGainLoss: number | null
  /** Of the value, the cost and the gain. `acb.currency` can be another one. */
  currency: string
  acb: AcbResult
}

export type PortfolioSecurityHeader = {
  id: number
  symbol: string
  name: string | null
  assetType: string | null
  currency: string
}

export type PortfolioSecurityCombined = {
  currentQuantity: number
  currentMarketValue: number
  currentCostBasis: number
  realizedTotal: number
  income: { dividend: number; interest: number }
  currency: string
  todayChangePct: number | null
  thirtyDayReturnPct: number | null
  yieldOnCostPct: number | null
  /** The rate of every currency that was converted. Empty when nothing was. */
  ratesUsed: Array<{ from: string; to: string; rate: number; ratedDate: string }>
}

export type PortfolioSecurityActivity = {
  id: number
  accountId: number
  accountName: string
  activityType: string
  tradeDate: string
  settlementDate: string | null
  description: string
  quantity: number | null
  price: number | null
  amount: number | null
  fees: number | null
  currency: string
}

export type PortfolioSecurityHolding = {
  id: number
  accountId: number
  accountName: string
  statementDate: string
  quantity: number
  price: number | null
  marketValue: number | null
  costBasis: number | null
  unrealizedGainLoss: number | null
  currency: string
}

/** Response shape for GET /api/portfolio/security/:id. */
export type PortfolioSecurityDetail = {
  security: PortfolioSecurityHeader
  perAccount: PortfolioPerAccountDetail[]
  combined: PortfolioSecurityCombined
  activities: PortfolioSecurityActivity[]
  holdings: PortfolioSecurityHolding[]
  latestPrice: PortfolioLatestPrice | null
}

// ---------------------------------------------------------------------------
// Manual corporate-action entry (issue #301)
// ---------------------------------------------------------------------------

/** Lightweight security row for the recipient picker on the corp-action form. */
export type PortfolioSecurityListItem = {
  id: number
  symbol: string
  name: string | null
}

/** GET /api/portfolio/securities response. */
export type PortfolioSecuritiesResponse = {
  securities: PortfolioSecurityListItem[]
}

/** The four manual corporate-action types accepted by the editor. */
export type CorporateActionType =
  | 'dividend_in_kind'
  | 'spin_off'
  | 'merger'
  | 'return_of_capital'

/** POST /api/portfolio/activities request body. */
export type CreateCorporateActionRequest = {
  accountId: number
  securityId: number
  activityType: CorporateActionType
  tradeDate: string
  quantity?: number | null
  amount?: number | null
  recipientSecurityId?: number | null
  costBasisAllocationPct?: number | null
  cashComponent?: number | null
}

/** A persisted activity row as echoed by the corp-action endpoint. */
export type CreatedActivity = {
  id: number
  accountId: number
  securityId: number | null
  activityType: string
  tradeDate: string
  quantity: number | null
  amount: number | null
  recipientSecurityId: number | null
  costBasisAllocationPct: number | null
  cashComponent: number | null
  currency: string
}

/** POST /api/portfolio/activities 201 response. */
export type CreateCorporateActionResponse = {
  activity: CreatedActivity
  recipientActivity: CreatedActivity | null
}

export type ExternalOrderItemView = {
  id: number;
  externalOrderId: number;
  title: string;
  /** AI-expanded human-readable product name; null = show `title`. */
  displayName?: string | null;
  /** Vendor item/article number (e.g. Costco), when captured. */
  itemNumber?: string | null;
  /** Verified Costco product image URL; null = no verified match (show text card). */
  imageUrl?: string | null;
  /** Verified Costco product page URL (thumbnail links here). */
  costcoUrl?: string | null;
  /** false = best-effort guess (e.g. Google image), not item-number-verified. */
  imageVerified?: boolean;
  quantity: number;
  unitPrice: string | null;
  totalPrice: string | null;
  inferredCategory: string | null;
  categoryOverride: string | null;
  businessUsePercent: string | null;
  businessUseOverride: string | null;
  /** AI categorization confidence score (DECIMAL stored as string); null on legacy rows. */
  confidence: string | null;
};

export type TripDetailView = {
  pickupAddress: string | null;
  dropoffAddress: string | null;
  distance: number | null;
  distanceUnit: 'km' | 'mi' | null;
  durationMinutes: number | null;
  requestedAt: string | null;
  driver: string | null;
  surgeMultiplier: number | null;
};

/**
 * Whether an order was paid with a card Cashflow recognizes as belonging to
 * this household. Derived per request from accounts.short_code — never
 * persisted. `foreign` is only ever produced for vendor 'amazon' orders
 * (see backend/src/amazon/cardOwnership.ts); every other vendor serializes
 * as `known` or `unknown`. `foreign` orders are excluded from every spend
 * total and from the Items page.
 */
export type CardOwnershipView = 'known' | 'foreign' | 'unknown';

export type ExternalOrderView = {
  id: number;
  vendor: string;
  subtotal: string | null;
  tax: string | null;
  shipping: string | null;
  total: string | null;
  currency: string;
  cardOwnership: CardOwnershipView;
  trip?: TripDetailView | null;
};

export type ReceiptWithItems = {
  id: number;
  transactionId: number;
  originalName: string;
  mimeType: string;
  sizeBytes: number;
  extractedNote: string | null;
  createdAt: string;
  externalOrderId: number | null;
  order: ExternalOrderView | null;
  items: ExternalOrderItemView[];
};

/**
 * Response shape for GET /api/ai/status. `openai` reflects whether the
 * server has an OpenAI key configured (and the caller is not a demo user).
 * `chat` is the UI-facing flag for chat availability; it now mirrors
 * `openai` (chat is always-on whenever a provider is configured) but is
 * kept as a separate field for backward compatibility with existing
 * callers.
 */
export type AiStatus = {
  openai: boolean
  chat: boolean
}

/** A persisted chat thread row (GET /api/chat/threads, /:id). */
export type ChatThread = {
  id: number
  userId: number
  title: string | null
  archivedAt: string | null
  lastMessageAt: string | null
  createdAt: string
  updatedAt: string
}

export type ChatMessageRole = 'user' | 'assistant' | 'tool'

/** Shape of an entry in `toolCalls` JSON column on assistant messages. */
export type ChatStoredToolCall = {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

/** A persisted chat message row (GET /api/chat/threads/:id). */
export type ChatMessage = {
  id: number
  threadId: number
  role: ChatMessageRole
  contentText: string | null
  toolCalls: ChatStoredToolCall[] | null
  toolCallId: string | null
  toolName: string | null
  model: string | null
  promptTokens: number | null
  completionTokens: number | null
  latencyMs: number | null
  providerRequestId: string | null
  createdAt: string
}

export type ChatProposalKind =
  | 'transaction_edit'
  | 'bulk_patch'
  | 'rule_create'
  | 'rule_update'
  | 'rule_delete'

export type ChatProposalStatus = 'pending' | 'applied' | 'rejected' | 'expired'

/** A persisted chat proposal row (GET /api/chat/threads/:id, SSE proposal events). */
export type ChatProposal = {
  id: number
  threadId: number
  messageId: number
  kind: ChatProposalKind
  payload: Record<string, unknown>
  preview: Record<string, unknown>
  status: ChatProposalStatus
  expiresAt: string
  appliedAt: string | null
  appliedResult: Record<string, unknown> | null
  createdAt: string
}

/** Response shape for GET /api/chat/threads/:id. */
export type ChatThreadDetail = {
  thread: ChatThread
  messages: ChatMessage[]
  proposals: ChatProposal[]
}

/**
 * SSE event union streamed by POST /api/chat/threads/:id/messages.
 * Frontend hook decodes each `event:` + `data:` pair into one of these.
 */
export type ChatStreamEvent =
  | { type: 'assistant_token'; text: string }
  | { type: 'tool_call_start'; toolName: string; argsPreview: string }
  | { type: 'tool_call_result'; toolName: string; ok: boolean; preview: unknown }
  | {
      type: 'proposal'
      proposalId: number
      kind: ChatProposalKind
      preview: Record<string, unknown>
    }
  | { type: 'assistant_done'; messageId: number }
  | { type: 'error'; message: string; code?: string }

export type ClientLogLevel = 'debug' | 'info' | 'warn' | 'error'

export type ClientLogPayload = {
  level: ClientLogLevel
  event: string
  message?: string
  path?: string
  requestId?: string
  fields?: Record<string, unknown>
}

export type ItemRow = {
  id: number
  title: string
  qty: number
  unitPrice: number | null
  totalPrice: number | null
  currency: string
  taxShare: number
  categoryEffective: string | null
  categoryOverride: string | null
  businessUseEffective: boolean
  businessUseOverride: boolean | null
  order: {
    id: number
    vendor: string
    cardOwnership: CardOwnershipView
  }
  receipt: {
    id: number
    date: string | null
    sourceTxnId: number | null
  }
}

export type ItemsListResponse = {
  items: ItemRow[]
  nextCursor: string | null
}

export type ItemAllocation = {
  itemId: number
  itemTotal: number
  allocatedTotal: number | null
  categoryBucket: string | null
  txnId: number | null
  txnAmount: number | null
  percentOfTxn: number | null
  linkedTxnIds: number[]
}

// Category icon names. MUST exactly match lucide-react exports — every
// name listed here is imported into the frontend bundle.
export const CATEGORY_ICON_NAMES = [
  'ShoppingCart',
  'ShoppingBag',
  'Utensils',
  'Coffee',
  'Pizza',
  'Beer',
  'Wine',
  'Home',
  'Bed',
  'Sofa',
  'Lightbulb',
  'Plug',
  'Wifi',
  'Phone',
  'Smartphone',
  'Tv',
  'Laptop',
  'Car',
  'Fuel',
  'Bus',
  'Train',
  'Plane',
  'Bike',
  'ParkingSquare',
  'Stethoscope',
  'Pill',
  'HeartPulse',
  'Dumbbell',
  'GraduationCap',
  'BookOpen',
  'Briefcase',
  'Building2',
  'PiggyBank',
  'Landmark',
  'CreditCard',
  'Banknote',
  'Wallet',
  'Receipt',
  'Gift',
  'PartyPopper',
  'Cake',
  'Baby',
  'PawPrint',
  'Flower2',
  'Trees',
  'Wrench',
  'Hammer',
  'Paintbrush',
  'Scissors',
  'Shirt',
  'Gem',
  'Camera',
  'Music',
  'Film',
  'Gamepad2',
  'Ticket',
  'Map',
  'Mountain',
  'Sun',
  'Cloud',
  'Umbrella',
  'Snowflake',
  'Flame',
  'Droplet',
  'Trash2',
  'Recycle',
  'Leaf',
  'Heart',
  'Star',
  'Sparkles',
  'Tag',
  'Bookmark',
  'Folder',
  'Box',
  'Package',
  'Truck',
  'HandCoins',
  'TrendingUp',
  'TrendingDown',
  'Calculator',
  'Percent',
  'Repeat',
  'ArrowRightLeft',
  'Globe',
  'Server',
  'Flag',
  'Trophy',
  'Gauge',
  'Monitor',
  'Tooth',
  'Lipstick',
  'Vape',
] as const

export type CategoryIconName = (typeof CATEGORY_ICON_NAMES)[number]

export function isCategoryIconName(value: unknown): value is CategoryIconName {
  return (
    typeof value === 'string' &&
    (CATEGORY_ICON_NAMES as readonly string[]).includes(value)
  )
}

export type PortfolioSparklinePoint = {
  date: string  // 'YYYY-MM-DD'
  close: number
}

export type PortfolioSparklines = {
  range: '30d'
  bySecurityId: Record<number, PortfolioSparklinePoint[]>
}

export type PortfolioByAccountTypeRow = {
  securityId: number
  symbol: string
  name: string | null
  assetType: string | null
  accountId: number
  accountName: string
  quantity: number
  currency: string
  marketValue: number
  marketValueCad: number | null
  costBasis: number | null
  unrealizedGainCad: number | null
  weightInBucketPct: number | null
  flags: Array<'us_withholding' | 'fixed_income_in_non_reg' | 'us_payer_in_tfsa'>
}

export type PortfolioByAccountTypeBucket = {
  taxStatus: 'registered_tfsa' | 'registered_rrsp' | 'registered_fhsa' | 'registered_rrif' | 'registered_rdsp' | 'registered_resp' | 'non_registered' | 'n_a'
  label: string
  accounts: Array<{ id: number; name: string; currency: string }>
  holdingsCount: number
  totalCadMV: number | null
  allocationByAssetType: Array<{ assetType: string | null; marketValueCad: number; percentage: number }>
  rows: PortfolioByAccountTypeRow[]
}

export type PortfolioByAccountTypeWarning = {
  kind: 'fixed_income_in_non_reg' | 'us_payer_in_tfsa'
  securityId: number
  symbol: string
  accountName: string
  text: string
}

export type PortfolioByAccountTypeHarvestCandidate = {
  securityId: number
  symbol: string
  accountId: number
  accountName: string
  unrealizedLossCad: number
  superficialLossWarning: boolean
  superficialLossDetail: string | null
}

export type PortfolioByAccountType = {
  buckets: PortfolioByAccountTypeBucket[]
  warnings: PortfolioByAccountTypeWarning[]
  harvestCandidates: PortfolioByAccountTypeHarvestCandidate[]
  /** The rates behind the CAD figures. */
  ratesUsed: Array<{ from: string; to: string; rate: number; ratedDate: string }>
}

export type PortfolioForwardIncomeCadence =
  | 'monthly' | 'quarterly' | 'semiannual' | 'annual' | 'irregular' | 'none';

export type PortfolioForwardIncomeNextExDivEntry = {
  date: string;
  estimatedPerShare: number;
  estimatedTotal: number;
  kind: 'dividend' | 'interest';
};

export type PortfolioForwardIncomeRow = {
  securityId: number;
  symbol: string;
  name: string;
  assetType: string | null;
  currency: string;
  qty: number;
  currentMvNative: number;
  costBasisNative: number;
  annualDividendPerShare: number;
  annualInterestPerShare: number;
  projectedAnnualIncomeNative: number;
  projectedAnnualIncomeCad: number;
  forwardYieldPct: number;
  forwardYieldOnCostPct: number;
  cadenceLabel: PortfolioForwardIncomeCadence;
  cvPct: number | null;
  unreliable: boolean;
  nextExDivDates: PortfolioForwardIncomeNextExDivEntry[];
};

export type PortfolioForwardIncomeTaxBucket = {
  taxStatus:
    | 'registered_rrsp' | 'registered_tfsa' | 'registered_fhsa'
    | 'registered_rrif' | 'registered_rdsp' | 'registered_resp' | 'non_registered' | 'n_a';
  byCurrency: Array<{ currency: string; amount: number }>;
  totalCad: number;
};

export type PortfolioForwardIncomeAssetBucket = {
  assetType: string;
  byCurrency: Array<{ currency: string; amount: number }>;
  totalCad: number;
};

export type PortfolioForwardIncomeUpcomingEntry = {
  date: string;
  securityId: number;
  symbol: string;
  estimatedTotalNative: number;
  estimatedTotalCad: number;
  currency: string;
  kind: 'dividend' | 'interest';
};

export type PortfolioForwardIncomeHoldingWithoutHistory = {
  securityId: number;
  symbol: string;
  reason: 'no_dividend_history' | 'insufficient_history';
};

export type PortfolioForwardIncome = {
  totals: {
    projectedAnnualIncomeCad: number;
    projectedAnnualIncomeByCurrency: Array<{ currency: string; amount: number }>;
    forwardYieldPct: number;
    forwardYieldOnCostPct: number;
    computedAt: string;
    fxRateUsedAt: string;
  };
  rows: PortfolioForwardIncomeRow[];
  byTaxStatus: PortfolioForwardIncomeTaxBucket[];
  byAssetType: PortfolioForwardIncomeAssetBucket[];
  upcoming90d: PortfolioForwardIncomeUpcomingEntry[];
  caveats: {
    unreliableSecurityIds: number[];
    holdingsWithoutHistory: PortfolioForwardIncomeHoldingWithoutHistory[];
  };
};

export type PortfolioPerformanceRange = '1M' | '3M' | 'YTD' | '1Y' | 'All' | 'custom';

export type PortfolioPerformancePoint = {
  date: string;
  portfolioValueCad: number;
  benchmarkValueCad: number;
  isPartial: boolean;
};

export type PortfolioPerformanceStats = {
  /** Null when the range has nothing to measure. A real 0% is 0. */
  twrPct: number | null;
  mwrPct: number | null;
  /** Null when the benchmark has no prices in the range. */
  benchmarkTwrPct: number | null;
  /** Null when either side is. */
  vsBenchmarkDeltaPct: number | null;
  startDate: string;
  endDate: string;
  startValueCad: number;
  endValueCad: number;
  netCashFlowCad: number;
};

export type PortfolioPerformanceByAccount = {
  accountId: number;
  accountName: string;
  twrPct: number;
  endValueCad: number;
  weightInPortfolioPct: number;
};

export type PortfolioPerformanceCaveats = {
  partialDaysCount: number;
  missingDataReasons: string[];
  benchmarkSymbol: string;
  benchmarkIsPartial: boolean;
};

export type PortfolioPerformance = {
  range: PortfolioPerformanceRange;
  stats: PortfolioPerformanceStats;
  presetStats: {
    '1M': PortfolioPerformanceStats;
    '3M': PortfolioPerformanceStats;
    'YTD': PortfolioPerformanceStats;
    '1Y': PortfolioPerformanceStats;
    'All': PortfolioPerformanceStats;
  };
  series: PortfolioPerformancePoint[];
  byAccount: PortfolioPerformanceByAccount[];
  caveats: PortfolioPerformanceCaveats;
};

// ---------------------------------------------------------------------------
// Debt payoff planner (issue #202)
// ---------------------------------------------------------------------------

export type DebtPayoffStrategy = 'avalanche' | 'snowball' | 'custom'

/** A liability account joined with its debt profile + derived owed balance. */
export type DebtLiability = {
  accountId: number
  name: string
  accountType: string
  currency: string
  /** Amount currently owed, as a positive number. */
  balance: number
  /**
   * Where `balance` came from: the stored statement balance (used only while
   * it is dated on/after the account's newest imported transaction) or the
   * live balance derived from transactions.
   */
  balanceSource: 'statement' | 'live'
  /** APR as a percent (e.g. 19.99). */
  interestRate: number
  minimumPayment: number
  /** Stored statement balance, if any (see `balanceSource` for whether it is used). */
  statementBalance: number | null
  /** Optional day-of-month (1-31) the payment is due. */
  dueDay: number | null
  /** `balance` FX-converted to CAD; null when no rate resolves. */
  balanceCad: number | null
  /** `minimumPayment` FX-converted to CAD; null when no rate resolves. */
  minimumPaymentCad: number | null
}

/** One debt's line within a payoff month. */
export type PayoffMonthDebtLine = {
  debtId: number
  payment: number
  interest: number
  principal: number
  endingBalance: number
}

/** One month of the amortization schedule. */
export type PayoffMonth = {
  month: number
  perDebt: PayoffMonthDebtLine[]
  totalPaid: number
  totalInterest: number
}

/** A single scheduled monthly debt outflow (for the forecast). */
export type PayoffScheduledPayment = {
  date: string
  amount: number
}

/** The full computed payoff plan returned by the debt endpoints. */
export type DebtPayoffPlan = {
  strategy: DebtPayoffStrategy
  /** Debt (account) ids in the order they are targeted. */
  order: number[]
  months: PayoffMonth[]
  /** payoffMonthByDebt[id] = 1-based month the debt cleared, or null. */
  payoffMonthByDebt: Record<number, number | null>
  totalMonths: number
  totalInterest: number
  totalPaid: number
  scheduledPayments: PayoffScheduledPayment[]
  /** True when minimum payments cannot keep pace with interest. */
  stalled: boolean
}

/** avalanche-vs-snowball comparison returned by GET /api/debt. */
export type DebtPayoffComparison = {
  avalanche: DebtPayoffPlan
  snowball: DebtPayoffPlan
  /** snowball.totalInterest - avalanche.totalInterest (>= 0). */
  interestSaved: number
}

/**
 * Response shape of GET /api/debt. Totals and `comparison` are in `currency`
 * (always CAD): each liability is FX-converted before summing/planning. Each
 * `liabilities[]` row keeps its own native `currency`.
 */
export type DebtOverview = {
  currency: string
  totalOwed: number
  totalMinimumPayment: number
  /** Currencies with no FX rate, excluded from the totals and the plan. */
  unconvertedCurrencies: string[]
  extraMonthlyPayment: number
  liabilities: DebtLiability[]
  comparison: DebtPayoffComparison | null
}

/** A persisted saved scenario row. */
export type DebtPayoffScenario = {
  id: number
  householdId: number
  userId: number | null
  name: string
  strategy: DebtPayoffStrategy
  extraMonthlyPayment: string
  payloadJson: string | null
  createdAt: string
  updatedAt: string
}

/** Response shape of POST /api/debt/scenarios and GET /api/debt/scenarios/:id. */
export type DebtScenarioResponse = {
  scenario: DebtPayoffScenario
  plan: DebtPayoffPlan
  liabilities?: DebtLiability[]
}

/** A liability profile row returned by PUT /api/debt/accounts/:accountId. */
export type DebtLiabilityProfile = {
  accountId: number
  interestRate: number
  minimumPayment: number
  statementBalance: number | null
  dueDay: number | null
}

// ── Dividend payout reconciliation (issue #305) ──────────────────────────────

export type DividendReconciliationStatus = 'upcoming' | 'matched' | 'unmatched'

/** A matched or unmatched dividend reconciliation row. */
export type DividendReconciliationRow = {
  reconciliationId: number
  securityDividendId: number
  accountId: number
  accountName: string | null
  symbol: string | null
  securityName: string | null
  exDividendDate: string
  paymentDate: string | null
  /** per-share amount (string decimal). */
  perShareAmount: string
  shares: string | null
  expectedAmount: number | null
  actualAmount: number | null
  currency: string | null
  matchedTransactionId: number | null
  matchedAt: string | null
  matchSource: string
  variancePct: number | null
  varianceFlag: boolean
}

/** An upcoming (future-payment) dividend on a held security. */
export type DividendUpcomingRow = {
  securityDividendId: number
  symbol: string | null
  securityName: string | null
  exDividendDate: string
  paymentDate: string | null
  perShareAmount: string
  currency: string
}

/** GET /api/dividends response (the `data` shape depends on `status`). */
export type DividendListResponse = {
  status: DividendReconciliationStatus
  windowMonths: number
  data: DividendReconciliationRow[] | DividendUpcomingRow[]
}

/** A candidate transaction for the manual-match modal. */
export type DividendCandidate = {
  id: number
  accountId: number
  amount: number
  date: string
  merchant: string | null
  currency: string
  score: number | null
  warning: 'debit' | 'wrong_account' | null
}

/** GET /api/dividends/:id/candidates response. */
export type DividendCandidatesResponse = {
  candidates: DividendCandidate[]
}
// ---------------------------------------------------------------------------
// Credit-card payment planner (#243) — operational bill management.
// ---------------------------------------------------------------------------

/** How a planned card payment sizes its amount. */
export type CardPaymentStrategy = 'statement' | 'minimum' | 'current'

/** How much autopay draws each cycle. */
export type CardAutopayType = 'full' | 'minimum' | 'fixed'

/** One credit card returned by GET /api/credit-cards. */
export type CreditCard = {
  accountId: number
  name: string
  accountType: string
  currency: string
  /** Transaction-derived amount currently owed, as a positive number. */
  currentBalance: number
  /** User-entered statement-balance snapshot, or null. */
  statementBalance: number | null
  minimumPayment: number
  /** Day-of-month (1-31) the payment is due, or null. */
  dueDay: number | null
  /** YYYY-MM-DD the current statement closed, or null. */
  statementDate: string | null
  autopayEnabled: boolean
  autopayType: CardAutopayType | null
  autopayAmount: number | null
  /** The cash account the bill is paid from, or null. */
  paymentAccountId: number | null
  /** User-entered credit limit (#437), or null. */
  creditLimit: number | null
  /** currentBalance / creditLimit × 100, or null when either is missing or
   *  the card is closed. */
  utilizationPct: number | null
  /** Next calendar due date derived from dueDay, or null. */
  nextDueDate: string | null
  /** Whole days until nextDueDate (>= 0), or null when no dueDay set. */
  daysUntilDue: number | null
  /** True when a payment is due within the warning window. */
  dueSoon: boolean
  /** Closed on or before asOfDate — excluded from `totals`. */
  closed: boolean
}

/** CAD totals across open cards for the planner summary tiles. */
export type CreditCardTotals = {
  currency: string
  /** Σ (statementBalance ?? currentBalance), FX-converted to CAD. */
  statementOwed: number
  /** Σ minimumPayment, FX-converted to CAD. */
  minimumDue: number
  /** Currencies with no FX rate, excluded from the totals. */
  unconvertedCurrencies: string[]
}

/**
 * Response shape of GET /api/credit-cards. `currency` is the totals currency
 * (always CAD); each card carries its own native `currency`.
 */
export type CreditCardsOverview = {
  currency: string
  asOfDate: string
  totals: CreditCardTotals
  cards: CreditCard[]
}

/** The profile row returned by PUT /api/credit-cards/:accountId. */
export type CreditCardProfile = {
  accountId: number
  statementBalance: number | null
  minimumPayment: number
  dueDay: number | null
  statementDate: string | null
  autopayEnabled: boolean
  autopayType: CardAutopayType | null
  autopayAmount: number | null
  paymentAccountId: number | null
  creditLimit: number | null
}

/**
 * Per-currency credit-utilization summary returned by
 * GET /api/networth/credit-utilization (#437).
 */
export type CreditUtilizationByCurrency = {
  currency: string
  utilizationPct: number
  cardCount: number
  totalBalance: number
  totalLimit: number
  byCard: Array<{
    accountId: number
    name: string
    currentBalance: number
    creditLimit: number
    utilizationPct: number
  }>
}

/** The planned-event summary returned by the payment / mark-paid endpoints. */
export type CardPaymentPlannedEvent = {
  id: number
  accountId: number | null
  type?: string
  name?: string
  amount?: string
  currency?: string
  expectedDate?: string
  source?: string
  status: string
  linkedTransactionId: number | null
}

/**
 * Safe-to-spend impact echoed back when a card payment is planned, so the UI
 * can warn without a follow-up request. A structural subset of the backend's
 * full safe-to-spend result (extra fields are ignored).
 */
export type CardSafeToSpendImpact = {
  currency: string
  value: number
  isNegative: boolean
}

/** Response shape of POST /api/credit-cards/:accountId/payment. */
export type CreditCardPaymentResponse = {
  plannedEvent: CardPaymentPlannedEvent
  safeToSpend: CardSafeToSpendImpact | null
}

/**
 * Household-level settings. `timezone` is the IANA zone (e.g.
 * 'America/Toronto') driving server-side "today" derivation; `null` means the
 * server falls back to its default. `effectiveTimezone` is that resolved
 * value so the client never has to know the default itself.
 *
 * GET /api/household/settings returns this (with `benchmarkSymbol`);
 * PATCH /api/household/timezone returns just the `timezone` pair.
 */
export type HouseholdSettings = {
  benchmarkSymbol: string
  timezone: string | null
  effectiveTimezone: string
}

/** Response shape of PATCH /api/household/timezone. */
export type HouseholdTimezoneResponse = {
  timezone: string | null
  effectiveTimezone: string
}

export type PeriodInsightCurrency = {
  currency: string;
  netSpend: number;
  realCost: number; // netSpend - owedBack
  owedBack: number;
  owedBackBreakdown: { reimbursable: number; partnerShare: number };
  peerLending: { lent: number; received: number };
  totalSpend: number;
  totalCredits: number;
  totalIncome: number;
  totalPayments: number;
};

export type PeriodInsightResp = {
  byCurrency: PeriodInsightCurrency[];
};

// ── Per-person loan ledger (per-person loan ledger feature) ──────────────────

/**
 * What a transfer means between the user and another person. Distinct from
 * {@link TransferPurpose}, which describes movement between the user's own
 * accounts. `loc_interest` marks a line-of-credit interest charge as
 * allocatable and sits on rows with no counterparty.
 */
export const COUNTERPARTY_ROLES = [
  'loan',
  'repayment',
  'purchase',
  'business',
  'rent',
  'gift',
  'self',
  'loc_interest',
] as const;

export type CounterpartyRole = (typeof COUNTERPARTY_ROLES)[number];

export interface LedgerTransferRow {
  id: number;
  date: string;
  amount: string;
  currency: string;
  /** Raw bank text — `merchant_clean` strips the counterparty name off RBC transfers. */
  merchant: string | null;
  direction: 'out' | 'in';
  isLoan: boolean;
  /** Explicit tag, or null when the contact's default decides. */
  counterpartyRole: CounterpartyRole | null;
  /** How this row actually landed in the balance after direction resolution. */
  ledgerEffect: 'loan' | 'repayment' | 'none';
  /** True when the tag contradicted the direction; direction won. */
  roleMismatch: boolean;
  /** True when this row is one leg of a cancelled e-transfer pair. */
  cancelled: boolean;
}

export interface TransferNet {
  currency: string;
  sent: string;
  received: string;
  net: string;
}

/** Signed per-currency loan balance. Positive: they owe you. */
export interface LoanBalance {
  currency: string;
  lent: string;
  repaid: string;
  balance: string;
}

/**
 * One line-of-credit rate window's contribution to charged interest.
 *
 * `scalingFactor` is `allocated / rawTotal`: below 1 when the window's printed
 * Applicable Interest bound the balance-based accrual down, which is the normal
 * case because total lending exceeds the line. A sudden change in it means the
 * lending or the line moved, so it is shown rather than hidden.
 */
export interface InterestWindowSummary {
  rateWindowId: number;
  fromDate: string;
  toDate: string;
  /** Fixed(4) annual percentage, e.g. `8.9400`. */
  effectiveRate: string;
  /** Fixed(4). What the statement printed for this window. */
  applicableInterest: string;
  /** Fixed(4). Balance-based accrual across all borrowers, before the bound. */
  rawTotal: string;
  /** Fixed(4). What was actually allocated. */
  allocated: string;
  /** Fixed(6). `1.000000` when the printed figure did not bind. */
  scalingFactor: string;
  bound: boolean;
}

/**
 * Whether the PERSISTED charged interest still matches what the allocator would
 * write today.
 *
 * Nothing runs the allocator automatically — `POST
 * /api/contacts/interest-allocation` has one caller, a button. So importing a
 * statement and not pressing it leaves the persisted figure covering less than
 * the imported windows do, while the accrued estimate starts from the NEW last
 * window end: every day in the newly imported window falls into neither figure
 * and silently disappears. A caption naming the newest statement over a figure
 * that stops earlier is the "confident number over unsubstantiated data" bug
 * this page keeps shipping, so the comparison is served rather than inferred.
 */
export interface InterestChargedStaleness {
  /** True when `persistedTotal` and `recomputedTotal` disagree. Show "stale", not a date. */
  stale: boolean;
  /** Fixed(4). Household-wide sum of the stored `kind='interest'` rows. */
  persistedTotal: string;
  /** Fixed(4). Household-wide sum a fresh allocator run would write right now. */
  recomputedTotal: string;
  /**
   * `YYYY-MM-DD`: the last day the PERSISTED rows cover, from their window end
   * dates. `null` when nothing is persisted — no coverage may then be claimed.
   */
  chargedThrough: string | null;
  /** `YYYY-MM-DD`: the last day any imported rate window covers. `null` when none. */
  statementThrough: string | null;
}

/** Result of `POST /api/contacts/interest-allocation`. */
export interface InterestAllocationRunResult {
  /** Rate windows loaded. Zero when no statement has been imported yet. */
  windows: number;
  /** Charged rows written, or under `dryRun` that would be. */
  allocations: number;
  /** Fixed(4). Charged interest only — never the accrued estimate. */
  totalCharged: string;
  windowSummaries: InterestWindowSummary[];
  dryRun: boolean;
  elapsedMs: number;
}

export interface ContactLedgerResponse {
  contactId: number;
  name: string;
  /** Treat untagged transfers with this contact as loans. */
  loanDefault: boolean;
  /** Descriptive raw flow. Carries no owed/owe claim. */
  transferNet: TransferNet[];
  /** The number that means "owes you". Principal only — interest is never folded in. */
  loanBalance: LoanBalance[];
  /**
   * Interest apportioned from each rate window's printed Applicable Interest,
   * through the last statement. Persisted, and traces to a document.
   * `repaid` is always zero: an interest allocation is not repaid piecemeal.
   */
  interestCharged: LoanBalance[];
  /**
   * Interest estimated for the days since the last statement, at the rate now in
   * force. Computed on every read and NEVER stored — it changes daily. Must be
   * labelled an estimate wherever it is shown.
   */
  interestAccrued: LoanBalance[];
  /**
   * A FRESH recomputation of every imported rate window, with each one's scaling
   * factor — NOT a description of `interestCharged`.
   *
   * `interestCharged` is read from stored rows; these windows are recomputed on
   * this request. They agree only while `interestStaleness.stale` is false.
   * Reading these as "the windows behind interestCharged" is what let the page
   * caption a stale persisted figure with a statement date it does not cover, so
   * anything rendered from them must check `interestStaleness` first.
   */
  interestWindows: InterestWindowSummary[];
  /** Whether `interestCharged` still matches what those windows would allocate. */
  interestStaleness: InterestChargedStaleness;
  trackedOutstandingByCurrency: Record<string, string>;
  transfers: LedgerTransferRow[];
}

export interface TransferLinkAmbiguous {
  txnId: number;
  merchantText: string;
  contactIds: number[];
}

export interface TransferLinkResult {
  processed: number;
  linked: number;
  ambiguous: TransferLinkAmbiguous[];
  dryRun: boolean;
  elapsedMs: number;
}

// ── Merchant-cleanup review surface (issue #793) ──────────────────────────

export interface MerchantClusterCategorySpread {
  category: string | null;
  count: number;
}

export interface MerchantCluster {
  merchantClean: string;
  canonical: string | null;
  count: number;
  /** Sum of absolute negative-amount (spend) rows, fixed(2) string. */
  totalSpend: string;
  currency: string;
  dominantCategory: string | null;
  categorySpread: MerchantClusterCategorySpread[];
  sampleDescriptions: string[];
}

export interface MerchantClustersResponse {
  clusters: MerchantCluster[];
}

export interface MerchantBulkRecategorizeResponse {
  recategorized: number;
  ruleCreated: boolean;
  ruleId: number | null;
}

export interface MerchantMergeResponse {
  reassigned: number;
  survivor: string;
}

// ---------------------------------------------------------------------------
// SimpleFIN Bridge connection (issue #790)
// ---------------------------------------------------------------------------

/** Lifecycle of a stored SimpleFIN connection. */
export type SimplefinStatus = 'connected' | 'error' | 'disconnected';

/** Request body for POST /api/simplefin/connect. */
export interface SimplefinConnectRequest {
  /** One-time base64 setup token pasted from SimpleFIN Bridge. */
  setupToken: string;
}

/** A SimpleFIN account discovered at connect time that matched no Account row. */
export interface SimplefinUnlinkedAccount {
  simplefinId: string;
  name: string;
}

/** Success body for POST /api/simplefin/connect. */
export interface SimplefinConnectResponse {
  status: SimplefinStatus;
  accountsFound: number;
  accountsLinked: number;
  unlinkedAccounts: SimplefinUnlinkedAccount[];
}

/** Body for GET /api/simplefin/status. Never carries credentials. */
export interface SimplefinStatusResponse {
  connected: boolean;
  status: SimplefinStatus;
  statusReason: string | null;
  lastSyncedAt: string | null;
  /** Masked host of the access URL (never the credentials), or null. */
  host: string | null;
  accountsLinked?: number | null;
}

/** Body for POST /api/simplefin/disconnect. */
export interface SimplefinDisconnectResponse {
  status: 'disconnected';
}

// ---------------------------------------------------------------------------
// SimpleFIN daily transaction sync (issue #791)
// ---------------------------------------------------------------------------

/** Request body for POST /api/simplefin/sync (manual "Sync now"). */
export interface SimplefinSyncRequest {
  /** Limit the sync to one integration; omitted syncs the caller's connection. */
  integrationId?: number;
}

/** Per-account result of a single integration sync. */
export interface SimplefinSyncRun {
  integrationId: number;
  accountId: number;
  inserted: number;
  skippedDuplicate: number;
  /** Feed rows left out because a statement/CSV import already covers their date. */
  skippedCovered: number;
  /** 'error' when SimpleFIN has stopped refreshing this account from its bank. */
  status: SimplefinStatus;
}

/** Success body for POST /api/simplefin/sync. */
export interface SimplefinSyncResponse {
  runs: SimplefinSyncRun[];
  /**
   * SimpleFIN's own per-institution errors ("Connection to … may need
   * attention"). Fixed by re-authenticating the institution in SimpleFIN Bridge.
   */
  institutionErrors: string[];
}

// ---------------------------------------------------------------------------
// SimpleFIN explicit account mapping (issue #813)
// ---------------------------------------------------------------------------

/**
 * A discovered SimpleFIN account plus its current link state for the caller's
 * integration. `linkedAccountId` is the confirmed mapping (null when unlinked);
 * `suggestedAccountId` is the heuristic last-4/name match (a suggestion only —
 * never written without an explicit link); `alreadyLinkedElsewhere` is true when
 * the suggested target is already claimed under a different integration.
 */
export interface SimplefinAccountLinkState {
  simplefinId: string;
  name: string;
  linkedAccountId: number | null;
  suggestedAccountId: number | null;
  alreadyLinkedElsewhere: boolean;
}

/** Body for GET /api/simplefin/accounts. */
export interface SimplefinAccountsResponse {
  accounts: SimplefinAccountLinkState[];
}

/** Create-a-new-account payload for the link route. */
export interface SimplefinLinkCreateRequest {
  name: string;
  defaultCurrency: string;
}

/**
 * Request body for POST /api/simplefin/accounts/:simplefinId/link. Exactly one
 * of `accountId` (link to existing) or `create` (create + link) must be set.
 */
export interface SimplefinLinkRequest {
  accountId?: number;
  create?: SimplefinLinkCreateRequest;
}

/** Success body for the link / unlink routes. */
export interface SimplefinLinkResponse {
  simplefinId: string;
  linkedAccountId: number | null;
}

/** 409 body when a target account or simplefinId is already linked. */
export interface SimplefinAlreadyLinkedResponse {
  error: 'already_linked';
  ownedByCurrentUser: boolean;
}

// ---------------------------------------------------------------------------
// Multiway transaction split (docs/superpowers/specs/2026-06-23-multiway-split-design.md)
// ---------------------------------------------------------------------------

export interface SplitParticipantDTO {
  contactId: number;
  /** Required only for method 'percent'; a number in (0, 100]. */
  pct?: number;
}

export interface SplitTransactionRequest {
  method: 'even' | 'percent';
  participants: SplitParticipantDTO[];
  /** Default true. When false, "me" keeps $0 and participants cover the full amount. */
  includeSelf?: boolean;
}

export interface SplitTransactionResponse {
  transaction: { id: number; ownershipType: string | null; finalSplitType: string | null };
  /** Reimbursement view rows generated by the split (shape mirrors the
   *  reimbursements list endpoint's `data[]`). */
  claims: unknown[];
}

// ---------------------------------------------------------------------------
// Tax completeness — what a return does not know
// ---------------------------------------------------------------------------

/** Worst-wins across every completeness item. */
export type CompletenessStatus = 'complete' | 'gaps' | 'blocked'

/**
 * `blocker` — known-missing money whose size is known or boundable; the total is
 * demonstrably wrong. `gap` — a correctness risk of unknown size; the total may be
 * right.
 */
export type CompletenessSeverity = 'blocker' | 'gap'

/** Where the reader goes to clear an item. */
export type CompletenessFixSurface =
  | 'classify'
  | 'import'
  | 'duplicates'
  | 'slips'
  | 'carryforwards'
  | 'securities'
  | 'rates'
  | 'transactions'

export interface CompletenessItemDto {
  kind: string
  severity: CompletenessSeverity
  title: string
  detail: string
  /** Money missing or at risk, signed as the ledger holds it. `null` where no honest figure exists. */
  amount: string | null
  /**
   * Tax this would add if fixed. `null` where the money's character is unknown —
   * rendering an invented figure is worse than rendering none.
   */
  taxEstimate: string | null
  fix: { surface: CompletenessFixSurface; label: string }
  references: number[]
}

export interface CompletenessReportDto {
  status: CompletenessStatus
  checkedAt: string
  /**
   * Latest transaction date the report saw, or `null` for an empty period. Rendered
   * even when complete: absence of warning must be affirmative, or "no problems" and
   * "nobody checked" look identical.
   */
  coverageThrough: string | null
  blockers: CompletenessItemDto[]
  gaps: CompletenessItemDto[]
}

/** A balance at the end of `asOfYear`, which the next year's return opens on. */
export interface CarryforwardDto {
  id: number
  kind: string
  asOfYear: number
  amount: string
  /** Typed in from a tax document, or worked out by closing the year. */
  source: 'entered' | 'rolled'
}

/** The personal T1 / corp T2 return as the scenario and return routes serve it. */
export interface TaxReturnDto {
  cached: boolean
  computedAt: string
  lines: unknown[]
  totals: Record<string, unknown>
  warnings: string[]
  /**
   * Present on the personal T1 paths. Absent for corp returns — the same hole exists
   * on the T2 side and is deliberately out of scope for now.
   */
  completeness?: CompletenessReportDto
}

// ---------------------------------------------------------------------------
// Tax outlook — what is coming, rather than what happened
// ---------------------------------------------------------------------------

/** Which of CRA's three instalment calculations an option follows. */
export type InstalmentBasis = 'no_calculation' | 'prior_year' | 'current_year'

/** One dated payment. `amount` is a fixed-2 string like every money value here. */
export interface InstalmentDueDto {
  /** `YYYY-MM-DD`. */
  dueOn: string
  amount: string
}

export interface InstalmentOptionDto {
  basis: InstalmentBasis
  /** The sum of this option's own four instalments — always, so the two agree. */
  total: string
  /**
   * What is left to pay with the return if this option is followed: the year's
   * projected net owing less what these instalments cover, floored at zero.
   *
   * Server-computed, because finding it in the client would mean subtracting fixed-2
   * money strings — and it is the largest number in the picture.
   */
  balanceWithReturn: string
  /**
   * True only for the current-year estimate. It is the one option that can leave a
   * shortfall CRA charges interest on, and the backend surfaces the trade-off rather
   * than deciding it, so the UI must show it rather than silently ranking it last.
   */
  carriesInterestRisk: boolean
  instalments: InstalmentDueDto[]
}

export interface InstalmentObligationDto {
  year: number
  required: boolean
  /** Plain-language statement of which conjunct of CRA's test decided it. */
  reason: string
  /**
   * When the year's remaining balance is due — April 30 of the following year.
   *
   * Present even when no instalments are required, because it is then the whole
   * obligation. Nothing in the app named this date before.
   */
  balanceDueOn: string
  recommended: InstalmentBasis
  /** The recommended option's payments, or empty when none are required. */
  instalments: InstalmentDueDto[]
  options: InstalmentOptionDto[]
}

export interface ForwardDrawsDto {
  actualToDate: string
  monthlyRunRate: string
  projectedRemainder: string
  projectedTotal: string
  coveredMonths: number
  /** Elapsed months (1-12) with no transactions at all, i.e. probably unimported. */
  uncoveredMonths: number[]
  /** The assumption in words, including any uncovered months it names. */
  basis: string
}

export interface ForwardViewDto {
  year: number
  /** Always true. Stated so the figure can never be mistaken for a filed number. */
  isProjection: boolean
  /** Total payable on the return as it stands. */
  currentTotalPayable: string
  /** Total payable if the projected remainder is drawn as it has been so far. */
  projectedTotalPayable: string
  /** The difference — what the rest of the year is expected to add. */
  projectedAdditionalTax: string
  draws: ForwardDrawsDto
}

/** `GET /api/tax/personal/:year/outlook`. Every money value is a fixed-2 string. */
export interface TaxOutlookDto {
  year: number
  /**
   * Net tax owing for each year of CRA's three-year threshold window, keyed by year.
   * The current year's entry is year-to-date; `projectedCurrentYearNetOwing` is the
   * figure the threshold test actually used.
   */
  netOwingByYear: Record<string, string>
  projectedCurrentYearNetOwing: string
  /** Years in the window whose rate table is a projection rather than published. */
  provenanceWarnings: string[]
  obligation: InstalmentObligationDto
  forward: ForwardViewDto
}

/** #654 — the top active goal the surplus could be put toward, or null. */
export type SurplusTopGoal = {
  id: number
  name: string
  currency: string
}

/** #654 — recommendation from the payoff-vs-invest comparison. */
export type SurplusRecommendation = 'payoff' | 'invest' | 'tie'

/** #654 — static "pay off debt vs. invest the surplus" comparison. */
export type SurplusPayoffVsInvest = {
  /** The money both sides are about: the surplus, up to what is owed. */
  amount: number
  /** Interest avoided over the horizon by paying `amount` off the debts today. */
  interestSaved: number
  /** Growth from investing `amount` once over the same horizon. */
  investGain: number
  assumedAnnualReturnRate: number
  horizonYears: number
  recommendation: SurplusRecommendation
}

/**
 * #654 — the actionable surplus block. Safe-to-spend is already net of the
 * minimum buffer, so `amount` (max(0, value)) is genuinely spendable beyond it.
 */
export type Surplus = {
  amount: number
  buffer: number
  topGoal: SurplusTopGoal | null
  /** null without a surplus, or without a debt that has an interest rate, in this currency. */
  payoffVsInvest: SurplusPayoffVsInvest | null
}
