/**
 * The review queue (RQ-1 to RQ-6).
 *
 * Phase 0 measured that only about 16% of transactions can be auto-confirmed
 * safely and roughly 28% of suggestions need correcting, so nearly everything
 * passes under the user's eye. That makes this screen the most important one in
 * the app, and speed its main design goal: every row arrives with a suggestion
 * already applied, and confirming or changing it is meant to be one keystroke.
 */

import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { Database } from '../../db/client.ts';
import {
  accountGroups,
  accounts,
  auditLog,
  envelopeGroups,
  envelopes,
  rules,
  suggestions,
  transactionMessages,
  transactions,
  txnLines,
} from '../../db/schema.ts';
import type { PurchasedItem } from '../../db/schema.ts';
import { itemsFor } from '../amazon/shipments.ts';
import { bandOf, type Band } from '../categorize/pipeline.ts';
import { cleanMessage, threadsFor, type Message } from '../transactions/thread.ts';
import { normalizePayee } from '../categorize/normalize.ts';
import {
  AlreadyReviewedError,
  setTransactionEnvelopes,
  type NewTransactionLine,
} from '../ledger/ledger.ts';

export type QueueRow = {
  id: string;
  date: string;
  /** The day of the purchase, when it was not the posting date. */
  purchasedOn: string | null;
  payeeRaw: string;
  payeeDisplay: string;
  amountCents: number;
  accountId: string;
  accountName: string;
  memo: string | null;
  /** What was bought, from the shop's own record (CA-10): Amazon's shipping email. */
  items: PurchasedItem[];
  envelopeId: string | null;
  envelopeName: string | null;
  confidence: number | null;
  reason: string | null;
  /** Which layer proposed it: a rule is a standing instruction, not a guess (CA-9). */
  layer: string | null;
  band: Band | null;
  /** Days the row has been waiting, for the age indicator (RQ-6). */
  ageDays: number;
  /** The member it was handed to for a second look, if anyone (RQ-7). */
  handedToId: string | null;
  /** Who handed it to them, so a reply goes back to the right person. */
  handedById: string | null;
  /** What the household has written about it, oldest first: notes, a handover's, replies. */
  messages: Message[];
};

/**
 * The other side of a transfer, found rather than declared.
 *
 * The importer already pairs the two halves when they arrive close enough
 * together (`transfer_half`), but a row left uncategorized does not get a second
 * chance at it - and the second statement usually turns up weeks later. So the
 * queue looks for it: an equal and opposite amount, in a different account, a few
 * days either side, still unconfirmed.
 *
 * Offered as a suggestion, never applied. Two numbers cancelling is evidence, not
 * proof - a refund the same size as a purchase looks identical from here - so the
 * pairing stays a thing a person agrees to.
 */
export type TransferCandidate = {
  /** The pending row this is about. */
  transactionId: string;
  /** The row that looks like its other half, which already exists. */
  otherId: string;
  /** The account that row sits in: where the money went, or came from. */
  accountId: string;
  accountName: string;
  otherDate: string;
  otherPayee: string;
};

/** How far apart the two halves of one transfer may be dated (FR-5). */
const TRANSFER_WINDOW_DAYS = 6;

export async function transferCandidates(
  db: Database,
  options: { importBatchId?: string } = {},
): Promise<TransferCandidate[]> {
  const other = alias(transactions, 'other');
  const otherAccount = alias(accounts, 'other_account');

  // The same table twice under two aliases rather than a correlated subquery:
  // Drizzle leaves a column reference unqualified in a single-table query, and an
  // unqualified name that also exists inside the subquery binds there instead.
  const rows = await db
    .select({
      transactionId: transactions.id,
      otherId: other.id,
      accountId: other.accountId,
      accountName: otherAccount.name,
      otherDate: other.date,
      otherPayee: other.payeeRaw,
    })
    .from(transactions)
    .innerJoin(
      other,
      and(
        sql`${other.amountCents} = -${transactions.amountCents}`,
        sql`${other.accountId} <> ${transactions.accountId}`,
        sql`${other.id} <> ${transactions.id}`,
        sql`abs(${other.date} - ${transactions.date}) <= ${TRANSFER_WINDOW_DAYS}`,
        // Already half of something is not a candidate for being half of this.
        sql`${other.transferPairId} is null`,
        sql`${other.kind} = 'spending'`,
      )!,
    )
    .innerJoin(otherAccount, eq(otherAccount.id, other.accountId))
    .where(
      and(
        eq(transactions.status, 'pending_review'),
        eq(transactions.kind, 'spending'),
        sql`${transactions.amountCents} <> 0`,
        sql`${transactions.transferPairId} is null`,
        ...(options.importBatchId
          ? [eq(transactions.importBatchId, options.importBatchId)]
          : []),
      ),
    )
    .orderBy(asc(transactions.id), asc(other.date))
    .limit(500);

  // One suggestion per row: more than one equal-and-opposite partner means the
  // evidence is weaker, not stronger, so the nearest in time wins and the rest
  // are dropped rather than offered as a menu of guesses.
  const best = new Map<string, TransferCandidate>();
  for (const row of rows) {
    if (!best.has(row.transactionId)) best.set(row.transactionId, row);
  }
  return [...best.values()];
}

