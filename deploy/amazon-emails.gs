/**
 * Sends Amazon.ca's shipping emails to Manilla, which puts what was bought on
 * the card charge that paid for it (CA-10).
 *
 * Runs as a Google Apps Script in the Gmail account Amazon writes to, on a
 * 15 minute timer. Manilla never holds a Gmail or Amazon password: it only gets
 * the shipping emails this sends, and a shared secret proves they came from
 * here. Needs Funnel on, since Google posts from the internet.
 *
 * Setting it up (once, from a computer):
 *
 *   1. On the server, make a secret, add it to .env and restart the app:
 *        echo "AMAZON_EMAIL_SECRET=$(openssl rand -hex 32)" >> .env
 *        docker compose up -d app
 *   2. Go to https://script.google.com signed in as that Gmail account, make a
 *      new project and paste this file over what's there.
 *   3. Project Settings (the gear) -> Script properties, and add:
 *        MANILLA_URL          https://manilla.<your-tailnet>.ts.net/api/amazon/emails
 *        AMAZON_EMAIL_SECRET  the value from step 1
 *   4. Back in the editor, pick `install` in the function list and press Run.
 *      Google asks to let the script read your email and connect to an outside
 *      service. It's your own script, so "Advanced -> Go to ... (unsafe)" is
 *      expected.
 *   5. Optionally run `backfill` to send the last few months too.
 *
 * To stop it, delete the project, or remove its access under your Google
 * account's "Third-party apps & services".
 */

/** Only shipping emails: order confirmations carry the order's total, not the charge's. */
const QUERY = 'from:shipment-tracking@amazon.ca subject:Shipped';

/** Emails per post. Each is 100 to 250KB raw, and Manilla takes at most 25. */
const PAGE = 25;

/** Months `backfill` goes back. */
const BACKFILL_MONTHS = 3;

/** Starts the timer, then sends the last week straight away. */
function install() {
  for (const trigger of ScriptApp.getProjectTriggers()) {
    if (trigger.getHandlerFunction() === 'sendNew') ScriptApp.deleteTrigger(trigger);
  }
  ScriptApp.newTrigger('sendNew').timeBased().everyMinutes(15).create();
  sendNew();
}

/**
 * What arrived since the last run that got through. An hour of overlap, since
 * Gmail can take a moment to index a new email, and Manilla ignores repeats.
 */
function sendNew() {
  const properties = PropertiesService.getScriptProperties();
  const started = Date.now();
  const sentThrough = Number(properties.getProperty('SENT_THROUGH')) || started - 7 * 86400000;
  const since = sentThrough - 3600000;
  send_(shippingEmails_(`${QUERY} after:${Math.floor(since / 1000)}`, since));
  // Only moved on once everything was taken, so a failed run is sent again next time.
  properties.setProperty('SENT_THROUGH', String(started));
}

/** Run by hand: every shipping email from the last few months. Safe to run more than once. */
function backfill() {
  const from = new Date();
  from.setMonth(from.getMonth() - BACKFILL_MONTHS);
  const emails = shippingEmails_(`${QUERY} after:${Math.floor(from.getTime() / 1000)}`, from.getTime());
  send_(emails);
  console.log(`Sent ${emails.length} shipping emails`);
}

function shippingEmails_(query, since) {
  const found = [];
  for (let start = 0; ; start += 100) {
    const threads = GmailApp.search(query, start, 100);
    // Gmail groups emails with the same subject, so a thread can hold a new
    // shipment of something ordered before. Each email is checked on its own.
    for (const thread of threads) {
      for (const message of thread.getMessages()) {
        if (
          /shipment-tracking@amazon\.ca/i.test(message.getFrom()) &&
          /^Shipped:/i.test(message.getSubject()) &&
          message.getDate().getTime() >= since
        ) {
          found.push(message);
        }
      }
    }
    if (threads.length < 100) return found;
  }
}

function send_(messages) {
  const properties = PropertiesService.getScriptProperties();
  const url = properties.getProperty('MANILLA_URL');
  const secret = properties.getProperty('AMAZON_EMAIL_SECRET');
  if (!url || !secret) {
    throw new Error('Set MANILLA_URL and AMAZON_EMAIL_SECRET under Project Settings -> Script properties');
  }
  for (let at = 0; at < messages.length; at += PAGE) {
    const emails = messages.slice(at, at + PAGE).map((message) => ({
      id: message.getId(),
      from: message.getFrom(),
      subject: message.getSubject(),
      sentAt: message.getDate().toISOString(),
      raw: message.getRawContent(),
    }));
    const response = UrlFetchApp.fetch(url, {
      method: 'post',
      contentType: 'application/json',
      headers: { Authorization: `Bearer ${secret}` },
      payload: JSON.stringify({ emails }),
      muteHttpExceptions: true,
    });
    // Thrown, so Google emails you about it and the next run tries again.
    if (response.getResponseCode() !== 200) {
      throw new Error(`Manilla answered ${response.getResponseCode()}: ${response.getContentText().slice(0, 200)}`);
    }
  }
}
