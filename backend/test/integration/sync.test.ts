/**
 * Integration tests for /api/sync — local-first encrypted backup/restore (#239).
 *
 * Covers:
 *   - POST /api/sync/backup encrypts the active household's data and
 *     records a sync_backups row.
 *   - POST /api/sync/restore/preview decrypts without writing.
 *   - POST /api/sync/restore (merge) refuses if the target household
 *     already has data.
 *   - POST /api/sync/restore with mode=replace is rejected (400) and wipes
 *     nothing — replace mode was removed.
 *   - POST /api/sync/restore (merge) restores into an empty household,
 *     nested categories and rule actions included.
 *   - Wrong passphrase / tampered bundle / wrong size are rejected.
 *   - Cross-household isolation: a bundle from user A restored by
 *     user B lands in user B's household, never bleeding rows back.
 *   - GET /api/sync/history lists the backup/restore audit timeline.
 *   - Unauthenticated calls return 401.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import request from 'supertest';
import { testAgent } from './_setup/testServer.js';
import { setupPgTestDb, teardownPgTestDb, type PgTestDb } from './_setup/pgTestDb.js';

let app: import('express').Express;
let primaryAgent: ReturnType<typeof request.agent>;
let memberAgent: ReturnType<typeof request.agent>;
let superadminMemberAgent: ReturnType<typeof request.agent>;
let primaryHouseholdId: number;
let primaryAccountId: number;
let freshAgent: ReturnType<typeof request.agent>;
let freshHouseholdId: number;
let testDb: PgTestDb;

type Seeded = {
  token: string;
  householdId: number;
  userId: number;
  accountId: number;
};

async function seed(
  emailPrefix: string,
  opts: {
    role?: 'owner' | 'member';
    householdId?: number;
    accountId?: number;
    globalRole?: 'user' | 'superadmin';
    /** Seed no account, leaving the household empty (a merge-restore target). */
    noAccount?: boolean;
  } = {},
): Promise<Seeded> {
  const models = await import('../../src/models');
  const { hashPassword, hashToken } = await import('../../src/auth/password.js');
  const password = await hashPassword('password123');
  const user = await models.User.create({
    email: `${emailPrefix}-${Date.now()}-${Math.random().toString(16).slice(2)}@example.com`,
    displayName: emailPrefix,
    globalRole: opts.globalRole ?? 'user',
    passwordHash: password.hash,
    passwordSalt: password.salt,
    passwordParams: password.params,
  });
  // Reuse an existing household when one is passed so we can model a
  // non-owner *member* of the same household as the owner.
  const household =
    opts.householdId != null
      ? (await models.Household.findByPk(opts.householdId))!
      : await models.Household.create({ name: `${emailPrefix} household` });
  await models.HouseholdMember.create({
    householdId: household.id,
    userId: user.id,
    role: opts.role ?? 'owner',
  });
  if (opts.accountId != null || opts.noAccount) {
    const token = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + 1000 * 60 * 60 * 24);
    await models.Session.create({
      userId: user.id,
      tokenHash: hashToken(token),
      expiresAt,
    });
    return {
      token,
      householdId: household.id,
      userId: user.id,
      accountId: opts.accountId ?? 0,
    };
  }
  const account = await models.Account.create({
    householdId: household.id,
    ownerUserId: user.id,
    owner: 'me',
    visibility: 'shared',
    name: `${emailPrefix} card`,
    accountType: 'credit',
    defaultCurrency: 'CAD',
    shortCode: emailPrefix.slice(0, 3).toUpperCase(),
  });
  const token = crypto.randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + 1000 * 60 * 60 * 24);
  await models.Session.create({
    userId: user.id,
    tokenHash: hashToken(token),
    expiresAt,
  });
  return {
    token,
    householdId: household.id,
    userId: user.id,
    accountId: account.id,
  };
}

async function seedTransaction(args: {
  householdId: number;
  accountId: number;
  userId: number;
  merchant: string;
  amount: string;
}): Promise<number> {
  const models = await import('../../src/models');
  const row = await models.Transaction.create({
    accountId: args.accountId,
    householdId: args.householdId,
    visibility: 'shared',
    createdByUserId: args.userId,
    importBatch: 'test-batch',
    date: '2026-01-15',
    merchantRaw: args.merchant,
    merchantClean: args.merchant,
    amount: args.amount,
    currency: 'CAD',
    notes: null,
    sourceReference: null,
    sourceRowFingerprint: `fp-${crypto.randomBytes(8).toString('hex')}`,
    sourceIdentityFingerprint: `id-${crypto.randomBytes(8).toString('hex')}`,
    appliedRuleId: null,
    entityId: null,
    autoCategory: null,
    categoryOverride: null,
    finalCategory: 'Food',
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
    merchantCanonical: null,
    autoSource: null,
    autoConfidence: null,
    linkedTransactionId: null,
    transferPurpose: null,
    transferLinkedAt: null,
    reviewFlag: false,
    reviewedAt: null,
    importConfidence: null,
    importConfidenceFlags: null,
  });
  return row.id;
}

