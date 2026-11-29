import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import bcrypt from 'bcryptjs';
import mongoose from 'mongoose';
import { setupTestApp, teardownTestApp } from './helpers/buildApp.js';
import User from '../models/user.js';
import Lab from '../models/lab.js';
import Test from '../models/test.js';
import Booking from '../models/booking.js';
import BookingEvent from '../models/bookingEvent.js';
import LedgerEntry from '../models/ledgerEntry.js';
import { computePricing } from '../services/_shared/pricing.js';
import { applyLedgerForTransition, getLabBalance } from '../services/ledgerService.js';

let app, owner, lab, otherLab, labTest, customer;
let ownerToken, otherOwnerToken, receptionistToken, customerToken;

const ERR = (code) => `https://labzy.in/errors/${code}`;
const today = () => { const d = new Date(); d.setHours(10, 0, 0, 0); return d; };

// Task 1 standard case: owedToLabzy 129, patientPays 1079.
const STANDARD = computePricing({ labPrice: 1000, collectionFee: 100, couponDiscount: 50, convenienceFee: 29, commissionRate: 0.15 });
// Task 1 coupon case: owedToLabzy −41.
const COUPON = computePricing({ labPrice: 200, collectionFee: 0, couponDiscount: 100, convenienceFee: 29, commissionRate: 0.15 });

let slotN = 0;
const makeBooking = ({ forLab = lab, pricing = STANDARD, status = 'CONFIRMED', ...extra } = {}) => {
  slotN += 1;
  return Booking.create({
    user: customer._id, lab: forLab._id, tests: [labTest._id],
    scheduledDate: today(), slot: { start: `${String(8 + (slotN % 10)).padStart(2, '0')}:00` },
    collectionType: 'IN_LAB', patient: { name: 'Ravi Kumar', isSelf: true },
    totalAmount: pricing ? pricing.patientPays : 1000, status, paymentMethod: 'PAY_AT_LAB',
    ...(pricing ? { pricing } : {}),
    ...extra,
  });
};

const login = async (email, password = 'pass123') =>
  (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password } })).json().accessToken;

const call = (method, url, token, { labId, payload } = {}) => app.inject({
  method, url, payload,
  headers: { authorization: `Bearer ${token}`, ...(labId ? { 'x-lab-id': String(labId) } : {}) },
});

const entriesFor = (booking) => LedgerEntry.find({ booking: booking._id }).sort({ createdAt: 1 }).lean();

before(async () => {
  app = await setupTestApp();
  // Build the unique partial index so duplicate-key protection is real in these tests.
  await LedgerEntry.syncIndexes();
});
after(async () => { await teardownTestApp(app); });

beforeEach(async () => {
  await Promise.all([
    User.deleteMany({}), Lab.deleteMany({}), Test.deleteMany({}),
    Booking.deleteMany({}), BookingEvent.deleteMany({}),
    // Test cleanup goes through the driver: the model blocks deletes by design.
    LedgerEntry.collection.deleteMany({}),
  ]);
  const passwordHash = await bcrypt.hash('pass123', 12);
  owner = await User.create({ name: 'Owner', email: 'lg-owner@x.com', roles: ['LAB_OWNER'], passwordHash });
  const otherOwner = await User.create({ name: 'Other', email: 'lg-other@x.com', roles: ['LAB_OWNER'], passwordHash });
  customer = await User.create({ name: 'Ravi', email: 'lg-cust@x.com', phone: '9876543210', roles: ['CUSTOMER'], passwordHash });
  const mk = (ownerId, name) => Lab.create({
    onboardingStatus: 'APPROVED', owner: ownerId, name,
    location: { type: 'Point', coordinates: [77.5, 12.9] }, isActive: true, isVerified: true,
  });
  lab = await mk(owner._id, 'Ledger Lab');
  otherLab = await mk(otherOwner._id, 'Other Lab');
  labTest = await Test.create({ lab: lab._id, name: 'CBC', price: 1000, isActive: true });
  await User.create({ name: 'Recep', email: 'lg-recep@x.com', roles: ['LAB_RECEPTIONIST'], labId: lab._id, passwordHash });
  ownerToken = await login('lg-owner@x.com');
  otherOwnerToken = await login('lg-other@x.com');
  receptionistToken = await login('lg-recep@x.com');
  customerToken = await login('lg-cust@x.com');
});

