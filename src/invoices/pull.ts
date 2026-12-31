/**
 * Invoices fetched from Quire every hour (FR-39), instead of downloading the
 * export there and uploading it here.
 *
 * Quire serves the same `quire-invoices` file at QUIRE_INVOICES_URL to anyone
 * with QUIRE_EXPORT_TOKEN, over the tailnet. An upload in Settings still works
 * alongside, and both go through `importExport`.
 */

import https from 'node:https';
import http from 'node:http';
import dns from 'node:dns';
import type { LookupFunction } from 'node:net';
import { eq } from 'drizzle-orm';
import { connectionFor, homeDb, type Database } from '../../db/client.ts';
import { appSettings } from '../../db/schema.ts';
import { runAs } from '../audit/actor.ts';
import { databaseOf } from '../ledgers/config.ts';
import { listLedgers } from '../ledgers/registry.ts';
import { formatMoney } from '../money.ts';
import { oneAtATime } from '../sync/serial.ts';
import { readInvoiceExport, type InvoiceExport } from './format.ts';
import { matchInvoicePayments } from './run.ts';
import { hasInvoices, importInvoices, lastFundingDay, readSplitSettings } from './store.ts';

/** An export is a few hundred kilobytes; this is room for years of invoices. */
export const MAX_BYTES = 5 * 1024 * 1024;

const EVERY_MS = 60 * 60 * 1000;
const STATUS_KEY = 'invoice_pull';
const STARTED = Symbol.for('manilla.invoicePull.started');

// ---------------------------------------------------------------------------
// Importing an export, however it arrived
// ---------------------------------------------------------------------------

export type ImportOutcome = { ok: true; message: string; warnings: string[] } | { ok: false; error: string };

/**
 * Bring in an export and match its payments to deposits. The first import's
 * payments up to the last funding were split by hand at the time, so only
 * what came in after that is offered.
 */
export async function importExport(
  home: Database,
  read: { export: InvoiceExport; refused: { number: string; reason: string }[] },
  log: (line: string) => void,
): Promise<ImportOutcome> {
  const settings = await readSplitSettings(home);
  if (!settings) return { ok: false, error: 'Set up how income is split first, so Manilla knows which ledger the deposits are in.' };
  const ledgers = await listLedgers(home, databaseOf(process.env.DATABASE_URL ?? ''));
  const ledger = ledgers.find((entry) => entry.key === settings.ledger);
  if (!ledger) return { ok: false, error: 'The ledger the split is set up for no longer exists.' };

  const first = !(await hasInvoices(home));
  const settleBefore = first ? await lastFundingDay(connectionFor(ledger.database)) : null;
  const result = await importInvoices(home, read.export, { settleBefore });
  await matchInvoicePayments(log);

  const warnings = [
    ...read.refused.map((entry) => `Invoice ${entry.number} wasn’t imported: ${entry.reason}.`),
    ...result.removedSplit.map(
      (entry) =>
        `A ${formatMoney(entry.amountCents)} payment on invoice ${entry.number} was removed in Quire after it was split. ` +
        'The money it moved is still in the envelopes; move it back by hand if that was a mistake.',
    ),
  ];
  const parts = [
    `${result.invoices} ${result.invoices === 1 ? 'invoice' : 'invoices'}`,
    `${result.newPayments} new ${result.newPayments === 1 ? 'payment' : 'payments'}`,
    ...(result.removedPayments > 0 ? [`${result.removedPayments} removed`] : []),
  ];
  return {
    ok: true,
    message:
      `Imported ${parts.join(', ')}.` +
      (first && settleBefore ? ` Payments up to ${settleBefore}, your last funding, are counted as already split.` : ''),
    warnings,
  };
}

// ---------------------------------------------------------------------------
// Fetching it from Quire
// ---------------------------------------------------------------------------

export type QuireSource = { url: URL; token: string };

/** Where Quire's export is and the token for it, or null unless both are set. */
export function quireSourceFromEnv(env: Record<string, string | undefined> = process.env): QuireSource | null {
  const token = env.QUIRE_EXPORT_TOKEN?.trim();
  const text = env.QUIRE_INVOICES_URL?.trim();
  if (!token || !text) return null;
  try {
    const url = new URL(text);
    return url.protocol === 'https:' || url.protocol === 'http:' ? { url, token } : null;
  } catch {
    return null;
  }
}

/**
 * Tailnet names looked up through Tailscale's own DNS. The app shares the
 * Tailscale sidecar's network but not its resolver, so the container's
 * ordinary lookup can't find `quire.<tailnet>.ts.net` even though the sidecar
 * can reach it.
 */
const tailnet = new dns.Resolver();
tailnet.setServers(['100.100.100.100']);

