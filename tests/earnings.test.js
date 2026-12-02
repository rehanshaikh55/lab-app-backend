import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import bcrypt from 'bcryptjs';
import { setupTestApp, teardownTestApp } from './helpers/buildApp.js';
import User from '../models/user.js';
import Lab from '../models/lab.js';
import Test from '../models/test.js';
import Booking from '../models/booking.js';
import LedgerEntry from '../models/ledgerEntry.js';
import Statement from '../models/statement.js';
import PlatformSettings from '../models/platformSettings.js';
import { computePricing } from '../services/_shared/pricing.js';

// Imported after setupTestApp: config/env.js reads the JWT secrets at import time.
let closeWeekForLab, storage, invalidatePlatformSettingsCache, recordPaymentReceived, waiveStatement, istWeekBounds;
let app, owner, labA, labB, otherLab, labTest, customer, ownerToken, recepToken, otherToken;

const ERR = (code) => `https://labzy.in/errors/${code}`;
const W1 = { start: new Date('2026-11-15T18:30:00.000Z'), end: new Date('2026-11-22T18:30:00.000Z') };
const IN_W1 = new Date('2026-11-18T05:00:00.000Z');
// patient pays 1079, lab earns 950, owed to Labzy 129
const STANDARD = computePricing({ labPrice: 1000, collectionFee: 100, couponDiscount: 50, convenienceFee: 29, commissionRate: 0.15 });

let n = 0;
const makeBooking = (lab, pricing = STANDARD) => {
  n += 1;
  return Booking.create({
    user: customer._id, lab: lab._id, tests: [labTest._id],
    scheduledDate: IN_W1, slot: { start: `${String(8 + (n % 10)).padStart(2, '0')}:00` },
    collectionType: 'IN_LAB', patient: { name: 'Ravi Kumar', isSelf: true },
    totalAmount: pricing.patientPays, status: 'COLLECTED', paymentMethod: 'PAY_AT_LAB', pricing,
    code: `LBZ-E${n}`,
  });
};
const earned = async (lab, createdAt) => {
  const b = await makeBooking(lab);
  await LedgerEntry.create({ lab: lab._id, booking: b._id, type: 'BOOKING_EARNED', amount: 129, createdAt });
  return b;
};
const login = async (email) =>
  (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: 'pass123' } })).json().accessToken;
const call = (method, url, token, { labId, payload, accept } = {}) => app.inject({
  method, url, payload,
  headers: { authorization: `Bearer ${token}`, ...(labId ? { 'x-lab-id': String(labId) } : {}), ...(accept ? { accept } : {}) },
});
const closedStatement = async (lab = labA) => {
  await earned(lab, IN_W1);
  return closeWeekForLab({ lab, periodStart: W1.start, periodEnd: W1.end, log: { info() {}, warn() {}, error() {} } });
};
const FORBIDDEN_KEYS = /"(commission|commissionRate|owedToLabzy)"/;

before(async () => {
  app = await setupTestApp();
  ({ closeWeekForLab } = await import('../services/statementService.js'));
  ({ storage } = await import('../integrations/storage/storage.js'));
  ({ invalidatePlatformSettingsCache } = await import('../services/platformSettingsService.js'));
  ({ recordPaymentReceived } = await import('../services/ledgerService.js'));
  ({ waiveStatement } = await import('../services/adminFinanceService.js'));
  ({ istWeekBounds } = await import('../services/_shared/dues.js'));
  await LedgerEntry.syncIndexes();
  await Statement.syncIndexes();
});
after(async () => { await teardownTestApp(app); });

