/**
 * tables — declarative table-set for the local-first backup bundle (#239).
 *
 * Each entry names a household-scoped table that participates in the
 * backup bundle. The bundle codec (bundleFormat.ts) is generic; this
 * file is where you add new tables when the schema grows.
 *
 * Design notes for the cloud-sync follow-up (documented in
 * docs/sync.md):
 *   - Tables must be safe to round-trip via JSON. We list explicit
 *     column names rather than `*` so that what enters a bundle is a
 *     decision. tables.test.ts fails when a model has a column that is
 *     neither in `columns` nor in `omitted`: a column nobody listed is
 *     how backups silently stopped being restorable.
 *   - Restore happens on a TARGET household — the bundle's
 *     household_id is rewritten on import. Rows whose foreign keys
 *     cross household boundaries (e.g. contact_id on transactions)
 *     are remapped through an id-translation table built during
 *     restore.
 *   - V1 deliberately excludes receipt blobs, AI suggestions,
 *     analytic snapshots, jobs, sessions, notifications, and audit
 *     history. The receipt METADATA is NOT in V1 (no transactions
 *     reference receipts yet that V1 promises to round-trip).
 *
 * Adding a table or a column: extend TABLES below and bump
 * BUNDLE_SCHEMA_VERSION in bundleFormat.ts so older code refuses to
 * read newer bundles. Bundles already saved do not have the new column.
 * Restore leaves it to the database default; if that default would be
 * wrong or violate a constraint, derive a value in legacyRows.ts.
 */

/** One table participates in the backup bundle. */
export interface BundleTableSpec {
  /** Physical table name (snake_case, matches the migrations). */
  table: string;
  /** Column names included in the dump. Use snake_case here — that's
   *  what the raw query returns and what we INSERT back on restore. */
  columns: string[];
  /** Columns the table has but the bundle deliberately leaves out, each
   *  with the reason. */
  omitted?: Record<string, string>;
  /** Id columns that point at a row of a bundled table (`column ->
   *  table`). Restore rewrites them to the restored row's new id; a
   *  target that is not in the bundle becomes NULL. The table must be
   *  restored earlier, or be this table itself. */
  references?: Record<string, string>;
  /** User-id columns whose bundle value is NEVER trusted (#837,
   *  security): a crafted bundle could set them to a user id from
   *  another household, which would mis-attribute ownership/authorship
   *  and corrupt owner-scoped `visibility` queries. Restore forces any
   *  non-null value to the restoring user's id (the only safe
   *  known-member value). */
  userIdColumns?: string[];
  /** When restoring, the bundle's `household_id` column gets rewritten
   *  to the target household id. Set false on tables whose `id` is
   *  THE household id (households table). */
  rewriteHouseholdId?: boolean;
}

/**
 * V1 table set. Order matters for restore: parents come before
 * children to keep the (manual, no-FK) restore stream consistent
 * with the schema's referential integrity. Tables not listed here
 * are explicitly out of scope for V1.
 */
export const TABLES: BundleTableSpec[] = [
  {
    table: 'contacts',
    columns: [
      'id',
      'household_id',
      'name',
      'normalized_name',
      'notes',
      'aliases',
      'is_partner',
      'is_self',
      'loan_default',
      'created_at',
      'updated_at',
    ],
    omitted: {
      user_id:
        'Links the contact to a member login. Users are not in the bundle, and the same id can be a different person on another install. Left NULL, a partner contact is linked again when the partner accepts an invite (household/linkPartnerContact.ts).',
    },
    rewriteHouseholdId: true,
  },
  {
    table: 'categories',
    columns: [
      'id',
      'household_id',
      'parent_id',
      'name',
      'name_key',
      'icon',
      'tax_treatment',
      'created_at',
      'updated_at',
    ],
    references: { parent_id: 'categories' },
    rewriteHouseholdId: true,
  },
  {
    table: 'accounts',
    columns: [
      'id',
      'name',
      'owner',
      'household_id',
      'owner_user_id',
      'visibility',
      'account_type',
      'short_code',
      'default_currency',
      'entity_id',
      'tax_status',
      'opening_balance',
      'opening_balance_date',
      'closed_at',
      'notes',
      'merged_into_id',
      'merged_at',
      'created_at',
      'updated_at',
    ],
    omitted: {
      bank_account_number_encrypted:
        "Encrypted with this server's key. On another install it cannot be decrypted, and reading it would fail every account list.",
      bank_account_number_hash:
        "Keyed with this server's key, so it only means something next to the encrypted number.",
    },
    references: { merged_into_id: 'accounts' },
    userIdColumns: ['owner_user_id'],
    rewriteHouseholdId: true,
  },
  {
    table: 'rules',
    columns: [
      'id',
      'merchant_pattern',
      'household_id',
      'created_by_user_id',
      'match_kind',
      'priority',
      'category',
      'category_id',
      'is_business',
      'split_type',
      'pct_me',
      'pct_partner',
      'effective_from',
      'effective_to',
      'actions',
      'created_at',
      'updated_at',
    ],
    references: { category_id: 'categories' },
    userIdColumns: ['created_by_user_id'],
    rewriteHouseholdId: true,
  },
  {
    table: 'transactions',
    columns: [
      'id',
      'account_id',
      'household_id',
      'created_by_user_id',
      'visibility',
      'ownership_type',
      'ownership_contact_id',
      'import_batch',
      'date',
      'merchant_raw',
      'merchant_clean',
      'amount',
      'currency',
      'notes',
      'source_reference',
      'source_row_fingerprint',
      'source_identity_fingerprint',
      'status',
      'applied_rule_id',
      'entity_id',
      'auto_category',
      'category_override',
      'final_category',
      'auto_category_id',
      'category_override_id',
      'final_category_id',
      'tax_treatment_override',
      'auto_business',
      'business_override',
      'final_business',
      'auto_split_type',
      'split_override',
      'final_split_type',
      'auto_pct_me',
      'pct_me_override',
      'final_pct_me',
      'auto_pct_partner',
      'pct_partner_override',
      'final_pct_partner',
      'my_share_amount',
      'partner_share_amount',
      'business_amount',
      'merchant_canonical',
      'txn_type',
      'auto_source',
      'auto_confidence',
      'linked_transaction_id',
      'transfer_purpose',
      'transfer_linked_at',
      'counterparty_raw',
      'counterparty_contact_id',
      'counterparty_role',
      'is_recurring',
      'review_flag',
      'reviewed_at',
      'import_confidence',
      'import_confidence_flags',
      'source_tier',
      'created_at',
      'updated_at',
    ],
    omitted: {
      import_history_id: 'names an import, and imports are not in the bundle',
      promoted_by_import_history_id: 'names an import, and imports are not in the bundle',
      provisional_snapshot:
        'lets a sync find a row its statement took over; without it the sync matches on amount and date',
    },
    references: {
      account_id: 'accounts',
      applied_rule_id: 'rules',
      ownership_contact_id: 'contacts',
      counterparty_contact_id: 'contacts',
      auto_category_id: 'categories',
      category_override_id: 'categories',
      final_category_id: 'categories',
      linked_transaction_id: 'transactions',
    },
    userIdColumns: ['created_by_user_id'],
    rewriteHouseholdId: true,
  },
];

/** Allow-list for restore — refuse any incoming table not in TABLES. */
export const TABLE_NAMES: ReadonlySet<string> = new Set(TABLES.map((t) => t.table));
