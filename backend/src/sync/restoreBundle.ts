/**
 * restoreBundle — apply a decrypted bundle payload to a target
 * household (Cashflow #239).
 *
 * Restore is merge-only: it refuses if any of the V1 tables in the
 * target household contain rows, so a bundle can only be restored into
 * an empty household (e.g. a fresh install).
 *
 * There is deliberately no "replace" (wipe-then-insert) mode. Deleting
 * the household's transactions/accounts/categories ON DELETE CASCADEs
 * into receipts, order links, labels, reimbursements, tax metadata,
 * investment activity and more — none of which the bundle carries (see
 * tables.ts) — so a replace would silently destroy data it can never
 * restore. The /api/sync/restore route rejects mode=replace with a 400.
 *
 * Primary-key collisions are handled by a per-table id-remap. The
 * incoming row's id is replaced by the autoincrement value picked by
 * the DB; references to that id from later tables get rewritten on
 * the fly. This is why TABLES is ordered parent-first. Which columns are
 * references is declared per table in tables.ts (`references`).
 *
 * Self-references (transactions.linked_transaction_id,
 * categories.parent_id, accounts.merged_into_id) are patched in a second
 * pass once the whole table is written: at INSERT time the target row may
 * not exist yet, and Postgres enforces the FK immediately. A reference
 * whose target was not in the bundle (e.g. it pointed at another
 * household's row) becomes NULL rather than dangling.
 *
 * Older bundles carry fewer columns. A column a row does not have is left
 * to the database default, or derived in legacyRows.ts where that default
 * would be wrong.
 *
 * `household_id` is rewritten everywhere to the target household.
 */
import { QueryTypes, type Sequelize, type Transaction } from 'sequelize';
import type { BundlePayload } from './bundleFormat';
import { TABLES, TABLE_NAMES, type BundleTableSpec } from './tables';
import { fillMissingColumns, type RestoredKeys } from './legacyRows';
import { getOrCreatePersonalEntity } from '../tax/services/getOrCreatePersonalEntity';

export interface RestoreOptions {
  /** Target household id rows should land in. */
  householdId: number;
  /** Restoring user's id — the only known-member value. Used to normalize
   *  bundle-supplied user-id columns (owner_user_id / created_by_user_id) so a
   *  crafted bundle can't plant a foreign user id (#837). When omitted, those
   *  columns are nulled rather than trusted. */
  userId?: number;
  /** Dry-run: validate + count, do not write. */
  dryRun?: boolean;
}

export interface RestoreResult {
  /** Per-table row counts that were (or would be) restored. */
  inserted: Record<string, number>;
  /** Per-table row counts that were skipped (e.g. unknown table). */
  skipped: Record<string, number>;
  /** Whether this was a dry run. */
  dryRun: boolean;
}

function targetIsEmpty(
  sequelize: Sequelize,
  table: string,
  householdId: number,
  transaction: Transaction,
): Promise<boolean> {
  return sequelize
    .query<{ n: number }>(
      `SELECT COUNT(*) as n FROM "${table}" WHERE "household_id" = :hid`,
      {
        replacements: { hid: householdId },
        type: QueryTypes.SELECT,
        transaction,
      },
    )
    .then((rows) => Number(rows[0]?.n ?? 0) === 0);
}

/** JSON columns (rules.actions) read back from Postgres as parsed values, and
 *  its driver would bind a JS array as a Postgres array. Send JSON text. */
function bindValue(value: unknown): unknown {
  const isJson = value !== null && typeof value === 'object' && !(value instanceof Date);
  return isJson ? JSON.stringify(value) : value;
}

/** Labels are not in the bundle, so a `set_label` action's id would name an
 *  unrelated label of the target database, or none. */
function withoutLabelActions(actions: unknown): unknown {
  const list: unknown = typeof actions === 'string' ? JSON.parse(actions) : actions;
  if (!Array.isArray(list)) return actions;
  return list.filter((a: { type?: unknown } | null) => a?.type !== 'set_label');
}

async function insertRow(
  sequelize: Sequelize,
  spec: BundleTableSpec,
  row: Record<string, unknown>,
  transaction: Transaction,
): Promise<number | null> {
  // Drop the source id so the DB autoincrements; capture the new id. A column
  // the row does not have is left out, not sent as NULL, so that the database
  // default applies (several of the columns old bundles lack are NOT NULL).
  const insertCols = spec.columns.filter((c) => c !== 'id' && c in row);
  const placeholders = insertCols.map((_, i) => `$${i + 1}`).join(', ');
  const colList = insertCols.map((c) => `"${c}"`).join(', ');

  const values = insertCols.map((c) => bindValue(row[c]));
  const insertSql = `INSERT INTO "${spec.table}" (${colList}) VALUES (${placeholders})`;

  // One statement per row on both dialects, and no catch-and-retry: a retry
  // after a half-failed insert is exactly how rows used to land twice.
  if (sequelize.getDialect() === 'sqlite') {
    // Sequelize's SQLite dialect runs every INSERT through sqlite3's `run()`
    // regardless of `type`, so `RETURNING id` rows are discarded (and with
    // `type: SELECT` it throws *after* the row is written). With
    // `type: INSERT` it hands back `[lastID, changes]`.
    const [lastId] = (await sequelize.query(insertSql, {
      bind: values,
      type: QueryTypes.INSERT,
      transaction,
    })) as unknown as [number, number];
    return lastId == null ? null : Number(lastId);
  }

  const out = (await sequelize.query<{ id: number }>(`${insertSql} RETURNING id`, {
    bind: values,
    type: QueryTypes.SELECT,
    transaction,
  })) as unknown as Array<{ id: number }>;
  const id = out[0]?.id;
  return id == null ? null : Number(id);
}

