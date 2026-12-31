# Requirements

Every identifier here is cited in the code. `git grep FR-37` finds the invariant
check; `git grep CA-3` finds the history layer. That traceability is the point of
this file: a comment saying "(FR-37)" should lead somewhere.

The **Status** column is what the code actually does today, not what was planned.
Anything not built links to its issue.

Priority as originally set: **M** = must have for the first usable release, **S** =
should have soon after, **C** = could have.

## Core concepts

The model rests on one rule: every unit of money in your accounts is assigned to
exactly one envelope, so the sum of all envelope balances always equals the sum of
all account balances.

| Term | Meaning |
| --- | --- |
| Account | A real bank, card or cash account. Holds transactions and a balance. |
| Transaction | Money in or out of an account, with a date, payee, amount and a status. |
| Envelope | A virtual bucket of money for a purpose (Gas, Groceries, Water bill). Has a balance. |
| Envelope group | A named set of envelopes (Vehicle: Gas, Repairs, Insurance). |
| Budget | The planned monthly amount each envelope receives. |
| Allocation | Moving income into envelopes, normally once per month per the budget. |
| Transfer | Moving money between envelopes, with no effect on accounts. |
| Split | One transaction divided across several envelopes. |
| Status | A transaction is *pending review* or *confirmed* (a person accepted it). |
| Income envelope | The holding place for unallocated income until it is allocated. |

## Accounts and transactions

