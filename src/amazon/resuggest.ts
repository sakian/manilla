/**
 * Asking the categorizer again once a charge says what was bought (CA-10).
 *
 * The import suggested an envelope from `AMZN Mktp CA` and an amount, which is
 * a guess at best (25% for Amazon Marketplace, docs/measurements.md). Items
 * usually arrive after that, so each newly matched charge still waiting for
 * review is asked about again, this time with what was in the box.
 *
 * Only the model reads items, so with the AI layer off there is nothing to
 * gain and nothing is asked. A rule's suggestion is never replaced (rules are
 * what someone said). The model's answer replaces the guess even when it is
 * less sure, since the guess only knew the store; the band still decides
 * whether money moves.
 */

import { and, eq, inArray } from 'drizzle-orm';
import type { Database } from '../../db/client.ts';
import { purchaseItems, suggestions, transactions } from '../../db/schema.ts';
import { buildCategorizer, type BuiltCategorizer } from '../categorize/fromDb.ts';
import { bandOf } from '../categorize/pipeline.ts';
import { replaceSuggestion } from '../ledger/ledger.ts';

type Build = (db: Database, options: { account: Database }) => Promise<Pick<BuiltCategorizer, 'categorizer' | 'ai'>>;

/** Returns how many suggestions changed. `build` is for tests, which never call the real model. */
export async function suggestFromItems(
  db: Database,
  account: Database,
  transactionIds: string[],
  build: Build = buildCategorizer,
): Promise<number> {
  if (transactionIds.length === 0) return 0;

  const rows = await db
    .select({
      id: transactions.id,
      date: transactions.date,
      payeeRaw: transactions.payeeRaw,
      amountCents: transactions.amountCents,
      accountId: transactions.accountId,
      memo: transactions.memo,
      items: purchaseItems.items,
      envelopeId: suggestions.envelopeId,
      layer: suggestions.layer,
      confidence: suggestions.confidence,
    })
    .from(transactions)
    .innerJoin(purchaseItems, eq(purchaseItems.transactionId, transactions.id))
    .leftJoin(suggestions, eq(suggestions.transactionId, transactions.id))
    .where(
      and(
        inArray(transactions.id, transactionIds),
        eq(transactions.status, 'pending_review'),
        eq(transactions.kind, 'spending'),
      ),
    );
  const asking = rows.filter((row) => row.layer !== 'rule');
  if (asking.length === 0) return 0;

  const built = await build(db, { account });
  if (!built.ai) return 0;

  const answers = await built.categorizer.suggestAll(
    asking.map((row) => ({
      date: row.date,
      payeeRaw: row.payeeRaw,
      amountCents: Number(row.amountCents),
      account: row.accountId,
      ...(row.memo ? { memo: row.memo } : {}),
      items: row.items.map((item) => item.name),
    })),
  );

  let changed = 0;
  for (const [position, row] of asking.entries()) {
    const answer = answers[position];
    if (!answer?.envelope) continue;
    // A history answer is the same guess as before, so only a surer one counts.
    const surer = answer.confidence > (row.confidence ?? 0);
    const better = answer.layer === 'ai' ? surer || answer.envelope !== row.envelopeId : surer;
    if (!better) continue;
    const replaced = await replaceSuggestion(db, row.id, row.envelopeId ?? null, {
      envelopeId: answer.envelope,
      layer: answer.layer === 'none' ? 'history' : answer.layer,
      confidence: answer.confidence,
      reason: answer.reason,
      assign: bandOf(answer.confidence) !== 'low',
    });
    if (replaced) changed += 1;
  }
  return changed;
}
