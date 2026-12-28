/**
 * Restoring a large backup (defect sweep 2026-12-28, finding 44).
 *
 * The global JSON parser stops at 2 MB, while a bundle may be 25 MB. A household
 * with some 10,000 transactions could download a backup and then got a 413 for
 * every attempt to preview or restore it.
 *
 * The two restore routes parse their own, larger body. They must do so only
 * after the session and owner checks: until then a caller has not earned the
 * right to make the server buffer and parse 25 MB.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import request from 'supertest';
import type { BundlePayload } from '../sync/bundleFormat';

const PASSPHRASE = 'correct horse battery staple';
const MB = 1024 * 1024;
const RESTORE_PATHS = ['/api/sync/restore/preview', '/api/sync/restore'];

let app: import('express').Express;
let models: typeof import('../models');
let owner: ReturnType<typeof request.agent>;
let member: ReturnType<typeof request.agent>;
let ownerHouseholdId: number;

async function login(role: 'owner' | 'member') {
  const { hashPassword, hashToken } = await import('../auth/password.js');
  const password = await hashPassword('password123');
  const user = await models.User.create({
    email: `${role}@example.com`,
    displayName: role,
    globalRole: 'user',
    passwordHash: password.hash,
    passwordSalt: password.salt,
    passwordParams: password.params,
  });
  const household = await models.Household.create({ name: `${role} HH` });
  await models.HouseholdMember.create({ householdId: household.id, userId: user.id, role });
  const token = crypto.randomBytes(32).toString('hex');
  await models.Session.create({
    userId: user.id,
    tokenHash: hashToken(token),
    expiresAt: new Date(Date.now() + 1000 * 60 * 60 * 24),
  });
  const agent = request.agent(app);
  agent.jar.setCookie(`cashflow_session=${token}; Path=/`);
  return { agent, householdId: household.id };
}

/** A real bundle of about `megabytes`; random text does not compress. */
async function bigBundle(megabytes: number): Promise<string> {
  const { BUNDLE_SCHEMA_VERSION, encryptBundle } = await import('../sync/bundleFormat');
  const payload: BundlePayload = {
    schemaVersion: BUNDLE_SCHEMA_VERSION,
    createdAt: new Date().toISOString(),
    origin: 'test',
    sourceHouseholdId: 1,
    tables: {
      contacts: [
        {
          id: 7,
          name: 'Big',
          notes: crypto.randomBytes(Math.ceil((megabytes * MB * 3) / 4)).toString('base64'),
          created_at: '2026-01-01T00:00:00.000Z',
          updated_at: '2026-01-01T00:00:00.000Z',
        },
      ],
    },
  };
  return encryptBundle(PASSPHRASE, payload);
}

before(async () => {
  models = await import('../models');
  await models.sequelize.sync({ force: true });
  app = (await import('../app.js')).default;
  ({ agent: owner, householdId: ownerHouseholdId } = await login('owner'));
  ({ agent: member } = await login('member'));
});
after(async () => {
  await models.sequelize.close();
});

test('a bundle over the global 2 MB limit can be previewed and restored', async () => {
  const bundle = await bigBundle(3);
  assert.ok(bundle.length > 2 * MB, `bundle is ${bundle.length} bytes`);

  const preview = await owner
    .post('/api/sync/restore/preview')
    .send({ passphrase: PASSPHRASE, bundle });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.equal(preview.body.tableCounts.contacts, 1);

  const restore = await owner.post('/api/sync/restore').send({ passphrase: PASSPHRASE, bundle });
  assert.equal(restore.status, 200, JSON.stringify(restore.body));
  assert.equal(
    await models.Contact.count({ where: { householdId: ownerHouseholdId, name: 'Big' } }),
    1,
  );
});

test('the largest bundle a backup may produce gets past the body limit', async () => {
  // Not a real bundle, so the route answers 400 from decryption. 413 would mean
  // the body never reached it.
  const res = await owner
    .post('/api/sync/restore/preview')
    .send({ passphrase: PASSPHRASE, bundle: 'A'.repeat(25 * MB) });
  assert.equal(res.status, 400);

  const tooBig = await owner
    .post('/api/sync/restore/preview')
    .send({ passphrase: PASSPHRASE, bundle: 'A'.repeat(26 * MB) });
  assert.equal(tooBig.status, 413);
});

test('the body is not parsed before the session and owner checks', async () => {
  // Invalid JSON: a parser that ran would answer 400.
  const malformed = '{';
  for (const path of RESTORE_PATHS) {
    const anonymous = await request(app)
      .post(path)
      .set('Content-Type', 'application/json')
      .send(malformed);
    assert.equal(anonymous.status, 401, path);
    const nonOwner = await member
      .post(path)
      .set('Content-Type', 'application/json')
      .send(malformed);
    assert.equal(nonOwner.status, 403, path);
    const allowed = await owner
      .post(path)
      .set('Content-Type', 'application/json')
      .send(malformed);
    assert.equal(allowed.status, 400, path);
  }
});

test('every other route keeps the 2 MB limit', async () => {
  const filler = 'x'.repeat(3 * MB);
  for (const path of ['/api/sync/backup', '/api/sync', '/api/sync/restore/other', '/api/rules']) {
    const res = await owner.post(path).send({ passphrase: PASSPHRASE, filler });
    assert.equal(res.status, 413, path);
  }
});
