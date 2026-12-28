/**
 * legacyRows — fill in what an older bundle did not carry.
 *
 * A schemaVersion 1 bundle has no `categories.name_key`, no category ids, no
 * `rules.actions`, and so on (tables.ts lists what is carried now). A column a
 * row does not have is normally left to the database default. The columns here
 * are the ones whose default would be wrong or would violate a constraint, and
 * whose value follows from columns the bundle does have. Each derivation
 * repeats what the migration that introduced the column did for existing rows.
 *
 * Everything keys on the column being ABSENT, so rows from a current bundle
 * pass through untouched.
 */
import { normalizeCategoryName } from '../categories/normalizeName';
import { categoryLeafSegment } from '../categories/path';
import { normalizeContactName } from '../contacts/normalizeContactName';
import { deriveActionsFromScalars } from '../rules/actions';

type Row = Record<string, unknown>;

/** Lookups over the rows already written by the running restore. */
export interface RestoredKeys {
  /** `categories.name_key` -> id of the restored category. */
  categoryIds: Map<string, number>;
  /** `contacts.normalized_name` values already taken. */
  contactKeys: Set<string>;
}

/** Width of `contacts.normalized_name`. */
const CONTACT_KEY_LENGTH = 160;

const text = (value: unknown): string | null => (value == null ? null : String(value));

/** The contact's dedup key. A second contact with the same key gets a `#<id>`
 *  suffix instead of failing the unique index, as in migration
 *  20260531120000-contacts-normalized-name. */
function contactKey(row: Row, taken: Set<string>): string {
  const base = normalizeContactName(text(row.name)) ?? `contact-${String(row.id)}`;
  if (!taken.has(base)) return base;
  const suffix = `#${String(row.id)}`;
  return `${base.slice(0, CONTACT_KEY_LENGTH - suffix.length)}${suffix}`;
}

/** The restored category that `name` refers to. A display path is looked up by
 *  its leaf, like everywhere else a category name is resolved. */
function categoryIdFor(name: unknown, categoryIds: Map<string, number>): number | null {
  const leaf = categoryLeafSegment(text(name));
  return leaf == null ? null : (categoryIds.get(normalizeCategoryName(leaf)) ?? null);
}

const DERIVED: Record<string, Record<string, (row: Row, restored: RestoredKeys) => unknown>> = {
  contacts: {
    normalized_name: (row, { contactKeys }) => contactKey(row, contactKeys),
  },
  categories: {
    name_key: (row) => normalizeCategoryName(String(row.name)),
  },
  rules: {
    category_id: (row, { categoryIds }) => categoryIdFor(row.category, categoryIds),
    actions: (row) =>
      deriveActionsFromScalars({
        category: text(row.category),
        isBusiness: Boolean(row.is_business),
        splitType: text(row.split_type) ?? 'me',
        pctMe: text(row.pct_me),
        pctPartner: text(row.pct_partner),
      }),
  },
  transactions: {
    auto_category_id: (row, { categoryIds }) => categoryIdFor(row.auto_category, categoryIds),
    category_override_id: (row, { categoryIds }) =>
      categoryIdFor(row.category_override, categoryIds),
    final_category_id: (row, { categoryIds }) => categoryIdFor(row.final_category, categoryIds),
    source_tier: (row) =>
      String(row.import_batch).startsWith('simplefin-') ? 'provisional' : 'authoritative',
  },
};

/** Set every derivable column that `row` does not have. Ids come out as ids of
 *  restored rows, so call this after the row's own references are remapped. */
export function fillMissingColumns(table: string, row: Row, restored: RestoredKeys): void {
  for (const [column, derive] of Object.entries(DERIVED[table] ?? {})) {
    if (!(column in row)) row[column] = derive(row, restored);
  }
}