beforeEach(async () => {
  await Promise.all([
    User.deleteMany({}), Lab.deleteMany({}), Test.deleteMany({}), Booking.deleteMany({}),
    Statement.deleteMany({}), LedgerEntry.collection.deleteMany({}), PlatformSettings.deleteMany({}),
  ]);
  await PlatformSettings.create({ labzyUpiId: 'labzy@okaxis', labzyUpiName: 'Labzy' });
  invalidatePlatformSettingsCache();
  const passwordHash = await bcrypt.hash('pass123', 12);
  owner = await User.create({ name: 'Owner', email: 'er-owner@x.com', roles: ['LAB_OWNER'], passwordHash });
  const other = await User.create({ name: 'Other', email: 'er-other@x.com', roles: ['LAB_OWNER'], passwordHash });
  customer = await User.create({ name: 'Ravi', email: 'er-cust@x.com', phone: '9876543210', roles: ['CUSTOMER'], passwordHash });
  const mk = (o, name) => Lab.create({ onboardingStatus: 'APPROVED', owner: o._id, name,
    location: { type: 'Point', coordinates: [77.5, 12.9] }, isActive: true, isVerified: true });
  labA = await mk(owner, 'Branch A');
  labB = await mk(owner, 'Branch B');
  otherLab = await mk(other, 'Other Lab');
  labTest = await Test.create({ lab: labA._id, name: 'CBC', price: 1000, isActive: true });
  await User.create({ name: 'Recep', email: 'er-recep@x.com', roles: ['LAB_RECEPTIONIST'], labId: labA._id, passwordHash });
  ownerToken = await login('er-owner@x.com');
  recepToken = await login('er-recep@x.com');
  otherToken = await login('er-other@x.com');
});

test('summary: two collected bookings this week', async () => {
  const now = new Date();
  await earned(labA, now);
  await earned(labA, now);
  const res = await call('GET', '/api/partner/earnings/summary', ownerToken, { labId: labA._id });
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.equal(body.thisWeek.bookings, 2);
  assert.equal(body.thisWeek.labEarned, 1900);
  assert.equal(body.thisWeek.collectFromPatients, 2158);
  assert.equal(body.thisWeek.dueToLabzy, 258);
  assert.ok(body.thisWeek.periodStart);
  assert.equal(body.balance, 258);
  assert.equal(body.oldestUnpaidDueDate, null);
  assert.equal(body.oldestUnpaidStatementId, null);
  assert.equal(body.bookingsPausedForDues, false);
  assert.deepEqual(body.labzyUpi, { upiId: 'labzy@okaxis', name: 'Labzy' });
  assert.ok(!FORBIDDEN_KEYS.test(res.body));
});

test('summary: oldest unpaid statement is reported', async () => {
  const s = await closedStatement();
  const body = (await call('GET', '/api/partner/earnings/summary', ownerToken, { labId: labA._id })).json();
  assert.equal(body.oldestUnpaidStatementId, String(s._id));
  assert.equal(body.oldestUnpaidDueDate, s.dueDate.toISOString());
  assert.equal(body.balance, 129);
});

test('summary all=true sums branches and ignores X-Lab-Id', async () => {
  const now = new Date();
  await earned(labA, now);
  await earned(labA, now);
  await earned(labB, now);
  await Lab.updateOne({ _id: labB._id }, { bookingsPausedForDues: true });
  const res = await call('GET', '/api/partner/earnings/summary?all=true', ownerToken, { labId: otherLab._id });
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.equal(body.branches.length, 2);
  const a = body.branches.find((b) => b.labId === String(labA._id));
  const b = body.branches.find((x) => x.labId === String(labB._id));
  assert.equal(a.name, 'Branch A');
  assert.equal(a.thisWeek.dueToLabzy, 258);
  assert.equal(b.thisWeek.dueToLabzy, 129);
  assert.equal(b.bookingsPausedForDues, true);
  assert.equal(body.totals.bookings, 3);
  assert.equal(body.totals.collectFromPatients, 3237);
  assert.equal(body.totals.labEarned, 2850);
  assert.equal(body.totals.dueToLabzy, 387);
  assert.equal(body.totals.balance, 387);
  assert.equal(body.totals.thisWeek.dueToLabzy, 387);
});

test('receptionist gets 403 on every earnings route', async () => {
  const s = await closedStatement();
  for (const [method, url, payload] of [
    ['GET', '/api/partner/earnings/summary'], ['GET', '/api/partner/ledger'], ['GET', '/api/partner/statements'],
    ['GET', `/api/partner/statements/${s._id}`], ['GET', `/api/partner/statements/${s._id}/pdf`],
    ['POST', `/api/partner/statements/${s._id}/mark-paid`, { amount: 129, utr: '412345678901' }],
  ]) {
    const res = await call(method, url, recepToken, { labId: labA._id, payload });
    assert.equal(res.statusCode, 403, `${method} ${url}`);
  }
});

