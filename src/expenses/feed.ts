/**
 * Work expenses for Quire, the business's bookkeeping app (FR-40).
 *
 * The household pays most of the business's expenses on a personal card and
 * puts them in a work envelope. Quire pulls them from here as draft expenses,
 * matches them to the receipts it already has, and keeps its own categories,
 * sales tax and receipts. Manilla only says what the bank and the household
 * know: when, who, how much, on what card, what Amazon shipped, and whether
 * someone has reviewed it.
 *
 * The format was agreed with Quire: `manilla-expenses` version 1, integer
 * cents, `YYYY-MM-DD` days, stable ids, and removed expenses kept in the feed
 * (with `removed` and `removedAt`) so a reader asking for changes since a time
 * can tell a removed expense from an unchanged one.
 */

import { and, eq, gt, gte, inArray, isNull, or, sql } from 'drizzle-orm';
import type { Database } from '../../db/client.ts';
import { accounts, appSettings, envelopes, expenseFeed, purchaseItems, transactions, txnLines } from '../../db/schema.ts';
import { normalizePayee } from '../categorize/normalize.ts';
import { addDays } from '../budget/month.ts';

export const FORMAT = 'manilla-expenses';
export const VERSION = 1;

const SETTINGS_KEY = 'expense_export';

export type ExpenseSettings = {
  /** The work envelopes, by ledger. */
  envelopes: { ledger: string; envelopeId: string }[];
  /** Expenses before this day are left out, so a reader doesn't get years of history. */
  fromDay: string;
};

export type Expense = {
  id: string;
  day: string;
  postedDay: string;
  payee: string;
  supplier: string;
  /** Positive for spending, negative for a refund. */
  amountCents: number;
  currency: 'CAD';
  account: string;
  memo: string;
  items: { name: string; quantity: number; priceCents: number }[];
  reviewed: boolean;
  /**
   * `transfer` is money moved in from the household's own accounts, such as
   * the business paying back what it owes, so it is neither an expense nor a
   * refund. Readers that predate this field treat its absence as `expense`.
   */
  kind: 'expense' | 'transfer';
};

export type FeedEntry = Expense & { updatedAt: string; removed: boolean; removedAt: string | null };

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export class ExpenseSettingsError extends Error {}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

export function parseExpenseSettings(value: unknown): ExpenseSettings {
  const input = (value ?? {}) as Record<string, unknown>;
  const list = Array.isArray(input.envelopes) ? input.envelopes : [];
  const chosen = list.map((entry) => {
    const item = (entry ?? {}) as Record<string, unknown>;
    if (typeof item.ledger !== 'string' || typeof item.envelopeId !== 'string' || !item.ledger || !item.envelopeId) {
      throw new ExpenseSettingsError('One of those envelopes can’t be read.');
    }
    return { ledger: item.ledger, envelopeId: item.envelopeId };
  });
  if (typeof input.fromDay !== 'string' || !DAY.test(input.fromDay)) {
    throw new ExpenseSettingsError('Choose the day to share expenses from.');
  }
  return { envelopes: chosen, fromDay: input.fromDay };
}

export async function readExpenseSettings(home: Database): Promise<ExpenseSettings | null> {
  const [row] = await home.select({ value: appSettings.value }).from(appSettings).where(eq(appSettings.key, SETTINGS_KEY));
  if (!row) return null;
  try {
    return parseExpenseSettings(JSON.parse(row.value));
  } catch {
    return null;
  }
}

export async function saveExpenseSettings(home: Database, settings: ExpenseSettings): Promise<void> {
  const value = JSON.stringify(settings);
  await home
    .insert(appSettings)
    .values({ key: SETTINGS_KEY, value })
    .onConflictDoUpdate({ target: appSettings.key, set: { value, updatedAt: new Date() } });
}

// ---------------------------------------------------------------------------
// What the ledgers say now
// ---------------------------------------------------------------------------

