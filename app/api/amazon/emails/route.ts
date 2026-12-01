/**
 * Amazon shipping emails from the Gmail script (CA-10, deploy/amazon-emails.gs).
 *
 * Open to the internet with no session, like Plaid's webhook: the script runs
 * at Google and posts over Funnel. The shared secret is checked before the body
 * is read (src/amazon/hook.ts), and the route isn't there at all until
 * AMAZON_EMAIL_SECRET is set.
 */

import { after } from 'next/server';
import { homeDb } from '../../../../db/client.ts';
import { runAs } from '../../../../src/audit/actor.ts';
import { carriesSecret, emailSecretFromEnv, readEmails } from '../../../../src/amazon/hook.ts';
import { matchAmazonShipments } from '../../../../src/amazon/run.ts';
import { recordShipments } from '../../../../src/amazon/shipments.ts';

export const dynamic = 'force-dynamic';

/** A raw shipping email is 100 to 250KB, so a page of 25 is about 6MB; past this it is not from the script. */
const MAX_BODY = 12 * 1024 * 1024;

const log = (line: string) => console.log(`[manilla] ${line}`);

export async function POST(request: Request) {
  const secret = emailSecretFromEnv();
  if (!secret) return new Response('Not found', { status: 404 });
  if (!carriesSecret(request.headers.get('authorization'), secret)) {
    log('refused Amazon emails without the shared secret');
    return new Response('Not allowed', { status: 401 });
  }

  if (Number(request.headers.get('content-length') ?? 0) > MAX_BODY) {
    return new Response('Too large', { status: 413 });
  }
  const body = await request.text();
  if (body.length > MAX_BODY) return new Response('Too large', { status: 413 });

  const emails = readEmails(body);
  if (!emails) return new Response('Not a list of emails', { status: 400 });

  const recorded = await recordShipments(homeDb(), emails);
  for (const refused of recorded.refused) log(`Amazon: skipped email ${refused.id}: ${refused.reason}`);
  if (recorded.added > 0) {
    log(`Amazon: ${recorded.added} new shipping ${recorded.added === 1 ? 'email' : 'emails'}`);
    // Matching can ask the model, which takes longer than the script should wait.
    after(() => runAs({ id: null, name: 'Amazon emails' }, () => matchAmazonShipments(log)));
  }
  // The script marks what it sent as done only on a 200, so a refusal here is
  // still a 200: sending the same email again would be refused the same way.
  return Response.json({ added: recorded.added, repeated: recorded.repeated, refused: recorded.refused.length });
}