before(async () => {
  process.env.NODE_ENV = 'test';

  testDb = await setupPgTestDb('sync');

  const mod = await import('../../src/app.js');
  app = mod.default;

  const bootstrap = testAgent(app);
  const register = await bootstrap.post('/api/auth/register').send({
    email: 'superadmin@example.com',
    displayName: 'Super Admin',
    password: 'password123',
  });
  assert.equal(register.status, 201);

  const primary = await seed('Primary');
  primaryHouseholdId = primary.householdId;
  primaryAccountId = primary.accountId;
  primaryAgent = testAgent(app);
  primaryAgent.jar.setCookie(`cashflow_session=${primary.token}; Path=/`);

  // Seed a few household-scoped rows so the bundle has something to carry.
  await seedTransaction({
    householdId: primary.householdId,
    accountId: primary.accountId,
    userId: primary.userId,
    merchant: 'Coffee Co',
    amount: '4.50',
  });
  await seedTransaction({
    householdId: primary.householdId,
    accountId: primary.accountId,
    userId: primary.userId,
    merchant: 'Bookstore',
    amount: '21.00',
  });
  // Nested categories (the transactions above already created "Food") and a rule
  // with a JSON column: neither survived a restore before schemaVersion 2.
  const models = await import('../../src/models');
  const food = await models.Category.findOne({
    where: { householdId: primary.householdId, name: 'Food' },
  });
  assert.ok(food, 'the seeded transactions created the Food category');
  await models.Category.create({
    householdId: primary.householdId,
    parentId: food.id,
    name: 'Restaurants',
    icon: null,
    taxTreatment: 'deductible',
  });
  await models.Rule.create({
    householdId: primary.householdId,
    createdByUserId: primary.userId,
    merchantPattern: 'Coffee',
    matchKind: 'substring',
    priority: 1,
    category: 'Restaurants',
    isBusiness: false,
    splitType: 'me',
    pctMe: null,
    pctPartner: null,
    effectiveFrom: null,
    effectiveTo: null,
    actions: [
      { type: 'set_category', payload: { category: 'Restaurants' } },
      { type: 'set_txn_type', payload: { txnType: 'purchase' } },
    ],
  } as never);

  // An owner whose household is EMPTY — the only valid merge-restore target.
  const fresh = await seed('Fresh', { noAccount: true });
  freshHouseholdId = fresh.householdId;
  freshAgent = testAgent(app);
  freshAgent.jar.setCookie(`cashflow_session=${fresh.token}; Path=/`);

  // A non-owner *member* of the primary household — sync backup/restore
  // must be 403 for this role (#836).
  const member = await seed('Member', {
    role: 'member',
    householdId: primary.householdId,
    accountId: primary.accountId,
  });
  memberAgent = testAgent(app);
  memberAgent.jar.setCookie(`cashflow_session=${member.token}; Path=/`);

  // A superadmin who is only a *member* (role!=='owner') of their own
  // household — the gate must admit them via the superadmin carve-out (#816),
  // so backup/restore returns 200 even though their household role is 'member'.
  const superMember = await seed('SuperMember', { role: 'member', globalRole: 'superadmin' });
  superadminMemberAgent = testAgent(app);
  superadminMemberAgent.jar.setCookie(`cashflow_session=${superMember.token}; Path=/`);
});

after(async () => {
  await teardownPgTestDb(testDb);
});

test('POST /api/sync/backup returns an encrypted bundle + counts', async () => {
  const res = await primaryAgent
    .post('/api/sync/backup')
    .send({ passphrase: 'correct horse battery staple' });
  assert.equal(res.status, 200);
  assert.ok(typeof res.body.bundle === 'string' && res.body.bundle.length > 0, 'has bundle');
  assert.equal(res.body.bundleVersion, 1);
  assert.equal(res.body.schemaVersion, 2);
  assert.ok(res.body.tableCounts.accounts >= 1, 'accounts in counts');
  assert.equal(res.body.tableCounts.transactions, 2);
  assert.ok(res.body.rowCount >= 3);
});