const lookup: LookupFunction = (hostname, options, callback) => {
  if (!hostname.endsWith('.ts.net')) return dns.lookup(hostname, options, callback);
  tailnet.resolve4(hostname, (error, addresses) => {
    if (error) return dns.lookup(hostname, options, callback);
    if (options.all) callback(null, addresses.map((address) => ({ address, family: 4 })));
    else callback(null, addresses[0]!, 4);
  });
};

/** The export's text, or why it couldn't be had. */
export function fetchExport(source: QuireSource): Promise<{ ok: true; body: string } | { ok: false; error: string }> {
  const client = source.url.protocol === 'https:' ? https : http;
  return new Promise((resolve) => {
    const request = client.get(
      source.url,
      { lookup, timeout: 30_000, headers: { authorization: `Bearer ${source.token}`, accept: 'application/json' } },
      (response) => {
        const status = response.statusCode ?? 0;
        if (status !== 200) {
          response.resume();
          const why =
            status === 401 || status === 403
              ? 'Quire refused the token. Check QUIRE_EXPORT_TOKEN matches the one in Quire.'
              : status === 404
                ? 'Quire has no export at QUIRE_INVOICES_URL, or its token isn’t set there.'
                : `Quire answered ${status}.`;
          resolve({ ok: false, error: why });
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        response.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_BYTES) {
            request.destroy();
            resolve({ ok: false, error: 'Quire sent more than an invoice export could be.' });
            return;
          }
          chunks.push(chunk);
        });
        response.on('end', () => resolve({ ok: true, body: Buffer.concat(chunks).toString('utf8') }));
        response.on('error', (error) => resolve({ ok: false, error: `Couldn’t read Quire’s answer: ${error.message}` }));
      },
    );
    request.on('timeout', () => request.destroy(new Error('no answer in 30 seconds')));
    request.on('error', (error) => resolve({ ok: false, error: `Couldn’t reach Quire: ${error.message}` }));
  });
}

export type PullStatus = { at: string; ok: boolean; message: string };

export async function readPullStatus(home: Database): Promise<PullStatus | null> {
  const [row] = await home.select({ value: appSettings.value }).from(appSettings).where(eq(appSettings.key, STATUS_KEY));
  if (!row) return null;
  try {
    return JSON.parse(row.value) as PullStatus;
  } catch {
    return null;
  }
}

async function savePullStatus(home: Database, status: PullStatus): Promise<void> {
  const value = JSON.stringify(status);
  await home
    .insert(appSettings)
    .values({ key: STATUS_KEY, value })
    .onConflictDoUpdate({ target: appSettings.key, set: { value, updatedAt: new Date() } });
}

/**
 * Fetch and import Quire's export once. One at a time, and never throws: the
 * next hour tries again, and Settings shows how the last try went.
 */
export function pullInvoices(log: (line: string) => void): Promise<PullStatus | null> {
  return oneAtATime('invoice-pull', async () => {
    const source = quireSourceFromEnv();
    if (!source) return null;
    const home = homeDb();
    let status: PullStatus;
    try {
      const fetched = await fetchExport(source);
      if (!fetched.ok) {
        status = { at: new Date().toISOString(), ok: false, message: fetched.error };
      } else {
        const read = readInvoiceExport(fetched.body);
        const outcome = read.ok ? await importExport(home, read, log) : ({ ok: false, error: read.reason } as const);
        status = outcome.ok
          ? { at: new Date().toISOString(), ok: true, message: [outcome.message, ...outcome.warnings].join(' ') }
          : { at: new Date().toISOString(), ok: false, message: outcome.error };
      }
    } catch (error) {
      status = { at: new Date().toISOString(), ok: false, message: error instanceof Error ? error.message : String(error) };
    }
    if (!status.ok) log(`Invoices: could not fetch from Quire: ${status.message}`);
    await savePullStatus(home, status).catch(() => {});
    return status;
  });
}

/** Fetch every hour once the server is up, when Quire's address and token are set. */
export function startInvoicePull(log: (line: string) => void): void {
  const holder = globalThis as { [STARTED]?: boolean };
  if (holder[STARTED]) return;
  if (!quireSourceFromEnv()) {
    log('invoices are uploaded by hand: QUIRE_INVOICES_URL and QUIRE_EXPORT_TOKEN are not both set');
    return;
  }
  holder[STARTED] = true;
  // Nobody is signed in when this runs; the audit trail says what did it.
  const pull = () => void runAs({ id: null, name: 'Quire invoice fetch' }, () => pullInvoices(log));
  setTimeout(pull, 90_000).unref();
  setInterval(pull, EVERY_MS).unref();
  log('invoices are fetched from Quire every hour');
}
