/**
 * Where the Gmail script hands over Amazon's shipping emails (CA-10).
 *
 * The route is open to the internet, like Plaid's webhook, since the script
 * runs at Google and posts over Funnel. What stands in for sign-in is a secret
 * shared between the script and this server (AMAZON_EMAIL_SECRET), sent as a
 * bearer token. Without it set, the route isn't there at all.
 *
 * Even a sender with the secret can do little: add shipments, which only ever
 * attach item names to a charge of exactly the same amount and move no money.
 */

import { createHash, timingSafeEqual } from 'node:crypto';
import type { ShippingEmail } from './email.ts';

/** Long enough that guessing it over HTTP is out of the question. */
const MIN_SECRET = 32;

/** The shared secret, or null when it is unset or too short to be one. */
export function emailSecretFromEnv(env: Record<string, string | undefined> = process.env): string | null {
  const value = env.AMAZON_EMAIL_SECRET?.trim();
  return value && value.length >= MIN_SECRET ? value : null;
}

/** Whether an Authorization header carries the secret. Compared in constant time. */
export function carriesSecret(header: string | null, secret: string): boolean {
  const given = header?.match(/^Bearer (.+)$/)?.[1]?.trim();
  if (!given) return false;
  // Hashed first so the comparison takes the same time whatever length was sent.
  const digest = (text: string) => createHash('sha256').update(text, 'utf8').digest();
  return timingSafeEqual(digest(given), digest(secret));
}

/** At most this many emails a post; the script sends them in pages of this. */
export const MAX_EMAILS = 25;

/** The emails in a post, or null for a body that isn't what the script sends. */
export function readEmails(body: string): ShippingEmail[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  const list = (parsed as { emails?: unknown } | null)?.emails;
  if (!Array.isArray(list) || list.length > MAX_EMAILS) return null;
  const emails: ShippingEmail[] = [];
  for (const entry of list) {
    const email = entry as Record<string, unknown>;
    const fields = ['id', 'from', 'subject', 'sentAt', 'raw'] as const;
    if (!fields.every((field) => typeof email[field] === 'string')) return null;
    emails.push({
      id: email.id as string,
      from: email.from as string,
      subject: email.subject as string,
      sentAt: email.sentAt as string,
      raw: email.raw as string,
    });
  }
  return emails;
}