test('another owner or branch statement is 404 (detail, pdf, mark-paid)', async () => {
  const s = await closedStatement();
  for (const [method, suffix, payload] of [
    ['GET', '', undefined], ['GET', '/pdf', undefined], ['POST', '/mark-paid', { amount: 129, utr: '412345678901' }],
  ]) {
    const res = await call(method, `/api/partner/statements/${s._id}${suffix}`, otherToken, { labId: otherLab._id, payload });
    assert.equal(res.statusCode, 404, suffix);
    const branch = await call(method, `/api/partner/statements/${s._id}${suffix}`, ownerToken, { labId: labB._id, payload });
    assert.equal(branch.statusCode, 404, `branch ${suffix}`);
  }
  assert.equal((await call('GET', '/api/partner/statements/not-an-id', ownerToken, { labId: labA._id })).statusCode, 404);
});

test('ledger rows: no commission keys, booking rows have no dueToLabzy, non-booking rows do', async () => {
  const b = await earned(labA, IN_W1);
  await LedgerEntry.create({ lab: labA._id, type: 'ADJUSTMENT', amount: 10, note: 'Manual fix', createdAt: IN_W1 });
  await LedgerEntry.create({ lab: labA._id, type: 'DUES_PAYMENT', amount: -50, note: 'UPI payment', createdAt: IN_W1 });
  await LedgerEntry.create({ lab: labA._id, booking: (await makeBooking(labA))._id, type: 'KEPT_FEE_COMMISSION', amount: 15, createdAt: IN_W1 });
  await LedgerEntry.create({ lab: labB._id, type: 'ADJUSTMENT', amount: 999, createdAt: IN_W1 });
  const res = await call('GET', '/api/partner/ledger?limit=50', ownerToken, { labId: labA._id });
  assert.equal(res.statusCode, 200);
  assert.ok(!FORBIDDEN_KEYS.test(res.body));
  const { entries, total, page, limit } = res.json();
  assert.deepEqual([total, page, limit], [4, 1, 50]);
  const row = entries.find((e) => e.type === 'BOOKING_EARNED');
  assert.equal(row.booking.code, b.code);
  assert.equal(row.patientPays, 1079);
  assert.equal(row.labEarns, 950);
  assert.ok(row.date);
  assert.ok(!('dueToLabzy' in row));
  const expected = { ADJUSTMENT: 10, DUES_PAYMENT: -50, KEPT_FEE_COMMISSION: 15 };
  for (const t of Object.keys(expected)) {
    assert.equal(entries.find((e) => e.type === t).dueToLabzy, expected[t]);
  }
  assert.equal(entries.find((e) => e.type === 'KEPT_FEE_COMMISSION').label, 'Cancellation fee kept');
});

test('ledger: date filter and pagination', async () => {
  await earned(labA, IN_W1);
  await earned(labA, new Date('2026-12-05T05:00:00.000Z'));
  const filtered = (await call('GET', '/api/partner/ledger?from=2026-11-18&to=2026-11-18', ownerToken, { labId: labA._id })).json();
  assert.equal(filtered.total, 1);
  const paged = (await call('GET', '/api/partner/ledger?limit=1&page=2', ownerToken, { labId: labA._id })).json();
  assert.equal(paged.entries.length, 1);
  assert.equal(paged.total, 2);
  assert.equal((await call('GET', '/api/partner/ledger?limit=1000', ownerToken, { labId: labA._id })).statusCode, 400);
});