test('COLLECTED writes BOOKING_EARNED = owedToLabzy (129 for the Task 1 standard case)', async () => {
  const b = await makeBooking();
  const res = await call('POST', `/api/partner/bookings/${b._id}/mark-collected`, ownerToken);
  assert.equal(res.statusCode, 200);
  const entries = await entriesFor(b);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].type, 'BOOKING_EARNED');
  assert.equal(entries[0].amount, 129);
  assert.equal(String(entries[0].lab), String(lab._id));
  assert.equal(await getLabBalance(lab._id), 129);
  // Moving on to PROCESSING writes nothing more.
  assert.equal((await call('POST', `/api/partner/bookings/${b._id}/mark-processing`, ownerToken)).statusCode, 200);
  assert.equal((await entriesFor(b)).length, 1);
});

test('marking collected twice writes one entry', async () => {
  const b = await makeBooking();
  assert.equal((await call('POST', `/api/partner/bookings/${b._id}/mark-collected`, ownerToken)).statusCode, 200);
  // A second mark (receptionist double-tap) is refused by the state machine...
  assert.equal((await call('POST', `/api/partner/bookings/${b._id}/mark-collected`, receptionistToken)).statusCode, 409);
  // ...and even if the same transition is applied again (retry / race), the unique index holds.
  const fresh = await Booking.findById(b._id);
  await applyLedgerForTransition({ booking: fresh, fromStatus: 'CONFIRMED', toStatus: 'COLLECTED' });
  await Promise.all([
    applyLedgerForTransition({ booking: fresh, fromStatus: 'ARRIVED', toStatus: 'COLLECTED' }),
    applyLedgerForTransition({ booking: fresh, fromStatus: 'ARRIVED', toStatus: 'COLLECTED' }),
  ]);
  const entries = await entriesFor(b);
  assert.equal(entries.length, 1);
  assert.equal(await getLabBalance(lab._id), 129);
});

test('reject / cancel before collection writes nothing', async () => {
  const pending = await makeBooking({ status: 'PENDING' });
  assert.equal((await call('POST', `/api/partner/bookings/${pending._id}/reject`, ownerToken, { payload: {} })).statusCode, 200);
  const confirmed = await makeBooking();
  const cancel = await call('POST', `/api/bookings/${confirmed._id}/cancel`, customerToken, { payload: {} });
  assert.equal(cancel.statusCode, 200, cancel.body);
  assert.equal(await LedgerEntry.countDocuments({}), 0);
  assert.equal(await getLabBalance(lab._id), 0);
});

test('partner reject and customer cancel are refused once the sample is collected (409)', async () => {
  const b = await makeBooking();
  assert.equal((await call('POST', `/api/partner/bookings/${b._id}/mark-collected`, ownerToken)).statusCode, 200);
  const reject = await call('POST', `/api/partner/bookings/${b._id}/reject`, ownerToken, { payload: {} });
  assert.equal(reject.statusCode, 409, reject.body);
  assert.equal(reject.json().type, ERR('INVALID_BOOKING_TRANSITION'));
  const cancel = await call('POST', `/api/bookings/${b._id}/cancel`, customerToken, { payload: {} });
  assert.equal(cancel.statusCode, 409, cancel.body);
  assert.equal(cancel.json().type, ERR('INVALID_BOOKING_TRANSITION'));
  assert.equal((await Booking.findById(b._id)).status, 'COLLECTED');
  assert.deepEqual((await entriesFor(b)).map((e) => e.type), ['BOOKING_EARNED']);
  assert.equal(await getLabBalance(lab._id), 129);
});

