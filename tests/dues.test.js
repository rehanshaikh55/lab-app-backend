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
import Notification from '../models/notification.js';
import PlatformSettings from '../models/platformSettings.js';
import { computePricing } from '../services/_shared/pricing.js';
import { allocateDues, istWeekBounds } from '../services/_shared/dues.js';

// These import config/env.js, which freezes env vars at first load: load them after setupTestApp().
let invalidatePlatformSettingsCache, closeWeekForLab, markStatementPaid, recomputeLabDues, runDuesEnforcement, statementDisplayStatus, statementSummary;
let confirmDuesPayment, waiveStatement, setDuesPauseOverride, applyLedgerForTransition, runDuesEnforcementJob, rejectPaymentClaim;

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-12-01T06:00:00.000Z');
const d = (offsetDays) => new Date(NOW.getTime() + offsetDays * DAY);

// ---- allocateDues (pure) -------------------------------------------------------------------
const stmt = (id, periodNet, dueInDays, over = {}) => ({
  id, periodStart: new Date(2026, 0, id), periodNet, dueDate: d(dueInDays), status: 'OPEN', ...over,
});
const alloc = (statements, paymentsTotal = 0, now = NOW) => allocateDues({ statements, paymentsTotal, now, graceDays: 14 });
const byId = (r) => Object.fromEntries(r.updates.map((u) => [u.id, u]));

test('allocateDues: one payment covering two weeks marks both PAID', () => {
  const u = byId(alloc([stmt(1, 100, 3), stmt(2, 150, 10)], 250));
  assert.deepEqual([u[1].status, u[1].amountPaid, u[2].status, u[2].amountPaid], ['PAID', 100, 'PAID', 150]);
});

test('allocateDues: partial payment pays the oldest first and leaves it PART_PAID', () => {
  const r = alloc([stmt(1, 100, 3), stmt(2, 150, 10)], 60);
  const u = byId(r);
  assert.deepEqual([u[1].status, u[1].amountPaid], ['PART_PAID', 60]);
  assert.deepEqual([u[2].status, u[2].amountPaid], ['OPEN', 0]);
  assert.equal(r.pause, false);
});

test('allocateDues: unpaid past dueDate is OVERDUE, even if part paid', () => {
  const u = byId(alloc([stmt(1, 100, -2), stmt(2, 100, -1)], 30));
  assert.equal(u[1].status, 'OVERDUE');
  assert.equal(u[1].amountPaid, 30);
  assert.equal(u[2].status, 'OVERDUE');
});

test('allocateDues: a credit week (-41) reduces the next week due', () => {
  const u = byId(alloc([stmt(1, -41, -10), stmt(2, 100, 3)], 0));
  assert.deepEqual([u[1].status, u[1].amountPaid], ['PAID', 0]);
  assert.deepEqual([u[2].status, u[2].amountPaid], ['PART_PAID', 41]);
});

test('allocateDues: pause only once the oldest unpaid is more than 14 days past dueDate', () => {
  assert.equal(alloc([stmt(1, 100, -13)]).pause, false);
  assert.equal(alloc([stmt(1, 100, -15)]).pause, true);
  assert.equal(alloc([stmt(1, 100, -15)], 100).pause, false, 'paid in full: no pause');
});

test('allocateDues: WAIVED statements are skipped and never pause', () => {
  const r = alloc([stmt(1, 500, -40, { status: 'WAIVED' }), stmt(2, 100, 3)], 0);
  assert.equal(r.updates.find((x) => x.id === 1), undefined);
  assert.equal(r.pause, false);
});

// ---- integration ---------------------------------------------------------------------------
let app, token, owner, admin, lab, labTest, customer;
const PRICING = computePricing({ labPrice: 1000, collectionFee: 100, couponDiscount: 50, convenienceFee: 29, commissionRate: 0.15 }); // owed 129
const quiet = { info() {}, warn() {}, error() {} };