test('POST /api/sync/backup rejects a short passphrase', async () => {
  const res = await primaryAgent
    .post('/api/sync/backup')
    .send({ passphrase: 'short' });
  assert.equal(res.status, 400);
  assert.match(res.body.error, /passphrase/);
});

test('POST /api/sync/restore/preview decrypts without writing', async () => {
  const backup = await primaryAgent
    .post('/api/sync/backup')
    .send({ passphrase: 'multi-byte-passphrase' });
  assert.equal(backup.status, 200);

  const preview = await primaryAgent
    .post('/api/sync/restore/preview')
    .send({
      passphrase: 'multi-byte-passphrase',
      bundle: backup.body.bundle,
    });
  assert.equal(preview.status, 200);
  assert.equal(preview.body.sourceHouseholdId, primaryHouseholdId);
  assert.equal(preview.body.schemaVersion, 2);
  assert.equal(preview.body.tableCounts.transactions, 2);

  // Verify writing did NOT happen: primary still has exactly 2 txns.
  const models = await import('../../src/models');
  const count = await models.Transaction.count({
    where: { householdId: primaryHouseholdId },
  });
  assert.equal(count, 2);
});

test('POST /api/sync/restore/preview rejects wrong passphrase', async () => {
  const backup = await primaryAgent
    .post('/api/sync/backup')
    .send({ passphrase: 'right-passphrase-here' });
  assert.equal(backup.status, 200);

  const preview = await primaryAgent
    .post('/api/sync/restore/preview')
    .send({
      passphrase: 'wrong-passphrase-here',
      bundle: backup.body.bundle,
    });
  assert.equal(preview.status, 400);
  assert.match(preview.body.error, /decrypt|passphrase|tampered/i);
});

test('POST /api/sync/restore in merge mode refuses when target has rows', async () => {
  const backup = await primaryAgent
    .post('/api/sync/backup')
    .send({ passphrase: 'a-stable-passphrase' });
  assert.equal(backup.status, 200);

  const restore = await primaryAgent
    .post('/api/sync/restore')
    .send({
      passphrase: 'a-stable-passphrase',
      bundle: backup.body.bundle,
      mode: 'merge',
    });
  // Target (primary) already has 2 txns + 1 account, so merge refuses.
  assert.equal(restore.status, 400);
  assert.match(restore.body.error, /Refusing to restore|existing rows/i);
});

test('POST /api/sync/restore with mode=replace is rejected and wipes nothing', async () => {
  const backup = await primaryAgent
    .post('/api/sync/backup')
    .send({ passphrase: 'replace-mode-passphrase' });
  assert.equal(backup.status, 200);

  const models = await import('../../src/models');
  const before = await models.Transaction.count({ where: { householdId: primaryHouseholdId } });

  const restore = await primaryAgent
    .post('/api/sync/restore')
    .send({
      passphrase: 'replace-mode-passphrase',
      bundle: backup.body.bundle,
      mode: 'replace',
    });
  assert.equal(restore.status, 400);
  assert.match(restore.body.error, /replace/i);

  const after = await models.Transaction.count({ where: { householdId: primaryHouseholdId } });
  assert.equal(after, before, 'replace must not wipe the household');
});

test('cross-household: bundle from primary merge-restored into an empty household lands THERE', async () => {
  const backup = await primaryAgent
    .post('/api/sync/backup')
    .send({ passphrase: 'cross-household-passphrase' });
  assert.equal(backup.status, 200);

  const models = await import('../../src/models');
  const primaryBefore = await models.Transaction.count({
    where: { householdId: primaryHouseholdId },
  });

  // Merge (the default) into the fresh, empty household. The invariant we
  // care about is that the restored rows land in FRESH's household_id.
  const restore = await freshAgent
    .post('/api/sync/restore')
    .send({
      passphrase: 'cross-household-passphrase',
      bundle: backup.body.bundle,
    });
  assert.equal(restore.status, 200);
  assert.ok(restore.body.inserted.transactions > 0);

  const freshCount = await models.Transaction.count({
    where: { householdId: freshHouseholdId },
  });
  assert.equal(freshCount, restore.body.inserted.transactions, 'fresh household has restored rows');

  // The category tree, and the ids that point into it, follow the restored rows.
  const inFresh = { householdId: freshHouseholdId };
  const food = await models.Category.findOne({ where: { ...inFresh, name: 'Food' } });
  const nested = await models.Category.findOne({ where: { ...inFresh, name: 'Restaurants' } });
  assert.ok(food && nested);
  assert.equal(nested.parentId, food.id);
  assert.equal(nested.nameKey, 'restaurants');
  assert.equal(nested.taxTreatment, 'deductible');
  const coffee = await models.Transaction.findOne({
    where: { ...inFresh, merchantRaw: 'Coffee Co' },
  });
  assert.equal(coffee?.finalCategoryId, food.id);
  const rule = await models.Rule.findOne({ where: inFresh });
  assert.equal(rule?.categoryId, nested.id);
  assert.deepEqual(rule?.actions, [
    { type: 'set_category', payload: { category: 'Restaurants' } },
    { type: 'set_txn_type', payload: { txnType: 'purchase' } },
  ]);

  // Primary's count must be unchanged by the restore into Fresh.
  const primaryAfter = await models.Transaction.count({
    where: { householdId: primaryHouseholdId },
  });
  assert.equal(primaryAfter, primaryBefore, 'primary household untouched');
});

