# LESSONS.md

Durable lessons from working on this repository — the non-obvious things that cost time, and what to do about them next time. Each entry states the lesson, why it bit us, and how to apply it.

This is a living file. Add to it when a bug or review turns up something that wasn't obvious from reading the code. Do not add generic programming advice; only record what is specific to this project or to the environments it runs in (Google Apps Script, Gmail, Google Sheets).

---

## Sheets

### `getLastRow()` means "last row with anything in it", not "last row I wrote"

**What happened.** New transactions stopped appearing on the Transactions tab, even though the Setup tab correctly reported the newest one as *Last Imported Transaction*. The parse and the write were both succeeding. The user had added categorization columns and filled formulas down to a few hundred rows; `getLastRow()` counted those, so `getLastRow() + 1` appended each new row hundreds of rows below the real data, where nobody scrolled.

**Why it matters.** The failure is invisible. Nothing throws, the status line updates, dedup still works — the data is simply somewhere the user never looks. It is easy to misdiagnose as a parser failure and go rewrite a regex that was never broken.

**How to apply.** Use `lastUsedScriptRow_` to scan every script-owned column for the last occupied row. This ignores user formulas in non-script columns while still recognizing manually entered rows that contain Transaction Date, Merchant, or Amount but no Gmail Message ID. Never use `getLastRow()` as an append anchor on a sheet a user can edit. The same caution applies to `getDataRange()` and `appendRow()`, which have the same whole-sheet notion of "last".

### An append anchor must recognize rows the *user* wrote, not just rows the script wrote

**What happened.** The first fix for the anchor bug above scanned the `Gmail Message ID` column, on the reasoning that only the script writes it. That is true, and it is exactly why it was wrong. A row the user types by hand — a cash purchase — has no message ID, so the scan looked straight past it, the anchor landed on the row above, and the next import overwrote the user's row cell by cell. The first bug appended where nobody would look; this one destroyed data outright.

**Why it matters.** "Only the script writes this column" is a good property for *deduplication* and a bad one for *occupancy*. The two questions look similar and are not: "have I seen this message?" versus "is this row in use?" A single column answered the first correctly and the second wrongly.

**How to apply.** Ask what makes a row **occupied**, not what makes it *yours*. `lastUsedScriptRow_` checks every script-owned column, so a manual row that fills Transaction Date / Merchant / Amount registers as occupied. In general, when a user shares a data structure with a program, the program's notion of "used" has to include entries the user created — otherwise the program's first act is to destroy them.

### Read the label as evidence, and check what order the code writes it in

**What happened.** A user reported "it's tagging the emails as Imported, so it's accessing them, it just isn't writing to the sheet." That reading is backwards. `thread.addLabel(labels.imported)` runs *after* `appendTransaction_` returns, and the only other path to that label is `hasMessageId_` returning true. So the label does not mean "the script saw the email" — it means **the row is already in the sheet**, either just written or found by dedup. That single observation eliminated three live hypotheses (untrusted sender, missing header, failing append), because each of those fails *before* the label is applied.

**How to apply.** When a user reports a side effect, find where it is emitted and what must have already succeeded for control to reach that line. Side effects ordered after the real work are proof the work happened; the same side effect emitted first would have proved nothing. When adding a new side effect, place it after the operation it is meant to attest to — it becomes a free diagnostic later.

### The Imported label is not synonymous with a Transactions row

**What happened.** Chase daily account summaries upsert the Accounts sheet and then receive the same `Bank Transactions/Imported` label as purchase imports. Inferring “there must be a new Transactions row” from that label alone is wrong for balance emails; the label only means the script finished its write path for that message.

**How to apply.** When diagnosing “Imported but I don’t see it,” check Setup `Last Result` / `Last Account Balance Update` and the Accounts sheet as well as Transactions. Do not use the Imported label to decide which sheet was written.

### Gmail labels are account-wide; sheet writes are not

A user with two copies of the workbook can see correctly labeled mail and an apparently empty sheet, because the labels are global to the Gmail account while `SpreadsheetApp.getActive()` resolves to whichever spreadsheet the script is bound to. Diagnostics prints the workbook name and ID so this is one glance to confirm rather than a long hunt.

### Hidden columns make "add a column to the right" ambiguous