let n = 0;
const makeBooking = (pricing = PRICING, status = 'COLLECTED') => {
  n += 1;
  return Booking.create({
    user: customer._id, lab: lab._id, tests: [labTest._id], scheduledDate: new Date(),
    slot: { start: '09:00' }, collectionType: 'IN_LAB', patient: { name: 'Ravi', isSelf: true },
    totalAmount: pricing.patientPays, status, paymentMethod: 'PAY_AT_LAB', pricing, code: `LBZ-D${n}`,
  });
};
// A closed lab-week statement with `amount` of dues, for the IST week starting `weekStart`.
const closedStatement = async (weekStart, amount, { forLab = lab } = {}) => {
  const periodEnd = new Date(weekStart.getTime() + 7 * DAY);
  await LedgerEntry.create({ lab: forLab._id, type: 'ADJUSTMENT', amount, note: 'seed', createdAt: new Date(weekStart.getTime() + DAY) });
  return closeWeekForLab({ lab: forLab, periodStart: weekStart, periodEnd, log: quiet });
};
const W = (monthDay) => istWeekBounds(new Date(`2026-${monthDay}T06:00:00Z`)).start;
const listed = async () => {
  const res = await app.inject({ method: 'GET', url: '/api/labs', headers: { authorization: `Bearer ${token}` } });
  assert.equal(res.statusCode, 200, res.body);
  return res.json().labs.length;
};
const mkLab = (name, extra = {}) => Lab.create({ onboardingStatus: 'APPROVED', owner: owner._id, name,
  location: { type: 'Point', coordinates: [77.5, 12.9] }, isActive: true, isVerified: true, ...extra });

before(async () => {
  app = await setupTestApp();
  ({ invalidatePlatformSettingsCache } = await import('../services/platformSettingsService.js'));
  ({ closeWeekForLab, markStatementPaid, recomputeLabDues, runDuesEnforcement, statementDisplayStatus, statementSummary } = await import('../services/statementService.js'));
  ({ confirmDuesPayment, waiveStatement, setDuesPauseOverride, rejectPaymentClaim } = await import('../services/adminFinanceService.js'));
  ({ applyLedgerForTransition } = await import('../services/ledgerService.js'));
  ({ runDuesEnforcementJob } = await import('../scheduler/jobs/duesEnforcementJob.js'));
  await LedgerEntry.syncIndexes();
  await Statement.syncIndexes();
});
after(async () => { await teardownTestApp(app); });

beforeEach(async () => {
  await Promise.all([User.deleteMany({}), Lab.deleteMany({}), Test.deleteMany({}), Booking.deleteMany({}),
    Statement.deleteMany({}), Notification.deleteMany({}), LedgerEntry.collection.deleteMany({}), PlatformSettings.deleteMany({})]);
  invalidatePlatformSettingsCache();
  owner = await User.create({ name: 'Owner', email: 'du-owner@x.com', roles: ['LAB_OWNER'] });
  admin = await User.create({ name: 'Admin', email: 'du-admin@x.com', roles: ['ADMIN'] });
  customer = await User.create({ name: 'Cust', email: 'du-cust@x.com', phone: '9876543210', roles: ['CUSTOMER'], passwordHash: await bcrypt.hash('pass123', 12) });
  lab = await mkLab('Dues Lab');
  labTest = await Test.create({ lab: lab._id, name: 'CBC', price: 1000, isActive: true });
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'du-cust@x.com', password: 'pass123' } });
  token = login.json().accessToken;
  if (!token) throw new Error(login.body);
});

test('markStatementPaid: sets pendingPayment, derived status PENDING_CONFIRMATION, validates input', async () => {
  const s = await closedStatement(W('11-16'), 200);
  assert.equal(statementDisplayStatus(s), 'OPEN');
  const upd = await markStatementPaid({ lab, statementId: s._id, amount: 200, utr: ' 123456789012 ' });
  assert.deepEqual([upd.pendingPayment.amount, upd.pendingPayment.utr], [200, '123456789012']);
  assert.ok(upd.pendingPayment.at);
  assert.equal(statementDisplayStatus(upd), 'PENDING_CONFIRMATION');

  await assert.rejects(markStatementPaid({ lab, statementId: s._id, amount: 200, utr: '123456789012' }),
    (e) => e.statusCode === 409 && e.code === 'PAYMENT_ALREADY_PENDING');

  const s2 = await closedStatement(W('11-23'), 100);
  const bad = [[0, '123456'], [10.5, '123456'], [-5, '123456'], ['x', '123456'], [10, '12345'], [10, 'abc-123456'], [10, 'a'.repeat(31)]];
  for (const [amount, utr] of bad) {
    await assert.rejects(markStatementPaid({ lab, statementId: s2._id, amount, utr }), (e) => e.statusCode === 400, `${amount}/${utr}`);
  }
  assert.equal((await Statement.findById(s2._id)).pendingPayment, null);
});