/**
 * The work expenses in one ledger as they stand: one per transaction and work
 * envelope, the sum of that transaction's lines in it. A split purchase with
 * part in a work envelope is an expense of that part only.
 */
export async function currentExpenses(
  ledger: Database,
  envelopeIds: string[],
  fromDay: string,
): Promise<Expense[]> {
  if (envelopeIds.length === 0) return [];
  const rows = await ledger
    .select({
      transactionId: transactions.id,
      envelopeId: txnLines.envelopeId,
      date: transactions.date,
      purchasedOn: transactions.purchasedOn,
      payeeRaw: transactions.payeeRaw,
      memo: transactions.memo,
      status: transactions.status,
      account: accounts.name,
      accountKind: accounts.kind,
      payeeKey: transactions.payeeKey,
      amountCents: sql<string>`sum(${txnLines.amountCents})`,
    })
    .from(txnLines)
    .innerJoin(transactions, eq(transactions.id, txnLines.transactionId))
    .innerJoin(accounts, eq(accounts.id, transactions.accountId))
    .innerJoin(envelopes, eq(envelopes.id, txnLines.envelopeId))
    .where(
      and(
        inArray(txnLines.envelopeId, envelopeIds),
        eq(transactions.kind, 'spending'),
        gte(sql`coalesce(${transactions.purchasedOn}, ${transactions.date})`, fromDay),
      ),
    )
    .groupBy(
      transactions.id,
      txnLines.envelopeId,
      transactions.date,
      transactions.purchasedOn,
      transactions.payeeRaw,
      transactions.memo,
      transactions.status,
      accounts.name,
      accounts.kind,
      transactions.payeeKey,
    );

  const ids = [...new Set(rows.map((row) => row.transactionId))];
  const items = ids.length
    ? await ledger
        .select({ transactionId: purchaseItems.transactionId, items: purchaseItems.items })
        .from(purchaseItems)
        .where(inArray(purchaseItems.transactionId, ids))
    : [];
  const itemsOf = new Map(items.map((row) => [row.transactionId, row.items]));

  const expenses = rows
    .map((row) => ({
      id: `${row.transactionId}:${row.envelopeId}`,
      day: row.purchasedOn ?? row.date,
      postedDay: row.date,
      payee: row.payeeRaw,
      supplier: normalizePayee(row.payeeRaw).display,
      // Spending is negative in the ledger; an expense is a positive amount.
      amountCents: -Number(row.amountCents),
      currency: 'CAD' as const,
      account: row.account,
      memo: row.memo ?? '',
      items: (itemsOf.get(row.transactionId) ?? []).map((item) => ({
        name: item.name,
        quantity: item.quantity,
        priceCents: item.priceCents,
      })),
      reviewed: row.status === 'confirmed',
      payeeKey: row.payeeKey,
      onCard: row.accountKind === 'credit_card',
    }))
    .filter((expense) => expense.amountCents !== 0);

  return expenses
    .map(({ payeeKey, onCard, ...expense }): Expense => ({
      ...expense,
      kind: kindOf({ ...expense, payeeKey, onCard }, expenses),
    }))
    .sort((a, b) => a.day.localeCompare(b.day) || a.id.localeCompare(b.id));
}

/** How far back a refund can be from the purchase it refunds. */
const REFUND_DAYS = 120;

type Classifiable = { id: string; day: string; amountCents: number; payeeKey: string; onCard: boolean };

/**
 * Whether money coming into a work envelope is a refund or a transfer in.
 *
 * Spending is always an expense. Money in is a refund when it pays back an
 * earlier work expense from the same payee, no larger than it, within
 * `REFUND_DAYS`. Otherwise it goes by where it landed: a card credit is a
 * refund (card payments aren't in envelopes), and money arriving in chequing
 * or savings is a transfer in, since that's how the business pays back what
 * it owes. Matching first means a refund that lands in chequing by e-transfer
 * is still a refund when the purchase was a work expense.
 */
