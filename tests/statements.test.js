import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { setupTestApp, teardownTestApp } from './helpers/buildApp.js';
import User from '../models/user.js';
import Lab from '../models/lab.js';
import Test from '../models/test.js';
import Booking from '../models/booking.js';
import LedgerEntry from '../models/ledgerEntry.js';
import Statement from '../models/statement.js';
import Notification from '../models/notification.js';
import PlatformSettings from '../models/platformSettings.js';
import { invalidatePlatformSettingsCache } from '../services/platformSettingsService.js';
import { computePricing } from '../services/_shared/pricing.js';
import { istWeekBounds } from '../services/_shared/dues.js';
import {
  buildUpiLink, closeWeekForLab, runWeeklyStatements, getStatementLines, renderStatementPdf, statementSummary, generateStatementPdf,
} from '../services/statementService.js';
import { runWeeklyStatementJob } from '../scheduler/jobs/weeklyStatementJob.js';
import { storage } from '../integrations/storage/storage.js';
import { initScheduler } from '../scheduler/index.js';

let app, owner, lab, otherLab, labTest, customer;

const DAY = 24 * 60 * 60 * 1000;
// Week 47 of 2026: Mon 16 Nov 00:00 IST → Mon 23 Nov 00:00 IST.
const W1 = { start: new Date('2026-11-15T18:30:00.000Z'), end: new Date('2026-11-22T18:30:00.000Z') };
// Week 48: Mon 23 Nov → Mon 30 Nov IST.
const W2 = { start: W1.end, end: new Date('2026-11-29T18:30:00.000Z') };
const IN_W1 = new Date('2026-11-18T05:00:00.000Z');
const IN_W2 = new Date('2026-11-25T05:00:00.000Z');
const AFTER_W1 = new Date('2026-11-23T06:00:00.000Z'); // Mon 11:30 IST: W1 is the last ended week
const AFTER_W2 = new Date('2026-11-30T06:00:00.000Z');

const STANDARD = computePricing({ labPrice: 1000, collectionFee: 100, couponDiscount: 50, convenienceFee: 29, commissionRate: 0.15 }); // owed 129
const COUPON = computePricing({ labPrice: 200, collectionFee: 0, couponDiscount: 100, convenienceFee: 29, commissionRate: 0.15 }); // owed −41

let n = 0;
const makeBooking = ({ forLab = lab, pricing = STANDARD, status = 'COLLECTED' } = {}) => {
  n += 1;
  return Booking.create({
    user: customer._id, lab: forLab._id, tests: [labTest._id],
    scheduledDate: IN_W1, slot: { start: `${String(8 + (n % 10)).padStart(2, '0')}:00` },
    collectionType: 'IN_LAB', patient: { name: 'Ravi Kumar', isSelf: true },
    totalAmount: pricing.patientPays, status, paymentMethod: 'PAY_AT_LAB', pricing,
    code: `LBZ-T${n}`,
  });
};

const entry = ({ forLab = lab, booking, type = 'BOOKING_EARNED', amount, note, createdAt = IN_W1 }) =>
  LedgerEntry.create({
    lab: forLab._id, booking: booking?._id, type,
    amount: amount ?? booking.pricing.owedToLabzy, note, createdAt,
  });

