/**
 * Shared fixture for visibility tests: ONE household with two ordinary
 * members, Alice and Bob, so a test can put a row in Bob's private data and
 * assert Alice never receives it.
 *
 * `seedHousehold.ts` seeds a household with a single member, which cannot
 * express that case.
 */
import crypto from 'crypto';

type Visibility = 'shared' | 'private';

export type TwoMemberHousehold = {
  householdId: number;
  alice: { userId: number; token: string };
  bob: { userId: number; token: string };
};

async function seedMember(
  householdId: number,
  name: string,
  role: string,
): Promise<{ userId: number; token: string }> {
  const models = await import('../../src/models');
  const { hashToken } = await import('../../src/auth/password');
  const user = await models.User.create({
    email: `${name.toLowerCase()}-${crypto.randomBytes(4).toString('hex')}@test.local`,
    displayName: name,
    globalRole: 'user',
    passwordHash: 'x',
    passwordSalt: 'x',
    passwordParams: 'x',
  } as never);
  await models.HouseholdMember.create({ householdId, userId: user.id, role } as never);
  const token = crypto.randomBytes(32).toString('hex');
  await models.Session.create({
    userId: user.id,
    tokenHash: hashToken(token),
    expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
  } as never);
  return { userId: user.id, token };
}

export async function seedTwoMemberHousehold(): Promise<TwoMemberHousehold> {
  const models = await import('../../src/models');
  const household = await models.Household.create({ name: 'Alice and Bob' } as never);
  return {
    householdId: household.id,
    alice: await seedMember(household.id, 'Alice', 'member'),
    bob: await seedMember(household.id, 'Bob', 'owner'),
  };
}

export async function seedMemberAccount(args: {
  householdId: number;
  ownerUserId: number;
  visibility: Visibility;
  name: string;
  accountType?: string;
}): Promise<number> {
  const models = await import('../../src/models');
  const account = await models.Account.create({
    householdId: args.householdId,
    ownerUserId: args.ownerUserId,
    owner: 'me',
    visibility: args.visibility,
    name: args.name,
    accountType: args.accountType ?? 'credit',
    defaultCurrency: 'CAD',
    shortCode: crypto.randomBytes(4).toString('hex'),
  } as never);
  return account.id;
}

/** Seed one transaction. `amount` is signed: negative = spend. */
export async function seedMemberTxn(args: {
  householdId: number;
  accountId: number;
  createdByUserId: number | null;
  visibility: Visibility;
  date: string;
  amount: number;
  merchant?: string;
  category?: string | null;
  overrides?: Record<string, unknown>;
}): Promise<number> {
  const models = await import('../../src/models');
  const merchant = args.merchant ?? 'Somewhere';
  const txn = await models.Transaction.create({
    householdId: args.householdId,
    accountId: args.accountId,
    createdByUserId: args.createdByUserId,
    visibility: args.visibility,
    ownershipType: 'me',
    importBatch: 'two-member-fixture',
    date: args.date,
    merchantRaw: merchant,
    merchantClean: merchant,
    amount: args.amount.toFixed(4),
    currency: 'CAD',
    txnType: 'purchase',
    finalCategory: args.category === undefined ? 'Shopping' : args.category,
    finalBusiness: false,
    finalSplitType: 'me',
    reviewFlag: false,
    sourceRowFingerprint: crypto.randomBytes(16).toString('hex'),
    sourceIdentityFingerprint: crypto.randomBytes(16).toString('hex'),
    ...args.overrides,
  } as never);
  return txn.id;
}
