/**
 * What the full data export contains, and what it leaves out.
 *
 * This is the single list behind the archive's files, the counts in
 * `meta.json` and both halves of its README, so the README cannot claim more
 * than the archive holds. `dataExportArchive.test.ts` fails when a table is in
 * neither `EXPORT_SECTIONS` nor `LEFT_OUT`: adding a model means deciding which.
 *
 * ## Who sees what
 *
 * The archive goes to ONE member of the household, so every section follows the
 * rule the app applies to that member (`auth/scope.ts`): shared accounts and
 * transactions plus their own. A row that hangs off an account or transaction
 * the member cannot see is left out with it. The SQL below binds `:householdId`
 * and `:userId`; there is no request here to take a scope from.
 */
import { DataTypes } from 'sequelize';
import { sequelize } from '../models';

export type ExportSection = {
  /** File name inside the ZIP. */
  file: string;
  /** Key in `meta.json` → `modelCounts`. */
  countKey: string;
  /** README line. */
  description: string;
  /** Physical table; its columns come from the model. */
  table: string;
  /** SQL predicate over the table, aliased `t`. */
  where: string;
  /** SQL ordering. Defaults to the primary key. */
  orderBy?: string;
};

// ---- Visibility --------------------------------------------------------------

const ACCOUNTS = `SELECT id FROM accounts
  WHERE household_id = :householdId AND (visibility = 'shared' OR owner_user_id = :userId)`;
const TRANSACTIONS = `SELECT id FROM transactions
  WHERE household_id = :householdId AND (visibility = 'shared' OR created_by_user_id = :userId)`;

const IN_HOUSEHOLD = 't.household_id = :householdId';
const OWN = 't.user_id = :userId';
const OF_ACCOUNT = `t.account_id IN (${ACCOUNTS})`;
const OF_TRANSACTION = `t.transaction_id IN (${TRANSACTIONS})`;

/**
 * Household rows that may point at an account or transaction: the member's own
 * (`ownerColumn`), and everyone else's that point at nothing hidden.
 */
function unlessHidden(
  ownerColumn: string,
  refs: { accounts?: string[]; transactions?: string[] },
): string {
  const visible = [
    ...(refs.accounts ?? []).map((c) => `(t.${c} IS NULL OR t.${c} IN (${ACCOUNTS}))`),
    ...(refs.transactions ?? []).map((c) => `(t.${c} IS NULL OR t.${c} IN (${TRANSACTIONS}))`),
  ].join(' AND ');
  return `${IN_HOUSEHOLD} AND (t.${ownerColumn} = :userId OR (${visible}))`;
}

const PLANNED_EVENT = unlessHidden('user_id', {
  accounts: ['account_id'],
  transactions: ['linked_transaction_id'],
});

/** An order bought on a hidden transaction describes that transaction. */
const visibleOrder = (alias: string) => `${alias}.household_id = :householdId AND (
  ${alias}.created_by_user_id = :userId
  OR (
    NOT EXISTS (SELECT 1 FROM transaction_order_links l
      WHERE l.external_order_id = ${alias}.id AND l.transaction_id NOT IN (${TRANSACTIONS}))
    AND NOT EXISTS (SELECT 1 FROM receipts r
      WHERE r.external_order_id = ${alias}.id AND r.transaction_id NOT IN (${TRANSACTIONS}))
  ))`;
const OF_ORDER = `t.external_order_id IN (SELECT o.id FROM external_orders o WHERE ${visibleOrder('o')})`;

/** Securities the member holds or has traded, in accounts they can see. */
const SECURITIES = `SELECT security_id FROM holdings_snapshots WHERE account_id IN (${ACCOUNTS})
  UNION SELECT security_id FROM investment_activities WHERE account_id IN (${ACCOUNTS})
  UNION SELECT recipient_security_id FROM investment_activities WHERE account_id IN (${ACCOUNTS})`;

