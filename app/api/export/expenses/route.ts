/**
 * The work expenses feed for Quire (FR-40).
 *
 * Two ways in. Signed in, it is a file download from Settings. Without a
 * session, it takes the bearer token in MANILLA_EXPENSE_TOKEN, and is refused
 * outright over Funnel: Quire pulls it over the tailnet, and nothing on the
 * open internet should be able to read the household's card spending even
 * with the token. Without the token set, only the download exists.
 */

import { homeDb } from '../../../../db/client.ts';
import { currentSession } from '../../../auth.ts';
import { carriesSecret } from '../../../../src/amazon/hook.ts';
import { requestReach } from '../../../../src/auth/reach.ts';
import { feedDocument, readFeed } from '../../../../src/expenses/feed.ts';
import { expenseTokenFromEnv, refreshExpenseFeed } from '../../../../src/expenses/run.ts';

export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<Response> {
  const signedIn = (await currentSession()) !== null;
  if (!signedIn) {
    const token = expenseTokenFromEnv();
    if (!token || requestReach(request.headers) === 'funnel') return new Response('Not found', { status: 404 });
    if (!carriesSecret(request.headers.get('authorization'), token)) {
      console.log('[manilla] refused the expense feed without its token');
      return new Response('Not allowed', { status: 401 });
    }
  }

  const sinceText = new URL(request.url).searchParams.get('since');
  const since = sinceText ? new Date(sinceText) : null;
  if (since && Number.isNaN(since.getTime())) return new Response('since has to be an ISO time\n', { status: 400 });

  await refreshExpenseFeed();
  const body = JSON.stringify(feedDocument(await readFeed(homeDb(), since)), null, signedIn ? 2 : 0);
  return new Response(body, {
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...(signedIn ? { 'content-disposition': 'attachment; filename="manilla-expenses.json"' } : {}),
    },
  });
}
