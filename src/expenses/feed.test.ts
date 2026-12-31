import { test, before, beforeEach, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import type { Database } from '../../db/client.ts';
import { purchaseItems } from '../../db/schema.ts';
import { openAccount, recordTransaction } from '../ledger/ledger.ts';
import { closeDb, databaseAvailable, seedEnvelopes, setupTestDb, truncateAll, type Fixture } from '../ledger/testdb.ts';
import { recategorize } from '../queue/queue.ts';
import { currentExpenses, kindOf, parseExpenseSettings, readFeed, refreshFeed, retireLedgers, ExpenseSettingsError } from './feed.ts';
import { expenseTokenFromEnv } from './run.ts';

describe('the expense feed settings and token', () => {
  test('a day to share from is required, and envelopes have to name a ledger', () => {
    assert.deepEqual(parseExpenseSettings({ fromDay: '2026-01-01', envelopes: [{ ledger: 'home', envelopeId: 'e' }] }), {
      fromDay: '2026-01-01',
      envelopes: [{ ledger: 'home', envelopeId: 'e' }],
    });
    assert.throws(() => parseExpenseSettings({ envelopes: [] }), ExpenseSettingsError);
    assert.throws(() => parseExpenseSettings({ fromDay: '2026-01-01', envelopes: [{ envelopeId: 'e' }] }), ExpenseSettingsError);
  });

  test('the token has to be long enough to be one', () => {
    assert.equal(expenseTokenFromEnv({}), null);
    assert.equal(expenseTokenFromEnv({ MANILLA_EXPENSE_TOKEN: 'short' }), null);
    assert.equal(expenseTokenFromEnv({ MANILLA_EXPENSE_TOKEN: ` ${'a'.repeat(40)} ` }), 'a'.repeat(40));
  });
});

describe('telling a refund from a transfer in', () => {
  const item = (id: string, day: string, amountCents: number, payeeKey: string, onCard = false) => ({ id, day, amountCents, payeeKey, onCard });
  const bought = item('a', '2026-03-01', 5000, 'AMZN MKTP', true);

  test('spending is an expense', () => {
    assert.equal(kindOf(bought, [bought]), 'expense');
  });

  test('money in that pays back an earlier work expense is a refund, wherever it lands', () => {
    const partial = item('b', '2026-03-20', -2000, 'AMZN MKTP');
    assert.equal(kindOf(partial, [bought, partial]), 'expense');
  });

  test('a refund has to be from the same payee, no larger, and not too long after', () => {
    for (const other of [
      item('b', '2026-03-20', -2000, 'TFR-FR'),
      item('b', '2026-03-20', -6000, 'AMZN MKTP'),
      item('b', '2026-08-01', -2000, 'AMZN MKTP'),
      item('b', '2026-02-20', -2000, 'AMZN MKTP'),
    ]) {
      assert.equal(kindOf(other, [bought, other]), 'transfer', JSON.stringify(other));
    }
  });

  test('otherwise a card credit is a refund and money into chequing is a transfer in', () => {
    const credit = item('b', '2026-03-20', -2000, 'SOMEWHERE', true);
    const tfr = item('c', '2026-03-20', -72258, 'TFR-FR');
    assert.equal(kindOf(credit, [credit]), 'expense');
    assert.equal(kindOf(tfr, [tfr]), 'transfer');
  });
});

const available = await databaseAvailable();

describe(
  'work expenses for Quire (FR-40)',
  { skip: available ? false : 'No Postgres reachable; run `docker compose up -d db`' },
  () => {
    let db: Database;
    let visa: string;
    let envelopes: Fixture;
    // Gas stands in for the work envelope.
    const work = () => [envelopes.gasId];

    before(async () => {
      db = await setupTestDb('expenses');
    });

    beforeEach(async () => {
      await truncateAll(db);
      envelopes = await seedEnvelopes(db);
      visa = await openAccount(db, { name: 'Visa', kind: 'credit_card' });
    });

    after(async () => {
      await closeDb(db);
    });

    const spend = (amountCents: number, envelopeId: string, date = '2026-12-03', payeeRaw = 'DKC*DIGI-KEY CORP') =>
      recordTransaction(db, {
        accountId: visa,
        date,
        amountCents,
        payeeRaw,
        source: 'bank_sync',
        status: 'pending_review',
        lines: [{ envelopeId, amountCents }],
      });

    test('an expense is the part of a transaction in a work envelope, positive, with what Amazon shipped', async () => {
      const digikey = await spend(-21261, envelopes.gasId);
      await spend(-5000, envelopes.groceriesId, '2026-12-03', 'ZEHRS');
      const split = await recordTransaction(db, {
        accountId: visa,
        date: '2026-12-04',
        amountCents: -10000,
        payeeRaw: 'AMZN Mktp CA*9S75S99E3',
        source: 'bank_sync',
        status: 'confirmed',
        lines: [
          { envelopeId: envelopes.gasId, amountCents: -6000 },
          { envelopeId: envelopes.groceriesId, amountCents: -4000 },
        ],
      });
      await db.transaction((tx) =>
        tx.insert(purchaseItems).values({
          transactionId: split,
          source: 'amazon',
          reference: '702-0000000-0000000',
          items: [{ name: 'USB cable', quantity: 2, priceCents: 3000 }],
        }),
      );
      await spend(1500, envelopes.gasId, '2026-12-05', 'DKC*DIGI-KEY CORP');
      await spend(-999, envelopes.gasId, '2025-12-31', 'OLD');

      const expenses = await currentExpenses(db, work(), '2026-01-01');
      assert.deepEqual(
        expenses.map((expense) => [expense.amountCents, expense.reviewed, expense.items.length, expense.kind]),
        [
          [21261, false, 0, 'expense'],
          [6000, true, 1, 'expense'],
          [-1500, false, 0, 'expense'],
        ],
        'its part of the split, the refund negative, nothing before the day',
      );
      assert.equal(expenses[0]!.id, `${digikey}:${envelopes.gasId}`);
      assert.equal(expenses[0]!.account, 'Visa');
      assert.ok(expenses[0]!.supplier, 'a cleaned-up name beside the raw payee');
    });

    test('the feed says what changed since a time, and keeps what was removed', async () => {
      const first = await spend(-21261, envelopes.gasId);
      const second = await spend(-4034, envelopes.gasId, '2026-12-02', 'MICROSOFT');
      const t0 = new Date('2026-12-10T00:00:00Z');
      await refreshFeed(db, 'home', await currentExpenses(db, work(), '2026-01-01'), t0);
      assert.equal((await readFeed(db, null)).length, 2);

      // Nothing changed: nothing new since then.
      const t1 = new Date('2026-12-11T00:00:00Z');
      assert.deepEqual(await refreshFeed(db, 'home', await currentExpenses(db, work(), '2026-01-01'), t1), { changed: 0, removed: 0 });
      assert.deepEqual(await readFeed(db, t0), []);

      // One reviewed, one moved out of the work envelope.
      await recategorize(db, { transactionId: first, envelopeId: envelopes.gasId, confirm: true });
      await recategorize(db, { transactionId: second, envelopeId: envelopes.groceriesId });
      const t2 = new Date('2026-12-12T00:00:00Z');
      assert.deepEqual(await refreshFeed(db, 'home', await currentExpenses(db, work(), '2026-01-01'), t2), { changed: 1, removed: 1 });

      const since = await readFeed(db, t1);
      assert.deepEqual(
        since.map((entry) => [entry.payee, entry.reviewed, entry.removed]),
        [
          ['MICROSOFT', false, true],
          ['DKC*DIGI-KEY CORP', true, false],
        ],
      );
      assert.equal(since[0]!.removedAt, t2.toISOString());
      assert.equal((await readFeed(db, null)).length, 1, 'without since, only what is still there');

      // Moved back: it comes back, not removed.
      await recategorize(db, { transactionId: second, envelopeId: envelopes.gasId });
      await refreshFeed(db, 'home', await currentExpenses(db, work(), '2026-01-01'), new Date('2026-12-13T00:00:00Z'));
      assert.equal((await readFeed(db, null)).length, 2);
    });

    test('a ledger no longer shared has its expenses marked removed', async () => {
      await spend(-21261, envelopes.gasId);
      await refreshFeed(db, 'home', await currentExpenses(db, work(), '2026-01-01'));
      await retireLedgers(db, []);
      assert.deepEqual(await readFeed(db, null), []);
    });
  },
);