const OF_THREAD = 't.thread_id IN (SELECT id FROM chat_threads WHERE user_id = :userId)';
const ENTITIES = 'SELECT id FROM tax_entities WHERE household_id = :householdId';
const OF_ENTITY = `t.entity_id IN (${ENTITIES})`;
const scenarioInHousehold = (alias: string) => `(${alias}.entity_id IN (${ENTITIES})
  OR ${alias}.household_plan_id IN (SELECT id FROM household_plans WHERE household_id = :householdId))`;

// ---- Sections ----------------------------------------------------------------

/** `[file, countKey, table, where, description, orderBy?]`, grouped for reading. */
const SECTION_ROWS: Array<[string, string, string, string, string, string?]> = [
  // You and your household
  ['profile.json', 'profile', 'users', 't.id = :userId', 'Your user profile.'],
  ['household.json', 'household', 'households', 't.id = :householdId', 'Your household.'],
  ['household_members.json', 'householdMembers', 'household_members', IN_HOUSEHOLD, 'Who belongs to the household, and their role.'],
  ['preferences.json', 'preferences', 'cashflow_settings', OWN, 'Your app preferences.'],
  ['notification_preferences.json', 'notificationPreferences', 'notification_preferences', OWN, 'Your notification settings.'],
  ['saved_searches.json', 'savedSearches', 'saved_searches', OWN, 'Your saved searches.'],
  ['saved_filters.json', 'savedFilters', 'saved_filters', OWN, 'Your saved filters.'],
  ['feedback.json', 'feedback', 'feedback', OWN, 'Feedback you sent.'],

  // Accounts
  ['accounts.json', 'accounts', 'accounts', `t.id IN (${ACCOUNTS})`, 'Bank, credit, loan and investment accounts.'],
  ['account_cards.json', 'accountCards', 'account_card_identifiers', OF_ACCOUNT, 'Last four digits of the cards on each account.'],
  ['account_statements.json', 'accountStatements', 'account_statements', `${OF_ACCOUNT} AND (t.visibility = 'shared' OR t.created_by_user_id = :userId)`, 'Statement periods and balances.'],
  ['account_rate_periods.json', 'accountRatePeriods', 'account_rate_periods', OF_ACCOUNT, 'Interest rate history of credit lines and loans.'],
  ['liabilities.json', 'liabilities', 'liability_accounts', OF_ACCOUNT, 'Payment terms of cards and loans.'],

  // Transactions
  ['transactions.json', 'transactions', 'transactions', `t.id IN (${TRANSACTIONS})`, 'Transactions, with every field.', 't.date DESC, t.id DESC'],
  ['recurring.json', 'recurring', 'transactions', `t.id IN (${TRANSACTIONS}) AND t.is_recurring = TRUE`, 'The transactions marked as recurring.', 't.date DESC, t.id DESC'],
  ['transaction_revisions.json', 'transactionRevisions', 'transaction_revisions', OF_TRANSACTION, 'Edit history of transactions.'],
  ['transaction_tax.json', 'transactionTax', 'transaction_tax_metadata', OF_TRANSACTION, 'Tax details of transactions.'],
  ['transaction_returns.json', 'transactionReturns', 'transaction_return_metadata', OF_TRANSACTION, 'Return and warranty dates of transactions.'],
  ['purchases.json', 'purchases', 'purchases', OF_TRANSACTION, 'Transactions tracked as purchases, with warranty details.'],
  ['large_purchase_reviews.json', 'largePurchaseReviews', 'transaction_large_purchase_reviews', OF_TRANSACTION, 'Large-purchase reviews.'],
  ['receipts.json', 'receipts', 'receipts', OF_TRANSACTION, 'Receipt details, without the files themselves.'],
  ['external_orders.json', 'externalOrders', 'external_orders', visibleOrder('t'), 'Orders from Amazon, receipts and email.'],
  ['external_order_items.json', 'externalOrderItems', 'external_order_items', OF_ORDER, 'Items within those orders.'],
  ['external_order_tenders.json', 'externalOrderTenders', 'external_order_tenders', OF_ORDER, 'How those orders were paid.'],
  ['transaction_order_links.json', 'transactionOrderLinks', 'transaction_order_links', `${OF_TRANSACTION} AND ${OF_ORDER}`, 'Which order belongs to which transaction.'],
  ['imports.json', 'imports', 'import_histories', `${IN_HOUSEHOLD} AND (t.created_by_user_id = :userId OR ${OF_ACCOUNT})`, 'History of imported files.'],

  // Organising
  ['categories.json', 'categories', 'categories', IN_HOUSEHOLD, 'Spending categories.'],
  ['labels.json', 'labels', 'labels', IN_HOUSEHOLD, 'Labels.'],
  ['transaction_labels.json', 'transactionLabels', 'transaction_labels', OF_TRANSACTION, 'Which labels are on which transaction.'],
  ['rules.json', 'rules', 'rules', IN_HOUSEHOLD, 'Auto-categorisation rules.'],
  ['budgets.json', 'budgets', 'budget_targets', IN_HOUSEHOLD, 'Budget targets.'],
  ['budget_exclusions.json', 'budgetExclusions', 'budget_exclusions', `${OF_TRANSACTION} AND t.budget_id IN (SELECT id FROM budget_targets WHERE household_id = :householdId)`, 'Transactions excluded from a budget.'],

  // Planning
  ['planned_events.json', 'plannedEvents', 'planned_events', `${PLANNED_EVENT} AND t.kind <> 'subscription'`, 'Planned income and expenses.'],
  ['subscriptions.json', 'subscriptions', 'planned_events', `${PLANNED_EVENT} AND t.kind = 'subscription'`, 'Subscriptions.'],
  ['goals.json', 'goals', 'financial_goals', unlessHidden('user_id', { accounts: ['linked_account_id'] }), 'Savings goals.'],
  ['income.json', 'income', 'income_entries', unlessHidden('user_id', { accounts: ['account_id'], transactions: ['linked_transaction_id'] }), 'Income entries.'],
  ['debt_payoff_scenarios.json', 'debtPayoffScenarios', 'debt_payoff_scenarios', IN_HOUSEHOLD, 'Debt payoff plans.'],
  ['financial_scenarios.json', 'financialScenarios', 'financial_scenarios', IN_HOUSEHOLD, 'What-if scenarios.'],
  ['monthly_closes.json', 'monthlyCloses', 'monthly_close_periods', IN_HOUSEHOLD, 'Monthly close periods.'],
  ['monthly_close_tasks.json', 'monthlyCloseTasks', 'monthly_close_tasks', 't.period_id IN (SELECT id FROM monthly_close_periods WHERE household_id = :householdId)', 'Checklist of each monthly close.'],

  // People
  ['contacts.json', 'contacts', 'contacts', IN_HOUSEHOLD, 'People you share costs with.'],
  ['settlements.json', 'settlements', 'partner_settlements', IN_HOUSEHOLD, 'Settlement payments.'],
  ['reimbursements.json', 'reimbursements', 'reimbursements', unlessHidden('created_by_user_id', { transactions: ['transaction_id', 'repayment_transaction_id', 'source_transaction_id'] }), 'Reimbursements and money lent.'],

  // Investments
  ['trades.json', 'trades', 'investment_activities', OF_ACCOUNT, 'Trades and other investment activity.'],
  ['holdings.json', 'holdings', 'holdings_snapshots', OF_ACCOUNT, 'Investment holdings, by statement date.'],
  ['securities.json', 'securities', 'securities', `t.id IN (${SECURITIES})`, 'The securities you hold or have traded.'],
  ['dividends.json', 'dividends', 'security_dividends', `t.security_id IN (${SECURITIES})`, 'Dividends declared by those securities.'],
  ['dividend_reconciliations.json', 'dividendReconciliations', 'dividend_reconciliations', OF_ACCOUNT, 'Expected dividends matched to transactions.'],

  // Tax
  ['tax_entities.json', 'taxEntities', 'tax_entities', IN_HOUSEHOLD, 'People and companies you file for.'],
  ['tax_slips.json', 'taxSlips', 'tax_slips', OF_ENTITY, 'Tax slips.'],
  ['tax_carryforwards.json', 'taxCarryforwards', 'carryforwards', OF_ENTITY, 'Amounts carried forward between tax years.'],
  ['tax_returns.json', 'taxReturns', 'tax_return_snapshots', OF_ENTITY, 'Computed tax returns.'],
  ['tax_tags.json', 'taxTags', 'tax_tags', IN_HOUSEHOLD, 'Tax tags.'],
  ['tax_plans.json', 'taxPlans', 'household_plans', IN_HOUSEHOLD, 'Household tax plans.'],
  ['tax_scenarios.json', 'taxScenarios', 'scenarios', scenarioInHousehold('t'), 'Tax scenarios.'],
  ['tax_scenario_returns.json', 'taxScenarioReturns', 'scenario_returns', `t.scenario_id IN (SELECT s.id FROM scenarios s WHERE ${scenarioInHousehold('s')})`, 'Computed returns of those scenarios.'],
  ['tax_reserve_settings.json', 'taxReserveSettings', 'tax_reserve_settings', IN_HOUSEHOLD, 'How much to set aside for tax.'],
  ['shareholder_loans.json', 'shareholderLoans', 'shareholder_loans', OF_ENTITY, 'Shareholder loan entries.'],
  ['instalment_payments.json', 'instalmentPayments', 'instalment_payments', OF_ENTITY, 'Tax instalments paid.'],

  // Documents and assistant
  ['vault_documents.json', 'vaultDocuments', 'vault_documents', `${IN_HOUSEHOLD} AND (t.visibility = 'shared' OR t.uploaded_by_user_id = :userId)`, 'Vault document details, without the files themselves.'],
  ['chat_threads.json', 'chatThreads', 'chat_threads', OWN, 'Your AI assistant conversations.'],
  ['chat_messages.json', 'chatMessages', 'chat_messages', OF_THREAD, 'Messages within those conversations.'],
  ['chat_proposals.json', 'chatProposals', 'chat_proposals', OF_THREAD, 'Changes the assistant proposed.'],
];