test('admin cancelCollectedBooking: COLLECTED → CANCELLED writes reversal −owedToLabzy; balance back to 0', async () => {
  const { cancelCollectedBooking } = await import('../services/adminFinanceService.js');
  const adminId = new mongoose.Types.ObjectId();
  const b = await makeBooking();
  assert.equal((await call('POST', `/api/partner/bookings/${b._id}/mark-collected`, ownerToken)).statusCode, 200);
  await assert.rejects(cancelCollectedBooking({ bookingId: b._id, adminId, reason: '  ' }), /reason/i);
  const cancelled = await cancelCollectedBooking({ bookingId: b._id, adminId, reason: 'Sample lost in transit' });
  assert.equal(cancelled.status, 'CANCELLED');
  assert.equal(cancelled.cancelBy, 'ADMIN');
  const entries = await entriesFor(b);
  assert.deepEqual(entries.map((e) => [e.type, e.amount]), [['BOOKING_EARNED', 129], ['BOOKING_REVERSAL', -129]]);
  assert.equal(await getLabBalance(lab._id), 0);
  const ev = await BookingEvent.findOne({ booking: b._id, toStatus: 'CANCELLED' }).lean();
  assert.equal(ev.actorType, 'ADMIN');
  assert.equal(String(ev.actorId), String(adminId));
  // Replaying the cancellation never reverses twice, and a second admin cancel is a 409.
  await applyLedgerForTransition({ booking: await Booking.findById(b._id), fromStatus: 'COLLECTED', toStatus: 'CANCELLED' });
  assert.equal((await entriesFor(b)).length, 2);
  await assert.rejects(cancelCollectedBooking({ bookingId: b._id, adminId, reason: 'again' }), (e) => e.statusCode === 409);
  // Only a COLLECTED booking can be cancelled this way.
  const confirmed = await makeBooking();
  await assert.rejects(cancelCollectedBooking({ bookingId: confirmed._id, adminId, reason: 'x' }), (e) => e.statusCode === 409);
  await assert.rejects(cancelCollectedBooking({ bookingId: 'nope', adminId, reason: 'x' }), (e) => e.statusCode === 404);
});

test('admin cancelCollectedBooking with a kept fee records it like payment-received (commission on the fee)', async () => {
  const { cancelCollectedBooking } = await import('../services/adminFinanceService.js');
  const b = await makeBooking();
  assert.equal((await call('POST', `/api/partner/bookings/${b._id}/mark-collected`, ownerToken)).statusCode, 200);
  await assert.rejects(cancelCollectedBooking({ bookingId: b._id, adminId: new mongoose.Types.ObjectId(), reason: 'x', keptFee: 1.5 }), (e) => e.statusCode === 400);
  assert.equal((await Booking.findById(b._id)).status, 'COLLECTED');
  const res = await cancelCollectedBooking({ bookingId: b._id, adminId: new mongoose.Types.ObjectId(), reason: 'Patient refused report', keptFee: 200 });
  assert.equal(res.collectedPayment.amount, 200);
  assert.deepEqual((await entriesFor(b)).map((e) => [e.type, e.amount]),
    [['BOOKING_EARNED', 129], ['BOOKING_REVERSAL', -129], ['KEPT_FEE_COMMISSION', 30]]);
  assert.equal(await getLabBalance(lab._id), 30);
});

test('cancellation without an earned entry writes no reversal', async () => {
  const b = await makeBooking({ status: 'COLLECTED' });
  await applyLedgerForTransition({ booking: b, fromStatus: 'COLLECTED', toStatus: 'CANCELLED' });
  await applyLedgerForTransition({ booking: b, fromStatus: 'PROCESSING', toStatus: 'CANCELLED' });
  assert.equal((await entriesFor(b)).length, 0);
});

test('legacy booking without pricing writes nothing', async () => {
  const b = await makeBooking({ pricing: null });
  assert.equal((await call('POST', `/api/partner/bookings/${b._id}/mark-collected`, ownerToken)).statusCode, 200);
  assert.equal(await LedgerEntry.countDocuments({}), 0);
  // Even a kept fee on a legacy no-show writes nothing.
  const ns = await makeBooking({ pricing: null, status: 'NO_SHOW' });
  const res = await call('POST', `/api/partner/bookings/${ns._id}/payment-received`, ownerToken, { payload: { amount: 200, method: 'CASH' } });
  assert.equal(res.statusCode, 200);
  assert.equal(await LedgerEntry.countDocuments({}), 0);
});