export type EnvelopeOption = {
  id: string;
  name: string;
  groupName: string;
};

/**
 * Everything awaiting review, newest first (RQ-1).
 *
 * `importBatchId` narrows it to one import, which is what the screen after an
 * import shows: the same queue, looking only at what just arrived. `handedTo`
 * narrows it to what was handed to one member (RQ-7).
 */
export async function pendingTransactions(
  db: Database,
  options: { limit?: number; importBatchId?: string; handedTo?: string } = {},
): Promise<QueueRow[]> {
  const rows = await db
    .select({
      id: transactions.id,
      date: transactions.date,
      purchasedOn: transactions.purchasedOn,
      payeeRaw: transactions.payeeRaw,
      amountCents: transactions.amountCents,
      memo: transactions.memo,
      accountId: accounts.id,
      accountName: accounts.name,
      accountGroupPosition: accountGroups.position,
      accountGroupName: accountGroups.name,
      createdAt: transactions.createdAt,
      handedToId: transactions.handedToId,
      handedById: transactions.handedById,
      // Whatever the row is currently proposing: the ledger's own line if it has
      // one, and otherwise the suggestion. Below the medium band a suggestion is
      // offered without being applied, so reading this from txn_lines alone would
      // have shown "Choose an envelope" on a row that has a perfectly good guess
      // attached to it - and reading it from the suggestion alone would have
      // thrown away a choice the user made without confirming.
      envelopeId: sql<string | null>`coalesce(${txnLines.envelopeId}, ${suggestions.envelopeId})`,
      envelopeName: envelopes.name,
      confidence: suggestions.confidence,
      reason: suggestions.reason,
      layer: suggestions.layer,
    })
    .from(transactions)
    .innerJoin(accounts, eq(transactions.accountId, accounts.id))
    .leftJoin(accountGroups, eq(accounts.groupId, accountGroups.id))
    .leftJoin(txnLines, eq(txnLines.transactionId, transactions.id))
    .leftJoin(suggestions, eq(suggestions.transactionId, transactions.id))
    .leftJoin(
      envelopes,
      sql`${envelopes.id} = coalesce(${txnLines.envelopeId}, ${suggestions.envelopeId})`,
    )
    .where(
      and(
        eq(transactions.status, 'pending_review'),
        eq(transactions.kind, 'spending'),
        ...(options.importBatchId
          ? [eq(transactions.importBatchId, options.importBatchId)]
          : []),
        ...(options.handedTo ? [eq(transactions.handedToId, options.handedTo)] : []),
      ),
    )
    // Oldest first, the order a statement reads in and the order the waiting
    // should be cleared in - and with a cap, the oldest are the ones shown. The
    // id breaks ties, so rows on one day keep their places between loads.
    .orderBy(asc(transactions.date), asc(transactions.createdAt), asc(transactions.id))
    .limit(options.limit ?? 200);

  const today = Date.now();
  const messages = await threadsFor(
    db,
    rows.map((row) => row.id),
  );
  const bought = await itemsFor(
    db,
    rows.map((row) => row.id),
  );

  // Then by account, in the order the accounts screen lists them - ungrouped
  // last - so one statement's rows read together. After the limit rather than
  // in it: sorted by account first, a busy chequing account could fill every
  // place and hide the card's oldest rows entirely. The sort is stable, so each
  // account's rows stay oldest first.
  const accountOrder = (row: (typeof rows)[number]) =>
    [
      row.accountGroupPosition ?? Number.MAX_SAFE_INTEGER,
      row.accountGroupName ?? '',
      row.accountName,
      row.accountId,
    ] as const;
  rows.sort((left, right) => {
    const a = accountOrder(left);
    const b = accountOrder(right);
    return a[0] - b[0] || a[1].localeCompare(b[1]) || a[2].localeCompare(b[2]) || a[3].localeCompare(b[3]);
  });

  return rows.map((row) => ({
    id: row.id,
    date: row.date,
    purchasedOn: row.purchasedOn,
    payeeRaw: row.payeeRaw,
    payeeDisplay: normalizePayee(row.payeeRaw).display,
    amountCents: Number(row.amountCents),
    accountId: row.accountId,
    accountName: row.accountName,
    memo: row.memo,
    items: bought.get(row.id) ?? [],
    envelopeId: row.envelopeId,
    envelopeName: row.envelopeName,
    confidence: row.confidence,
    reason: row.reason,
    layer: row.layer,
    band: row.confidence === null ? null : bandOf(row.confidence),
    ageDays: Math.floor((today - row.createdAt.getTime()) / 86_400_000),
    handedToId: row.handedToId,
    handedById: row.handedById,
    messages: messages.get(row.id) ?? [],
  }));
}