| ID | Requirement | Pri | Status |
| --- | --- | --- | --- |
| FR-1 | Create, edit and archive accounts (chequing, savings, credit card, cash), each with an opening balance. | M | Built |
| FR-2 | Add, edit and delete transactions manually. | M | Built |
| FR-3 | A transaction stores date, amount, account, the raw bank description, a cleaned payee name, notes, status and envelope(s). | M | Built. The date is the posting date. A card charge can post days after the purchase, so when the bank feed (Plaid's authorized date) or a statement (OFX DTUSER beside DTPOSTED) gives a different day of purchase, that is kept too. Lists show and order by the purchase day, with the posting day beside it - "Oct 17, posted Oct 19" - in the transactions list, an envelope's history, the review list and one at a time, and an account's running balance is summed in that order. Date filters, budget months, matching (FR-18) and statements still go by the posting date. |
| FR-4 | Split one transaction across several envelopes, with the split amounts required to sum to the total. | M | Built. The form keeps a running figure of what is left to assign. Each part has a Rest button, and typing = in its amount does the same, which sets that part to the total less the others. That suits the usual split, where the known parts are typed and the envelope the transaction arrived with takes the rest. |
| FR-5 | A transfer between two accounts is stored as a linked pair and never counted as spending or income. | M | Built |
| FR-6 | Reconcile an account: mark transactions cleared and compare to a statement balance. | S | Not planned. Each OFX import's stated balance is kept as a checkpoint (FR-14) and the home screen says when an account drifts from it, which covers what this was for ([#1](https://github.com/sakian/manilla/issues/1)). |
| FR-38 | Remind before a credit card's payment is due, until it is paid. | S | Built. A credit card can be given its statement day and due day in edit mode on the accounts screen. What the card owed at the close of its latest statement is worked out from the ledger, and payments and credits to it since count against that, so an automatic minimum payment counts but on its own does not settle it. From five days before the due date until it is covered, the home screen names the card, what is left and the due date, up front rather than folded, and keeps doing so after the date passes. **Paid** settles that one statement for a payment the bank has not sent through yet, and can be taken back in edit mode. An hourly check, from 8am, tells each device with Card payments due on (on by default) when the reminder starts, the day before, and once if the date passes: the card and the date, never the amount. |

## File import

| ID | Requirement | Pri | Status |
| --- | --- | --- | --- |
| FR-7 | Import OFX and QFX files, mapping each file's account to a Manilla account (remembered for next time). | M | Built |
| FR-8 | Import CSV with a column-mapping step, saved per account for reuse. | S | Not planned. Every account in use imports as OFX/QFX ([#2](https://github.com/sakian/manilla/issues/2)). |
| FR-9 | Show a preview before committing: new rows, exact duplicates, and possible duplicates. | M | Built |
| FR-10 | Deduplicate on the bank's transaction ID (OFX FITID) per account. For CSV, fall back to date + amount + description. Possible duplicates go to a review list and are never dropped silently. | M | Built |
| FR-11 | Importing the same file twice, or two overlapping date ranges, must change nothing the second time. | M | Built |
| FR-12 | Every imported transaction arrives as pending review with a suggested envelope. | M | Built |
| FR-13 | Keep an import log (file, date, counts) and allow undoing a whole import. | S | Built |
| FR-14 | If the file carries an ending balance, compare it to the resulting account balance and warn on a mismatch. | S | Built |

## Automatic bank feeds

Through Plaid, until Canada's consumer-driven banking framework gives read access:
until then every route signs in with your online banking password, and that trade
is accepted for now. The password goes into Plaid's own sign-in window and never
reaches the app. See [measurements.md](measurements.md) for the reasoning and what is
still unknown. Built and exercised against Plaid's sandbox, end to end in a browser;
not yet against a real bank ([#10](https://github.com/sakian/manilla/issues/10)).

| ID | Requirement | Pri | Status |
| --- | --- | --- | --- |
| FR-15 | Connect accounts through a bank-data aggregator, chosen per account. | S | Built. Settings → Bank feeds; each account a login can see is linked to a Manilla account in any ledger, or left out, one feed per account. A login with personal and business accounts is one Plaid connection, copied into each ledger it feeds (`src/sync/shared.ts`). Investment accounts are listed but not brought in, and neither are loans Plaid's transaction sync does not cover - a line of credit among them; only mortgages and student loans are. |
| FR-16 | Sync at least daily and on demand. | S | Built. An hourly check in production syncs each connection about a day after its last attempt; with `PLAID_WEBHOOK_URL` set (which needs Funnel), Plaid's webhooks sync a bank as soon as Plaid has new transactions or its login has stopped working, each counting as an attempt, so the hourly check only catches a webhook that never came. The webhook route needs no session but acts only on a request carrying Plaid's valid signature over its body, issued within five minutes. The Sync button in the header, there once a bank is connected, does it at once for every bank in the open ledger. A lapsed login stops the feed, raises a notice, and is fixed with Sign in again, which keeps the connection. Each scheduled or webhook sync sends up to three notifications - to each browser that turned that kind on in Settings (#87), and to an ntfy topic if `MANILLA_SYNC_NOTIFY_URL` is set: one when it brought transactions or income in or a bank needs signing in again (urgent), one naming any envelope it took below zero, and one when it brought in an unusual charge (AI-1), with bank names, envelope names and counts only, never amounts or payees, and nothing when there is no news. |
| FR-17 | Synced transactions follow the same pending-review path as imports. | S | Built. A sync is an import batch with its own source: matched, categorized, queued, and undoable whole. What would need a person's decision - a look-alike, a rounded amount, a change to or withdrawal of one already imported - is held on the import screen rather than decided. |
| FR-18 | A synced transaction and a file-imported one for the same bank entry must merge into one, never duplicate. | S | Built. Matched on account, exact amount and posting date, and given the other source's id. A linked account starts the day of its latest statement row, so history a file or a migration already brought in is not counted twice. A transfer half written from the other account's statement keeps that account's date and wording, so it's matched on amount within a few days instead. Anything still missed is offered in review as Already recorded (same account and amount, within six days, not two entries from the same source), which moves its bank ids and notes onto the transaction already here and removes it. |
| FR-19 | Handle the pending-to-posted change (new ID, changed amount) without creating duplicates. | S | Built, by not importing pending transactions: a charge comes in once it posts, as its posted amount. |
| FR-20 | Bank login credentials never touch the app. Only the aggregator's access token is stored, encrypted, and can be revoked in one click. | M | Built. AES-256-GCM under `MANILLA_SECRET_KEY` from `.env`; Disconnect revokes it at Plaid and erases it here. |

## Envelopes and groups

| ID | Requirement | Pri | Status |
| --- | --- | --- | --- |
| FR-21 | Create, rename, reorder and archive envelopes, each belonging to one group. | M | Built. Envelopes are alphabetical within a group; the manual order is on groups, which are read as a shape rather than scanned. |
| FR-22 | Groups are collapsible, and a group's rolled-up balance, budgeted amount and spent amount can be read. | M | Built. Groups collapse on the envelopes screen; the roll-up lives in Reports, per group. On the envelopes screen it competed with the cards under it, and on a phone was read as the first envelope's own figures ([#13](https://github.com/sakian/manilla/issues/13)). |
| FR-23 | By default an envelope's balance carries over month to month. | M | Built |
| FR-24 | An envelope may go negative. It is shown as overspent and listed on the dashboard. | M | Built. An envelope with no steady monthly amount - spent first, topped up after - can be marked *may go below zero* in edit mode. Its negative balance still shows, tagged "allowed below zero" rather than "overspent", and Cover is still offered, but it is left out of the overspent notice and the overspent-envelopes notification, and has no progress bar. Available cannot be marked. |
| FR-25 | Archiving an envelope with a non-zero balance requires moving that balance first. | M | Built |
| FR-26 | A goal envelope has a target amount and date, and shows the monthly amount needed to reach it. | S | Not built ([#12](https://github.com/sakian/manilla/issues/12)) |

## Monthly budget and income allocation

| ID | Requirement | Pri | Status |
| --- | --- | --- | --- |
| FR-27 | Set a default monthly amount per envelope. The budget screen shows total planned against expected income. | M | Built |
| FR-28 | Income transactions land in the income envelope, awaiting allocation. | M | Built |
| FR-29 | A one-click "fund envelopes" action builds allocations from the budget, with an editable preview. | M | Built. The dialog starts every envelope at zero, and "Fill from plan" builds the allocations from the budget in one press; nothing moves until Apply. |
| FR-30 | Allocations are stored as records, dated and reversible, so past months stay correct when the budget changes later. | M | Built |
| FR-31 | Warn when planned amounts exceed income received or expected, and when income is left unallocated. | M | Built, narrowed. Plans exceeding income is a notice, and so is Available below zero. Money waiting in Available is not: its balance is the first figure on the home screen, and a notice repeating it on every visit was dropped at the user's request. The Fund dialog still shows it, and a sync that brings income in still says so. |
| FR-32 | Override the budget for a single month without changing the default. | S | Not planned. A different month is funded differently in the Fund dialog instead of planned differently. The data model and reads that support an override remain, unused ([#6](https://github.com/sakian/manilla/issues/6)). |
| FR-33 | Support annual or irregular bills by budgeting a yearly amount that funds monthly. | S | Not built ([#12](https://github.com/sakian/manilla/issues/12)) |
| FR-39 | Split business income by the invoice each payment pays: its sales tax, then income tax and expenses as shares of the rest, with the remainder as pay. | S | Built. Invoices come from Quire's invoice export (format `quire-invoices`, version 1: integer cents, tax rates in parts per million, stable ids for invoices and payments, and each payment's share of its invoice's tax worked out by Quire). Settings, Ledgers and banks, Invoices from Quire sets the ledger, the envelope for each part, the two percentages, and a monthly amount for large expenses taken out of expenses. Each payment is matched to a deposit of exactly its amount within a few days, only when neither has another candidate. The Fund dialog in that ledger lists matched payments not yet split, and Fill from invoices puts the split into their envelopes; nothing moves until Apply, which marks those payments split. A payment can be skipped. The first import counts payments up to the ledger's last funding as already split. Still owed lists invoices not paid off. Pulling the export from Quire on a schedule, rather than uploading it, is not built. Manilla fetches the export from Quire every hour when `QUIRE_INVOICES_URL` and `QUIRE_EXPORT_TOKEN` are set, looking up tailnet names through Tailscale's DNS since the container's own resolver can't; Settings shows how the last fetch went and has Fetch now. An upload still works alongside. |
| FR-40 | Share work expenses with Quire, the business's bookkeeping app, so it can match them to receipts. | S | Built. Settings, Ledgers and banks, Work expenses for Quire picks the envelopes that hold work expenses and the day to share from. The feed (format `manilla-expenses`, version 1) has one expense per transaction and work envelope: the day, the payee as printed and cleaned up, the amount (negative for money in), the card, the memo, what Amazon shipped, whether it has been reviewed, and its kind. Money in is a refund (`expense`) when it pays back an earlier work expense from the same payee within 120 days, or lands on a card; otherwise it is a `transfer`, such as the business paying back what it owes, which Quire keeps for reimbursement but doesn't file. Ids are the transaction and envelope together, since lines are rewritten on every recategorization. An expense deleted, merged into its bank copy or moved out of a work envelope stays in the feed marked removed, so `since=` can report it. It is a download in Settings, and `/api/export/expenses` with the bearer token in `MANILLA_EXPENSE_TOKEN`, refused over Funnel. Sales tax and receipts stay in Quire. |

## Envelope transfers

| ID | Requirement | Pri | Status |
| --- | --- | --- | --- |
| FR-34 | Move money between any two envelopes with an amount, date and note. | M | Built. A transfer made by mistake is undone from either envelope's history, which moves the money back on the original's date so both cancel in the same month. There's no edit, since that would rewrite what both histories say happened, so a wrong amount is undone and moved again. Both records stay, the original marked undone, and a move is undone at most once (an allocation's Send back included). |
| FR-35 | From an overspent envelope, offer a one-tap "cover this" action that suggests source envelopes with spare balance. | S | Built |
| FR-36 | Transfers appear in each envelope's history and are excluded from spending reports. | M | Built |
| FR-37 | Show a running check that total envelope balances equal total account balances, and flag any difference. | M | Built. An hourly check also tells the phones that turned on Problems when a ledger stops adding up, once until it is put right (#87). |

## Categorization

Every new transaction gets a suggested envelope from a layered pipeline, cheapest
and most certain layer first, and stays pending review until you confirm it.

```mermaid
flowchart LR
    A[New transaction] --> B[Your rules]
    B --> C[History match]
    C --> D[AI model]
    D --> E[Suggestion + confidence]
    E --> F[You confirm or change]
    F -.learns.-> B
```

| ID | Requirement | Pri | Status |
| --- | --- | --- | --- |
| CA-1 | Normalize payees (strip store numbers, dates and card fragments) so two spellings of one merchant match. | M | Built |
| CA-2 | User rules: if payee contains X (and optionally amount range or account), then envelope Y. | M | Built. Rules are never written for you — Manilla notices when one would help and asks. |
| CA-3 | History match: suggest the envelope most often used for the same normalized payee, weighted by recency. | M | Built |
| CA-4 | Amount awareness: use typical amount as a signal, so a fuel-sized charge at a fuel station scores high for Gas while a small one may score toward Snacks. | S | Built |
| CA-5 | AI model layer: for payees the first layers cannot place, send the payee text, amount, date, memo and your envelope list to a language model, which returns an envelope, a confidence score and a one-line reason. | S | Built |
| CA-6 | AI may also propose splits but never applies one without confirmation. | C | Not built ([#11](https://github.com/sakian/manilla/issues/11)) |
| CA-7 | Confidence bands: high confidence (0.95 or above) is pre-assigned and shown as suggested; low confidence is left uncategorized with the top candidates listed. | M | Built. Three bands: high from 0.95, medium from 0.8, low below. Both cutoffs come from measured precision against real history (`npm run categorize`). Suggestions at 0.5 or above were 84% right, and moving the line to 0.6 or 0.7 did not improve that. From 0.8 up they are 92% right. |
| CA-8 | The AI is limited to envelopes that exist. It cannot invent envelopes. | M | Built |
| CA-9 | Show why a suggestion was made (rule, history count, or AI reason) on each row. | S | Built |
| CA-10 | Say what an Amazon charge bought, from Amazon's own record, and categorize it by that. | S | Built. A Google Apps Script in the household's Gmail (`deploy/amazon-emails.gs`) sends Amazon.ca's shipping emails, which carry the order number, each item and the total charged for that shipment. Each is matched to the charge with exactly that amount within a few days, only when neither side has another candidate, or, where several shipments of one amount could be several charges, when one way of pairing them puts every charge closest to its email and no equally close way puts different items on a charge. Prime, Channels and digital purchases are never candidates, since nothing ships for them, and the items show under the payee in review. A charge still waiting is asked about again with what was bought, and the model's answer replaces the store-only guess unless it came from a rule or someone has chosen an envelope (docs/measurements.md). Order confirmations are not used, since an order that ships in parts is charged in parts. Refunds and splitting an order by item are not built. |

## Review queue

| ID | Requirement | Pri | Status |
| --- | --- | --- | --- |
| RQ-1 | A review queue lists every pending-review transaction with the suggested envelope visible and changeable in one tap or keystroke. | M | Built |
| RQ-2 | Confirm one, several, or many at once. | M | Built, differently. The queue stages decisions and saves in one go; bulk "confirm all high-confidence" was dropped, because [measurements.md](measurements.md) puts safe auto-confirmation at 16% of transactions. A row someone else reviewed after the queue was opened is refused rather than saved over, and the refusal names who reviewed it ([#18](https://github.com/sakian/manilla/issues/18)). |
| RQ-3 | Fast recategorization: envelope picker, keyboard shortcuts, and mobile-friendly tap targets. | M | Built. The picker lists every envelope under its category, with a row of categories to jump to and a box that narrows by envelope or category name; arrow keys and Enter choose. The box takes focus only where there is a keyboard. Type-ahead was dropped once in favour of the organised list alone, and came back with [#32](https://github.com/sakian/manilla/issues/32): scanning was slow for an envelope whose name you already know. |
| RQ-4 | Pending transactions already affect the envelope balance (marked as unconfirmed), so the dashboard is accurate mid-month before review is done. | M | Built, narrowed. Only suggestions in the medium band and above (0.8 or more, see CA-7) are applied, about 29% of transactions at 92% precision. Below that the money stays unassigned rather than a guess moving a balance, and the guess is still filled in on the review card to confirm or change. Each envelope card shows its unreviewed share. |
| RQ-5 | Confirmed transactions can still be edited later. A change updates rules and history. | M | Built |
| RQ-6 | Show a count of items awaiting review, and an age indicator for items pending more than a set number of days. | S | Built |
| RQ-7 | Hand waiting transactions to another member for a second look, and tell only them. | S | Built ([#97](https://github.com/sakian/manilla/issues/97)). Hand over in the review list ticks every row not decided in this sitting, and any member can hand any waiting row to any other member. It is written at once, and the person it went to gets a "Handed to me for review" notification on each device that has it on. The list shows For me (handed to you) or All, and each person chooses which it opens on under Settings and then You. A handover can be passed on but not taken back, and once anyone reviews the row it leaves every list. The home screen notice counts everything waiting, adding how many are yours, unless your list opens on For me, in which case it counts only yours and is absent when there are none. Who handed what to whom is in the transaction's history. A transaction's note is a thread: each message kept with who wrote it, the latest shown in the transactions list and any of them matched by search, and only its author can change or remove one. A handover can carry a note, which becomes a message on each row it went with, and on a handed row whoever handed it hears from anyone else who writes, while what they write goes to the person they handed it to. The notification says someone wrote, never what. Notes, beside For me and All, lists each handover conversation the person is part of, latest first, including rows already reviewed, until they clear it (Done, or Clear all); a new message brings it back, and cleared ones stay viewable. While something someone else wrote is uncleared, the home screen says how many notes there are to read, which is the way to Notes once nothing is waiting. One at a time goes through the list with each transaction's details and thread, saving each confirmation as it is made, and is where the handover notification opens. |

## Views and dashboard

| ID | Requirement | Pri | Status |
| --- | --- | --- | --- |
| VW-1 | Dashboard for the current month: every envelope as a progress bar of spent against available, grouped, with a month selector. | M | Built, without the month selector. Once an envelope has spent something this month, its card has a bar of that spending against what it had (spent plus what is left), grey until it is well ahead of the month (amber) or overspent (red). An envelope marked *may go below zero* (FR-24) has no bar. The home screen is this month; past months are in Reports ([#3](https://github.com/sakian/manilla/issues/3)). |
| VW-2 | Pace marker on each bar showing how far through the month you are. | S | Built. A tick on each bar; a part-spent envelope more than ten points past it turns amber. A bill paid in full early is done, not ahead. |
| VW-3 | Dashboard callouts: overspent envelopes, unallocated income, transactions awaiting review, and the FR-37 balance check. | M | Built, as one ranked list shown on every main screen. Unallocated income is the exception (see FR-31): only Available below zero is a callout. |
| VW-4 | Envelope view: envelopes in groups with balance, budgeted and spent. Opening one shows its transactions, transfers, allocations and a balance-over-time chart. | M | Built. The transaction list, transfers and allocations are on the envelope's page; the balance over time is a chart in Reports, shown when an envelope is opened there for the chosen period, with a month-end table beneath it ([#4](https://github.com/sakian/manilla/issues/4)). |
| VW-5 | Account view: accounts with balances, and each account's transactions filterable by status, date, payee and envelope. | M | Built, unified. One `/transactions` screen behind every filter. On a wide screen it also sits beside the envelope and account lists, showing whichever row was chosen ([#35](https://github.com/sakian/manilla/issues/35)). |
| VW-6 | Global transaction search and filter (text, amount range, date range, envelope, status). | M | Built |

## Reports

| ID | Requirement | Pri | Status |
| --- | --- | --- | --- |
| RP-1 | Spending per envelope and per group over a custom date range, with drill-down. | M | Built |
| RP-2 | Monthly trend of spending for one or more envelopes, over any number of months. | M | Built |
| RP-3 | Compare two periods (this month against last, this year against last) per envelope. | S | Not built ([#5](https://github.com/sakian/manilla/issues/5)) |
| RP-4 | Income against spending by month, and budgeted against actual per envelope. | S | Not built ([#5](https://github.com/sakian/manilla/issues/5)) |
| RP-5 | Reports exclude transfers and count each split at its envelope's share. | M | Built by construction: reports read envelope lines, never transactions. |
| RP-6 | Export any report or transaction list as CSV. | M | Built |

## Insights

Code does the arithmetic and detection; a language model only explains findings in
plain words, so numbers shown are always computed, never generated. None of this
is built.

| ID | Requirement | Pri | Status |
| --- | --- | --- | --- |
| AI-1 | Anomaly detection against the payee's or envelope's own history — a utility bill more than 30% above its trailing 12-month average, or an unusually large charge from a new payee. | S | Partial, by payee. A steady payee (four or more charges in the year, varying by under 25%) charging over 30% and $10 above its average, and a first charge from a payee bigger than 95% of the year's charges and at least $100, within the last 31 days. Not yet by envelope ([#11](https://github.com/sakian/manilla/issues/11)). |
| AI-2 | Each insight states the finding, the numbers behind it, and a suggested next step. | S | Built, by template with no model: a notice with the charge, its date, its usual or the threshold it passed, and what to check. |
| AI-3 | Trend detection: an envelope rising or falling steadily over several months, adjusted for seasonality once a year of data exists. | S | Not built ([#11](https://github.com/sakian/manilla/issues/11)) |
| AI-4 | Recurring-charge detection: new subscriptions, price increases, and charges that stopped or doubled. | C | Not built ([#11](https://github.com/sakian/manilla/issues/11)) |
| AI-5 | Budget suggestions: an envelope consistently over or under budget gets a proposed new amount, applied only if accepted. | C | Not built ([#11](https://github.com/sakian/manilla/issues/11)) |
| AI-6 | An insights inbox where each item can be dismissed, snoozed, or marked "expected" to teach the detector. | S | Partial. Each finding has an "Expected" button that puts it away for good; no inbox, snoozing or learning ([#11](https://github.com/sakian/manilla/issues/11)). |
| AI-7 | Natural-language questions about your own data, answered from computed queries, with the underlying rows shown. | C | Not built ([#11](https://github.com/sakian/manilla/issues/11)) |

## Migration

A one-time wizard brings in a multi-year history from another envelope budgeting
app, so reports, trends and categorization work from day one. The wizard asks
which app the file came from, so a second format is a loader rather than a
rewrite; one is implemented.

| ID | Requirement | Pri | Status |
| --- | --- | --- | --- |
| MG-1 | Import the exported transaction files through a guided wizard. Accept several files in one run and deduplicate across them. | M | Built |
| MG-2 | Preserve date, amount, payee, notes, account and envelope for every transaction. | M | Built |
| MG-3 | Show an envelope and group mapping step: merge, rename or archive before anything is written. | M | Built |
| MG-4 | Reproduce income, envelope-to-envelope transfers, account transfers and splits, so historical envelope balances come out right. Anything the export cannot represent is listed rather than guessed. | M | Built |
| MG-5 | Imported history is marked with its source and pre-set to confirmed, since it was already categorized. | M | Built |
| MG-6 | Run into a staging area first. Commit only after the reconciliation check, and allow the whole migration to be undone. | S | Built |
| MG-7 | Reconciliation report: compare envelope and account balances at the migration date with the balances you enter from the old app, and list every difference. | M | Built. Offered at the end of the wizard and on its own page from Settings. Balances are read on the export's last day and adjustments dated then; the server works out each difference itself. Accounts are compared but never adjusted. |
| MG-8 | Migrated history seeds the payee history and AI examples immediately. | M | Built |
| MG-9 | The first bank import will overlap the last weeks of migrated history. Match on account, date and amount and attach the bank's transaction ID to the existing row instead of adding a duplicate. | M | Built |

**Known limit.** Past monthly *allocations* are not in a transaction export, so
past envelope *balances* cannot be rebuilt — only past *spending*. The wizard says
so before writing anything and closes the gap with dated adjustments you read off
your old app, rather than with a number from nowhere.

## Ledgers

Separate sets of books behind one sign-in — business and household, say —
that share nothing, so money crossing between them is entered on each side
([#23](https://github.com/sakian/manilla/issues/23)). Linked transactions across
ledgers, and business accounting (equity, deductibility), are out of scope.

| ID | Requirement | Pri | Status |
| --- | --- | --- | --- |
| LG-1 | Keep up to four ledgers behind one sign-in, each a database of its own with its own accounts, envelopes, rules and history. No query reads two, and each keeps the FR-37 invariant on its own. | S | Built |
| LG-2 | Open a ledger from Settings and rename any, the first included. None can be closed from the app: a ledger holding money cannot be hidden. | S | Built |
| LG-3 | With more than one ledger, name the open one on every screen in its own colour, and switch between them. With one, nothing changes. | S | Built |
| LG-4 | Refuse to import a statement whose bank account belongs to another ledger, saying which; warn when one is mapped in both. | S | Built |
| LG-5 | One AI switch, call budget and call log for the account, covering every ledger (NF-5); the merchant cache stays with each ledger. | S | Built |
| LG-6 | After a new transaction is saved, offer to record its other side in another ledger, filled in with the same amount and day in the other direction, as a second save. | S | Built |
| LG-7 | Migrations and backups cover every ledger, read from the same list the app uses, so a ledger opened in the app is never left out. | M | Built |

## Non-functional

This is financial data, so correctness, security and control over what reaches a
model rank above features.

| ID | Area | Requirement | Status |
| --- | --- | --- | --- |
| NF-1 | Money accuracy | Store amounts as integers in the currency's smallest unit, never floating point. Balances must always be reproducible from the transaction, allocation and transfer records. | Built |
| NF-2 | Integrity | Imports and migrations are atomic: they fully apply or not at all. Edits and deletions keep an audit trail. | Built. Every writer runs in one database transaction. Updates to and deletions of transactions, envelope lines and envelope moves are recorded in `audit_log` by a trigger, in the same transaction as the change; each entry names the person who made the change, carried from the signed-in session to the trigger as a transaction-local setting (or the daily bank sync, for its own changes). Transactions and envelope moves also keep who created them, filled by the database from the same setting: the trigger records changes, not arrivals, and a move is never changed, so this is what says who moved money. It is in the JSON export; a transaction's dialog shows its history, starting with who added it, and an envelope's history says who made each move. |
| NF-3 | Authentication | Strong sign-in: passkeys, with session timeouts. | Built. Passkeys plus single-use recovery codes; sessions lapse after 14 idle days and end after 30 days. After five wrong recovery codes each try waits longer, up to 15 minutes, and each is logged. More people join by a single-use invitation link that lapses after three days, each with their own passkeys and codes. Recovery codes are refused over Funnel. Changes to who can sign in, and recovery codes used or tried, are kept, shown as a notice to the members who did not make them, sent to the phones of those members that turned notifications on (#87), and optionally posted to a webhook. |
| NF-4 | Data protection | Encrypt in transit and at rest. No bank credentials are ever stored. | Partial. TLS via the Tailscale node (with HSTS once it can be public through Funnel), and no credentials exist to store; at-rest encryption is the host's disk, not the app's. |
| NF-5 | AI data minimization | Send the model only what the task needs. Settings show exactly what is sent, with an off switch. | Built. Payee text, amount, date, memo and envelope names — see the note in the README about what a bank writes into a memo. For an Amazon charge matched to its shipping email (CA-10), the item names too. |
| NF-6 | Data ownership | Full export of all data as CSV and JSON at any time, and a delete-everything option. | Built |
| NF-7 | Backup and recovery | Automated daily backups with a tested restore procedure. | Built |
| NF-8 | Performance | Dashboard under 1 second with 10 years of history. A 1,000-row import previews in under 5 seconds. | Partial. Met on a real multi-year database; not continuously measured. |
| NF-9 | Usability | Works on a phone-sized screen. Keyboard-navigable review queue. WCAG 2.1 AA contrast. | Built |
| NF-10 | Graceful degradation | If the AI service is down, everything else keeps working, and failed items retry later. | Built. A failed call stops the layer, not the import. |
| NF-11 | Observability | Import and AI errors are logged and visible in plain language, not only to a developer. | Built |
| NF-12 | Testability | Import parsing, deduplication and balance maths are covered by automated tests using real, anonymized bank files. | Built |

## Business rules

1. Envelope balance = its transaction lines (pending included) + moves in − moves out.
2. The sum of all envelope balances, income included, equals the sum of all account balances. Checked after every write (FR-37).
3. A transaction's amount equals the sum of its lines.
4. Transfers between your own accounts have no envelope lines and never appear in spending.
5. Income enters the income envelope. Only an allocation move takes it out.
6. Confirming a transaction changes its status, not any balance.
7. Every transaction keeps every external ID it has ever had, so later imports can match rather than duplicate.

## Data model

Money lives in two ledgers that must always agree: accounts hold real money,
envelopes hold its assignment. A transaction changes both at once, while an
envelope move changes only envelopes.

```mermaid
erDiagram
    ACCOUNT ||--o{ TRANSACTION : holds
    IMPORT_BATCH ||--o{ TRANSACTION : creates
    TRANSACTION ||--|{ TXN_LINE : "split into"
    TRANSACTION ||--o| SUGGESTION : has
    ENVELOPE_GROUP ||--o{ ENVELOPE : contains
    ENVELOPE ||--o{ TXN_LINE : receives
    ENVELOPE ||--o{ ENVELOPE_MOVE : "moves in and out"
    ENVELOPE ||--o{ BUDGET_LINE : "planned by"
    RULE }o--|| ENVELOPE : assigns
```

| Entity | Holds |
| --- | --- |
| Transaction | Account, date, amount, raw and cleaned payee, status, source and external IDs for deduplication. |
| Txn line | One envelope's share of a transaction. An unsplit transaction has one line. |
| Suggestion | The proposed envelope, which layer produced it, confidence and reason. Kept apart from the confirmed lines so accuracy can be measured. |
| Envelope move | An allocation from income, or a transfer between envelopes: from, to, amount, date, kind. |
| Budget line | Envelope, month (or default), planned amount. |
| Rule | Match conditions and target envelope. |
| Import batch | File or sync run, counts, and the ability to undo. |

The schema is `db/schema.ts`, and it is the authority; this table is the summary.

## Scope

Version 1 is a single-household tool.

**Assumptions.** One household, whose members each sign in as themselves and
share everything: there are no roles. One or more independent ledgers behind
that sign-in (business and household books, say), each a separate database that
shares nothing with the others; money moving between them is entered on both
sides ([#23](https://github.com/sakian/manilla/issues/23)).
One currency. A responsive web app, usable on phone and desktop. Bank data enters
by file import. AI features call a hosted model, so a cost and privacy control is
required.

**Out of scope for now.** Investment tracking, net worth, debt payoff planning,
bill payment. Multi-currency, tax reporting, business accounting (equity, deductible
expenses), and transactions linked across ledgers. Shared budgets with separate
permissions for many users.