const quietLog = () => {
  const lines = { info: [], warn: [], error: [] };
  const mk = (lvl) => (...args) => { lines[lvl].push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')); };
  return { info: mk('info'), warn: mk('warn'), error: mk('error'), lines };
};

const setUpi = async (labzyUpiId) => {
  await PlatformSettings.deleteMany({});
  await PlatformSettings.create({ labzyUpiId, labzyUpiName: 'Labzy' });
  invalidatePlatformSettingsCache();
};

before(async () => {
  app = await setupTestApp();
  await LedgerEntry.syncIndexes();
  await Statement.syncIndexes();
});
after(async () => { await teardownTestApp(app); });

beforeEach(async () => {
  await Promise.all([
    User.deleteMany({}), Lab.deleteMany({}), Test.deleteMany({}), Booking.deleteMany({}),
    Statement.deleteMany({}), Notification.deleteMany({}),
    LedgerEntry.collection.deleteMany({}),
  ]);
  await setUpi('labzy@okaxis');
  owner = await User.create({ name: 'Owner', email: 'st-owner@x.com', roles: ['LAB_OWNER'] });
  const otherOwner = await User.create({ name: 'Other', email: 'st-other@x.com', roles: ['LAB_OWNER'] });
  customer = await User.create({ name: 'Ravi', email: 'st-cust@x.com', phone: '9876543210', roles: ['CUSTOMER'] });
  const mk = (ownerId, name) => Lab.create({
    onboardingStatus: 'APPROVED', owner: ownerId, name,
    location: { type: 'Point', coordinates: [77.5, 12.9] }, isActive: true, isVerified: true,
  });
  lab = await mk(owner._id, 'Statement Lab');
  otherLab = await mk(otherOwner._id, 'Quiet Lab');
  labTest = await Test.create({ lab: lab._id, name: 'CBC', price: 1000, isActive: true });
});

// ---- istWeekBounds -------------------------------------------------------------------------

test('istWeekBounds: Sunday 23:00 IST belongs to the week starting the previous Monday', () => {
  const { start, end } = istWeekBounds(new Date('2026-11-22T17:30:00Z')); // Sun 23:00 IST
  assert.equal(start.toISOString(), '2026-11-15T18:30:00.000Z');      // Mon 16 Nov 00:00 IST
  assert.equal(end.toISOString(), '2026-11-22T18:30:00.000Z');
});

test('Monday 00:30 IST belongs to the new week', () => {
  const { start, end } = istWeekBounds(new Date('2026-11-22T19:00:00Z')); // Mon 23 Nov 00:30 IST
  assert.equal(start.toISOString(), '2026-11-22T18:30:00.000Z');
  assert.equal(end.toISOString(), '2026-11-29T18:30:00.000Z');
  // Exactly Monday 00:00 IST is the start of its own week.
  assert.equal(istWeekBounds(new Date('2026-11-22T18:30:00Z')).start.toISOString(), '2026-11-22T18:30:00.000Z');
  // Monday 05:00 UTC-day vs IST-day: 2026-11-16T01:00Z is Mon 06:30 IST.
  assert.equal(istWeekBounds(new Date('2026-11-16T01:00:00Z')).start.toISOString(), '2026-11-15T18:30:00.000Z');
});

// ---- closeWeekForLab -----------------------------------------------------------------------

test('closing a week attaches entries and computes totals and dueDate', async () => {
  const a = await makeBooking({ pricing: STANDARD });
  const b = await makeBooking({ pricing: COUPON });
  await entry({ booking: a });
  await entry({ booking: b });
  await entry({ type: 'ADJUSTMENT', amount: 10, note: 'Manual fix' });
  const late = await entry({ booking: await makeBooking(), createdAt: IN_W2 }); // after the period

  const s = await closeWeekForLab({ lab, periodStart: W1.start, periodEnd: W1.end, log: quietLog() });
  assert.ok(s);
  assert.equal(s.code, `STM-202647-${String(lab._id).slice(-4)}`);
  assert.equal(s.periodStart.toISOString(), W1.start.toISOString());
  assert.equal(s.periodEnd.toISOString(), W1.end.toISOString());
  assert.equal(s.dueDate.toISOString(), new Date(W1.end.getTime() + 7 * DAY).toISOString());
  assert.equal(s.openingBalance, 0);
  assert.equal(s.periodNet, 129 - 41 + 10);
  assert.equal(s.closingBalance, 98);
  assert.deepEqual({ ...s.totals }, { bookings: 2, collectedFromPatients: 1079 + 129, labEarned: 950 + 170, dueToLabzy: 98 });
  assert.equal(s.amountPaid, 0);
  assert.equal(s.status, 'OPEN');
  assert.equal(s.pendingPayment, null);
  assert.equal(s.paymentLink, buildUpiLink({ upiId: 'labzy@okaxis', payeeName: 'Labzy', amount: 98, note: s.code }));
  assert.equal(s.pdfUri, null, 'no storage configured in tests → no pdfUri, statement still created');

  assert.equal(await LedgerEntry.countDocuments({ statement: s._id }), 3);
  assert.equal((await LedgerEntry.findById(late._id)).statement, undefined);

  const json = JSON.stringify(await Statement.findById(s._id).lean());
  assert.ok(!/commission|owedToLabzy/i.test(json), 'statement never carries per-booking commission data');

  // Owner gets an in-app notification.
  const notes = await Notification.find({ user: owner._id, event: 'STATEMENT_READY' });
  assert.equal(notes.length, 1);
  assert.match(notes[0].body, /Statement of dues/);
});

test('statement lines are owner-safe: booking lines carry no per-booking Due to Labzy; other lines keep their amount', async () => {
  const a = await makeBooking({ pricing: STANDARD });
  const kept = await makeBooking({ status: 'CANCELLED' });
  await Booking.updateOne({ _id: kept._id }, { $set: { collectedPayment: { amount: 200, method: 'CASH', at: IN_W1 } } });
  await entry({ booking: a });
  await entry({ type: 'ADJUSTMENT', amount: 10, note: 'Manual fix', createdAt: new Date(IN_W1.getTime() + 1000) });
  await entry({ booking: kept, type: 'KEPT_FEE_COMMISSION', amount: 30, note: 'Commission on ₹200 fee kept (CANCELLED)', createdAt: new Date(IN_W1.getTime() + 2000) });
  const s = await closeWeekForLab({ lab, periodStart: W1.start, periodEnd: W1.end, log: quietLog() });
  const lines = await getStatementLines(s._id);

  // Booking line: date, booking code, patient pays, you earn — and no dueToLabzy key at all.
  assert.deepEqual(Object.keys(lines[0]).sort(), ['bookingCode', 'date', 'kind', 'note', 'patientPays', 'youEarn']);
  assert.equal(lines[0].kind, 'BOOKING');
  assert.equal(lines[0].bookingCode, a.code);
  assert.equal(lines[0].patientPays, 1079);
  assert.equal(lines[0].youEarn, 950);
  assert.ok(!('dueToLabzy' in lines[0]));

  assert.equal(lines[1].kind, 'ADJUSTMENT');
  assert.equal(lines[1].bookingCode, null);
  assert.equal(lines[1].note, 'Manual fix');
  assert.equal(lines[1].dueToLabzy, 10);

  assert.equal(lines[2].kind, 'FEE');
  assert.equal(lines[2].bookingCode, kept.code);
  assert.equal(lines[2].note, 'Cancellation fee kept');
  assert.equal(lines[2].dueToLabzy, 30);
  assert.equal(lines[2].patientPays, null);
  assert.equal(lines[2].youEarn, null);

  assert.ok(!/commission|owedToLabzy/i.test(JSON.stringify(lines)));
  // Totals row still shows the full Due to Labzy for the period.
  assert.equal(s.totals.dueToLabzy, 129 + 10 + 30);
});

test('dues payments: periodNet excludes them, closing = opening + periodNet + payments; summary adds up', async () => {
  await entry({ booking: await makeBooking() }); // +129 in W1
  await runWeeklyStatements({ now: AFTER_W1, log: quietLog() });
  await entry({ booking: await makeBooking(), createdAt: IN_W2 }); // +129 in W2
  await entry({ type: 'DUES_PAYMENT', amount: -100, note: 'UPI UTR 1234', createdAt: new Date(IN_W2.getTime() + 1000) });
  await runWeeklyStatements({ now: AFTER_W2, log: quietLog() });

  const s = await Statement.findOne({ lab: lab._id, periodStart: W2.start });
  assert.equal(s.openingBalance, 129);
  assert.equal(s.periodNet, 129, 'periodNet excludes DUES_PAYMENT');
  assert.equal(s.totals.dueToLabzy, 129);
  assert.equal(s.closingBalance, 129 + 129 - 100);

  const summary = statementSummary(s);
  assert.deepEqual(summary, { openingBalance: 129, thisWeek: 129, paymentsReceived: -100, closingBalance: 158 });
  assert.equal(summary.openingBalance + summary.thisWeek + summary.paymentsReceived, summary.closingBalance);

  const lines = await getStatementLines(s._id);
  const payment = lines.find((l) => l.kind === 'PAYMENT');
  assert.equal(payment.dueToLabzy, -100);
  // The table (non-payment lines) Due to Labzy agrees with the totals row once hidden booking
  // amounts are counted: listed non-booking amounts + booking amounts = periodNet.
  const listedNonBooking = lines.filter((l) => l.kind !== 'PAYMENT' && l.kind !== 'BOOKING')
    .reduce((sum, l) => sum + l.dueToLabzy, 0);
  assert.equal(listedNonBooking, 0);
  assert.equal(lines.filter((l) => l.kind === 'PAYMENT').reduce((sum, l) => sum + l.dueToLabzy, 0), summary.paymentsReceived);

  const buf = await renderStatementPdf({ statement: s, lab, lines });
  assert.equal(buf.subarray(0, 4).toString(), '%PDF');
});

test('labs with no entries ever get no statement', async () => {
  const s = await closeWeekForLab({ lab: otherLab, periodStart: W1.start, periodEnd: W1.end, log: quietLog() });
  assert.equal(s, null);
  assert.equal(await Statement.countDocuments({}), 0);
});

// ---- job idempotency -----------------------------------------------------------------------

test('running the job twice makes one statement', async () => {
  await entry({ booking: await makeBooking() });
  const r1 = await runWeeklyStatements({ now: AFTER_W1, log: quietLog() });
  const r2 = await runWeeklyStatements({ now: AFTER_W1, log: quietLog() });
  assert.equal(r1.closed, 1);
  assert.equal(r2.closed, 0);
  assert.equal(await Statement.countDocuments({ lab: lab._id }), 1);
  assert.equal(await Statement.countDocuments({ lab: otherLab._id }), 0);
  assert.equal(await Notification.countDocuments({ event: 'STATEMENT_READY' }), 1);
});

test('concurrent double-run (Render restart) makes one statement per lab per week and does not crash', async () => {
  await entry({ booking: await makeBooking() });
  await entry({ forLab: otherLab, type: 'ADJUSTMENT', amount: 5, note: 'x' });
  const results = await Promise.all([
    runWeeklyStatements({ now: AFTER_W1, log: quietLog() }),
    runWeeklyStatements({ now: AFTER_W1, log: quietLog() }),
    runWeeklyStatementJob({ now: AFTER_W1, log: quietLog() }),
  ]);
  assert.equal(results.reduce((sum, r) => sum + r.closed, 0), 2);
  assert.equal(await Statement.countDocuments({ lab: lab._id, periodStart: W1.start }), 1);
  assert.equal(await Statement.countDocuments({ lab: otherLab._id, periodStart: W1.start }), 1);
  const s = await Statement.findOne({ lab: lab._id });
  assert.equal(s.closingBalance, 129);
  assert.equal(await Notification.countDocuments({ event: 'STATEMENT_READY' }), 2);
});

test('the job is a no-op when the last ended week is already closed for every lab with entries', async () => {
  const r = await runWeeklyStatementJob({ now: AFTER_W1, log: quietLog() });
  assert.equal(r.closed, 0);
  await entry({ booking: await makeBooking() });
  assert.equal((await runWeeklyStatementJob({ now: AFTER_W1, log: quietLog() })).closed, 1);
  assert.equal((await runWeeklyStatementJob({ now: new Date(AFTER_W1.getTime() + 3600_000), log: quietLog() })).closed, 0);
});

// ---- carry-forward -------------------------------------------------------------------------

test('reversal created after a closed week lands in the next statement, closed one unchanged', async () => {
  const b = await makeBooking();
  await entry({ booking: b });
  await runWeeklyStatements({ now: AFTER_W1, log: quietLog() });
  const closed = await Statement.findOne({ lab: lab._id, periodStart: W1.start }).lean();
  assert.equal(closed.closingBalance, 129);

  await entry({ booking: b, type: 'BOOKING_REVERSAL', amount: -129, note: 'Cancelled after collection', createdAt: IN_W2 });
  await runWeeklyStatements({ now: AFTER_W2, log: quietLog() });

  const closedAfter = await Statement.findById(closed._id).lean();
  assert.deepEqual(closedAfter, closed, 'closed statement untouched');
  assert.equal(await LedgerEntry.countDocuments({ statement: closed._id }), 1);

  const next = await Statement.findOne({ lab: lab._id, periodStart: W2.start });
  assert.equal(next.openingBalance, 129);
  assert.equal(next.periodNet, -129);
  assert.equal(next.closingBalance, 0);
  assert.equal(next.status, 'PAID');
  assert.equal(next.paymentLink, null);
  assert.equal(next.totals.bookings, 0);
  assert.equal(next.totals.collectedFromPatients, -1079);
  assert.equal(next.totals.labEarned, -950);
  assert.equal(next.totals.dueToLabzy, -129);
});

test('a late entry dated inside an already-closed week lands in the next statement', async () => {
  await entry({ booking: await makeBooking() });
  await runWeeklyStatements({ now: AFTER_W1, log: quietLog() });
  const late = await entry({ type: 'ADJUSTMENT', amount: 7, note: 'late', createdAt: IN_W1 });
  await runWeeklyStatements({ now: AFTER_W2, log: quietLog() });
  const next = await Statement.findOne({ lab: lab._id, periodStart: W2.start });
  assert.equal(String((await LedgerEntry.findById(late._id)).statement), String(next._id));
  assert.equal(next.closingBalance, 136);
});

// ---- UPI / status --------------------------------------------------------------------------

test('UPI link has amount with 2 decimals and encoded note', () => {
  assert.equal(buildUpiLink({ upiId: 'labzy@okaxis', payeeName: 'Labzy', amount: 129, note: 'STM-202647-ab12' }),
    'upi://pay?pa=labzy%40okaxis&pn=Labzy&am=129.00&cu=INR&tn=STM-202647-ab12');
  assert.equal(buildUpiLink({ upiId: 'a@b', payeeName: 'Labzy Health', amount: 5.5, note: 'a&b' }),
    'upi://pay?pa=a%40b&pn=Labzy%20Health&am=5.50&cu=INR&tn=a%26b');
});

test('zero or negative balance → no payment link, status PAID', async () => {
  await entry({ booking: await makeBooking({ pricing: COUPON }) }); // −41
  const s = await closeWeekForLab({ lab, periodStart: W1.start, periodEnd: W1.end, log: quietLog() });
  assert.equal(s.closingBalance, -41);
  assert.equal(s.status, 'PAID');
  assert.equal(s.paymentLink, null);
});

test('no Labzy UPI id configured → statement still created, paymentLink null, warning logged', async () => {
  await setUpi('');
  await entry({ booking: await makeBooking() });
  const log = quietLog();
  const s = await closeWeekForLab({ lab, periodStart: W1.start, periodEnd: W1.end, log });
  assert.equal(s.closingBalance, 129);
  assert.equal(s.status, 'OPEN');
  assert.equal(s.paymentLink, null);
  assert.ok(log.lines.warn.some((l) => /labzyUpiId/.test(l)));
});

// ---- PDF -----------------------------------------------------------------------------------

test('PDF is a "Statement of dues" stored at a storage path (not a public URL)', async (t) => {
  const uploads = [];
  t.mock.method(storage, 'uploadBuffer', async (buf, path) => { uploads.push({ buf, path }); return path; });
  await entry({ booking: await makeBooking() });
  const s = await closeWeekForLab({ lab, periodStart: W1.start, periodEnd: W1.end, log: quietLog() });
  assert.equal(uploads.length, 1);
  assert.match(s.pdfUri, new RegExp(`^statements/${lab._id}/${s._id}-[a-f0-9]{24}\\.pdf$`));
  assert.equal(uploads[0].path, s.pdfUri);
  assert.equal(uploads[0].buf.subarray(0, 4).toString(), '%PDF');
  assert.equal((await Statement.findById(s._id)).pdfUri, s.pdfUri);
});

test('renderStatementPdf titles the document "Statement of dues", never "Tax invoice"', async () => {
  await entry({ booking: await makeBooking() });
  const s = await closeWeekForLab({ lab, periodStart: W1.start, periodEnd: W1.end, log: quietLog() });
  const buf = await renderStatementPdf({ statement: s, lab, lines: await getStatementLines(s._id) });
  const raw = buf.toString('latin1');
  assert.match(raw, /\/Title \d+ 0 R/);         // info Title is an indirect string object…
  assert.match(raw, /\(Statement of dues\)/);    // …whose value is "Statement of dues"
  assert.ok(!/Tax invoice/i.test(raw));
});

test('concurrent statement PDF generation keeps one upload and returns its key to both callers', async (t) => {
  await entry({ booking: await makeBooking() });
  const log = quietLog();
  const statement = await closeWeekForLab({ lab, periodStart: W1.start, periodEnd: W1.end, log });
  const uploads = [];
  let completeUploads;
  const bothUploaded = new Promise((resolve) => { completeUploads = resolve; });
  t.mock.method(storage, 'uploadBuffer', async (_buffer, key) => {
    uploads.push(key);
    if (uploads.length === 2) completeUploads();
    await bothUploaded;
  });
  const deleted = t.mock.method(storage, 'deleteFile', async () => {});
  const results = await Promise.all([
    generateStatementPdf({ statement, lab, log }),
    generateStatementPdf({ statement, lab, log }),
  ]);
  const saved = await Statement.findById(statement._id);
  assert.equal(new Set(uploads).size, 2);
  assert.ok(uploads.includes(saved.pdfUri));
  assert.deepEqual(results, [saved.pdfUri, saved.pdfUri]);
  assert.deepEqual(deleted.mock.calls.map(({ arguments: [key] }) => key), uploads.filter((key) => key !== saved.pdfUri));
});

test('PDF upload failure never blocks the statement', async (t) => {
  t.mock.method(storage, 'uploadBuffer', async () => { throw new Error('bucket down'); });
  await entry({ booking: await makeBooking() });
  const log = quietLog();
  const s = await closeWeekForLab({ lab, periodStart: W1.start, periodEnd: W1.end, log });
  assert.ok(s);
  assert.equal(s.pdfUri, null);
  assert.ok(log.lines.error.some((l) => /bucket down/.test(l)));
});

// ---- reconciliation sweep ------------------------------------------------------------------

test('reconciliation sweep recovers missing BOOKING_EARNED and BOOKING_REVERSAL before closing', async () => {
  const collected = await makeBooking({ status: 'COMPLETED' }); // no ledger entry: hook failed
  const cancelled = await makeBooking({ status: 'CANCELLED' });
  await entry({ booking: cancelled }); // earned, but the reversal write failed
  const legacy = await Booking.create({
    user: customer._id, lab: lab._id, tests: [labTest._id], scheduledDate: IN_W1, slot: { start: '19:00' },
    collectionType: 'IN_LAB', patient: { name: 'Old', isSelf: true }, totalAmount: 500, status: 'COMPLETED',
  });

  // `now` well in the future so the recovered entries (createdAt = real now) fall inside the closing week.
  const future = new Date(Date.now() + 14 * DAY);
  const log = quietLog();
  await runWeeklyStatements({ now: future, log });

  const earned = await LedgerEntry.findOne({ booking: collected._id, type: 'BOOKING_EARNED' });
  assert.ok(earned, 'missing BOOKING_EARNED recovered');
  assert.equal(earned.amount, 129);
  assert.ok(Math.abs(earned.createdAt.getTime() - Date.now()) < 60_000, 'createdAt = now');
  const reversal = await LedgerEntry.findOne({ booking: cancelled._id, type: 'BOOKING_REVERSAL' });
  assert.ok(reversal, 'missing BOOKING_REVERSAL recovered');
  assert.equal(reversal.amount, -129);
  assert.equal(await LedgerEntry.countDocuments({ booking: legacy._id }), 0, 'legacy bookings never get entries');
  assert.ok(log.lines.warn.some((l) => l.includes(String(collected._id))));
  assert.ok(log.lines.warn.some((l) => l.includes(String(cancelled._id))));

  const s = await Statement.findOne({ lab: lab._id, periodStart: istWeekBounds(new Date(future.getTime() - 7 * DAY)).start });
  assert.ok(s);
  assert.equal(String(earned.statement ?? (await LedgerEntry.findById(earned._id)).statement), String(s._id));

  // Second sweep is idempotent.
  await runWeeklyStatements({ now: new Date(future.getTime() + 7 * DAY), log: quietLog() });
  assert.equal(await LedgerEntry.countDocuments({ booking: collected._id }), 1);
  assert.equal(await LedgerEntry.countDocuments({ booking: cancelled._id }), 2);
});

// ---- statement set-once guard --------------------------------------------------------------

test('statement is set once: updates must filter on statement: null; reassigning throws', async () => {
  const e = await entry({ booking: await makeBooking() });
  const s = await closeWeekForLab({ lab, periodStart: W1.start, periodEnd: W1.end, log: quietLog() });
  const other = new Statement()._id;
  await assert.rejects(LedgerEntry.updateOne({ _id: e._id }, { $set: { statement: other } }), /append-only/);
  await assert.rejects(LedgerEntry.updateMany({ lab: lab._id }, { $set: { statement: other } }), /append-only/);
  await assert.rejects(LedgerEntry.findOneAndUpdate({ _id: e._id, statement: s._id }, { $set: { statement: other } }), /append-only/);
  const doc = await LedgerEntry.findById(e._id);
  doc.statement = other;
  await assert.rejects(doc.save(), /append-only/);
  // The permitted filter simply matches nothing for an already-statemented entry.
  const r = await LedgerEntry.updateMany({ _id: e._id, statement: null }, { $set: { statement: other } });
  assert.equal(r.modifiedCount, 0);
  assert.equal(String((await LedgerEntry.findById(e._id)).statement), String(s._id));
});

// ---- crash recovery / boot run ---------------------------------------------------------------

test('a statement stuck mid-close for an older week is finished (oldest first) before the new week closes', async () => {
  const b1 = await makeBooking();
  await entry({ booking: b1 });
  // Simulate a crash in W1's close: statement inserted, some entries attached, never finished.
  const stuck = await Statement.create({
    lab: lab._id, code: 'STM-202647-xxxx', periodStart: W1.start, periodEnd: W1.end,
    dueDate: new Date(W1.end.getTime() + 7 * DAY),
  });
  await LedgerEntry.updateMany({ lab: lab._id, statement: null, createdAt: { $lt: W1.end } }, { $set: { statement: stuck._id } });
  // An entry from W1 that the crashed run had not attached yet, and a W2 entry.
  await entry({ type: 'ADJUSTMENT', amount: 11, note: 'w1 late', createdAt: new Date(IN_W1.getTime() + 1000) });
  await entry({ booking: await makeBooking(), createdAt: IN_W2 });

  const r = await runWeeklyStatements({ now: AFTER_W2, log: quietLog() }); // W2 is the last ended week
  assert.equal(r.closed, 2);

  const w1 = await Statement.findById(stuck._id);
  assert.ok(w1.closedAt, 'stuck statement finished');
  assert.equal(w1.openingBalance, 0);
  assert.equal(w1.periodNet, 140);
  assert.equal(w1.closingBalance, 140);
  assert.equal(w1.totals.bookings, 1);
  assert.equal(w1.status, 'OPEN');
  assert.ok(w1.paymentLink);

  const w2 = await Statement.findOne({ lab: lab._id, periodStart: W2.start });
  assert.equal(w2.openingBalance, 140, 'W2 opens from the finished W1');
  assert.equal(w2.periodNet, 129);
  assert.equal(w2.closingBalance, 269);
  assert.equal(await Notification.countDocuments({ event: 'STATEMENT_READY' }), 2);
});

test('initScheduler runs the weekly statements job shortly after boot', async () => {
  await entry({ booking: await makeBooking(), createdAt: new Date(Date.now() - 30 * DAY) });
  const fakeApp = { log: quietLog() };
  const timers = initScheduler(fakeApp, { bootDelayMs: 10 });
  try {
    for (let i = 0; i < 200 && !(await Statement.exists({ lab: lab._id, closedAt: { $ne: null } })); i += 1) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(await Statement.exists({ lab: lab._id, closedAt: { $ne: null } }), 'boot run closed the last ended week');
  } finally {
    for (const t of timers) { clearInterval(t); clearTimeout(t); }
  }
});
