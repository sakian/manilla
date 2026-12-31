import { test, before, beforeEach, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { sql } from 'drizzle-orm';
import type { Database } from '../../db/client.ts';
import { invoicePayments } from '../../db/schema.ts';
import { openAccount, recordTransaction } from '../ledger/ledger.ts';
import { closeDb, databaseAvailable, seedEnvelopes, setupTestDb, truncateAll } from '../ledger/testdb.ts';
import { readInvoiceExport, type InvoiceExport } from './format.ts';
import { splitPayments, type SplitSettings } from './split.ts';
import {
  attachPayments,
  importInvoices,
  offeredPayments,
  outstandingInvoices,
  pairPayments,
  parseSplitSettings,
  settlePayments,
  SplitSettingsError,
} from './store.ts';

const sample = readFileSync(new URL('../../data/samples/quire-invoices.json', import.meta.url), 'utf8');

function sampleExport(): InvoiceExport {
  const read = readInvoiceExport(sample);
  assert.ok(read.ok);
  return read.export;
}

/** The sample with one invoice changed, as Quire would send it. */
function changed(edit: (invoices: any[]) => void): string {
  const data = JSON.parse(sample);
  edit(data.invoices);
  return JSON.stringify(data);
}

describe('reading the invoice export from Quire', () => {
  test('the sample reads whole', () => {
    const read = readInvoiceExport(sample);
    assert.ok(read.ok);
    assert.equal(read.export.invoices.length, 4);
    assert.deepEqual(read.refused, []);
    const partial = read.export.invoices.find((invoice) => invoice.number === '2026103')!;
    assert.equal(partial.status, 'outstanding');
    assert.equal(partial.payments[0]!.taxes[0]!.amountCents, 37965);
  });

  test('another format or version is refused whole', () => {
    assert.equal(readInvoiceExport('not json').ok, false);
    assert.equal(readInvoiceExport(JSON.stringify({ format: 'something-else', version: 1 })).ok, false);
    const later = readInvoiceExport(JSON.stringify({ ...JSON.parse(sample), version: 2 }));
    assert.ok(!later.ok);
    assert.match(later.reason, /version 2/);
  });

  test('an invoice that does not add up is refused on its own, by number', () => {
    const read = readInvoiceExport(
      changed((invoices) => {
        invoices[0].totalCents += 1;
      }),
    );
    assert.ok(read.ok);
    assert.equal(read.export.invoices.length, 3);
    assert.deepEqual(read.refused.map((entry) => entry.number), ['2026101']);
  });

  test("a paid-off invoice's tax shares have to add up to its tax", () => {
    const read = readInvoiceExport(
      changed((invoices) => {
        invoices[0].payments[0].taxes[0].amountCents -= 1;
      }),
    );
    assert.ok(read.ok);
    assert.deepEqual(read.refused.map((entry) => entry.number), ['2026101']);
    assert.match(read.refused[0]!.reason, /doesn’t add up/);
  });

  test('a void invoice reads as void whatever its state', () => {
    const read = readInvoiceExport(
      changed((invoices) => {
        invoices[2].status = 'void';
      }),
    );
    assert.ok(read.ok);
    assert.equal(read.export.invoices.find((invoice) => invoice.number === '2026103')!.status, 'void');
  });
});

describe('splitting a payment between the business envelopes', () => {
  const settings: SplitSettings = {
    ledger: 'business',
    salesTaxEnvelopeId: 'hst',
    incomeTaxEnvelopeId: 'tax',
    incomeTaxPpm: 350_000,
    expensesEnvelopeId: 'expenses',
    expensesPpm: 100_000,
    largeExpensesEnvelopeId: 'large',
    largeExpensesMonthlyCents: 60_000,
    remainderEnvelopeId: 'pay',
  };

  test('sales tax first, then income tax on the rest, then expenses, then pay', () => {
    // $3,721.16 with $428.10 HST in it: the spreadsheet's figures at 35%.
    const split = splitPayments([{ id: 'p', amountCents: 372116, salesTaxCents: 42810 }], settings, 60_000);
    assert.deepEqual(split.payments[0], {
      id: 'p',
      salesTaxCents: 42810,
      incomeTaxCents: 115257,
      expensesCents: 21405,
      remainderCents: 192644,
    });
    assert.equal(split.largeExpensesCents, 0, 'large expenses already had its month');
    const total = [...split.byEnvelope.values()].reduce((sum, cents) => sum + cents, 0);
    assert.equal(total, 372116, 'every cent goes somewhere');
  });

  test("large expenses takes its month out of expenses, once", () => {
    const payments = [
      { id: 'a', amountCents: 1_130_000, salesTaxCents: 130_000 },
      { id: 'b', amountCents: 42_000, salesTaxCents: 2_000 },
    ];
    const first = splitPayments(payments, settings, 0);
    assert.equal(first.largeExpensesCents, 60_000);
    assert.equal(first.byEnvelope.get('large'), 60_000);
    const expenses = first.payments.reduce((sum, payment) => sum + payment.expensesCents, 0);
    assert.equal(first.byEnvelope.get('expenses'), expenses - 60_000);

    assert.equal(splitPayments(payments, settings, 20_000).largeExpensesCents, 40_000, 'the rest of the month');
    assert.equal(splitPayments([{ id: 'c', amountCents: 11_300, salesTaxCents: 1_300 }], settings, 0).largeExpensesCents, 650, 'no more than expenses had');
  });
});

describe('matching a payment to the deposit that brought it in', () => {
  const payment = (id: string, amountCents: number, day = '2026-12-18') => ({ id, day, amountCents });
  const deposit = (id: string, amountCents: number, date = '2026-12-18') => ({ id, date, amountCents });

  test('the same amount within a few days is the deposit', () => {
    assert.deepEqual(pairPayments([payment('p', 100)], [deposit('d', 100, '2026-12-21')]), [{ paymentId: 'p', transactionId: 'd' }]);
    assert.deepEqual(pairPayments([payment('p', 100)], [deposit('d', 100, '2026-12-27')]), [], 'too late');
    assert.deepEqual(pairPayments([payment('p', 100)], [deposit('d', 101)]), [], 'a cent out');
  });

  test('two candidates either way round match nothing', () => {
    assert.deepEqual(pairPayments([payment('p', 100)], [deposit('d1', 100), deposit('d2', 100, '2026-12-19')]), []);
    assert.deepEqual(pairPayments([payment('p1', 100), payment('p2', 100, '2026-12-19')], [deposit('d', 100)]), []);
  });
});

describe('settings for the split', () => {
  const good = {
    ledger: 'business',
    salesTaxEnvelopeId: 'hst',
    incomeTaxEnvelopeId: 'tax',
    incomeTaxPpm: 350_000,
    expensesEnvelopeId: 'expenses',
    expensesPpm: 100_000,
    largeExpensesEnvelopeId: '',
    largeExpensesMonthlyCents: 60_000,
    remainderEnvelopeId: 'pay',
  };

  test('no large expenses envelope means no monthly amount for it', () => {
    const settings = parseSplitSettings(good);
    assert.equal(settings.largeExpensesEnvelopeId, null);
    assert.equal(settings.largeExpensesMonthlyCents, 0);
  });

  test('each part needs its own envelope, and a rate between 0% and 100%', () => {
    assert.throws(() => parseSplitSettings({ ...good, remainderEnvelopeId: 'tax' }), SplitSettingsError);
    assert.throws(() => parseSplitSettings({ ...good, incomeTaxPpm: 1_500_000 }), SplitSettingsError);
    assert.throws(() => parseSplitSettings({ ...good, salesTaxEnvelopeId: '' }), SplitSettingsError);
  });
});

const available = await databaseAvailable();

describe(
  'invoices kept and matched to deposits (FR-39)',
  { skip: available ? false : 'No Postgres reachable; run `docker compose up -d db`' },
  () => {
    let db: Database;
    let chequing: string;

    before(async () => {
      db = await setupTestDb('invoices');
    });

    beforeEach(async () => {
      await truncateAll(db);
      await seedEnvelopes(db);
      chequing = await openAccount(db, { name: 'Business chequing', kind: 'chequing' });
    });

    after(async () => {
      await closeDb(db);
    });

    const deposit = (amountCents: number, date: string, payeeRaw = 'E-TRANSFER') =>
      recordTransaction(db, { accountId: chequing, date, amountCents, payeeRaw, source: 'bank_sync', status: 'pending_review' });

    test('importing twice changes nothing, and the first import settles what was already split', async () => {
      const first = await importInvoices(db, sampleExport(), { settleBefore: '2026-12-05' });
      assert.equal(first.invoices, 4);
      assert.equal(first.newPayments, 4);
      const again = await importInvoices(db, sampleExport());
      assert.equal(again.newPayments, 0);
      assert.equal(again.removedPayments, 0);

      const rows = await db.select().from(invoicePayments);
      assert.equal(rows.filter((row) => row.settledHow === 'before-import').length, 1, 'the November payment');
    });

    test('a payment matches its deposit, is offered once, and not again after it is split', async () => {
      await importInvoices(db, sampleExport(), { settleBefore: '2026-12-05' });
      await deposit(339000, '2026-12-19');
      await deposit(42000, '2026-12-20');
      await deposit(226000, '2026-11-27');
      assert.equal(await attachPayments(db, 'home', db), 2, 'the November one is already settled');

      const offered = await offeredPayments(db, 'home');
      assert.deepEqual(offered.map((payment) => payment.invoiceNumber), ['2026101', '2026102']);
      assert.equal(offered[1]!.salesTaxCents, 2000, 'GST at 5%, from the invoice');

      assert.equal(await settlePayments(db, offered.map((payment) => payment.id), 'split'), 2);
      assert.equal(await settlePayments(db, offered.map((payment) => payment.id), 'skipped'), 0, 'a second Apply settles nothing');
      assert.deepEqual(await offeredPayments(db, 'home'), []);
    });

    test('a payment removed in Quire goes, and a deleted deposit lets its payment match again', async () => {
      await importInvoices(db, sampleExport());
      const id = await deposit(339000, '2026-12-18');
      await attachPayments(db, 'home', db);
      assert.equal((await offeredPayments(db, 'home')).length, 1);

      await db.transaction((tx) => tx.execute(sql`delete from transactions where id = ${id}`));
      await attachPayments(db, 'home', db);
      assert.equal((await offeredPayments(db, 'home')).length, 0);

      const removed = await importInvoices(
        db,
        (() => {
          const read = readInvoiceExport(changed((invoices) => (invoices[0].payments = [])));
          assert.ok(read.ok);
          return read.export;
        })(),
      );
      assert.equal(removed.removedPayments, 1);
    });

    test('outstanding invoices show what is still owed', async () => {
      await importInvoices(db, sampleExport());
      const owed = await outstandingInvoices(db, '2027-01-10');
      assert.deepEqual(owed.map((invoice) => [invoice.number, invoice.balanceCents, invoice.overdue]), [['2026103', 800000, true]]);
    });
  },
);
