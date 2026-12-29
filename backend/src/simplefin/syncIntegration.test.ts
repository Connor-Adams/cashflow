process.env.EMAIL_INTEGRATION_ENCRYPTION_KEY =
  '00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff';

import { after, afterEach, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  Account,
  Household,
  HouseholdMember,
  SimplefinAccountLink,
  Transaction,
  User,
  UserSimplefinIntegration,
  sequelize,
} from '../models';
import { encryptSecret } from '../util/symmetricEncryption';
import { commitStatementImport } from '../import/commitStatementImport';
import type { StatementPreview } from '../import/statementTypes';
import { mapSimplefinTransaction, syncIntegration } from './sync';

// A linked account that is ABSENT from the SimpleFIN payload is the classic
// "bank needs re-auth" shape: SimpleFIN quietly stops listing it. The sync used
// to skip it and still advance `lastSyncedAt` because another account resolved,
// so the next window opened after the outage and the gap was permanent.

const ACCESS_URL = 'https://u53r:p4ss@beta-bridge.simplefin.org/simplefin';
const NOW = new Date('2026-10-17T02:00:00Z');
const PRIOR_SYNC = new Date('2026-10-10T02:00:00Z');
const POSTED = Math.floor(new Date('2026-10-15T12:00:00Z').getTime() / 1000);
const FRESH_BALANCE = Math.floor(new Date('2026-10-16T12:00:00Z').getTime() / 1000);

let userId: number;
let householdId: number;
let originalFetch: typeof globalThis.fetch;
let payload: unknown;

before(async () => {
  await sequelize.sync({ force: true });
  const hh = await Household.create({ name: 'SimpleFIN cursor' } as never);
  householdId = hh.id;
  const user = await User.create({
    email: 'sf-cursor@test.local',
    displayName: 'SF Cursor',
    passwordHash: 'x',
    passwordSalt: 'x',
    passwordParams: 'x',
  } as never);
  userId = user.id;
  await HouseholdMember.create({ householdId, userId, role: 'owner' } as never);
});

after(() => {
  globalThis.fetch = originalFetch;
});

beforeEach(() => {
  originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    if (String(input).includes('/accounts')) {
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response('nf', { status: 404 });
  }) as unknown as typeof globalThis.fetch;
});

afterEach(async () => {
  globalThis.fetch = originalFetch;
  await Transaction.destroy({ where: {} });
  await SimplefinAccountLink.destroy({ where: {} });
  await UserSimplefinIntegration.destroy({ where: {} });
  await Account.destroy({ where: {} });
});

async function seedTwoLinkedAccounts() {
  const integration = await UserSimplefinIntegration.create({
    userId,
    accessUrlEncrypted: encryptSecret(ACCESS_URL),
    status: 'connected',
    statusReason: null,
    lastSyncedAt: PRIOR_SYNC,
  } as never);
  const mk = (name: string) =>
    Account.create({
      householdId,
      ownerUserId: null,
      owner: 'me',
      visibility: 'shared',
      name,
      accountType: 'credit',
      defaultCurrency: 'CAD',
    } as never);
  const amex = await mk('Amex Cobalt');
  const cibc = await mk('CIBC Visa');
  await SimplefinAccountLink.create({
    integrationId: integration.id,
    simplefinAccountId: 'ACT-AMEX',
    accountId: amex.id,
  } as never);
  await SimplefinAccountLink.create({
    integrationId: integration.id,
    simplefinAccountId: 'ACT-CIBC',
    accountId: cibc.id,
  } as never);
  return { integration, amex, cibc };
}

function remote(id: string, txId: string) {
  return {
    id,
    name: id,
    currency: 'CAD',
    'balance-date': FRESH_BALANCE,
    transactions: [
      { id: txId, posted: POSTED, amount: '-12.34', description: 'COFFEE', payee: 'Coffee' },
    ],
  };
}

test('a linked account missing from the payload holds lastSyncedAt and flags the integration', async () => {
  const { integration, amex, cibc } = await seedTwoLinkedAccounts();
  // CIBC needs re-auth: SimpleFIN omits it entirely, and reports no error.
  payload = { errors: [], accounts: [remote('ACT-AMEX', 'TRN-1')] };

  const result = await syncIntegration(integration, NOW);

  // The healthy account still imports.
  assert.equal(await Transaction.count({ where: { accountId: amex.id } }), 1);

  await integration.reload();
  assert.equal(integration.status, 'error');
  assert.equal(
    integration.lastSyncedAt?.toISOString(),
    PRIOR_SYNC.toISOString(),
    'cursor must not advance past the missing account',
  );
  assert.match(integration.statusReason ?? '', /CIBC Visa/);

  const missingRun = result.runs.find((r) => r.accountId === cibc.id);
  assert.ok(missingRun, 'the missing account appears as a run so the job degrades');
  assert.equal(missingRun.status, 'error');
});

test('every linked account present and healthy advances lastSyncedAt', async () => {
  const { integration } = await seedTwoLinkedAccounts();
  payload = {
    errors: [],
    accounts: [remote('ACT-AMEX', 'TRN-1'), remote('ACT-CIBC', 'TRN-2')],
  };

  const result = await syncIntegration(integration, NOW);

  await integration.reload();
  assert.equal(integration.status, 'connected');
  assert.equal(integration.statusReason, null);
  assert.equal(integration.lastSyncedAt?.toISOString(), NOW.toISOString());
  assert.ok(result.runs.every((r) => r.status === 'connected'));
});