test('statements list and detail', async () => {
  const s = await closedStatement();
  // an unclosed statement is hidden
  await Statement.create({ lab: labA._id, code: 'STM-OPEN', periodStart: W1.end, periodEnd: new Date(W1.end.getTime() + 7 * 864e5), dueDate: new Date() });
  const list = await call('GET', '/api/partner/statements', ownerToken, { labId: labA._id });
  assert.equal(list.statusCode, 200);
  const lb = list.json();
  assert.equal(lb.total, 1);
  assert.equal(lb.statements[0]._id, String(s._id));
  assert.equal(lb.statements[0].closingBalance, 129);
  assert.ok(!('pdfUri' in lb.statements[0]));

  const detail = await call('GET', `/api/partner/statements/${s._id}`, ownerToken, { labId: labA._id });
  assert.equal(detail.statusCode, 200);
  assert.ok(!FORBIDDEN_KEYS.test(detail.body));
  const d = detail.json();
  assert.equal(d.statement.code, s.code);
  assert.equal(d.statement.totals.dueToLabzy, 129);
  assert.equal(d.entries.length, 1);
  assert.equal(d.entries[0].patientPays, 1079);
  assert.ok(!('dueToLabzy' in d.entries[0]));
});

test('pdf: JSON url, 302 otherwise, regenerates when pdfUri is null', async () => {
  const s = await closedStatement();
  assert.equal(s.pdfUri, null);
  const orig = { up: storage.uploadBuffer, sign: storage.getSignedUrl };
  const uploaded = [];
  storage.uploadBuffer = async (buf, path) => { uploaded.push({ size: buf.length, path }); return path; };
  storage.getSignedUrl = async (path) => `https://signed.example/${path}?sig=1`;
  try {
    const json = await call('GET', `/api/partner/statements/${s._id}/pdf`, ownerToken, { labId: labA._id, accept: 'application/json' });
    assert.equal(json.statusCode, 200);
    assert.equal(uploaded.length, 1, 'regenerated once');
    const [{ path }] = uploaded;
    assert.match(path, new RegExp(`^statements/${labA._id}/${s._id}-[a-f0-9]{24}\\.pdf$`));
    assert.equal(json.json().url, `https://signed.example/${path}?sig=1`);
    assert.equal((await Statement.findById(s._id)).pdfUri, path);
    const redirect = await call('GET', `/api/partner/statements/${s._id}/pdf`, ownerToken, { labId: labA._id, accept: 'text/html' });
    assert.equal(redirect.statusCode, 302);
    assert.equal(redirect.headers.location, json.json().url);
    assert.equal(uploaded.length, 1, 'stored path reused');
  } finally {
    storage.uploadBuffer = orig.up;
    storage.getSignedUrl = orig.sign;
  }
});

test('mark-paid: validation, sets pendingPayment, second claim is 409', async () => {
  const s = await closedStatement();
  const url = `/api/partner/statements/${s._id}/mark-paid`;
  for (const payload of [
    { amount: 0, utr: '412345678901' }, { amount: 12.5, utr: '412345678901' }, { amount: 129, utr: 'abc' },
    { amount: 129, utr: 'x'.repeat(31) }, { amount: 129, utr: 'ab cd-ef!' }, { amount: 129, utr: '412345678901', extra: 1 }, { amount: 129 },
  ]) {
    assert.equal((await call('POST', url, ownerToken, { labId: labA._id, payload })).statusCode, 400, JSON.stringify(payload));
  }
  const ok = await call('POST', url, ownerToken, { labId: labA._id, payload: { amount: 129, utr: '  412345678901  ' } });
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.json().pendingPayment.amount, 129);
  assert.equal(ok.json().pendingPayment.utr, '412345678901');
  assert.ok(!FORBIDDEN_KEYS.test(ok.body));
  const again = await call('POST', url, ownerToken, { labId: labA._id, payload: { amount: 50, utr: '999999999999' } });
  assert.equal(again.statusCode, 409);
  assert.equal(again.json().type, ERR('PAYMENT_ALREADY_PENDING'));
  assert.equal((await Statement.findById(s._id)).pendingPayment.utr, '412345678901');
  assert.equal(await LedgerEntry.countDocuments({ type: 'DUES_PAYMENT' }), 0, 'confirmation belongs to Task 8');
});

test('query params can never override the auth context or reach another lab', async () => {
  await LedgerEntry.create({ lab: otherLab._id, type: 'ADJUSTMENT', amount: 777, createdAt: IN_W1 });
  await closeWeekForLab({ lab: otherLab, periodStart: W1.start, periodEnd: W1.end, log: { info() {}, warn() {}, error() {} } });
  for (const base of ['/api/partner/ledger', '/api/partner/statements', '/api/partner/earnings/summary']) {
    for (const q of [`user=${otherLab.owner}`, `labId=${otherLab._id}`, `lab=${otherLab._id}`]) {
      const res = await call('GET', `${base}?${q}`, ownerToken, { labId: labA._id });
      assert.equal(res.statusCode, 400, `${base}?${q}`);
      assert.ok(!res.body.includes('777'));
    }
  }
});