**What happened.** Columns I–M are hidden audit fields. To the user, column H (`Amount`) looks like the last column, so "I added columns to the right of the data" actually meant *inserted into the middle of the script's block*, silently shifting every hard-coded index. This is also why one added column worked and a later one didn't — the outcome depends entirely on where the insert landed.

**How to apply.** Resolve columns by header name at run time (`getColumnMap_`), never by literal index. If a required header is missing, fail loudly and name it rather than writing to the wrong place. Treat any literal column number in a `getRange` call as a bug.

### Write cell-by-cell when user formulas share the row

**Why.** A fixed-width `setValues([...])` spanning the script's columns will overwrite anything a user placed between them, and writing `null` into a cell clears a formula. Per-cell `setValue` into mapped columns is slower but preserves the user's work. At a handful of transactions per run, the cost is irrelevant — correctness wins.

### Only apply cosmetic sheet changes on first creation

**Why.** `initializeWorkbook()` runs on *every* import. Re-hiding audit columns each time would fight a user who deliberately unhid them. Check whether the sheet already existed before applying formatting or visibility.

---

## Parsing

### Diagnose from the audit trail before touching a regex

The Setup tab said the transaction imported; the Transactions tab didn't show it. That pair of facts localizes the bug precisely — parsing succeeded, placement failed — and rules out the parser without reading a line of it. Check what the script recorded about its own run first.

### Let the HTML-to-text normalizer do the structural work

Chase renders each field as a nested two-cell table row (`<td>Merchant</td><td>SAMPLE*COFFEE SHOP</td>`). `htmlToText_` turns every `</tr>` into a newline and remaining tags into spaces, but **source newlines between the two `<td>`s survive**, so live alerts often normalize to consecutive lines (`Merchant` then `SAMPLE*COFFEE SHOP`) rather than a single `Label Value` line. Field regexes must allow `\s*` between label and value. Anchoring to line boundaries (`(?:^|\n)\s*Merchant\b`) is then both simple and robust.

The alternative — regexing across the raw blob — would match the wrong things. This email body contains `manage your account` and `status of your accounts` in the footer, and a `$0.01` threshold amount *after* the real amount. Line anchoring plus first-match wins avoids all of it.

### USAA account activity uses different counterparty labels by direction

**What happened.** USAA bank-account debit and deposit alerts were originally imported with fixed Merchant labels while their `To:` and `From:` values were discarded. That hid the descriptive value carried by the email. When Merchant became dynamic, existing tests still expected the fixed labels and explicitly asserted that the now-required rows could be missing.

**Why it matters.** The two alert types use opposite labels for the value that belongs in Merchant: a debit uses the destination after `To:`, while a deposit uses the origin after `From:`. It is easy to swap them, continue discarding them, or allow an incomplete alert to import with an invented fallback.

**How to apply.** For USAA account debits, take Merchant from the required `To:` row. For USAA deposits, take Merchant from the required `From:` row. Accept the label and value on the same line or separated by whitespace-only normalized lines. If the applicable row is missing, send the alert to Needs Review. Tests must cover plain text, HTML, a changed synthetic Merchant value proving the field is dynamic, and removal of the required row.

### USAA field labels and values can have blank normalized lines between them

**What happened.** The debit and deposit merchant regexes allowed a same-line value or exactly one newline after `To:` / `From:`. A live alert normalized with an additional blank line, so the required merchant was present but the message went to Needs Review.

**How to apply.** When reading USAA two-cell fields, skip any number of whitespace-only lines before capturing the first nonblank value. Reject known field labels such as `Date:` or `Amount:` as values so an actually empty merchant field still goes to Needs Review. Keep regression tests for both debit `To:` and deposit `From:` rows with an intervening blank line.

### Chase debit alerts reuse the layout but not the vocabulary

**What happened.** Credit purchase parsing worked against a live credit alert (Account / Date / Merchant / Amount). The matching debit alert from the same sender used Account ending in / Made on / Description / Amount, so the credit-only regexes sent every debit purchase to Needs Review.

**How to apply.** Treat Chase credit and debit as two label dialects of one layout. Accept both label sets in `parseChasePurchase_`; do not assume "Merchant" or "Date" will appear. Debit account rows carry only `(...last4)`, so Card Type is `debit` from the alert wording — do not invent a product name.

