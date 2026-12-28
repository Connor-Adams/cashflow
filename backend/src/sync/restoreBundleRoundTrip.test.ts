/**
 * A backup must come back whole (defect sweep 2026-12-28, finding 39).
 *
 * The bundle used to leave out 24 columns, among them the NOT NULL
 * `categories.name_key`. Every restored category landed with an empty key, so
 * the second one violated UNIQUE (household_id, name_key) and the restore rolled
 * back: any household with two or more categories had a backup it could not use.
 *
 * Two properties are pinned here:
 *   - backup -> restore reproduces every carried column, with ids pointing at
 *     the restored rows;
 *   - a bundle written before the fix (schemaVersion 1) still restores.
 */
import { before, beforeEach, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { QueryTypes } from 'sequelize';
import type { BundlePayload } from './bundleFormat';

process.env.DATABASE_PATH = ':memory:';

const RESTORING_USER_ID = 42;

let models: typeof import('../models');
let buildBundle: typeof import('./buildBundle').buildBundle;
let restoreBundle: typeof import('./restoreBundle').restoreBundle;
let TABLES: typeof import('./tables').TABLES;

before(async () => {
  models = await import('../models');
  ({ buildBundle } = await import('./buildBundle'));
  ({ restoreBundle } = await import('./restoreBundle'));
  ({ TABLES } = await import('./tables'));
});
beforeEach(async () => {
  await models.sequelize.sync({ force: true });
});
after(async () => {
  await models.sequelize.close();
});

type Row = Record<string, unknown>;

async function rows(table: string, householdId: number): Promise<Row[]> {
  return models.sequelize.query<Row>(
    `SELECT * FROM "${table}" WHERE "household_id" = :householdId ORDER BY "id"`,
    { replacements: { householdId }, type: QueryTypes.SELECT },
  );
}

/** A household that uses every reference and every previously dropped column. */
async function seedSource(): Promise<number> {
  const { Account, Category, Contact, Household, Label, Rule, Transaction, User } = models;
  // Offset the source ids from the ids the restore will hand out.
  const filler = await Household.create({ name: 'Filler' });
  await Category.create({ householdId: filler.id, parentId: null, name: 'Filler', icon: null });
  await Contact.create({ householdId: filler.id, name: 'Filler', notes: null });

  const { id: householdId } = await Household.create({ name: 'Source' });
  const user = await User.create({
    email: 'partner@example.com',
    displayName: 'Partner',
    passwordHash: 'x',
    passwordSalt: 'x',
    passwordParams: 'x',
  } as never);

  const partner = await Contact.create({
    householdId,
    userId: user.id,
    name: 'Sam Partner',
    notes: 'n',
    aliases: 'sammy,s partner',
    isPartner: true,
  });
  const borrower = await Contact.create({
    householdId,
    name: 'Alex Borrower',
    notes: null,
    loanDefault: true,
  });
  await Contact.create({ householdId, name: 'Me Myself', notes: null, isSelf: true });

  // The child is created before its parent, so it also has the lower id: the
  // parent link cannot be resolved in a single pass.
  const child = await Category.create({ householdId, parentId: null, name: 'Meals', icon: 'x' });
  const parent = await Category.create({
    householdId,
    parentId: null,
    name: 'Work',
    icon: null,
    taxTreatment: 'deductible',
  });
  const grandchild = await Category.create({
    householdId,
    parentId: child.id,
    name: 'Client Dinners',
    icon: null,
  });
  await child.update({ parentId: parent.id });

  const target = await Account.create({
    householdId,
    ownerUserId: user.id,
    owner: 'me',
    name: 'Chequing',
    notes: 'joint paperwork in the vault',
    bankAccountNumber: '1234567',
  });
  const merged = await Account.create({
    householdId,
    owner: 'me',
    name: 'Old chequing',
    mergedIntoId: target.id,
    mergedAt: new Date('2026-03-04T05:06:07.000Z'),
  });

  const label = await Label.create({ householdId, name: 'Trip', color: null } as never);
  const rule = await Rule.create({
    householdId,
    createdByUserId: user.id,
    merchantPattern: 'BISTRO',
    matchKind: 'substring',
    priority: 3,
    categoryId: grandchild.id,
    isBusiness: true,
    splitType: 'me',
    actions: [
      { type: 'set_category', payload: { category: 'Client Dinners' } },
      { type: 'set_label', payload: { labelId: label.id } },
      { type: 'set_txn_type', payload: { txnType: 'refund' } },
    ],
  } as never);

  const shared = {
    householdId,
    createdByUserId: user.id,
    importBatch: 'b',
    currency: 'CAD',
    reviewFlag: false,
  };
  const dinner = await Transaction.create({
    ...shared,
    accountId: target.id,
    date: '2026-01-02',
    merchantRaw: 'BISTRO',
    merchantClean: 'BISTRO',
    amount: '-80.0000',
    sourceRowFingerprint: 'fp-1',
    sourceIdentityFingerprint: 'id-1',
    appliedRuleId: rule.id,
    ownershipContactId: partner.id,
    autoCategoryId: parent.id,
    categoryOverrideId: grandchild.id,
    finalCategoryId: grandchild.id,
    taxTreatmentOverride: 'personal',
    sourceTier: 'provisional',
  } as never);
  const loan = await Transaction.create({
    ...shared,
    accountId: merged.id,
    date: '2026-01-03',
    merchantRaw: 'E-TRANSFER',
    merchantClean: 'E-TRANSFER',
    amount: '-500.0000',
    sourceRowFingerprint: 'fp-2',
    sourceIdentityFingerprint: 'id-2',
    counterpartyRaw: 'ALEX B',
    counterpartyContactId: borrower.id,
    counterpartyRole: 'loan',
  } as never);
  await dinner.update({ linkedTransactionId: loan.id });
  return householdId;
}

/** Names the row an id points at, so rows can be compared across households. */
const IDENTITY: Record<string, string> = {
  contacts: 'name',
  categories: 'name',
  accounts: 'name',
  rules: 'merchant_pattern',
  transactions: 'source_row_fingerprint',
};

/** Everything a restored row must preserve, with references by name. */
async function portable(householdId: number): Promise<Record<string, Row[]>> {
  const all: Record<string, Row[]> = {};
  for (const { table } of TABLES) all[table] = await rows(table, householdId);
  const nameOf = (table: string, id: unknown): unknown => {
    if (id == null) return null;
    const hit = all[table].find((r) => r.id === id);
    return hit ? hit[IDENTITY[table]] : `DANGLING ${table}#${String(id)}`;
  };
  const out: Record<string, Row[]> = {};
  for (const spec of TABLES) {
    const skip = new Set(['id', 'household_id', 'entity_id', ...(spec.userIdColumns ?? [])]);
    out[spec.table] = all[spec.table].map((r) =>
      Object.fromEntries(
        spec.columns
          .filter((c) => !skip.has(c))
          .map((c) => [c, spec.references?.[c] ? nameOf(spec.references[c], r[c]) : r[c]]),
      ),
    );
  }
  return out;
}

test('a backup restores every carried column, with ids pointing at the restored rows', async () => {
  const sourceId = await seedSource();
  const payload = await buildBundle(models.sequelize, { householdId: sourceId, origin: 'test' });
  // Same journey as a real bundle: through JSON.
  const wire = JSON.parse(JSON.stringify(payload)) as BundlePayload;

  const target = await models.Household.create({ name: 'Target' });
  await restoreBundle(models.sequelize, wire, {
    householdId: target.id,
    userId: RESTORING_USER_ID,
  });

  const expected = await portable(sourceId);
  // Labels are not in the bundle, so an action naming one has no target.
  expected.rules = expected.rules.map((r) => ({
    ...r,
    actions: JSON.stringify(
      (JSON.parse(String(r.actions)) as Array<{ type: string }>).filter(
        (a) => a.type !== 'set_label',
      ),
    ),
  }));
  const restored = await portable(target.id);
  assert.deepEqual(restored, expected);

  // Spot checks through the models, so the comparison above cannot pass vacuously.
  const work = await models.Category.findOne({ where: { householdId: target.id, name: 'Work' } });
  const meals = await models.Category.findOne({ where: { householdId: target.id, name: 'Meals' } });
  assert.equal(work?.taxTreatment, 'deductible');
  assert.equal(meals?.parentId, work?.id);
  const partner = await models.Contact.findOne({ where: { householdId: target.id, isPartner: true } });
  assert.equal(partner?.aliases, 'sammy,s partner');
});

test('restore plants neither a member link nor another server\'s bank ciphertext', async () => {
  const sourceId = await seedSource();
  const payload = await buildBundle(models.sequelize, { householdId: sourceId, origin: 'test' });
  const target = await models.Household.create({ name: 'Target' });
  await restoreBundle(models.sequelize, payload, {
    householdId: target.id,
    userId: RESTORING_USER_ID,
  });

  const contacts = await models.Contact.findAll({ where: { householdId: target.id } });
  assert.equal(contacts.length, 3);
  assert.ok(contacts.every((c) => c.userId == null));
  const accounts = await models.Account.findAll({ where: { householdId: target.id } });
  assert.ok(accounts.every((a) => a.bankAccountNumber == null));
  assert.ok(!JSON.stringify(payload).includes('bank_account_number'));
});

/** The column lists a schemaVersion 1 bundle carried. Frozen: never update. */
const V1_COLUMNS: Record<string, string[]> = {
  contacts: ['id', 'household_id', 'name', 'notes', 'created_at', 'updated_at'],
  categories: ['id', 'household_id', 'name', 'icon', 'created_at', 'updated_at'],
  accounts: [
    'id', 'name', 'owner', 'household_id', 'owner_user_id', 'visibility', 'account_type',
    'short_code', 'default_currency', 'entity_id', 'tax_status', 'opening_balance',
    'opening_balance_date', 'closed_at', 'created_at', 'updated_at',
  ],
  rules: [
    'id', 'merchant_pattern', 'household_id', 'created_by_user_id', 'match_kind', 'priority',
    'category', 'is_business', 'split_type', 'pct_me', 'pct_partner', 'effective_from',
    'effective_to', 'created_at', 'updated_at',
  ],
  transactions: [
    'id', 'account_id', 'household_id', 'created_by_user_id', 'visibility', 'ownership_type',
    'ownership_contact_id', 'import_batch', 'date', 'merchant_raw', 'merchant_clean', 'amount',
    'currency', 'notes', 'source_reference', 'source_row_fingerprint',
    'source_identity_fingerprint', 'status', 'applied_rule_id', 'entity_id', 'auto_category',
    'category_override', 'final_category', 'auto_business', 'business_override', 'final_business',
    'auto_split_type', 'split_override', 'final_split_type', 'auto_pct_me', 'pct_me_override',
    'final_pct_me', 'auto_pct_partner', 'pct_partner_override', 'final_pct_partner',
    'my_share_amount', 'partner_share_amount', 'business_amount', 'merchant_canonical', 'txn_type',
    'auto_source', 'auto_confidence', 'linked_transaction_id', 'transfer_purpose',
    'transfer_linked_at', 'is_recurring', 'review_flag', 'reviewed_at', 'import_confidence',
    'import_confidence_flags', 'created_at', 'updated_at',
  ],
};

/** What the pre-fix code would have written for this household. */
async function v1Bundle(householdId: number): Promise<BundlePayload> {
  const tables: Record<string, unknown[]> = {};
  for (const [table, columns] of Object.entries(V1_COLUMNS)) {
    tables[table] = (await rows(table, householdId)).map((r) =>
      Object.fromEntries(columns.map((c) => [c, r[c]])),
    );
  }
  return JSON.parse(
    JSON.stringify({
      schemaVersion: 1,
      createdAt: '2026-08-01T00:00:00.000Z',
      origin: 'cashflow/old',
      sourceHouseholdId: householdId,
      tables,
    }),
  ) as BundlePayload;
}

test('a schemaVersion 1 bundle with several categories restores', async () => {
  const sourceId = await seedSource();
  await models.Transaction.update(
    { importBatch: 'simplefin-1-2-3' },
    { where: { householdId: sourceId, sourceRowFingerprint: 'fp-1' }, hooks: false },
  );
  const payload = await v1Bundle(sourceId);

  const target = await models.Household.create({ name: 'Target' });
  const where = { householdId: target.id };
  const result = await restoreBundle(models.sequelize, payload, {
    householdId: target.id,
    userId: RESTORING_USER_ID,
  });
  assert.equal(result.inserted.categories, 3);

  const categories = await models.Category.findAll({ where, order: [['id', 'ASC']] });
  assert.deepEqual(categories.map((c) => c.nameKey), ['meals', 'work', 'client dinners']);
  assert.ok(categories.every((c) => c.taxTreatment === 'none' && c.parentId == null));
  const contacts = await models.Contact.findAll({ where, order: [['id', 'ASC']] });
  assert.deepEqual(
    contacts.map((c) => c.normalizedName),
    ['sam partner', 'alex borrower', 'me myself'],
  );

  // The bundle only has category names; the ids budgets and rollups read are
  // recovered from them.
  const dinnerId = categories[2].id;
  const dinner = await models.Transaction.findOne({ where: { ...where, sourceRowFingerprint: 'fp-1' } });
  assert.equal(dinner?.finalCategory, 'Client Dinners');
  assert.equal(dinner?.finalCategoryId, dinnerId);
  assert.equal(dinner?.categoryOverrideId, dinnerId);
  assert.equal(dinner?.autoCategoryId, categories[1].id);
  assert.equal(dinner?.sourceTier, 'provisional');
  const loan = await models.Transaction.findOne({ where: { ...where, sourceRowFingerprint: 'fp-2' } });
  assert.equal(loan?.finalCategoryId, null);
  assert.equal(loan?.sourceTier, 'authoritative');

  const rule = await models.Rule.findOne({ where });
  assert.equal(rule?.categoryId, dinnerId);
  assert.deepEqual(rule?.actions, [
    { type: 'set_category', payload: { category: 'Client Dinners' } },
    { type: 'set_business', payload: { isBusiness: true } },
  ]);
});

test('a schemaVersion 1 bundle with names that now have to be unique restores', async () => {
  // Until 2026-09-30 a root and a nested category could share a name, and until
  // 2026-05-31 two contacts could differ only by case. The bundle cannot say
  // which category was the parent, so same-named ones come back as one.
  const sourceId = await seedSource();
  const payload = await v1Bundle(sourceId);
  const [first] = payload.tables.categories as Row[];
  payload.tables.categories.push({ ...first, id: 9001, name: ' MEALS ' });
  (payload.tables.transactions as Row[])[0].final_category = 'MEALS';
  const [contact] = payload.tables.contacts as Row[];
  payload.tables.contacts.push({ ...contact, id: 9002, name: 'SAM  PARTNER' });
  (payload.tables.transactions as Row[])[0].ownership_contact_id = 9002;

  const target = await models.Household.create({ name: 'Target' });
  const where = { householdId: target.id };
  const result = await restoreBundle(models.sequelize, payload, { householdId: target.id });

  assert.equal(result.inserted.categories, 3);
  const meals = await models.Category.findOne({ where: { ...where, nameKey: 'meals' } });
  const dinner = await models.Transaction.findOne({ where: { ...where, sourceRowFingerprint: 'fp-1' } });
  assert.equal(dinner?.finalCategoryId, meals?.id);

  // Contacts are people: two of them are never folded together.
  assert.equal(result.inserted.contacts, 4);
  const second = await models.Contact.findOne({ where: { ...where, name: 'SAM  PARTNER' } });
  assert.equal(second?.normalizedName, 'sam partner#9002');
  assert.equal(dinner?.ownershipContactId, second?.id);
});