test('kept-fee rows never mention commission: neutral stored note, labelled rows in ledger, statement and summary', async () => {
  const b = await Booking.create({
    user: customer._id, lab: labA._id, tests: [labTest._id], scheduledDate: new Date(), slot: { start: '07:00' },
    collectionType: 'IN_LAB', patient: { name: 'Ravi Kumar', isSelf: true }, totalAmount: STANDARD.patientPays,
    status: 'NO_SHOW', paymentMethod: 'PAY_AT_LAB', pricing: STANDARD, code: 'LBZ-KF1',
  });
  await recordPaymentReceived({ lab: labA, bookingId: b._id, amount: 200, method: 'CASH', actor: owner });
  const entry = await LedgerEntry.findOne({ booking: b._id, type: 'KEPT_FEE_COMMISSION' }).lean();
  assert.equal(entry.amount, 30);
  assert.equal(entry.note, 'Cancellation fee kept (LBZ-KF1)');
  // A legacy row written with the old wording must not leak either.
  await LedgerEntry.create({ lab: labA._id, booking: (await makeBooking(labA))._id, type: 'KEPT_FEE_COMMISSION', amount: 15,
    note: 'Commission on ₹100 fee kept (CANCELLED)' });
  const { start, end } = istWeekBounds(new Date());
  const s = await closeWeekForLab({ lab: labA, periodStart: start, periodEnd: end, log: { info() {}, warn() {}, error() {} } });
  const ledger = await call('GET', '/api/partner/ledger?limit=50', ownerToken, { labId: labA._id });
  const detail = await call('GET', `/api/partner/statements/${s._id}`, ownerToken, { labId: labA._id });
  const summary = await call('GET', '/api/partner/earnings/summary', ownerToken, { labId: labA._id });
  for (const res of [ledger, detail, summary]) {
    assert.equal(res.statusCode, 200, res.body);
    assert.ok(!/commission/i.test(res.body.replace(/KEPT_FEE_COMMISSION/g, '')), res.body);
    assert.ok(!res.body.includes('₹100') && !res.body.includes('₹200'), res.body);
  }
  for (const row of [...ledger.json().entries, ...detail.json().entries]) {
    assert.equal(row.label, 'Cancellation fee kept');
    assert.equal(row.note, 'Cancellation fee kept');
  }
});

test('summary thisWeek ignores entries already attached to a statement (e.g. a waiver of an older week)', async () => {
  const s = await closedStatement();
  await waiveStatement({ statementId: s._id, adminId: owner._id, note: 'goodwill' });
  await LedgerEntry.create({ lab: labA._id, type: 'ADJUSTMENT', amount: 10, note: 'Manual fix' });
  const body = (await call('GET', '/api/partner/earnings/summary', ownerToken, { labId: labA._id })).json();
  assert.equal(body.thisWeek.dueToLabzy, 10, 'the -129 waiver credit belongs to the waived statement, not this week');
  assert.equal(body.balance, 10);
});

test('pdf: a non-http signing result is a 503 PDF_UNAVAILABLE, never a raw storage path', async () => {
  const s = await closedStatement();
  const orig = { up: storage.uploadBuffer, sign: storage.getSignedUrl };
  storage.uploadBuffer = async (buf, path) => path;
  storage.getSignedUrl = async (path) => path; // the helper's failure fallback
  try {
    const res = await call('GET', `/api/partner/statements/${s._id}/pdf`, ownerToken, { labId: labA._id, accept: 'application/json' });
    assert.equal(res.statusCode, 503, res.body);
    assert.equal(res.json().type, ERR('PDF_UNAVAILABLE'));
    assert.ok(!res.body.includes('statements/'));
  } finally {
    storage.uploadBuffer = orig.up;
    storage.getSignedUrl = orig.sign;
  }
});
