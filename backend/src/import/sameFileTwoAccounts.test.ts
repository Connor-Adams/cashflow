/**
 * "Already imported" is about one account.
 *
 * The check looked at the file's content alone, so a Wealthsimple activities
 * export, which covers every account and has to be imported once for each,
 * brought nothing in after the first. That format was also unreadable from the
 * normal upload: every row failed with "Missing required columns".
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { resetTestDb } from '../../test/helpers/resetTestDb';

let models: typeof import('../models/index.js');
let importCsvFile: typeof import('./runImport.js').importCsvFile;
let parseStatementFile: typeof import('./parseStatementFile.js').parseStatementFile;
let commitStatementImport: typeof import('./commitStatementImport.js').commitStatementImport;

before(async () => {
  models = await import('../models/index.js');
  await resetTestDb(models.sequelize);
  importCsvFile = (await import('./runImport.js')).importCsvFile;
  parseStatementFile = (await import('./parseStatementFile.js')).parseStatementFile;
  commitStatementImport = (await import('./commitStatementImport.js')).commitStatementImport;
});

let householdId: number;

beforeEach(async () => {
  await resetTestDb(models.sequelize);
  householdId = ((await models.Household.create({ name: 'Two accounts' } as never)) as { id: number }).id;
});

after(async () => {
  await models.sequelize.close();
});

async function account(shortCode: string, accountType: string): Promise<number> {
  const acc = await models.Account.create({
    name: `Account ${shortCode}`,
    shortCode,
    owner: 'me',
    householdId,
    defaultCurrency: 'CAD',
    accountType,
    visibility: 'private',
  } as never);
  return acc.id as number;
}

const buy = (accountId: string, date: string, symbol: string) =>
  `${date},${date},${accountId},TFSA,Trade,BUY,LONG,${symbol},${symbol} Inc,CAD,1,10,0,-10`;

/** Two rows for HQ1CAD, one for HQ2CAD, and the export's footer line. */
const ACTIVITIES = [
  'transaction_date,settlement_date,account_id,account_type,activity_type,activity_sub_type,direction,symbol,name,currency,quantity,unit_price,commission,net_cash_amount',
  buy('HQ1CAD', '2026-11-02', 'AAA'),
  buy('HQ1CAD', '2026-11-03', 'BBB'),
  buy('HQ2CAD', '2026-11-04', 'CCC'),
  '"As of 2026-12-01 10:00 GMT-05:00",,,,,,,,,,,,,',
].join('\n');

type Result = {
  inserted?: number;
  skipped?: boolean;
  reason?: string;
  message?: string;
  warnings?: string[];
  rowErrors?: number;
};

async function upload(accountId: number, text: string, fileName = 'activities-export.csv') {
  return (await importCsvFile({
    buffer: Buffer.from(text),
    fileName,
    accountId,
    householdId,
    profileId: 'auto',
  })) as Result;
}

async function symbols(accountId: number): Promise<string[]> {
  const rows = await models.InvestmentActivity.findAll({
    where: { accountId },
    include: [{ model: models.Security, as: 'security' }],
    order: [['tradeDate', 'ASC']],
  });
  return rows.map((r) => (r as unknown as { security: { symbol: string } }).security.symbol);
}

test('uploading a Wealthsimple activities export brings in the chosen account, then the next', async () => {
  const [one, two] = [await account('HQ1CAD', 'investment'), await account('HQ2CAD', 'investment')];
  const first = await upload(one, ACTIVITIES);
  assert.equal(first.inserted, 2, JSON.stringify(first));
  assert.equal(first.rowErrors, 0);
  const second = await upload(two, ACTIVITIES);
  assert.equal(second.inserted, 1, JSON.stringify(second));
  assert.deepEqual(await symbols(one), ['AAA', 'BBB']);
  assert.deepEqual(await symbols(two), ['CCC']);

  const again = await upload(one, ACTIVITIES);
  assert.equal(again.skipped, true);
  assert.equal(again.reason, 'already_imported');
});

test('an activities export with nothing for the chosen account says so', async () => {
  const other = await account('VISA', 'investment');
  const out = await upload(other, ACTIVITIES);
  assert.equal(out.skipped, true);
  assert.match(out.message ?? '', /HQ1CAD, HQ2CAD/);
  assert.match(out.message ?? '', /short code/);
  const history = await models.ImportHistory.findAll();
  assert.deepEqual(history.map((h) => h.status), ['failed']);
});

test('preview and commit: the same export for a second account is not "already imported"', async () => {
  for (const [shortCode, expected] of [
    ['HQ1CAD', 2],
    ['HQ2CAD', 1],
  ] as const) {
    const parsed = await parseStatementFile({
      buffer: Buffer.from(ACTIVITIES),
      fileName: 'activities-export.csv',
      accountId: await account(shortCode, 'investment'),
      householdId,
    });
    assert.ok(!('error' in parsed));
    const out = await commitStatementImport(parsed, null, householdId);
    assert.equal(out.insertedInvestmentActivities, expected);
    assert.doesNotMatch(out.warnings.join('\n'), /also imported/, 'one file per account is how it works');
  }
});

const CARD = 'Date,Description,Amount\n2026-11-05,LOBLAWS,-50\n';

for (const [path, load] of [
  ['CSV upload', (id: number) => upload(id, CARD, 'card.csv')],
  [
    'statement commit',
    async (id: number): Promise<Result> => {
      const parsed = await parseStatementFile({
        buffer: Buffer.from(CARD),
        fileName: 'card.csv',
        accountId: id,
        householdId,
      });
      assert.ok(!('error' in parsed));
      return commitStatementImport(parsed, null, householdId);
    },
  ],
] as const) {
  test(`${path}: a card file imported into a second account says where it went before`, async () => {
    const [visa, amex] = [await account('VISA', 'credit'), await account('AMEX', 'credit')];
    assert.equal((await load(visa)).inserted, 1);
    const out = await load(amex);
    assert.equal(out.inserted, 1);
    assert.match((out.warnings ?? []).join('\n'), /also imported into another account/);
  });
}

test('an import from before the account was recorded still counts for every account', async () => {
  const visa = await account('VISA', 'credit');
  await upload(visa, CARD, 'card.csv');
  await models.ImportHistory.update({ accountId: null }, { where: {} });
  const again = await upload(visa, CARD, 'card.csv');
  assert.equal(again.reason, 'already_imported');
});