export const EXPORT_SECTIONS: readonly ExportSection[] = SECTION_ROWS.map(
  ([file, countKey, table, where, description, orderBy]) => ({
    file,
    countKey,
    table,
    where,
    description,
    orderBy,
  }),
);

// ---- Left out ----------------------------------------------------------------

/**
 * Everything the archive does not hold, as the README words it. `columns` are
 * `table.column` within an exported table.
 */
export const LEFT_OUT: ReadonlyArray<{ what: string; tables?: string[]; columns?: string[] }> = [
  {
    what: "Accounts, transactions and documents that another household member keeps private, and anything attached to them.",
  },
  {
    what: 'Passwords, sign-in sessions, invitations, API tokens and push notification keys.',
    tables: ['sessions', 'household_invites', 'user_tokens', 'push_subscriptions'],
    columns: ['users.password_hash', 'users.password_salt', 'users.password_params'],
  },
  {
    what: 'Connections to your bank feed and mailbox, and the log of scanned email.',
    tables: [
      'user_simplefin_integrations',
      'simplefin_account_links',
      'user_email_integrations',
      'processed_email_messages',
      'receipt_sender_allowlist',
    ],
  },
  {
    what: 'Full bank account numbers.',
    columns: ['accounts.bank_account_number_encrypted', 'accounts.bank_account_number_hash'],
  },
  {
    what: 'Receipt images and vault files (download those in the app), and the files you imported.',
    columns: [
      'receipts.stored_filename',
      'vault_documents.stored_filename',
      'vault_documents.storage_kind',
      'vault_documents.encryption_algorithm',
      'vault_documents.encryption_key_version',
      'import_histories.file_path_safe',
    ],
  },
  {
    what: 'The raw web page or email an order was read from.',
    columns: ['external_orders.raw_payload', 'external_order_items.raw_payload'],
  },
  {
    what: 'Suggestions, insights, alerts, notifications and projections that Cashflow computes from the data above.',
    tables: [
      'ai_suggestions',
      'insights',
      'transaction_signals',
      'merchant_embeddings',
      'budget_alert_states',
      'notifications',
      'portfolio_daily_snapshots',
      'portfolio_forward_projections',
    ],
  },
  {
    what: 'Activity logs, error reports, import queues and the records of earlier backups and exports.',
    tables: [
      'audit_log',
      'finance_events',
      'client_error_events',
      'server_error_events',
      'pdf_import_batches',
      'pdf_import_items',
      'sync_backups',
      'data_exports',
      'jobs',
      'job_runs',
      'provider_job_log',
    ],
  },
  {
    what: 'Public reference data: exchange rates, security prices, tax categories and store products.',
    tables: ['fx_rates', 'security_prices', 'security_daily_prices', 'tax_categories', 'costco_products'],
  },
];