test('lab records less cash than patientPays → ledger still uses snapshot', async () => {
  // payment-received amount 900 on a 1079 booking → balance stays 129
  const b = await makeBooking();
  assert.equal((await call('POST', `/api/partner/bookings/${b._id}/mark-collected`, ownerToken)).statusCode, 200);
  const res = await call('POST', `/api/partner/bookings/${b._id}/payment-received`, receptionistToken, { payload: { amount: 900, method: 'UPI' } });
  assert.equal(res.statusCode, 200, res.body);
  const booking = res.json().booking;
  assert.equal(booking.collectedPayment.amount, 900);
  assert.equal(booking.collectedPayment.method, 'UPI');
  assert.ok(booking.collectedPayment.at);
  assert.ok(booking.collectedPayment.confirmedBy);
  for (const k of ['commission', 'commissionRate', 'owedToLabzy']) assert.ok(!(k in booking.pricing), k);
  assert.ok(Array.isArray(booking.timeline));
  assert.equal(await getLabBalance(lab._id), 129);
  assert.equal((await entriesFor(b)).length, 1);
});

test('no-show with ₹200 kept fee → KEPT_FEE_COMMISSION 30, no convenience fee', async () => {
  const b = await makeBooking({ status: 'NO_SHOW' });
  const res = await call('POST', `/api/partner/bookings/${b._id}/payment-received`, ownerToken, { payload: { amount: 200, method: 'CASH' } });
  assert.equal(res.statusCode, 200, res.body);
  const entries = await entriesFor(b);
  assert.deepEqual(entries.map((e) => [e.type, e.amount]), [['KEPT_FEE_COMMISSION', 30]]);
  assert.equal(await getLabBalance(lab._id), 30);
  // Recording the payment again overwrites collectedPayment but never adds a second commission.
  const again = await call('POST', `/api/partner/bookings/${b._id}/payment-received`, ownerToken, { payload: { amount: 250, method: 'UPI' } });
  assert.equal(again.statusCode, 200);
  assert.equal(again.json().booking.collectedPayment.amount, 250);
  assert.equal((await entriesFor(b)).length, 1);
  assert.equal(await getLabBalance(lab._id), 30);
});

test('coupon credit booking → balance −41', async () => {
  const b = await makeBooking({ pricing: COUPON });
  assert.equal((await call('POST', `/api/partner/bookings/${b._id}/mark-collected`, ownerToken)).statusCode, 200);
  assert.equal(await getLabBalance(lab._id), -41);
});

test('balance is per lab', async () => {
  const mine = await makeBooking();
  const theirs = await makeBooking({ forLab: otherLab, pricing: COUPON });
  await applyLedgerForTransition({ booking: mine, fromStatus: 'CONFIRMED', toStatus: 'COLLECTED' });
  await applyLedgerForTransition({ booking: theirs, fromStatus: 'CONFIRMED', toStatus: 'COLLECTED' });
  assert.equal(await getLabBalance(lab._id), 129);
  assert.equal(await getLabBalance(String(otherLab._id)), -41);
});

test('payment-received validates the body and is branch-scoped', async () => {
  const b = await makeBooking();
  const url = `/api/partner/bookings/${b._id}/payment-received`;
  for (const payload of [
    { amount: 0, method: 'CASH' },
    { amount: -5, method: 'CASH' },
    { amount: 100, method: 'ONLINE' },
    { amount: 100 },
    { method: 'CASH' },
    { amount: 100, method: 'CASH', lab: String(otherLab._id) },
  ]) {
    const res = await call('POST', url, ownerToken, { payload });
    assert.equal(res.statusCode, 400, JSON.stringify(payload));
  }
  const cross = await call('POST', url, otherOwnerToken, { payload: { amount: 100, method: 'CASH' } });
  assert.equal(cross.statusCode, 404);
  assert.equal(cross.json().type, ERR('BOOKING_NOT_FOUND'));
  assert.equal((await Booking.findById(b._id)).collectedPayment?.amount, undefined);
  const anon = await app.inject({ method: 'POST', url, payload: { amount: 100, method: 'CASH' } });
  assert.equal(anon.statusCode, 401);
});