export async function restoreBundle(
  sequelize: Sequelize,
  payload: BundlePayload,
  options: RestoreOptions,
): Promise<RestoreResult> {
  const { householdId, userId, dryRun = false } = options;
  if (!Number.isInteger(householdId) || householdId < 1) {
    throw new Error('restoreBundle requires a positive integer householdId');
  }

  const inserted: Record<string, number> = {};
  const skipped: Record<string, number> = {};

  // Detect rows that arrived in unknown tables — these get reported
  // as skipped, not silently dropped, so the user sees they exist.
  for (const tname of Object.keys(payload.tables)) {
    if (!TABLE_NAMES.has(tname)) {
      const rows = payload.tables[tname];
      skipped[tname] = Array.isArray(rows) ? rows.length : 0;
    }
  }

  if (dryRun) {
    // Compute counts but don't open a transaction.
    for (const spec of TABLES) {
      const rows = payload.tables[spec.table];
      inserted[spec.table] = Array.isArray(rows) ? rows.length : 0;
    }
    return { inserted, skipped, dryRun: true };
  }

  // One transaction across all tables — restore is all-or-nothing.
  const t = await sequelize.transaction();
  try {
    // Step 1: merge-only — the target household must be empty.
    for (const spec of TABLES) {
      if (!(await targetIsEmpty(sequelize, spec.table, householdId, t))) {
        throw new Error(
          `Refusing to restore: target household has existing rows in "${spec.table}". A backup can only be restored into an empty household.`,
        );
      }
    }

    // Re-derive entity_id to the TARGET household's personal entity, computed
    // once and applied at INSERT time below (see the per-row note). The bundle
    // carries no tax_entities, so the source entity id is meaningless here.
    const personal = await getOrCreatePersonalEntity(householdId, { transaction: t });

    // Step 2: insert in forward order, building the id-remap as we go.
    const idRemap: Record<string, Map<number, number>> = {};
    const restored: RestoredKeys = { categoryIds: new Map(), contactKeys: new Set() };
    for (const spec of TABLES) {
      idRemap[spec.table] = new Map();
      const rows = payload.tables[spec.table];
      if (!Array.isArray(rows) || rows.length === 0) {
        inserted[spec.table] = 0;
        continue;
      }
      let count = 0;
      const pendingSelfRefs: Array<{ newId: number; column: string; sourceTarget: number }> = [];
      for (const raw of rows) {
        if (!raw || typeof raw !== 'object') continue;
        const row = { ...(raw as Record<string, unknown>) };
        // Rewrite household_id on tables that own a household_id col.
        if (spec.rewriteHouseholdId) row.household_id = householdId;
        // Remap references to earlier tables, and defer self-references to the
        // second pass below: insert NULL now, remember the source target id.
        const selfRefs: Array<{ column: string; sourceTarget: number }> = [];
        for (const [column, refTable] of Object.entries(spec.references ?? {})) {
          const oldVal = row[column];
          if (oldVal == null) continue;
          if (refTable === spec.table) {
            selfRefs.push({ column, sourceTarget: Number(oldVal) });
            row[column] = null;
          } else {
            row[column] = idRemap[refTable].get(Number(oldVal)) ?? null;
          }
        }
        // Never trust bundle-supplied user ids (#837): normalize any non-null
        // value to the restoring user (a known member), or null it when no
        // restoring user is known. A null source value stays null.
        for (const col of spec.userIdColumns ?? []) {
          if (row[col] != null) row[col] = userId ?? null;
        }
        // entity_id is mandatory (NOT NULL, migration 20260619000001) and the
        // bundle's source entity id is meaningless in the target DB — set the
        // target household's personal entity at INSERT time. A NULL here would
        // be rejected before any post-insert fix could run. Corp accounts
        // collapse to personal in V1 (the bundle carries no tax_entities); the
        // next import re-links them.
        if (spec.columns.includes('entity_id')) row.entity_id = personal.id;
        if (row.actions != null) row.actions = withoutLabelActions(row.actions);
        fillMissingColumns(spec.table, row, restored);

        const sourceId = Number(row.id ?? 0);
        if (spec.table === 'categories') {
          // Bundles from before 2026-09-30 can hold a root and a nested category
          // with one name, which is now unique per household, and do not say
          // which was the parent. Fold them into the first one.
          const sameName = restored.categoryIds.get(String(row.name_key));
          if (sameName != null) {
            idRemap.categories.set(sourceId, sameName);
            continue;
          }
        }
        const newId = await insertRow(sequelize, spec, row, t);
        if (spec.table === 'categories' && newId) {
          restored.categoryIds.set(String(row.name_key), newId);
        }
        if (spec.table === 'contacts') restored.contactKeys.add(String(row.normalized_name));
        if (sourceId && newId) {
          idRemap[spec.table].set(sourceId, newId);
        }
        if (newId) {
          for (const ref of selfRefs) pendingSelfRefs.push({ newId, ...ref });
        }
        count += 1;
      }
      inserted[spec.table] = count;

      // Second pass: every row of this table is written, so its id-remap is
      // complete — point each deferred self-reference at its target's NEW id.
      // Targets absent from the bundle stay NULL (already inserted as NULL).
      for (const ref of pendingSelfRefs) {
        const newTarget = idRemap[spec.table].get(ref.sourceTarget);
        if (newTarget == null) continue;
        await sequelize.query(
          `UPDATE "${spec.table}" SET "${ref.column}" = :target WHERE "id" = :id AND "household_id" = :hid`,
          {
            replacements: { target: newTarget, id: ref.newId, hid: householdId },
            type: QueryTypes.UPDATE,
            transaction: t,
          },
        );
      }
    }

    await t.commit();
  } catch (e) {
    await t.rollback();
    throw e;
  }

  return { inserted, skipped, dryRun: false };
}