### Chase transfer alerts are a third label dialect

**What happened.** Credit and debit purchase parsing still sent outbound transfers (`You sent $… to …`) to Needs Review. Those alerts reuse the nested two-cell layout but use Sent on / Recipient, a Transfer alert badge, and no Merchant or Description row.

**How to apply.** Detect transfer-shaped Chase mail (`You sent $…` or `Transfer alert`) and parse it in `parseChaseTransferOut_` — do not widen purchase regexes to accept Recipient/Sent on. Card Type is `transfer`; Event Type is `transfer_out`; Merchant is the recipient. Amount stays positive.

### Chase date values are not always bare dates

**What happened.** Chase deposit alerts label their date `Posted` and render the value as `Aug 21, 2026 at 4:02 AM ET`. `parseMonthNameDate_` is anchored with `^...$`, so handing it the whole cell returns `null` and the alert lands in Needs Review with no obvious cause.

**How to apply.** Field regexes capture only the `Mon D, YYYY` portion and let trailing time, timezone, or any other suffix fall outside the capture group — never pass a whole label value to `parseMonthNameDate_`. Keep the trailing time in the fixture so a regex that swallows it fails the test.

### A Chase deposit alert names no payer at all

**What happened.** Chase deposit (income) alerts carry no employer, originator, sender, or memo anywhere in the message. Unlike USAA deposits (`From:`) or Zelle receipts (`NAME sent you money`), there is no counterparty to read, so Merchant has no natural source.

**How to apply.** Merchant is the deposit type the alert states about itself, captured from the `You have a <type> deposit of $X` headline (subject as fallback) — `direct deposit`, `mobile deposit`. Read it, do not hardcode it: a hardcoded `direct deposit` silently mislabels every other deposit type. This is the same rule as USAA's dynamic `To:`/`From:` merchants, applied where the only honest source is the message's own description of the event.

### Amex large-purchase alerts do not use labeled rows, and the first dollar amount is the wrong one

**What happened.** Amex "Large Purchase Approved" mail has no Merchant / Amount / Date labels. After `htmlToText_`, the charge is three unlabeled lines: merchant, `$12.34*` (asterisk marks a pre-authorization), and a weekday-prefixed date (`Wed, Mar 7, 2026`). Earlier in the same body the alert says the purchase was "more than $1.00" — that is the user's notification threshold, not the charge. `Account Ending` is typically five digits. The subject line carries none of merchant, amount, or date.

**How to apply.** Pair the merchant line with the amount that sits next to the weekday date; ignore "more than $X". Capture only the `Mon D, YYYY` portion for `parseMonthNameDate_` — the weekday prefix makes the whole cell fail that function's `^...$` anchor. Store Account Ending as shown (4–5 digits) in Last 4 rather than truncating. Cardholder comes from `Dear NAME,` and stays blank if that greeting is missing. Do not invent a product name; Card Type is `credit`. Other mail from the Amex sender goes to Needs Review. Keep the threshold dollar figure in the fixture so a first-match `$` regex fails the test.

### Prefer a fallback source over a failed parse, but never invent a value

Credit merchant and amount also appear in the subject line; debit amount appears in the subject and merchant in the body headline. Falling back to those is recovering a value from a second real source — not the same as fabricating one. Chase alerts genuinely contain no cardholder name, so that field is left empty. Missing data goes to Needs Review or stays blank; it never gets guessed.

### Venmo splits the dollar amount across separate HTML nodes

**What happened.** Venmo's hero amount is four siblings: `$`, the dollar digits, a `display:none` span holding `.`, and the cents. After `htmlToText_`, that becomes `$ 12 . 34` rather than `$12.34`. The subject line already carries a clean `$12.34`, so subject is the primary amount source and the spaced body form is only a fallback.

**How to apply.** For Venmo, prefer subject amount/counterparty regexes (`You paid NAME $X.XX` / `NAME paid you $X.XX`) over reconstructing the split hero. Do not strip `display:none` content globally in `htmlToText_` just to fix this — that would be a cross-parser change for one sender's quirk.

### An empty Venmo `text/plain` part makes `plainBody || html` pick the wrong source