/** How many are waiting, or how many were handed to one member (RQ-7). */
export async function pendingCount(db: Database, options: { handedTo?: string } = {}): Promise<number> {
  const [row] = await db
    .select({ count: sql<string>`count(*)::bigint` })
    .from(transactions)
    .where(
      and(
        eq(transactions.status, 'pending_review'),
        eq(transactions.kind, 'spending'),
        ...(options.handedTo ? [eq(transactions.handedToId, options.handedTo)] : []),
      ),
    );
  return Number(row?.count ?? 0);
}

/**
 * Hand rows to another member for a second look (RQ-7).
 *
 * Only rows still waiting: one reviewed in the meantime is off every list
 * already, and handing it over would only send someone a notification about
 * nothing. A row already handed to someone is handed on, which is how a third
 * person gets it; there is no handing back to nobody, because the handover is
 * not a claim on the row - anyone can still review it from the full list.
 *
 * Who the member is, and that they are one, is the caller's to check: members
 * live in the home database, and this is one ledger's.
 *
 * A note goes on every row handed, rather than once for the lot, so each row
 * carries it however the rows are later reviewed or passed on.
 */
export async function handOver(
  db: Database,
  ids: string[],
  toUserId: string,
  options: { note?: string } = {},
): Promise<number> {
  if (ids.length === 0) return 0;
  const note = cleanMessage(options.note ?? '');
  // In a transaction so the audit trail says who handed it over, and the
  // handover and its note are both theirs (src/audit/actor.ts).
  return db.transaction(async (tx) => {
    const handed = await tx
      .update(transactions)
      .set({
        handedToId: toUserId,
        handedById: sql`manilla_actor_id()`,
        handedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(
        and(
          inArray(transactions.id, ids),
          eq(transactions.status, 'pending_review'),
          eq(transactions.kind, 'spending'),
        ),
      )
      .returning({ id: transactions.id });
    if (note && handed.length > 0) {
      await tx.insert(transactionMessages).values(handed.map((row) => ({ transactionId: row.id, body: note })));
    }
    return handed.length;
  });
}

/** Envelope picker options, grouped and ordered as the user arranged them. */
export async function envelopeOptions(db: Database): Promise<EnvelopeOption[]> {
  const rows = await db
    .select({
      id: envelopes.id,
      name: envelopes.name,
      groupName: envelopeGroups.name,
    })
    .from(envelopes)
    .innerJoin(envelopeGroups, eq(envelopes.groupId, envelopeGroups.id))
    .where(sql`${envelopes.archivedAt} is null`)
    .orderBy(envelopeGroups.position, envelopeGroups.name, envelopes.name);

  return rows;
}

/**
 * Confirm rows as they stand (RQ-2). A row with no envelope cannot be
 * confirmed: confirming would assert an answer nobody has given.
 */
export async function confirmTransactions(db: Database, ids: string[]): Promise<number> {
  if (ids.length === 0) return 0;

  const assigned = await db
    .select({ id: transactions.id })
    .from(transactions)
    .innerJoin(txnLines, eq(txnLines.transactionId, transactions.id))
    .where(inArray(transactions.id, ids));

  const confirmable = [...new Set(assigned.map((row) => row.id))];
  if (confirmable.length === 0) return 0;

  // Together, and in a transaction so the audit trail can say who confirmed
  // them (src/audit/actor.ts).
  await db.transaction(async (tx) => {
    await tx
      .update(transactions)
      .set({ status: 'confirmed', updatedAt: new Date() })
      .where(inArray(transactions.id, confirmable));

    // Record what was accepted, so suggestion accuracy stays measurable.
    // A split has several lines; the first is enough here, because a suggestion
    // only ever proposes a single envelope.
    await tx
      .update(suggestions)
      .set({
        acceptedEnvelopeId: sql`(
          select l.envelope_id from txn_lines l
          where l.transaction_id = ${suggestions.transactionId}
          limit 1
        )`,
      })
      .where(inArray(suggestions.transactionId, confirmable));
  });

  return confirmable.length;
}

/**
 * Every pending row whose suggestion is in the auto-confirmable band.
 *
 * No screen calls this: the queue asks you to look at each row rather than
 * offering to settle a batch unseen, which is what the measurement actually
 * supports - 0.95 auto-confirms about 16% of transactions, so a bulk button was
 * always going to leave most of the work still to do. It stays because "which of
 * these would a machine bet on" is a question the accuracy report may want.
 */
export async function highConfidenceIds(db: Database): Promise<string[]> {
  const rows = await pendingTransactions(db, { limit: 1000 });
  return rows.filter((row) => row.band === 'high' && row.envelopeId).map((row) => row.id);
}

export type ReviewDecision =
  | {
      transactionId: string;
      envelopeId: string;
      /** CA-2: turn this decision into a standing rule for the payee. */
      createRule?: boolean;
    }
  | {
      transactionId: string;
      /**
       * Split across envelopes (FR-4), signed like the transaction. No rule:
       * a rule names one envelope, and a split is about this purchase, not
       * every purchase from the payee.
       */
      lines: NewTransactionLine[];
    };

export type ReviewResult = {
  confirmed: number;
  /** Rows that could not be saved, so a partial save is reported rather than hidden. */
  failed: {
    transactionId: string;
    error: string;
    /** Someone else got there first: off the queue, not still waiting. */
    alreadyReviewed?: true;
  }[];
};

/**
 * Save a sitting's worth of decisions (RQ-2, RQ-3, RQ-5).
 *
 * The queue is a staging area: you go down the list marking rows, and nothing is
 * written until you save. That is a different bargain from confirming each row as
 * you touch it - you can change your mind about the fourth one after seeing the
 * ninth, and a half-finished sitting leaves the ledger exactly as it was.
 *
 * Each decision is applied on its own rather than inside one transaction, and
 * whatever fails is named. One row failing - an envelope archived in another tab,
 * say - should not throw away twelve good decisions, and silently succeeding at
 * eleven of twelve would be worse than either.
 *
 * A row someone else reviewed after this queue was loaded is one of those
 * failures, not a second answer laid over the first (#18). Staging is what makes
 * one person's sitting safe, and with two people it is exactly what would let the
 * later save replace the earlier one unseen. The first answer stands, and the
 * refusal says whose it was.
 */
export async function saveReview(
  db: Database,
  decisions: ReviewDecision[],
): Promise<ReviewResult> {
  const failed: ReviewResult['failed'] = [];
  let confirmed = 0;

  for (const decision of decisions) {
    try {
      if ('lines' in decision) {
        // No lines would confirm the row with nothing assigned, which is not
        // a decision about where the money went.
        if (decision.lines.length === 0) throw new Error('A split needs at least one envelope');
        await setTransactionEnvelopes(db, decision.transactionId, decision.lines, {
          confirm: true,
          onlyIfPending: true,
        });
      } else {
        await recategorize(db, {
          transactionId: decision.transactionId,
          envelopeId: decision.envelopeId,
          confirm: true,
          onlyIfPending: true,
          ...(decision.createRule ? { createRule: true } : {}),
        });
      }
      confirmed += 1;
    } catch (error) {
      failed.push(
        error instanceof AlreadyReviewedError
          ? {
              transactionId: decision.transactionId,
              error: await alreadyReviewed(db, decision.transactionId),
              alreadyReviewed: true,
            }
          : {
              transactionId: decision.transactionId,
              error: error instanceof Error ? error.message : String(error),
            },
      );
    }
  }

  return { confirmed, failed };
}

/** "Shell was already reviewed by Alex", from the confirmation's trail entry. */
async function alreadyReviewed(db: Database, transactionId: string): Promise<string> {
  const [row] = await db
    .select({ payee: transactions.payeeRaw })
    .from(transactions)
    .where(eq(transactions.id, transactionId));
  const [entry] = await db
    .select({ who: auditLog.actorName })
    .from(auditLog)
    .where(
      and(
        eq(auditLog.tableName, 'transactions'),
        eq(auditLog.rowId, transactionId),
        sql`${auditLog.after} ->> 'status' = 'confirmed'`,
      ),
    )
    .orderBy(desc(auditLog.id))
    .limit(1);
  // As the queue shows it, so the refusal names the row the person is looking at.
  const what = row ? normalizePayee(row.payee).display : 'That transaction';
  return entry?.who
    ? `${what} was already reviewed by ${entry.who}, so their choice stands`
    : `${what} was already reviewed, so that choice stands`;
}

export type Recategorization = {
  transactionId: string;
  envelopeId: string;
  confirm?: boolean;
  /** Refuse a row that is no longer waiting for review (see `saveReview`). */
  onlyIfPending?: boolean;
  /** CA-2: turn this correction into a standing rule in one click. */
  createRule?: boolean;
};

/** Change a row's envelope, optionally confirming and learning from it (RQ-3, RQ-5). */
export async function recategorize(db: Database, input: Recategorization): Promise<void> {
  const [transaction] = await db
    .select({ amountCents: transactions.amountCents, payeeKey: transactions.payeeKey })
    .from(transactions)
    .where(eq(transactions.id, input.transactionId))
    .limit(1);

  if (!transaction) throw new Error(`No such transaction: ${input.transactionId}`);

  await setTransactionEnvelopes(
    db,
    input.transactionId,
    [{ envelopeId: input.envelopeId, amountCents: Number(transaction.amountCents) }],
    { confirm: input.confirm ?? true, onlyIfPending: input.onlyIfPending ?? false },
  );

  if (input.createRule && transaction.payeeKey) {
    await db
      .insert(rules)
      .values({ contains: transaction.payeeKey, envelopeId: input.envelopeId })
      .onConflictDoNothing();
  }
}

/**
 * Join two rows that are the two halves of one transfer (FR-5).
 *
 * This is not `convertToTransfer`, and the difference matters. That one takes a
 * single row and *writes* the other side, because there is no other side yet.
 * Here both sides already exist - the bank sent two statements - so writing a
 * third would leave the money leaving one account twice.
 *
 * Both rows lose their envelope lines, because a transfer is not spending and
 * never was, and both are confirmed: pairing them is the decision.
 */
export async function pairTransferHalves(
  db: Database,
  firstId: string,
  secondId: string,
): Promise<void> {
  const rows = await db
    .select({
      id: transactions.id,
      accountId: transactions.accountId,
      amountCents: transactions.amountCents,
      transferPairId: transactions.transferPairId,
    })
    .from(transactions)
    .where(inArray(transactions.id, [firstId, secondId]));

  if (rows.length !== 2) throw new Error('Both halves of a transfer have to exist to pair them');
  const [first, second] = rows as [(typeof rows)[number], (typeof rows)[number]];

  if (first.transferPairId || second.transferPairId) {
    throw new Error('One of those is already half of a transfer');
  }
  if (first.accountId === second.accountId) {
    throw new Error('A transfer moves money between two different accounts');
  }
  if (Number(first.amountCents) + Number(second.amountCents) !== 0) {
    throw new Error('Two halves of a transfer have to cancel out exactly');
  }

  const pairId = crypto.randomUUID();
  await db.transaction(async (tx) => {
    await tx.delete(txnLines).where(inArray(txnLines.transactionId, [firstId, secondId]));
    await tx
      .update(transactions)
      .set({
        kind: 'account_transfer',
        status: 'confirmed',
        transferPairId: pairId,
        updatedAt: new Date(),
      })
      .where(inArray(transactions.id, [firstId, secondId]));
  });
}

/** Split one transaction across several envelopes (FR-4). */
export async function splitTransaction(
  db: Database,
  transactionId: string,
  parts: { envelopeId: string; amountCents: number }[],
  options: { confirm?: boolean } = {},
): Promise<void> {
  await setTransactionEnvelopes(db, transactionId, parts, {
    confirm: options.confirm ?? true,
  });
}