test('payload errors[] hold lastSyncedAt and reach statusReason', async () => {
  const { integration } = await seedTwoLinkedAccounts();
  payload = {
    errors: ['CIBC: Auth required'],
    accounts: [remote('ACT-AMEX', 'TRN-1'), remote('ACT-CIBC', 'TRN-2')],
  };

  const result = await syncIntegration(integration, NOW);

  await integration.reload();
  assert.equal(integration.status, 'error');
  assert.equal(integration.lastSyncedAt?.toISOString(), PRIOR_SYNC.toISOString());
  assert.match(integration.statusReason ?? '', /CIBC: Auth required/);
  assert.deepEqual(result.institutionErrors, ['CIBC: Auth required']);
});

// SimpleFIN puts a non-institution advisory in the same `errors` array once the
// requested window passes 45 days. An outage that holds `lastSyncedAt` for a
// month pushes the window past that on its own, so treating the advisory as an
// institution failure kept the cursor held, and the window over 45 days, for
// good: the integration could not leave `error` after the banks were repaired.
const RANGE_ADVISORY =
  'Requested date range exceeds recommended range of 45 days. In the future, this may be capped.';

test('the date-range advisory alone does not hold lastSyncedAt or flag the integration', async () => {
  const { integration } = await seedTwoLinkedAccounts();
  payload = {
    errors: [RANGE_ADVISORY],
    accounts: [remote('ACT-AMEX', 'TRN-1'), remote('ACT-CIBC', 'TRN-2')],
  };

  const result = await syncIntegration(integration, NOW);

  await integration.reload();
  assert.equal(integration.status, 'connected');
  assert.equal(integration.statusReason, null);
  assert.equal(integration.lastSyncedAt?.toISOString(), NOW.toISOString());
  assert.deepEqual(result.institutionErrors, []);
});

test('the date-range advisory is left out of a real institution failure', async () => {
  const { integration } = await seedTwoLinkedAccounts();
  payload = {
    errors: [RANGE_ADVISORY, 'CIBC: Auth required'],
    accounts: [remote('ACT-AMEX', 'TRN-1'), remote('ACT-CIBC', 'TRN-2')],
  };

  const result = await syncIntegration(integration, NOW);

  await integration.reload();
  assert.equal(integration.status, 'error');
  assert.equal(integration.lastSyncedAt?.toISOString(), PRIOR_SYNC.toISOString());
  assert.deepEqual(result.institutionErrors, ['CIBC: Auth required']);
  assert.doesNotMatch(integration.statusReason ?? '', /date range/i);
});

test('one feed id listed twice is one charge; two ids with identical details are two', async () => {
  const { integration, amex, cibc } = await seedTwoLinkedAccounts();
  const listedTwice = remote('ACT-AMEX', 'TRN-1');
  listedTwice.transactions.push({ ...listedTwice.transactions[0] });
  const twoTaps = remote('ACT-CIBC', 'TRN-2');
  twoTaps.transactions.push({ ...twoTaps.transactions[0], id: 'TRN-3' });
  payload = { errors: [], accounts: [listedTwice, twoTaps] };

  await syncIntegration(integration, NOW);

  assert.equal(await Transaction.count({ where: { accountId: amex.id } }), 1);
  assert.equal(await Transaction.count({ where: { accountId: cibc.id } }), 2);
});

test('a sync after the statement was imported skips its charges and keeps the later ones', async () => {
  const { integration, amex } = await seedTwoLinkedAccounts();
  const line = (date: string, merchantRaw: string) => ({
    ...mapSimplefinTransaction({ id: '', posted: 0, amount: '-12.34', description: merchantRaw }, amex.id, 'CAD'),
    date,
    sourceReference: null,
    sourceRowFingerprint: `${date}-${merchantRaw}`,
  });
  const statement: StatementPreview = {
    previewToken: 't',
    fileName: 'amex.csv',
    contentHash: 'statement',
    accountId: amex.id,
    householdId,
    importBatch: '2026-10 Amex',
    usedParser: 'csv',
    // The feed's own row for the first line is older than the second, so the
    // sync holds it back; the second line is the first of the feed rows below.
    transactions: [line('2026-10-12', 'COFFEE SHOP TORONTO'), line('2026-10-14', 'COFFEE SHOP TORONTO')],
    investmentActivities: [],
    holdings: [],
    warnings: [],
    rowErrors: 0,
    parseErrors: [],
    duplicateCounts: { transactions: 0, investmentActivities: 0, holdings: 0 },
  };
  await commitStatementImport(statement, userId, householdId);

  const day = 86400;
  const feed = remote('ACT-AMEX', 'TRN-HELD-BACK');
  feed.transactions[0].posted = POSTED - 2 * day;
  feed.transactions.push(
    { ...feed.transactions[0], id: 'TRN-ON-STATEMENT', posted: POSTED },
    { ...feed.transactions[0], id: 'TRN-NEW', posted: POSTED + day },
  );
  payload = { errors: [], accounts: [feed, remote('ACT-CIBC', 'TRN-X')] };

  for (const inserted of [1, 0]) {
    const { runs } = await syncIntegration(integration, NOW);
    const run = runs.find((r) => r.accountId === amex.id);
    assert.equal(run?.inserted, inserted);
    assert.equal(run?.skippedCovered, 1);
  }
  const rows = await Transaction.findAll({ where: { accountId: amex.id }, order: [['date', 'ASC']] });
  assert.deepEqual(
    rows.map((r) => [r.date, r.sourceReference]),
    [
      ['2026-10-12', null],
      ['2026-10-14', null],
      ['2026-10-16', 'TRN-NEW'],
    ],
  );
});