**What happened.** Live Venmo alerts are `multipart/alternative` with a blank text/plain body and all content in HTML. `parseAlert` used `normalizeText_(plainBody || htmlToText_(htmlBody))`. If `getPlainBody()` returned whitespace (truthy) or a flattened Gmail-synthesized plain string without a line-leading `Date`, the HTML was skipped or the Date regex missed, and a perfectly good payment went to Needs Review while subject parsing would have been fine.

**How to apply.** Normalize plain first and fall back to HTML only when plain is empty after normalize. For Venmo, prefer the HTML-derived text whenever it is present. Do not require `Date` at line start in the Venmo parser.

### Never widen the sender allowlist to make a parser work

The allowlist is a security boundary, not a convenience. A lookalike sender (`alerts@chase.com.example.net`) must be rejected even when the message body parses perfectly — there is a test asserting exactly this. If a legitimate email is being rejected, fix the sender entry, don't loosen the match.

### A trusted sender address lives in five places, and changing one is not enough

USAA migrated from `omem.usaa.com` to `mailcenter.usaa.com`. The PR that made that change edited `APP_CONFIG.trustedSenders` and nothing else, which left `main` with four failing tests and a `README.md` still advertising the dead address. The merge went in regardless, so the `tests` check was not enforced at the time.

The address is referenced from `APP_CONFIG.trustedSenders`, `tests/import-toggles.test.js` (a `deepStrictEqual` on the whole enabled-sender key set, plus a query-string match), `tests/chase-purchase.test.js` (the case-insensitivity test and the lookalike-rejection list), `tests/usaa.test.js`, `tests/amex.test.js`, and the `README.md` sender table. **Grep for the address before changing it** rather than editing the config alone.

Two things make this expensive to notice. An unlisted sender is not an error — it produces an "Untrusted sender" row in Import Issues, so affected alerts simply stop appearing and the symptom reads as "nothing is importing." And the lookalike-rejection tests keep passing after a botched swap, because a lookalike of a *no-longer-trusted* address is still correctly rejected; they stop testing anything useful without going red.

`trustedSenders` maps address → institution and `enabledTrustedSenders_` keys on the address while gating on the institution, so listing several addresses for one institution does work correctly and they share that institution's Setup toggle. Retiring an address is still the right call once you have positive evidence it is dead — just carry the change through every reference.

### A new branch in `parseUsaaPurchase_` is unreachable if `parseUsaa_` already claims the wording

**What happened.** A PR titled "Add support for USAA debit card transaction alerts" added a handler for `came out of your account ending in` inside `parseUsaaPurchase_`. That wording is matched by `parseUsaa_` one level up, which routes it to `parseUsaaAccountDebit_` and returns — so the new branch could never execute. It merged with no tests, and nothing failed, because unreachable code does not fail. It also set `cardType: 'debit'`, which would have collided with the Chase debit-*card* convention had it ever run.

**Why it matters.** Two contributors working the same alert family will not notice the collision from the diff alone: the added code reads correctly in isolation and the test suite stays green. The router is the only place the conflict is visible, and it is not in the diff.

**How to apply.** `parseUsaa_` is a dispatch table written as `if` statements — **read it before adding a parser branch anywhere below it**, and add the new alert's wording as a router case rather than as a fallthrough inside an existing parser. A new alert type should come with a test that asserts its `eventType`, which is what would have caught this: the test would have gotten `account_debit` instead of the new value and failed immediately.

---

## Fixtures and privacy

### A real merchant and amount are personal data

Redaction attention naturally goes to card numbers and names, but `CTLP*CANTEEN VENDING` / `$1.50` is a record of a real person's real purchase, and it had spread into doc prose and code comments — not just the fixture. Before publishing anything, grep for the real merchant string, the real last-4, and the account email across *all* files, including comments and Markdown.

### Adding a column to an existing sheet is a migration, not an edit

`getOrCreateSheet_` only wrote headers when a sheet was empty, so adding fields to `Import Issues` would have left every existing user on the old header row while the code wrote the new, longer value list — silently misaligning every future row against the wrong columns. `ensureHeaders_` appends only the missing headers, to the right, leaving existing positions and rows intact. Any change to a header list has to answer "what happens to a sheet that already has data?" before it lands.

### Untrusted text in a spreadsheet cell is a formula injection vector

