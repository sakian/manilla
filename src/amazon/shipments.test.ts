import { test, before, beforeEach, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { eq } from 'drizzle-orm';
import type Anthropic from '@anthropic-ai/sdk';
import type { Database } from '../../db/client.ts';
import { amazonShipments, purchaseItems, suggestions, transactions, txnLines } from '../../db/schema.ts';
import { checkInvariant, openAccount, recordTransaction } from '../ledger/ledger.ts';
import { closeDb, databaseAvailable, seedEnvelopes, setupTestDb, truncateAll, type Fixture } from '../ledger/testdb.ts';
import { pendingTransactions } from '../queue/queue.ts';
import { mergeDuplicate } from '../queue/duplicates.ts';
import { AiCategorizer } from '../categorize/ai.ts';
import { Categorizer } from '../categorize/pipeline.ts';
import { HistoryIndex } from '../categorize/history.ts';
import { attachShipments, recordShipments } from './shipments.ts';
import { suggestFromItems } from './resuggest.ts';
import type { ShippingEmail } from './email.ts';

const available = await databaseAvailable();

/** A made-up shipping email: one order, one item, the total charged. */
function shippingEmail(id: string, total: string, item: string, sentAt = '2026-11-29T17:00:00.000Z'): ShippingEmail {
  const text = ['Order #', '702-1111111-2222222', '', `* ${item}`, '  Quantity: 1', `  ${total} CAD`, '', 'Total', `${total} CAD`].join('\n');
  return {
    id,
    from: 'shipment-tracking@amazon.ca',
    subject: `Shipped: "${item}"`,
    sentAt,
    raw: `Content-Type: text/plain; charset=utf-8\n\n${text}`,
  };
}

describe(
  'putting what Amazon shipped on the charge that paid for it (CA-10)',
  { skip: available ? false : 'No Postgres reachable; run `docker compose up -d db`' },
  () => {
    let db: Database;
    let visa: string;
    let envelopes: Fixture;

    before(async () => {
      db = await setupTestDb('amazon');
    });

    beforeEach(async () => {
      await truncateAll(db);
      envelopes = await seedEnvelopes(db);
      visa = await openAccount(db, { name: 'Visa', kind: 'credit_card' });
    });

    after(async () => {
      await closeDb(db);
    });

    // One database stands in for both the home one and a ledger: the schema is the same.
    const ledgers = () => [{ key: 'home', db }];

    const charge = (amountCents: number, date = '2026-11-30', payeeRaw = 'AMZN Mktp CA*5O3F50IB2') =>
      recordTransaction(db, { accountId: visa, date, amountCents, payeeRaw, source: 'bank_sync', status: 'pending_review' });

    test('a shipping email is kept once, however often it is sent', async () => {
      const first = await recordShipments(db, [shippingEmail('m1', '12.34', 'Garden hose')]);
      const again = await recordShipments(db, [
        shippingEmail('m1', '12.34', 'Garden hose'),
        { ...shippingEmail('m2', '9.99', 'Cable'), subject: 'Delivered: "Cable"' },
      ]);
      assert.deepEqual(first, { added: 1, repeated: 0, refused: [] });
      assert.equal(again.repeated, 1);
      assert.equal(again.refused.length, 1, 'the delivery email');
      assert.equal((await db.select().from(amazonShipments)).length, 1);
    });

    test('the charge gets the items, the queue shows them, and no money moves', async () => {
      const id = await charge(-1234);
      await recordShipments(db, [shippingEmail('m1', '12.34', 'Garden hose')]);

      const pairs = await attachShipments(db, ledgers());
      assert.deepEqual(pairs.map((pair) => pair.transactionId), [id]);

      const [row] = await pendingTransactions(db);
      assert.deepEqual(row!.items, [{ name: 'Garden hose', quantity: 1, priceCents: 1234 }]);
      const [shipment] = await db.select().from(amazonShipments);
      assert.equal(shipment!.attachedTransactionId, id);
      assert.ok((await checkInvariant(db)).ok);

      assert.deepEqual(await attachShipments(db, ledgers()), [], 'and nothing is attached twice');
    });

    test('the email can come after the charge, or the charge after the email', async () => {
      await recordShipments(db, [shippingEmail('m1', '12.34', 'Garden hose')]);
      assert.deepEqual(await attachShipments(db, ledgers()), [], 'nothing to match yet');
      const id = await charge(-1234);
      assert.equal((await attachShipments(db, ledgers()))[0]?.transactionId, id);
    });

    test('a charge that is not Amazon, or is already confirmed elsewhere, is not touched', async () => {
      await charge(-1234, '2026-11-30', 'CANADIAN TIRE #123');
      await recordShipments(db, [shippingEmail('m1', '12.34', 'Garden hose')]);
      assert.deepEqual(await attachShipments(db, ledgers()), []);
    });

    describe('asking again with what was bought', () => {
      /** A categorizer whose model always says Gas, at the confidence given. */
      function build(confidence: number) {
        const prompts: string[] = [];
        const client = {
          messages: {
            parse: async (request: { messages: { content: string }[] }) => {
              prompts.push(request.messages[0]!.content);
              return {
                parsed_output: { results: [{ index: 0, envelope: 'Gas', confidence, reason: 'a jerry can is for fuel' }] },
                usage: { input_tokens: 1, cache_read_input_tokens: 0, output_tokens: 1 },
              };
            },
          },
        } as unknown as Anthropic;
        const ai = new AiCategorizer([{ id: envelopes.gasId, name: 'Gas' }], {}, { client });
        return { prompts, build: async () => ({ categorizer: new Categorizer([], new HistoryIndex([]), ai), ai }) };
      }

      async function attached(confidence: number, setUp?: (id: string) => Promise<void>) {
        const id = await charge(-1234);
        await db.insert(suggestions).values({
          transactionId: id,
          envelopeId: envelopes.groceriesId,
          layer: 'history',
          confidence: 0.25,
          reason: '3 of 12 past Amazon charges',
        });
        await setUp?.(id);
        await recordShipments(db, [shippingEmail('m1', '12.34', 'Jerry can, 20L')]);
        await attachShipments(db, ledgers());
        const model = build(confidence);
        const changed = await suggestFromItems(db, db, [id], model.build);
        return { id, changed, prompts: model.prompts };
      }

      const linesOf = (id: string) => db.select().from(txnLines).where(eq(txnLines.transactionId, id));
      const suggestionOf = async (id: string) =>
        (await db.select().from(suggestions).where(eq(suggestions.transactionId, id)))[0]!;

      test('a better answer replaces the guess, and puts the money in its envelope', async () => {
        const { id, changed, prompts } = await attached(0.9);
        assert.equal(changed, 1);
        assert.match(prompts[0]!, /bought: Jerry can, 20L/);
        const suggestion = await suggestionOf(id);
        assert.equal(suggestion.envelopeId, envelopes.gasId);
        assert.equal(suggestion.layer, 'ai');
        assert.deepEqual((await linesOf(id)).map((line) => line.envelopeId), [envelopes.gasId]);
        assert.equal((await db.select().from(transactions))[0]!.status, 'pending_review', 'still yours to confirm');
        assert.ok((await checkInvariant(db)).ok);
      });

      test('a low-band answer is offered without moving money', async () => {
        const { id, changed } = await attached(0.4);
        assert.equal(changed, 1);
        assert.equal((await suggestionOf(id)).envelopeId, envelopes.gasId);
        assert.deepEqual(await linesOf(id), []);
      });

      test("the model's answer replaces a store-only guess even when it is less sure", async () => {
        const { id, changed } = await attached(0.2);
        assert.equal(changed, 1);
        assert.equal((await suggestionOf(id)).envelopeId, envelopes.gasId);
        assert.deepEqual(await linesOf(id), [], 'low band, so no money moves');
      });

      test("an envelope someone chose isn't overridden", async () => {
        const { id, changed } = await attached(0.9, (transactionId) =>
          db
            .insert(txnLines)
            .values({ transactionId, envelopeId: envelopes.unallocatedId, amountCents: -1234 })
            .then(() => undefined),
        );
        assert.equal(changed, 0);
        assert.deepEqual((await linesOf(id)).map((line) => line.envelopeId), [envelopes.unallocatedId]);
      });

      test("a rule's suggestion stands", async () => {
        const { id, changed, prompts } = await attached(0.99, (transactionId) =>
          db
            .update(suggestions)
            .set({ layer: 'rule', confidence: 1 })
            .where(eq(suggestions.transactionId, transactionId))
            .then(() => undefined),
        );
        assert.equal(changed, 0);
        assert.equal(prompts.length, 0, 'the model is not even asked');
        assert.equal((await suggestionOf(id)).envelopeId, envelopes.groceriesId);
      });

      test('a confirmed transaction is not asked about at all', async () => {
        const { changed, prompts } = await attached(0.9, (transactionId) =>
          db
            .update(transactions)
            .set({ status: 'confirmed' })
            .where(eq(transactions.id, transactionId))
            .then(() => undefined),
        );
        assert.equal(changed, 0);
        assert.equal(prompts.length, 0);
      });
    });

    test('merging a duplicate keeps what was bought', async () => {
      const kept = await charge(-1234);
      await db.update(transactions).set({ status: 'confirmed' }).where(eq(transactions.id, kept));
      const duplicate = await charge(-1234, '2026-12-01');
      await db.insert(purchaseItems).values({
        transactionId: duplicate,
        source: 'amazon',
        reference: '702-1111111-2222222',
        items: [{ name: 'Garden hose', quantity: 1, priceCents: 1234 }],
      });

      await mergeDuplicate(db, duplicate, kept);

      const [items] = await db.select().from(purchaseItems);
      assert.equal(items?.transactionId, kept);
    });
  },
);