test('markStatementPaid: other lab, unknown id -> 404; PAID/WAIVED -> 409', async () => {
  const s = await closedStatement(W('11-16'), 200);
  const other = await mkLab('Other');
  await assert.rejects(markStatementPaid({ lab: other, statementId: s._id, amount: 5, utr: '123456' }), (e) => e.statusCode === 404);
  await assert.rejects(markStatementPaid({ lab, statementId: 'nope', amount: 5, utr: '123456' }), (e) => e.statusCode === 404);
  await Statement.updateOne({ _id: s._id }, { status: 'PAID' });
  await assert.rejects(markStatementPaid({ lab, statementId: s._id, amount: 5, utr: '123456' }), (e) => e.statusCode === 409);
  await Statement.updateOne({ _id: s._id }, { status: 'WAIVED' });
  await assert.rejects(markStatementPaid({ lab, statementId: s._id, amount: 5, utr: '123456' }), (e) => e.statusCode === 409);
});

test('confirm: DUES_PAYMENT entry, statement PAID, balance 0, pendingPayment cleared; double confirm -> 409 with one entry', async () => {
  const s = await closedStatement(W('11-16'), 200);
  await markStatementPaid({ lab, statementId: s._id, amount: 200, utr: 'UTR123456' });
  await confirmDuesPayment({ labId: lab._id, statementId: s._id, amount: 200, adminId: admin._id, now: NOW });
  const after = await Statement.findById(s._id);
  assert.equal(after.status, 'PAID');
  assert.equal(after.amountPaid, 200);
  assert.equal(after.pendingPayment, null);
  const entries = await LedgerEntry.find({ lab: lab._id, type: 'DUES_PAYMENT' });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].amount, -200);
  const [{ total }] = await LedgerEntry.aggregate([{ $match: { lab: lab._id } }, { $group: { _id: null, total: { $sum: '$amount' } } }]);
  assert.equal(total, 0);

  await assert.rejects(confirmDuesPayment({ labId: lab._id, statementId: s._id, amount: 200, adminId: admin._id, now: NOW }),
    (e) => e.statusCode === 409);
  assert.equal(await LedgerEntry.countDocuments({ lab: lab._id, type: 'DUES_PAYMENT' }), 1);
});