A cell whose value begins with `=`, `+`, `-`, or `@` is evaluated by Sheets. Email subject lines come from outside the system, so they go through `safeCellText_`, which prefixes those with an apostrophe. The same applies to any future field sourced from message content.

### A forwarded sample is not the bank's email

**What happened.** The Bank of America debit-card sample arrived as a Gmail forward from the account holder. Its `From` was a personal Gmail address, its HTML was wrapped in a `gmail_quote` block with a second From/Date/Subject header, and its `text/plain` part was Gmail's rendering of the HTML, with bold values marked by asterisks (`ending in *4321*`, `Purchase made at *MERCHANT*`). None of those come from the bank.

**How to apply.** Trust the address in the quoted `From:` line (`onlinebanking@ealerts.bankofamerica.com`), never the forwarder's. The forwarded copy itself will, and should, keep landing in Import Issues as an untrusted sender. Build the fixture from the HTML part with the forward wrapper removed and quoted-printable decoded: soft line breaks (`December 08=` / `, 2026`) split values mid-token. Prefer HTML for that institution in `parseAlert` instead of teaching the parser about forwarding asterisks.

### A fixture's header comment can leak into the body the parser sees

**What happened.** `htmlToText_` has no comment handling. A `<!-- ... -->` block disappears only because `<[^>]+>` happens to swallow it as one tag, and that works only if the comment contains no `>`. A comment that mentions `<b>`, `<br />`, or `<span>` is cut at that first `>`, and the rest of its prose becomes body text. The Bank of America fixture's first draft leaked `Subject: Your debit card was used`, which would have satisfied the router even if the real headline were gone. Four older fixtures (`chase-daily-summary`, `chase-zelle-received`, `usaa-account-debit`, `usaa-deposit`) leak their comments today.

**How to apply.** Keep `<` and `>` out of fixture header comments, or strip the leading comment in the test before calling `parseAlert` (as `tests/bofa.test.js` does). To check a fixture, compare `normalizeText_(htmlToText_(raw))` with and without comments removed; the lengths should match.

### Fixtures must preserve structure, not content

A redacted fixture is only useful if it still exercises the real parsing path. Keep the tag nesting, field labels, whitespace, and quirks (including the unclosed `<a>` tag in Chase's date cell); replace only the values, with obviously fictitious ones.

---

## Apps Script and testing

### Apps Script files are plain scripts, not modules

There is no `require`/`export`. To test them under Node, evaluate the source in a `node:vm` context and read the resulting globals. Load `Config`/`Text`/`Parsers` only — the Workbook, Gmail, and Trigger functions reference Apps Script globals that don't exist in Node, which is fine as long as nothing calls them.

### `deepStrictEqual` compares prototypes across realms

An object built inside a `vm` context carries *that context's* `Object.prototype`, so `deepStrictEqual` fails with "same structure but not reference-equal" while printing two identical-looking objects. Spread the value into the host realm (`{ ...result.transaction }`) before asserting. Worth recognizing on sight — the error message is genuinely confusing.

### `node --test <dir>` is not portable

On Node 25 a bare directory argument is resolved as a module and throws `MODULE_NOT_FOUND`, which looks like a failing test but isn't. Pass explicit file paths or a glob.

---

## Repository hygiene

### Duplicated files drift, and the cost outlives the reason

`AGENTS.md` and `CLAUDE.md` are byte-identical copies, kept that way because different tools look for different filenames. Any duplicate is a drift hazard: name one copy authoritative, and regenerate the others as a required step of every change rather than editing them in parallel.

The repository used to carry a second such duplicate, `gmail-transaction-alerts-Code.txt`, a byte-identical copy of the `.gs` so the script could be opened on an iPad. It was removed once that convenience stopped being worth the upkeep. Its removal is a useful case study: a duplicate is load-bearing in more places than the file list suggests — `version-check.yml` diffed the two files and read the version out of both, `release.yml` linked to the `.txt` in every release note, and four Markdown files documented the `cp` step. **Deleting a duplicate means retiring the machinery that enforced it, in the same change.** Removing only the file leaves CI failing on a path that no longer exists.

### Verify from the location you'll actually ship from

The tests were re-run after copying the project into the git repo, not just in the original folder. Copy steps are exactly where a missing fixture or a bad relative path hides.
