/**
 * Bank of America "Your debit card was used" alert parser tests.
 *
 * Run:  node --test tests/bofa.test.js
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadParser() {
  const src = fs.readFileSync(
    path.resolve(__dirname, '..', 'gmail-transaction-alerts-Code.gs'),
    'utf8'
  );
  const context = vm.createContext({});
  vm.runInContext(src, context, { filename: 'appsscript-under-test.js' });
  return context;
}

const { parseAlert } = loadParser();

const BOFA_SENDER = 'Bank of America <onlinebanking@ealerts.bankofamerica.com>';
const FIXTURE_SUBJECT = 'Your debit card was used';
// The fixture's header comment mentions the subject and field wording, and
// htmlToText_ does not drop comments. Strip it so routing and field tests see
// only what the bank actually sends.
const FIXTURE_HTML = fs.readFileSync(
  path.resolve(__dirname, '..', 'fixtures', 'bofa-debit-card-used-alert.html'),
  'utf8'
).replace(/^\s*<!--[\s\S]*?-->/, '');

const EXPECTED = {
  transactionDate: '2026-03-07',
  institution: 'Bank of America',
  cardType: 'debit',
  last4: '4321',
  cardholder: '',
  merchant: 'SAMPLE.COM/BILL -5555550100 ,ST',
  amount: 12.34,
  eventType: 'purchase_authorization'
};

function fieldRow(label, value) {
  return '<tr><td><a>' + label + '</a></td>\n<td><a>' + value + '</a></td></tr>';
}

function alertHtml(rows) {
  return [
    '<div><table>',
    '<tr><td>\nYour debit card was used\n</td></tr>',
    '<tr><td><a>Your debit card was used online, by phone, by mail or at a location where a merchant keyed in your card number.</a></td></tr>',
    rows.join('\n'),
    '</table></div>'
  ].join('\n');
}

const DEFAULT_ROWS = {
  card: fieldRow('Your debit card', 'ending in <b>4321</b>'),
  amount: fieldRow('Amount', '$12.34'),
  merchant: fieldRow('Purchase made at', '<b>SAMPLE MART</b>'),
  date: fieldRow('Purchase date', '<b> March 07, 2026</b>')
};

function rowsWithout(key, overrides) {
  const rows = Object.assign({}, DEFAULT_ROWS, overrides || {});
  return Object.keys(rows).filter((k) => k !== key).map((k) => rows[k]);
}

test('Bank of America debit card purchase is extracted from the alert body', () => {
  const result = parseAlert(BOFA_SENDER, FIXTURE_SUBJECT, FIXTURE_HTML, '');
  assert.strictEqual(result.outcome, 'imported');
  assert.deepStrictEqual({ ...result.transaction }, EXPECTED);
});

test('Bank of America last 4 comes from "ending in", not the intro sentence', () => {
  const result = parseAlert(BOFA_SENDER, FIXTURE_SUBJECT, FIXTURE_HTML, '');
  assert.strictEqual(result.transaction.last4, '4321');
});

test('Bank of America date accepts a zero-padded day with leading whitespace', () => {
  const result = parseAlert(BOFA_SENDER, FIXTURE_SUBJECT, FIXTURE_HTML, '');
  assert.strictEqual(result.transaction.transactionDate, '2026-03-07');
});

test('Bank of America merchant is read from the alert, not hardcoded', () => {
  const html = alertHtml(rowsWithout(null, {
    merchant: fieldRow('Purchase made at', '<b>OTHER SAMPLE STORE</b>')
  }));
  const result = parseAlert(BOFA_SENDER, FIXTURE_SUBJECT, html, '');
  assert.strictEqual(result.outcome, 'imported');
  assert.strictEqual(result.transaction.merchant, 'OTHER SAMPLE STORE');
});

test('Bank of America label and value on the same line still parse', () => {
  const html = [
    '<p>Your debit card was used</p>',
    '<p>Your debit card ending in 4321</p>',
    '<p>Amount $1,234.56</p>',
    '<p>Purchase made at SAMPLE MART</p>',
    '<p>Purchase date March 7, 2026</p>'
  ].join('');
  const result = parseAlert(BOFA_SENDER, FIXTURE_SUBJECT, html, '');
  assert.strictEqual(result.outcome, 'imported');
  assert.strictEqual(result.transaction.amount, 1234.56);
  assert.strictEqual(result.transaction.merchant, 'SAMPLE MART');
  assert.strictEqual(result.transaction.last4, '4321');
});

test('Bank of America prefers HTML over a non-empty plain part', () => {
  // A Gmail-rendered plain part wraps bold values in asterisks.
  const plain = [
    'Your debit card was used',
    'Your debit card ending in *9999*',
    'Amount $99.99',
    'Purchase made at *WRONG SOURCE*',
    'Purchase date * January 01, 2026*'
  ].join('\n');
  const result = parseAlert(BOFA_SENDER, FIXTURE_SUBJECT, FIXTURE_HTML, plain);
  assert.strictEqual(result.outcome, 'imported');
  assert.deepStrictEqual({ ...result.transaction }, EXPECTED);
});

test('Bank of America leaves last 4 blank when the card row is missing', () => {
  const result = parseAlert(BOFA_SENDER, FIXTURE_SUBJECT, alertHtml(rowsWithout('card')), '');
  assert.strictEqual(result.outcome, 'imported');
  assert.strictEqual(result.transaction.last4, '');
});

['amount', 'merchant', 'date'].forEach((key) => {
  test('Bank of America alert missing its ' + key + ' row goes to review', () => {
    const result = parseAlert(BOFA_SENDER, FIXTURE_SUBJECT, alertHtml(rowsWithout(key)), '');
    assert.strictEqual(result.outcome, 'needs_review');
    assert.strictEqual(result.institution, 'Bank of America');
  });
});

test('Bank of America empty merchant cell does not capture the next label', () => {
  const html = alertHtml(rowsWithout(null, {
    merchant: fieldRow('Purchase made at', '<b> </b>')
  }));
  const result = parseAlert(BOFA_SENDER, FIXTURE_SUBJECT, html, '');
  assert.strictEqual(result.outcome, 'needs_review');
});

test('unknown Bank of America format from the trusted sender goes to review', () => {
  const result = parseAlert(
    BOFA_SENDER,
    'Your statement is available',
    '<p>Your statement is ready to view online.</p>',
    ''
  );
  assert.strictEqual(result.outcome, 'needs_review');
  assert.strictEqual(result.institution, 'Bank of America');
});

test('a forwarded or lookalike Bank of America alert is rejected', () => {
  [
    'someone@gmail.com',
    'alerts@bankofamerica.com',
    'onlinebanking@ealerts.bankofamerica.com.example.net',
    'ealerts.bankofamerica.com',
    'onlinebanking@bankofamerica.com'
  ].forEach((sender) => {
    const result = parseAlert(sender, FIXTURE_SUBJECT, FIXTURE_HTML, '');
    assert.strictEqual(result.outcome, 'needs_review');
    assert.strictEqual(result.reason, 'Untrusted sender');
  });
});

test('Bank of America sender match is case-insensitive', () => {
  const result = parseAlert(
    'OnlineBanking@eAlerts.BankOfAmerica.com',
    FIXTURE_SUBJECT,
    FIXTURE_HTML,
    ''
  );
  assert.strictEqual(result.outcome, 'imported');
});