test('a ledger failure never breaks the booking transition', async (t) => {
  const b = await makeBooking();
  t.mock.method(LedgerEntry, 'create', async () => { throw new Error('mongo hiccup'); });
  const errors = [];
  t.mock.method(console, 'error', (...args) => { errors.push(args.join(' ')); });
  const res = await call('POST', `/api/partner/bookings/${b._id}/mark-collected`, ownerToken);
  assert.equal(res.statusCode, 200);
  assert.equal((await Booking.findById(b._id)).status, 'COLLECTED');
  assert.equal(await BookingEvent.countDocuments({ booking: b._id, toStatus: 'COLLECTED' }), 1);
  assert.ok(errors.some((e) => e.includes(String(b._id))), 'logged with booking id');
});

test('LedgerEntry is append-only: updates and deletes are refused, except setting statement', async () => {
  const b = await makeBooking();
  await applyLedgerForTransition({ booking: b, fromStatus: 'CONFIRMED', toStatus: 'COLLECTED' });
  const entry = await LedgerEntry.findOne({ booking: b._id });

  await assert.rejects(LedgerEntry.updateOne({ _id: entry._id }, { $set: { amount: 1 } }), /append-only/);
  await assert.rejects(LedgerEntry.updateMany({}, { amount: 1 }), /append-only/);
  await assert.rejects(LedgerEntry.findOneAndUpdate({ _id: entry._id }, { $set: { amount: 1, statement: entry._id } }), /append-only/);
  await assert.rejects(LedgerEntry.replaceOne({ _id: entry._id }, { lab: lab._id, type: 'ADJUSTMENT', amount: 1 }), /append-only/);
  await assert.rejects(LedgerEntry.deleteOne({ _id: entry._id }), /append-only/);
  await assert.rejects(LedgerEntry.deleteMany({}), /append-only/);
  await assert.rejects(LedgerEntry.findOneAndDelete({ _id: entry._id }), /append-only/);
  await assert.rejects(entry.deleteOne(), /append-only/);
  entry.amount = 999;
  await assert.rejects(entry.save(), /append-only/);

  const statementId = new Booking()._id;
  await LedgerEntry.updateMany({ _id: entry._id, statement: null }, { $set: { statement: statementId } });
  const reloaded = await LedgerEntry.findById(entry._id);
  assert.equal(String(reloaded.statement), String(statementId));
  assert.equal(reloaded.amount, 129);
});

// ---- Fix round 1 -------------------------------------------------------------------------

test('once-per-booking index uses an equality partial filter on oncePerBooking (MongoDB < 6 safe)', async () => {
  const indexes = await LedgerEntry.collection.indexes();
  const unique = indexes.find((i) => i.unique && i.key.booking === 1 && i.key.type === 1);
  assert.ok(unique, 'unique {booking, type} index exists');
  assert.deepEqual(unique.partialFilterExpression, { oncePerBooking: true });

  const b = await makeBooking();
  const earned = await LedgerEntry.create({ lab: lab._id, booking: b._id, type: 'BOOKING_EARNED', amount: 129 });
  assert.equal(earned.oncePerBooking, true);
  await assert.rejects(
    LedgerEntry.create({ lab: lab._id, booking: b._id, type: 'BOOKING_EARNED', amount: 129 }),
    (err) => err.code === 11000,
  );
  // Other types are not limited: two adjustments on one booking are fine.
  const adj1 = await LedgerEntry.create({ lab: lab._id, booking: b._id, type: 'ADJUSTMENT', amount: 5 });
  await LedgerEntry.create({ lab: lab._id, booking: b._id, type: 'ADJUSTMENT', amount: -5 });
  assert.equal(adj1.oncePerBooking, undefined);
});

test('connectDB builds the ledger indexes and fails startup loudly if that fails', async (t) => {
  const mongoose = (await import('mongoose')).default;
  const { connectDB } = await import('../config/connect.js');
  t.mock.method(mongoose, 'connect', async () => mongoose);
  const Statement = (await import('../models/statement.js')).default;
  const createIndexes = t.mock.method(LedgerEntry, 'createIndexes', async () => { throw new Error('index build failed'); });
  const statementIndexes = t.mock.method(Statement, 'createIndexes', async () => {});
  await assert.rejects(connectDB('mongodb://unused'), /LedgerEntry indexes/);
  createIndexes.mock.mockImplementation(async () => {});
  // The Statement {lab, periodStart} unique index stops a week being billed twice: same rule.
  statementIndexes.mock.mockImplementation(async () => { throw new Error('index build failed'); });
  await assert.rejects(connectDB('mongodb://unused'), /Statement indexes/);
  statementIndexes.mock.mockImplementation(async () => {});
  await connectDB('mongodb://unused');
  assert.equal(createIndexes.mock.callCount(), 3, 'retried after each failed start and built on success');
  assert.equal(statementIndexes.mock.callCount(), 2);
});