const OMITTED_COLUMNS: ReadonlySet<string> = new Set(LEFT_OUT.flatMap((l) => l.columns ?? []));

/** Names kept from earlier exports, where the file used other names than the table. */
const RENAMED_COLUMNS: Readonly<Record<string, string>> = {
  'receipts.mime_type': 'content_type',
  'receipts.size_bytes': 'byte_size',
};

// ---- SQL ---------------------------------------------------------------------

function modelOf(table: string) {
  const model = Object.values(sequelize.models).find((m) => m.getTableName() === table);
  if (!model) throw new Error(`data export: no model for table ${table}`);
  return model;
}

/**
 * The columns a section exports: every stored column of the model except the
 * ones in `LEFT_OUT`. Listed by name rather than `SELECT *`, so a column that
 * exists only in the database can never be exported unnoticed.
 */
export function exportedColumns(table: string): string[] {
  return Object.values(modelOf(table).getAttributes())
    .filter((attribute) => !(attribute.type instanceof DataTypes.VIRTUAL))
    .map((attribute) => String(attribute.field))
    .filter((column) => !OMITTED_COLUMNS.has(`${table}.${column}`));
}

/** SELECT for one section. Binds `:householdId` and `:userId`. */
export function sectionSql(section: ExportSection): string {
  const { table, where } = section;
  const columns = exportedColumns(table)
    .map((column) => `t."${column}" AS "${RENAMED_COLUMNS[`${table}.${column}`] ?? column}"`)
    .join(', ');
  const model = modelOf(table);
  const primaryKey = model.primaryKeyAttributes
    .map((name) => `t."${model.getAttributes()[name].field}"`)
    .join(', ');
  return `SELECT ${columns} FROM ${table} t WHERE ${where} ORDER BY ${section.orderBy ?? primaryKey}`;
}

// ---- README ------------------------------------------------------------------

/** Files the archive derives from the sections above. */
const DERIVED_FILES: Array<[file: string, description: string]> = [
  ['meta.json', 'When and for whom this was exported, with record counts.'],
  ['transactions.csv', 'Transactions in a form spreadsheets can open.'],
  ['notes.json', 'The transactions that carry a note.'],
];

export function renderReadme(): string {
  const files = [
    ...DERIVED_FILES,
    ...EXPORT_SECTIONS.map((s): [string, string] => [s.file, s.description]),
  ];
  const width = Math.max(...files.map(([file]) => file.length));
  return `Cashflow data export
====================

A copy of the records you can see in Cashflow: your own, and those shared with
your household. What is not in here is listed under "Left out".

This file is README.txt. The others:

${files.map(([file, description]) => `  ${file.padEnd(width)}  ${description}`).join('\n')}

Left out
--------
${LEFT_OUT.map(({ what }) => `- ${what}`).join('\n')}

Good to know
------------
- Records refer to each other by id. For example, account_id in
  transactions.json is the id of a row in accounts.json. An id with no matching
  row belongs to something that was left out.
- Money that left an account is negative.
- An export cannot be imported back into Cashflow.
- The download expires 7 days after it was made.
`;
}