export function kindOf(item: Classifiable, all: Classifiable[]): Expense['kind'] {
  if (item.amountCents > 0) return 'expense';
  const earliest = addDays(item.day, -REFUND_DAYS);
  const refunds = all.some(
    (other) =>
      other.id !== item.id &&
      other.amountCents >= -item.amountCents &&
      other.payeeKey === item.payeeKey &&
      other.day <= item.day &&
      other.day >= earliest,
  );
  if (refunds || item.onCard) return 'expense';
  return 'transfer';
}

// ---------------------------------------------------------------------------
// The feed
// ---------------------------------------------------------------------------

/** Field order fixed, so comparing two snapshots is comparing two strings. */
function snapshot(expense: Expense): string {
  return JSON.stringify(expense, Object.keys(expense).sort());
}

/**
 * Bring the feed up to date with what the ledgers say now: new and changed
 * expenses get a new `updated_at`, and ones no longer there are marked removed.
 * One ledger at a time, so a ledger that wasn't read can't have its expenses
 * marked removed.
 */
export async function refreshFeed(
  home: Database,
  ledgerKey: string,
  current: Expense[],
  now: Date = new Date(),
): Promise<{ changed: number; removed: number }> {
  return home.transaction(async (tx) => {
    const known = await tx.select().from(expenseFeed).where(eq(expenseFeed.ledger, ledgerKey));
    const byId = new Map(known.map((row) => [row.id, row]));
    const seen = new Set<string>();
    let changed = 0;

    for (const expense of current) {
      seen.add(expense.id);
      const before = byId.get(expense.id);
      if (before && before.removedAt === null && snapshot(before.data as Expense) === snapshot(expense)) continue;
      changed += 1;
      await tx
        .insert(expenseFeed)
        .values({ id: expense.id, ledger: ledgerKey, data: expense, updatedAt: now, removedAt: null })
        .onConflictDoUpdate({ target: expenseFeed.id, set: { ledger: ledgerKey, data: expense, updatedAt: now, removedAt: null } });
    }

    const gone = known.filter((row) => row.removedAt === null && !seen.has(row.id)).map((row) => row.id);
    if (gone.length > 0) {
      await tx.update(expenseFeed).set({ removedAt: now, updatedAt: now }).where(inArray(expenseFeed.id, gone));
    }
    return { changed, removed: gone.length };
  });
}

/**
 * Mark removed every expense of a ledger that is no longer a work-expense
 * ledger at all, since `refreshFeed` only ever looks at the ledgers it is given.
 */
export async function retireLedgers(home: Database, keep: string[], now: Date = new Date()): Promise<void> {
  const keepClause = keep.length ? sql`${expenseFeed.ledger} not in (${sql.join(keep.map((key) => sql`${key}`), sql`, `)})` : sql`true`;
  await home.update(expenseFeed).set({ removedAt: now, updatedAt: now }).where(and(isNull(expenseFeed.removedAt), keepClause));
}

/**
 * The feed: everything changed or removed after `since`, or, without it, every
 * expense not removed.
 */
export async function readFeed(home: Database, since: Date | null): Promise<FeedEntry[]> {
  const rows = await home
    .select()
    .from(expenseFeed)
    .where(since ? or(gt(expenseFeed.updatedAt, since), gt(expenseFeed.removedAt, since)) : isNull(expenseFeed.removedAt));
  return rows
    .map((row) => ({
      ...(row.data as Expense),
      updatedAt: row.updatedAt.toISOString(),
      removed: row.removedAt !== null,
      removedAt: row.removedAt?.toISOString() ?? null,
    }))
    .sort((a, b) => a.day.localeCompare(b.day) || a.id.localeCompare(b.id));
}

export function feedDocument(entries: FeedEntry[], exportedAt: Date = new Date()) {
  return { format: FORMAT, version: VERSION, exportedAt: exportedAt.toISOString(), expenses: entries };
}