test('race: lab collects, then a customer cancel from a stale CONFIRMED copy → 409, ledger matches COLLECTED', async (t) => {
  const b = await makeBooking();
  const stale = await Booking.findById(b._id);
  assert.equal((await call('POST', `/api/partner/bookings/${b._id}/mark-collected`, ownerToken)).statusCode, 200);
  t.mock.method(Booking, 'findById', async () => stale);
  const cancel = await call('POST', `/api/bookings/${b._id}/cancel`, customerToken, { payload: {} });
  t.mock.restoreAll();
  assert.equal(cancel.statusCode, 409);
  assert.equal(cancel.json().type, ERR('INVALID_BOOKING_TRANSITION'));
  assert.equal((await Booking.findById(b._id)).status, 'COLLECTED');
  assert.equal(await BookingEvent.countDocuments({ booking: b._id, toStatus: 'CANCELLED' }), 0);
  assert.equal(await getLabBalance(lab._id), 129);
});

test('race: customer cancels, then lab collects from a stale CONFIRMED copy → 409, no BOOKING_EARNED', async (t) => {
  const b = await makeBooking();
  const stale = await Booking.findById(b._id);
  assert.equal((await call('POST', `/api/bookings/${b._id}/cancel`, customerToken, { payload: {} })).statusCode, 200);
  t.mock.method(Booking, 'findOne', async () => stale);
  const collect = await call('POST', `/api/partner/bookings/${b._id}/mark-collected`, ownerToken);
  t.mock.restoreAll();
  assert.equal(collect.statusCode, 409);
  assert.equal((await Booking.findById(b._id)).status, 'CANCELLED');
  assert.equal(await BookingEvent.countDocuments({ booking: b._id, toStatus: 'COLLECTED' }), 0);
  assert.equal(await LedgerEntry.countDocuments({}), 0);
  assert.equal(await getLabBalance(lab._id), 0);
});

test('saveTransition is a compare-and-set on status', async () => {
  const { saveTransition } = await import('../services/_shared/transitions.js');
  const b = await makeBooking();
  const a1 = await Booking.findById(b._id);
  const a2 = await Booking.findById(b._id);
  a1.status = 'COLLECTED';
  await saveTransition(a1, 'CONFIRMED');
  a2.status = 'CANCELLED';
  await assert.rejects(saveTransition(a2, 'CONFIRMED'), (err) => err.code === 'INVALID_BOOKING_TRANSITION' && err.statusCode === 409);
  assert.equal((await Booking.findById(b._id)).status, 'COLLECTED');
  // The guard is per call: a later ordinary save on the winning copy is unaffected.
  a1.visitNotes = 'ok';
  await a1.save();
});

test('kept fee: commission only on NO_SHOW or a customer cancel; never on lab/system cancels or ONLINE bookings', async () => {
  const cases = [
    [{ status: 'CANCELLED', cancelBy: 'CUSTOMER' }, 30],
    [{ status: 'NO_SHOW' }, 30],
    [{ status: 'CANCELLED', cancelBy: 'LAB' }, null],
    [{ status: 'CANCELLED', cancelBy: 'SYSTEM' }, null],
    [{ status: 'NO_SHOW', paymentMethod: 'ONLINE' }, null],
    [{ status: 'CANCELLED', cancelBy: 'CUSTOMER', paymentMethod: 'ONLINE' }, null],
  ];
  for (const [extra, expected] of cases) {
    const b = await makeBooking(extra);
    const res = await call('POST', `/api/partner/bookings/${b._id}/payment-received`, ownerToken, { payload: { amount: 200, method: 'CASH' } });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json().booking.collectedPayment.amount, 200, JSON.stringify(extra));
    const entries = await entriesFor(b);
    assert.deepEqual(entries.map((e) => e.amount), expected == null ? [] : [expected], JSON.stringify(extra));
  }
});