test('confirm: concurrent double confirm writes one entry', async () => {
  const s = await closedStatement(W('11-16'), 200);
  await markStatementPaid({ lab, statementId: s._id, amount: 200, utr: 'UTR123456' });
  const res = await Promise.allSettled([1, 2].map(() => confirmDuesPayment({ labId: lab._id, statementId: s._id, amount: 200, adminId: admin._id, now: NOW })));
  assert.equal(res.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(await LedgerEntry.countDocuments({ lab: lab._id, type: 'DUES_PAYMENT' }), 1);
});

test('confirm: without a pending payment -> 409; wrong lab -> 404', async () => {
  const s = await closedStatement(W('11-16'), 200);
  await assert.rejects(confirmDuesPayment({ labId: lab._id, statementId: s._id, amount: 200, adminId: admin._id }), (e) => e.statusCode === 409);
  await assert.rejects(confirmDuesPayment({ labId: new Lab()._id, statementId: s._id, amount: 200, adminId: admin._id }), (e) => e.statusCode === 404);
});

test('one payment covers two weeks via recompute; partial leaves oldest PART_PAID', async () => {
  const a = await closedStatement(W('11-09'), 100);
  const b = await closedStatement(W('11-16'), 150);
  await LedgerEntry.create({ lab: lab._id, type: 'DUES_PAYMENT', amount: -60 });
  await recomputeLabDues(lab._id, d(-30));
  assert.equal((await Statement.findById(a._id)).status, 'PART_PAID');
  await LedgerEntry.create({ lab: lab._id, type: 'DUES_PAYMENT', amount: -190 });
  await recomputeLabDues(lab._id, d(-30));
  assert.equal((await Statement.findById(a._id)).status, 'PAID');
  assert.equal((await Statement.findById(b._id)).status, 'PAID');
});

test('recompute does not clobber a pendingPayment written concurrently', async () => {
  const s = await closedStatement(W('11-16'), 200);
  await Statement.updateOne({ _id: s._id }, { pendingPayment: { amount: 200, utr: 'UTR123456', at: new Date() } });
  await recomputeLabDues(lab._id, d(-30));
  assert.equal((await Statement.findById(s._id)).pendingPayment.utr, 'UTR123456');
});

test('pause at >14 days past due, notify owner; confirm unpauses; lab reappears in GET /api/labs', async () => {
  const s = await closedStatement(W('11-02'), 300); // due 16 Nov; NOW (1 Dec) is 15 days late
  assert.equal(await listed(), 1);
  await recomputeLabDues(lab._id, NOW);
  assert.equal((await Lab.findById(lab._id)).bookingsPausedForDues, true);
  assert.equal(await listed(), 0);
  assert.equal(await Notification.countDocuments({ user: owner._id, event: 'BOOKINGS_PAUSED_FOR_DUES' }), 1);

  await markStatementPaid({ lab, statementId: s._id, amount: 300, utr: 'UTR123456' });
  await confirmDuesPayment({ labId: lab._id, statementId: s._id, amount: 300, adminId: admin._id, now: NOW });
  assert.equal((await Lab.findById(lab._id)).bookingsPausedForDues, false);
  assert.equal(await listed(), 1);
  assert.equal(await Notification.countDocuments({ user: owner._id, event: 'BOOKINGS_RESUMED' }), 1);
});

test('override keeps an overdue lab live until it expires', async () => {
  await closedStatement(W('11-02'), 300);
  await setDuesPauseOverride({ labId: lab._id, until: d(5), adminId: admin._id });
  await recomputeLabDues(lab._id, NOW);
  assert.equal((await Lab.findById(lab._id)).bookingsPausedForDues, false);
  assert.equal(await listed(), 1);
  await recomputeLabDues(lab._id, d(6));
  assert.equal((await Lab.findById(lab._id)).bookingsPausedForDues, true);
});

test('setDuesPauseOverride on a paused lab unpauses it at once; bad input rejected', async () => {
  await closedStatement(W('11-02'), 300);
  await recomputeLabDues(lab._id, NOW);
  assert.equal((await Lab.findById(lab._id)).bookingsPausedForDues, true);
  await setDuesPauseOverride({ labId: lab._id, until: new Date(Date.now() + 5 * DAY), adminId: admin._id });
  assert.equal((await Lab.findById(lab._id)).bookingsPausedForDues, false);
  await assert.rejects(setDuesPauseOverride({ labId: lab._id, until: 'garbage', adminId: admin._id }), (e) => e.statusCode === 400);
  await assert.rejects(setDuesPauseOverride({ labId: new Lab()._id, until: d(1), adminId: admin._id }), (e) => e.statusCode === 404);
});

test('waive: WAIVED, ADJUSTMENT -periodNet, balance 0, never pauses, no double credit next week', async () => {
  const a = await closedStatement(W('11-02'), 300);
  await waiveStatement({ statementId: a._id, adminId: admin._id, note: 'goodwill', now: NOW });
  const w = await Statement.findById(a._id);
  assert.equal(w.status, 'WAIVED');
  const adj = await LedgerEntry.findOne({ lab: lab._id, type: 'ADJUSTMENT', amount: -300 });
  assert.ok(adj);
  assert.match(adj.note, /goodwill/);
  assert.equal((await Lab.findById(lab._id)).bookingsPausedForDues, false);
  assert.equal(w.closingBalance, 300, 'closed statement closing balance is not mutated');
  assert.equal(w.waivedAmount, 300);

  const next = await closedStatement(W('11-23'), 100);
  assert.equal(next.openingBalance, 0);
  assert.equal(next.periodNet, 100, 'waiver credit is not re-applied to the next week');
  await assert.rejects(waiveStatement({ statementId: a._id, adminId: admin._id, note: 'again', now: NOW }), (e) => e.statusCode === 409);
});

test('cancel after a closed statement: reversal lands in the next statement; allocation stays right', async () => {
  const bk = await makeBooking(PRICING, 'COLLECTED');
  await applyLedgerForTransition({ booking: bk, fromStatus: 'CONFIRMED', toStatus: 'COLLECTED' });
  const w1 = W('11-16');
  const w2 = new Date(w1.getTime() + 7 * DAY);
  await LedgerEntry.collection.updateMany({ lab: lab._id }, { $set: { createdAt: new Date(w1.getTime() + DAY) } });
  const s1 = await closeWeekForLab({ lab, periodStart: w1, periodEnd: w2, log: quiet });
  assert.equal(s1.periodNet, 129);
  await LedgerEntry.create({ lab: lab._id, type: 'DUES_PAYMENT', amount: -129 });
  await recomputeLabDues(lab._id, d(-30));
  assert.equal((await Statement.findById(s1._id)).status, 'PAID');

  await applyLedgerForTransition({ booking: bk, fromStatus: 'COLLECTED', toStatus: 'CANCELLED' });
  await LedgerEntry.collection.updateMany({ lab: lab._id, type: 'BOOKING_REVERSAL' }, { $set: { createdAt: new Date(w2.getTime() + DAY) } });
  const s2 = await closeWeekForLab({ lab, periodStart: w2, periodEnd: new Date(w2.getTime() + 7 * DAY), log: quiet });
  assert.equal(s2.periodNet, -129);
  assert.equal((await Statement.findById(s1._id)).periodNet, 129, 'closed statement untouched');
  await recomputeLabDues(lab._id, d(-30));
  assert.equal((await Statement.findById(s1._id)).status, 'PAID');
  assert.equal((await Statement.findById(s2._id)).status, 'PAID');
});

test('runDuesEnforcement: only labs with an unpaid statement; one failure does not abort the loop; job wrapper runs', async () => {
  await closedStatement(W('11-02'), 300);
  const paidLab = await mkLab('Paid Lab', { bookingsPausedForDues: true });
  await Statement.create({ lab: paidLab._id, code: 'X', periodStart: W('11-02'), periodEnd: W('11-09'), dueDate: W('11-09'),
    status: 'PAID', closedAt: new Date() });
  const broken = await mkLab('Broken');
  await Statement.create({ lab: broken._id, code: 'Y', periodStart: W('11-02'), periodEnd: W('11-09'), dueDate: W('11-09'),
    status: 'OPEN', closedAt: new Date(), periodNet: 50 });
  // Make the broken lab's recompute throw by stubbing the lab lookup for that id only.
  const origFindById = Lab.findById;
  Lab.findById = function stub(id, ...rest) {
    if (String(id) === String(broken._id)) throw new Error('boom');
    return origFindById.call(this, id, ...rest);
  };
  const errors = [];
  let res;
  try {
    res = await runDuesEnforcement({ now: NOW, log: { info() {}, warn() {}, error: (m) => errors.push(m) } });
  } finally { Lab.findById = origFindById; }
  assert.equal((await Lab.findById(lab._id)).bookingsPausedForDues, true);
  assert.equal((await Lab.findById(paidLab._id)).bookingsPausedForDues, false, 'paused lab with only PAID statements is unpaused');
  assert.equal(errors.length, 1);
  assert.equal(res.failed, 1);

  assert.ok(await runDuesEnforcementJob({ now: NOW, log: quiet }));
});

test('waive an older statement after newer ones closed: next statement opening/closing/paymentLink are right; summary shows Waived', async () => {
  await PlatformSettings.create({ labzyUpiId: 'labzy@okaxis', labzyUpiName: 'Labzy' });
  invalidatePlatformSettingsCache();
  const a = await closedStatement(W('11-02'), 300);
  await closedStatement(W('11-09'), 100);
  await waiveStatement({ statementId: a._id, adminId: admin._id, note: 'goodwill', now: NOW });
  const c = await closedStatement(W('11-16'), 50);
  assert.equal(c.openingBalance, 100, '300 - 300 waived + 100');
  assert.equal(c.closingBalance, 150);
  assert.match(c.paymentLink, /am=150\.00/);

  const w = await Statement.findById(a._id);
  const summary = statementSummary(w);
  assert.equal(summary.waived, 300);
  assert.equal(summary.paymentsReceived, 0, 'a waiver is not a payment');
  assert.equal(await LedgerEntry.countDocuments({ lab: lab._id, type: 'DUES_PAYMENT' }), 0);
});

test('waive: ADJUSTMENT write failure reverts the status change', async () => {
  const a = await closedStatement(W('11-02'), 300);
  const orig = LedgerEntry.create;
  LedgerEntry.create = async () => { throw new Error('ledger down'); };
  try {
    await assert.rejects(waiveStatement({ statementId: a._id, adminId: admin._id, note: 'x', now: NOW }), /ledger down/);
  } finally { LedgerEntry.create = orig; }
  const s = await Statement.findById(a._id);
  assert.equal(s.status, 'OPEN');
  assert.equal(s.waivedAmount, 0);
  await waiveStatement({ statementId: a._id, adminId: admin._id, note: 'retry', now: NOW }); // can be waived afterwards
});

test('a WAIVED statement never displays PENDING_CONFIRMATION', async () => {
  assert.equal(statementDisplayStatus({ status: 'WAIVED', pendingPayment: { amount: 5 } }), 'WAIVED');
  const a = await closedStatement(W('11-02'), 300);
  const w = await waiveStatement({ statementId: a._id, adminId: admin._id, note: 'goodwill', now: NOW });
  assert.equal(w.pendingPayment, null);
  assert.equal(statementDisplayStatus(w), 'WAIVED');
});

test('waive: 409 while a payment claim awaits confirmation, and 409 on a part-paid statement', async () => {
  const a = await closedStatement(W('11-02'), 300);
  await markStatementPaid({ lab, statementId: a._id, amount: 300, utr: 'UTR123456' });
  await assert.rejects(waiveStatement({ statementId: a._id, adminId: admin._id, note: 'goodwill', now: NOW }),
    (e) => e.statusCode === 409 && /Confirm or reject the payment claim first/.test(e.detail));
  let s = await Statement.findById(a._id);
  assert.equal(s.status, 'OPEN');
  assert.equal(s.pendingPayment.utr, 'UTR123456');
  assert.equal(await LedgerEntry.countDocuments({ type: 'ADJUSTMENT', amount: -300 }), 0);

  const b = await closedStatement(W('11-09'), 200);
  await Statement.updateOne({ _id: b._id }, { $set: { amountPaid: 50, status: 'PART_PAID' } });
  await assert.rejects(waiveStatement({ statementId: b._id, adminId: admin._id, note: 'goodwill', now: NOW }),
    (e) => e.statusCode === 409 && /Use an adjustment for a part-paid statement/.test(e.detail));
  s = await Statement.findById(b._id);
  assert.equal(s.status, 'PART_PAID');
  assert.equal(s.waivedAmount, 0);
});

test('rejectPaymentClaim: clears the claim, notifies the owner, double reject 409; notify failure never fails it', async () => {
  const a = await closedStatement(W('11-02'), 300);
  await markStatementPaid({ lab, statementId: a._id, amount: 300, utr: 'UTR123456' });
  await assert.rejects(rejectPaymentClaim({ statementId: a._id, adminId: admin._id, reason: ' ' }), (e) => e.statusCode === 400);
  const s = await rejectPaymentClaim({ statementId: a._id, adminId: admin._id, reason: 'No such UTR in our bank statement' });
  assert.equal(s.pendingPayment, null);
  assert.notEqual(statementDisplayStatus(s), 'PENDING_CONFIRMATION');
  assert.equal(await LedgerEntry.countDocuments({ type: 'DUES_PAYMENT' }), 0);
  const note = await Notification.findOne({ user: owner._id, event: 'DUES_PAYMENT_REJECTED' }).lean();
  assert.ok(note, 'owner notified');
  assert.match(note.body, /No such UTR/);
  await assert.rejects(rejectPaymentClaim({ statementId: a._id, adminId: admin._id, reason: 'again' }), (e) => e.statusCode === 409);
  await assert.rejects(rejectPaymentClaim({ statementId: 'bad', adminId: admin._id, reason: 'x' }), (e) => e.statusCode === 404);

  await markStatementPaid({ lab, statementId: a._id, amount: 300, utr: 'UTR999999' });
  const orig = Notification.create;
  Notification.create = async () => { throw new Error('notify down'); };
  try {
    const again = await rejectPaymentClaim({ statementId: a._id, adminId: admin._id, reason: 'still wrong' });
    assert.equal(again.pendingPayment, null);
  } finally { Notification.create = orig; }
});

test('stale recompute does not re-pause a lab that paid mid-run (retries with fresh inputs)', async () => {
  const s = await closedStatement(W('11-02'), 300); // 15 days late at NOW → would pause
  const origFindById = Lab.findById;
  let injected = false;
  Lab.findById = function stub(...args) {
    const q = origFindById.apply(this, args);
    if (injected) return q;
    injected = true;
    // The confirm lands after recompute read its inputs but before it writes.
    return LedgerEntry.create({ lab: lab._id, type: 'DUES_PAYMENT', amount: -300 }).then(() => q);
  };
  try {
    await recomputeLabDues(lab._id, NOW, { log: quiet });
  } finally { Lab.findById = origFindById; }
  assert.equal(injected, true);
  assert.equal((await Lab.findById(lab._id)).bookingsPausedForDues, false);
  assert.equal((await Statement.findById(s._id)).status, 'PAID');
});