test('GET /api/sync/history lists past backup + restore events', async () => {
  const primary = await primaryAgent.get('/api/sync/history');
  assert.equal(primary.status, 200);
  assert.ok(Array.isArray(primary.body.data));
  // Primary has made several backups by now.
  assert.ok(primary.body.data.length >= 3);
  assert.ok(primary.body.data.some((r: { kind: string }) => r.kind === 'backup'));

  // The successful restore was into the fresh household, so it is logged there.
  const fresh = await freshAgent.get('/api/sync/history');
  assert.equal(fresh.status, 200);
  assert.ok(fresh.body.data.some((r: { kind: string }) => r.kind === 'restore'));
});

test('GET /api/sync/history is household-scoped', async () => {
  // Fresh's restore event must not appear in primary's history.
  const primary = await primaryAgent.get('/api/sync/history');
  const fresh = await freshAgent.get('/api/sync/history');
  // Different histories — no overlap by id.
  const primaryIds = new Set(primary.body.data.map((r: { id: number }) => r.id));
  for (const row of fresh.body.data as Array<{ id: number }>) {
    assert.equal(
      primaryIds.has(row.id),
      false,
      `row ${row.id} from fresh household leaked into primary history`,
    );
  }
});

test('POST /api/sync/backup is 403 for a non-owner member (#836)', async () => {
  const res = await memberAgent
    .post('/api/sync/backup')
    .send({ passphrase: 'member-cannot-export' });
  assert.equal(res.status, 403);
  assert.match(res.body.error, /owner|forbidden/i);
});

test('POST /api/sync/backup is 200 for a superadmin who is only a member (#816)', async () => {
  // role==='member' but globalRole==='superadmin' — the shared isHouseholdOwner
  // gate admits the superadmin even though they are not the household owner.
  const res = await superadminMemberAgent
    .post('/api/sync/backup')
    .send({ passphrase: 'superadmin-can-export' });
  assert.equal(res.status, 200);
  assert.ok(typeof res.body.bundle === 'string' && res.body.bundle.length > 0, 'has bundle');
});

test('POST /api/sync/restore is 403 for a non-owner member (#836)', async () => {
  // First the owner makes a real bundle the member could try to weaponise.
  const backup = await primaryAgent
    .post('/api/sync/backup')
    .send({ passphrase: 'owner-made-bundle' });
  assert.equal(backup.status, 200);

  const before = await (await import('../../src/models')).Transaction.count({
    where: { householdId: primaryHouseholdId },
  });

  const res = await memberAgent
    .post('/api/sync/restore')
    .send({
      passphrase: 'owner-made-bundle',
      bundle: backup.body.bundle,
    });
  assert.equal(res.status, 403);
  assert.match(res.body.error, /owner|forbidden/i);

  // The restore must NOT have run — household data is intact.
  const after = await (await import('../../src/models')).Transaction.count({
    where: { householdId: primaryHouseholdId },
  });
  assert.equal(after, before);
});

test('POST /api/sync/restore/preview is 403 for a non-owner member (#836)', async () => {
  const backup = await primaryAgent
    .post('/api/sync/backup')
    .send({ passphrase: 'owner-preview-bundle' });
  assert.equal(backup.status, 200);

  const res = await memberAgent
    .post('/api/sync/restore/preview')
    .send({
      passphrase: 'owner-preview-bundle',
      bundle: backup.body.bundle,
    });
  assert.equal(res.status, 403);
  assert.match(res.body.error, /owner|forbidden/i);
});

test('unauthenticated /api/sync calls return 401', async () => {
  const fresh = testAgent(app);
  const backup = await fresh
    .post('/api/sync/backup')
    .send({ passphrase: 'doesnt-matter' });
  assert.equal(backup.status, 401);
  const history = await fresh.get('/api/sync/history');
  assert.equal(history.status, 401);
});
