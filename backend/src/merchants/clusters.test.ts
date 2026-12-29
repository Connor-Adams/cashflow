/**
 * Unit tests for the merchant-cluster service (issue #793),
 * `backend/src/merchants/clusters.ts`.
 *
 * Runs against the per-process SQLite unit DB (no Postgres). The raw SQL in
 * the service is written to run on both dialects; these tests lock the
 * grouping, per-currency scoping, spend math (negative-amount rows only),
 * dominant-category / dominant-canonical derivation, sort order, and
 * household and member isolation. The route-level auth / validation paths are covered by
 * the Postgres integration suite (`backend/test/integration/merchantClusters.test.ts`).
 */
import { before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

let models: typeof import('../models');
let listMerchantClusters: typeof import('./clusters').listMerchantClusters;
let householdId: number;
let otherHouseholdId: number;
let viewer: { householdId: number; userId: number };
const VIEWER_ID = 1;
const OTHER_MEMBER_ID = 2;
let accountId: number;
let userId: number;
let seq = 0;

before(async () => {
  models = await import('../models');
  ({ listMerchantClusters } = await import('./clusters'));
  await models.sequelize.sync({ force: true });
  userId = (await models.User.create({
    email: 'clusters@example.com', displayName: 'Clusters', passwordHash: 'x', passwordSalt: 'x', passwordParams: '{}',
  } as never)).id;
});

beforeEach(async () => {
  await models.Transaction.destroy({ where: {} });
  await models.Account.destroy({ where: {} });
  await models.Household.destroy({ where: {} });
  const hh = await models.Household.create({ name: 'Clusters HH' });
  householdId = hh.id;
  viewer = { householdId, userId: VIEWER_ID };
  const other = await models.Household.create({ name: 'Other HH' });
  otherHouseholdId = other.id;
  const acct = await models.Account.create({
    householdId,
    owner: 'me',
    visibility: 'shared',
    name: 'Chequing',
    accountType: 'checking',
    defaultCurrency: 'CAD',
    shortCode: `U-${Date.now()}-${seq++}`,
  });
  accountId = acct.id;
});

type Seed = {
  hh?: number;
  /** Creator of a private row; omit for a shared one. */
  privateTo?: number;
  amount: number;
  currency?: string;
  raw?: string;
  clean: string;
  canonical?: string | null;
  category?: string | null;
};

async function tx(seed: Seed): Promise<void> {
  seq += 1;
  await models.Transaction.create({
    accountId,
    householdId: seed.hh ?? householdId,
    createdByUserId: seed.privateTo ?? null,
    visibility: seed.privateTo == null ? 'shared' : 'private',
    ownershipType: 'me',
    ownershipContactId: null,
    importBatch: 'unit-clusters',
    date: '2026-01-01',
    merchantRaw: seed.raw ?? seed.clean,
    merchantClean: seed.clean,
    merchantCanonical: seed.canonical ?? null,
    amount: seed.amount.toFixed(4),
    currency: seed.currency ?? 'CAD',
    notes: null,
    sourceReference: null,
    sourceRowFingerprint: `f-${seq}-${Math.random()}`,
    sourceIdentityFingerprint: `i-${seq}-${Math.random()}`,
    appliedRuleId: null,
    finalCategory: seed.category ?? null,
    autoCategory: null,
    categoryOverride: null,
    autoBusiness: null,
    businessOverride: null,
    finalBusiness: false,
    autoSplitType: null,
    splitOverride: null,
    finalSplitType: 'me',
    autoPctMe: null,
    pctMeOverride: null,
    finalPctMe: null,
    autoPctPartner: null,
    pctPartnerOverride: null,
    finalPctPartner: null,
    myShareAmount: '0',
    partnerShareAmount: '0',
    businessAmount: '0',
    txnType: 'purchase',
    autoSource: null,
    autoConfidence: null,
    linkedTransactionId: null,
    isRecurring: false,
    reviewFlag: false,
    reviewedAt: null,
  });
}

test('groups by merchant_clean, sums only negative-amount spend, sorts by spend desc', async () => {
  await tx({ amount: -50, clean: 'BLUE BOTTLE COFFEE', raw: 'SQ *BLUE BOTTLE', category: 'Coffee' });
  await tx({ amount: -20, clean: 'BLUE BOTTLE COFFEE', raw: 'BLUE BOTTLE #12', category: 'Coffee' });
  await tx({ amount: -10, clean: 'BLUE BOTTLE COFFEE', raw: 'BLUE BOTTLE', category: 'Dining' });
  await tx({ amount: 7, clean: 'BLUE BOTTLE COFFEE', raw: 'REFUND', category: 'Coffee' }); // credit, excluded from spend
  await tx({ amount: -5, clean: 'TINY CAFE', raw: 'TINY CAFE', category: 'Coffee' });

  const clusters = await listMerchantClusters(viewer, 'CAD');
  assert.equal(clusters.length, 2);
  assert.equal(clusters[0].merchantClean, 'BLUE BOTTLE COFFEE', 'biggest spend first');
  assert.equal(clusters[0].totalSpend, '80.00', 'refund excluded from spend');
  assert.equal(clusters[0].count, 4, 'count includes the refund row');
  assert.equal(clusters[0].dominantCategory, 'Coffee');
  assert.equal(clusters[1].merchantClean, 'TINY CAFE');
  assert.equal(clusters[1].totalSpend, '5.00');

  const spread = clusters[0].categorySpread;
  assert.ok(spread.length >= 2, 'mixed category spread surfaced');
  assert.equal(spread[0].category, 'Coffee', 'dominant category leads the spread');
  assert.equal(spread[0].count, 3);
});

test('scopes to a single currency', async () => {
  await tx({ amount: -100, clean: 'GLOBAL SHOP', currency: 'CAD' });
  await tx({ amount: -200, clean: 'GLOBAL SHOP', currency: 'USD' });

  const cad = await listMerchantClusters(viewer, 'CAD');
  assert.equal(cad.length, 1);
  assert.equal(cad[0].totalSpend, '100.00');
  assert.equal(cad[0].currency, 'CAD');

  const usd = await listMerchantClusters(viewer, 'USD');
  assert.equal(usd.length, 1);
  assert.equal(usd[0].totalSpend, '200.00');
});

test('dominant canonical is the most-frequent non-null merchant_canonical', async () => {
  await tx({ amount: -1, clean: 'STARBUCKS', canonical: 'Starbucks' });
  await tx({ amount: -1, clean: 'STARBUCKS', canonical: 'Starbucks' });
  await tx({ amount: -1, clean: 'STARBUCKS', canonical: 'SBUX Wrong' });
  await tx({ amount: -1, clean: 'STARBUCKS', canonical: null });

  const clusters = await listMerchantClusters(viewer, 'CAD');
  assert.equal(clusters.length, 1);
  assert.equal(clusters[0].canonical, 'Starbucks');
});

test('excludes blank merchant_clean and isolates households', async () => {
  await tx({ amount: -10, clean: '   ' }); // blank → excluded
  await tx({ amount: -10, clean: 'MINE' });
  await tx({ amount: -10, clean: 'THEIRS', hh: otherHouseholdId });

  const clusters = await listMerchantClusters(viewer, 'CAD');
  const cleans = clusters.map((c) => c.merchantClean);
  assert.deepEqual(cleans, ['MINE'], 'blank excluded, other household not leaked');
});

test("another member's private rows feed neither the names, totals, categories nor samples", async () => {
  await tx({ amount: -10, clean: 'BOTH', raw: 'SHARED RAW', category: 'Dining' });
  await tx({ amount: -5, clean: 'BOTH', raw: 'MY RAW', category: 'Dining', privateTo: VIEWER_ID });
  await tx({ amount: -900, clean: 'BOTH', raw: 'THEIR RAW', category: 'Gifts', privateTo: OTHER_MEMBER_ID });
  await tx({ amount: -900, clean: 'THEIRS ONLY', privateTo: OTHER_MEMBER_ID });

  const clusters = await listMerchantClusters(viewer, 'CAD');
  assert.deepEqual(clusters.map((c) => c.merchantClean), ['BOTH']);
  assert.equal(clusters[0].totalSpend, '15.00');
  assert.equal(clusters[0].count, 2);
  assert.deepEqual(clusters[0].categorySpread.map((c) => c.category), ['Dining']);
  assert.deepEqual([...clusters[0].sampleDescriptions].sort(), ['MY RAW', 'SHARED RAW']);
});

test('superadmin (null viewer) sees all households', async () => {
  await tx({ amount: -10, clean: 'MINE' });
  await tx({ amount: -10, clean: 'THEIRS', hh: otherHouseholdId });

  const clusters = await listMerchantClusters(null, 'CAD');
  const cleans = clusters.map((c) => c.merchantClean).sort();
  assert.deepEqual(cleans, ['MINE', 'THEIRS']);
});

test('returns at most three sample descriptions', async () => {
  await tx({ amount: -1, clean: 'MANY', raw: 'RAW A' });
  await tx({ amount: -1, clean: 'MANY', raw: 'RAW B' });
  await tx({ amount: -1, clean: 'MANY', raw: 'RAW C' });
  await tx({ amount: -1, clean: 'MANY', raw: 'RAW D' });

  const clusters = await listMerchantClusters(viewer, 'CAD');
  assert.equal(clusters.length, 1);
  assert.ok(clusters[0].sampleDescriptions.length <= 3);
  assert.ok(clusters[0].sampleDescriptions.length >= 1);
});

// ── Bulk actions must outlive the jobs that recompute a row ────────────────

async function nightlyBackfill(): Promise<void> {
  const { runBackfill } = await import('../import/runEnrichmentBackfill');
  await runBackfill({
    dryRun: false, noReviewFlag: false, reviewOnly: true, verbose: false, accountId: null, householdId,
    limit: null, batchSize: 100, dateFrom: null, dateTo: null,
  });
}

/** Rows as an import leaves them: a guessed category, still waiting for review. */
async function importedRows(clean: string, count: number): Promise<void> {
  for (let i = 1; i <= count; i += 1) await tx({ amount: -10 * i, clean, category: 'Shopping' });
  await models.Transaction.update(
    { autoCategory: 'Shopping', autoSource: 'ai', reviewFlag: true },
    { where: { merchantClean: clean } },
  );
}

async function recategorize(merchantClean: string, category: string, createRule = false) {
  const { bulkRecategorize } = await import('./clusters');
  return bulkRecategorize({ householdId, createdByUserId: userId, merchantClean, category, createRule });
}

const rowsOf = (merchantClean: string) => models.Transaction.findAll({ where: { merchantClean }, order: [['id', 'ASC']] });

test('bulk recategorize survives a later edit, a review and the nightly backfill', async () => {
  await importedRows('ZZQ SAAS', 2);
  const chosen = await models.Category.create({ householdId, parentId: null, name: 'Business Software' } as never);

  const result = await recategorize('ZZQ SAAS', 'Business Software');
  assert.deepEqual(result, { ok: true, recategorized: 2, ruleCreated: false, ruleId: null });

  const { recomputeTransactionAmounts } = await import('../import/calculateShares');
  const [edited] = await rowsOf('ZZQ SAAS');
  // What PATCH and bulk-patch do after any edit, "mark reviewed" included.
  edited.set('notes', 'unrelated edit');
  recomputeTransactionAmounts(edited);
  await edited.save();
  await nightlyBackfill();

  for (const row of await rowsOf('ZZQ SAAS')) {
    assert.equal(row.categoryOverride, 'Business Software');
    assert.equal(row.categoryOverrideId, chosen.id);
    assert.equal(row.finalCategory, 'Business Software');
    assert.equal(row.finalCategoryId, chosen.id);
  }
});

test('bulk recategorize to a nested category stores the leaf name and id, on the rows and the rule', async () => {
  await importedRows('ZZQ RIDES', 1);
  const parent = await models.Category.create({ householdId, parentId: null, name: 'Transportation' } as never);
  const leaf = await models.Category.create({ householdId, parentId: parent.id, name: 'Miami Uber' } as never);

  const result = await recategorize('ZZQ RIDES', 'Transportation / Miami Uber', true);

  assert.ok(result.ok && result.ruleId != null);
  const [row] = await rowsOf('ZZQ RIDES');
  assert.deepEqual(
    [row.categoryOverride, row.categoryOverrideId, row.finalCategory, row.finalCategoryId],
    ['Miami Uber', leaf.id, 'Miami Uber', leaf.id],
  );
  const rule = await models.Rule.findByPk(result.ruleId);
  assert.equal(rule!.category, 'Miami Uber');
  assert.equal(rule!.categoryId, leaf.id);
});

test('bulk recategorize records who made the change', async () => {
  await importedRows('ZZQ AUDIT', 1);
  await models.Category.create({ householdId, parentId: null, name: 'Dining' } as never);
  await recategorize('ZZQ AUDIT', 'Dining');

  const [row] = await rowsOf('ZZQ AUDIT');
  const [revision] = await models.TransactionRevision.findAll({ where: { transactionId: row.id }, order: [['id', 'DESC']] });
  assert.equal(revision.source, 'bulk_patch');
  assert.equal(revision.changedByUserId, userId);
});

test('a merged merchant name survives the nightly backfill', async () => {
  await importedRows('ZZQ CAFE 12', 1);
  const { mergeMerchants } = await import('./clusters');
  await mergeMerchants({
    householdId, survivorMerchantClean: 'ZZQ CAFE 12', mergeMerchantCleans: [], canonicalName: 'Corner Cafe',
  });

  await nightlyBackfill();

  assert.equal((await rowsOf('ZZQ CAFE 12'))[0].merchantCanonical, 'Corner Cafe');
});
