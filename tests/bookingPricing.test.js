import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import bcrypt from 'bcryptjs';
import { setupTestApp, teardownTestApp } from './helpers/buildApp.js';
import User from '../models/user.js';
import Lab from '../models/lab.js';
import Test from '../models/test.js';
import Booking from '../models/booking.js';
import Subscription from '../models/subscription.js';
import SubscriptionOccurrence from '../models/subscriptionOccurrence.js';
import PlatformSettings from '../models/platformSettings.js';
import SlotCapacity from '../models/slotCapacity.js';
import { invalidatePlatformSettingsCache } from '../services/platformSettingsService.js';

let app, token, lab, testDoc, runSubscriptionsJob;

const openAllWeek = {
  monday:{open:'09:00',close:'18:00'}, tuesday:{open:'09:00',close:'18:00'},
  wednesday:{open:'09:00',close:'18:00'}, thursday:{open:'09:00',close:'18:00'},
  friday:{open:'09:00',close:'18:00'}, saturday:{open:'09:00',close:'18:00'},
  sunday:{open:'09:00',close:'18:00'},
};
const futureThursday = '2026-06-04';

before(async () => {
  app = await setupTestApp();
  ({ runSubscriptionsJob } = await import('../scheduler/jobs/subscriptionsJob.js'));
});
after(async () => { await teardownTestApp(app); });

beforeEach(async () => {
  await Promise.all([
    User.deleteMany({}), Lab.deleteMany({}), Test.deleteMany({}), Booking.deleteMany({}),
    Subscription.deleteMany({}), SubscriptionOccurrence.deleteMany({}), PlatformSettings.deleteMany({}), SlotCapacity.deleteMany({}),
  ]);
  invalidatePlatformSettingsCache();
  const owner = await User.create({ name:'Owner', email:'o@x.com', roles:['LAB_OWNER'] });
  lab = await Lab.create({
    owner: owner._id, name:'Lab A',
    location:{ type:'Point', coordinates:[77.5,12.9] },
    openingHours: openAllWeek,
    slotMatrix:{ duration:30, intervalMinutes:30, maxBookingsPerSlot:5 },
    isActive:true, isVerified:true, onboardingStatus:'APPROVED',
  });
  testDoc = await Test.create({ lab: lab._id, name:'CBC', price:1000, isActive:true });
  await User.create({ name:'Cust', email:'c@x.com', roles:['CUSTOMER'], passwordHash: await bcrypt.hash('pass123',12) });
  const login = await app.inject({ method:'POST', url:'/api/auth/login', payload:{ email:'c@x.com', password:'pass123' } });
  token = login.json().accessToken;
});

let slotN = 0;
const book = (extra = {}) => {
  const start = `${String(9 + (slotN++ % 8)).padStart(2, '0')}:00`;
  return app.inject({
    method:'POST', url:'/api/bookings', headers:{ authorization:`Bearer ${token}` },
    payload:{ labId: lab._id.toString(), testIds:[testDoc._id.toString()], scheduledDate: futureThursday,
      slot:{ start }, collectionType:'IN_LAB', ...extra },
  });
};

test('createBooking snapshots pricing and totalAmount = patientPays', async () => {
  const res = await book();
  assert.equal(res.statusCode, 201);
  const b = res.json().booking;
  assert.equal(b.pricing.labPrice, 1000);
  assert.equal(b.pricing.convenienceFee, 29);
  assert.equal(b.pricing.patientPays, 1029);
  assert.equal((await Booking.findById(b._id).lean()).pricing.commission, 150);
  assert.equal(b.totalAmount, 1029);
});

test('lab commission override wins over default', async () => {
  await Lab.updateOne({ _id: lab._id }, { commissionRate: 0.10 });
  const b = await Booking.findById((await book()).json().booking._id).lean();
  assert.equal(b.pricing.commission, 100);
  assert.equal(b.pricing.commissionRate, 0.10);
});

test('changing settings later does not change an existing booking', async () => {
  const b = (await book()).json().booking;
  await PlatformSettings.updateOne({}, { convenienceFee: 49 });
  invalidatePlatformSettingsCache();
  const reloaded = await Booking.findById(b._id).lean();
  assert.equal(reloaded.pricing.convenienceFee, 29);
  assert.equal(reloaded.totalAmount, 1029);
});

test('ONLINE is coerced to PAY_AT_LAB under LAB_COLLECTS', async () => {
  const res = await book({ paymentMethod: 'ONLINE' });
  assert.equal(res.statusCode, 201);
  assert.equal(res.json().booking.paymentMethod, 'PAY_AT_LAB');
});

test('default payment method is PAY_AT_LAB', async () => {
  assert.equal((await book()).json().booking.paymentMethod, 'PAY_AT_LAB');
});

test('PAY_LAB_UPI is accepted', async () => {
  const res = await book({ paymentMethod: 'PAY_LAB_UPI' });
  assert.equal(res.statusCode, 201);
  assert.equal(res.json().booking.paymentMethod, 'PAY_LAB_UPI');
});

test('payment intent creation fails with PAYMENT_METHOD_UNAVAILABLE under LAB_COLLECTS', async () => {
  const b = (await book()).json().booking;
  await Booking.updateOne({ _id: b._id }, { paymentMethod: 'ONLINE' });
  const res = await app.inject({ method:'POST', url:`/api/bookings/${b._id}/payment-intent`,
    headers:{ authorization:`Bearer ${token}` }, payload:{} });
  assert.equal(res.statusCode, 409);
  assert.equal(res.json().type, 'https://labzy.in/errors/PAYMENT_METHOD_UNAVAILABLE');
});

test('unapproved or paused lab: hidden from GET /api/labs and booking returns 409 LAB_NOT_ACCEPTING_BOOKINGS', async () => {
  const listed = async () => (await app.inject({ method:'GET', url:'/api/labs', headers:{ authorization:`Bearer ${token}` } })).json().labs.length;
  assert.equal(await listed(), 1);

  await Lab.updateOne({ _id: lab._id }, { onboardingStatus: 'SUBMITTED' });
  assert.equal(await listed(), 0);
  let res = await book();
  assert.equal(res.statusCode, 409);
  assert.equal(res.json().type, 'https://labzy.in/errors/LAB_NOT_ACCEPTING_BOOKINGS');

  await Lab.updateOne({ _id: lab._id }, { onboardingStatus: 'APPROVED', bookingsPausedForDues: true });
  assert.equal(await listed(), 0);
  res = await book();
  assert.equal(res.statusCode, 409);
  assert.equal(res.json().type, 'https://labzy.in/errors/LAB_NOT_ACCEPTING_BOOKINGS');
});

test('subscription occurrence booking is priced from current lab prices, not 0', async () => {
  const user = await User.findOne({ email: 'c@x.com' });
  const now = new Date();
  const sub = await Subscription.create({
    user: user._id, lab: lab._id, test: testDoc._id, frequency: 'MONTHLY',
    approvalMode: 'AUTO_PAY', collectionType: 'IN_LAB',
    nextBookingDate: new Date(now.getTime() + 24 * 3600 * 1000),
  });
  await runSubscriptionsJob({ now });
  const b = await Booking.findOne({ subscription: sub._id });
  assert.ok(b, 'expected an auto-booked occurrence');
  assert.equal(b.totalAmount, 1029);
  assert.equal(b.pricing.commission, 150);
});

// ---- fix round 1 ----
const dueSub = async (extra = {}) => {
  const user = await User.findOne({ email: 'c@x.com' });
  const now = new Date();
  const sub = await Subscription.create({
    user: user._id, lab: lab._id, test: testDoc._id, frequency: 'MONTHLY',
    approvalMode: 'AUTO_PAY', collectionType: 'IN_LAB',
    nextBookingDate: new Date(now.getTime() + 24 * 3600 * 1000), ...extra,
  });
  return { sub, now };
};

test('subscription job: deactivated test leaves no slot reservation behind', async () => {
  await Test.updateOne({ _id: testDoc._id }, { isActive: false });
  const { now } = await dueSub();
  await runSubscriptionsJob({ now });
  assert.equal(await Booking.countDocuments({}), 0);
  const held = await SlotCapacity.aggregate([{ $group: { _id: null, n: { $sum: '$count' } } }]);
  assert.equal(held[0]?.n || 0, 0);
});

test('subscription job: paused or unapproved lab gets no booking; occurrence recorded as SKIPPED', async () => {
  await Lab.updateOne({ _id: lab._id }, { bookingsPausedForDues: true });
  const { sub, now } = await dueSub();
  await runSubscriptionsJob({ now });
  assert.equal(await Booking.countDocuments({}), 0);
  const occ = await SubscriptionOccurrence.findOne({ subscription: sub._id });
  assert.equal(occ.state, 'SKIPPED');
  assert.match(occ.reason, /not accepting bookings/i);
  assert.equal(await SlotCapacity.countDocuments({ count: { $gt: 0 } }), 0);
});

test('approveOccurrence on a paused lab throws LAB_NOT_ACCEPTING_BOOKINGS and creates no booking', async () => {
  const { sub } = await dueSub({ approvalMode: 'APPROVE_EACH_TIME' });
  const occ = await SubscriptionOccurrence.create({ subscription: sub._id, scheduledFor: sub.nextBookingDate, state: 'AWAITING_APPROVAL' });
  await Lab.updateOne({ _id: lab._id }, { onboardingStatus: 'SUBMITTED' });
  const res = await app.inject({ method:'POST', url:`/api/subscription-occurrences/${occ._id}/approve`,
    headers:{ authorization:`Bearer ${token}` }, payload:{} });
  assert.equal(res.statusCode, 409);
  assert.equal(res.json().type, 'https://labzy.in/errors/LAB_NOT_ACCEPTING_BOOKINGS');
  assert.equal(await Booking.countDocuments({}), 0);
});

test('approveOccurrence with a deactivated test leaves no slot reservation', async () => {
  const { sub } = await dueSub({ approvalMode: 'APPROVE_EACH_TIME' });
  const occ = await SubscriptionOccurrence.create({ subscription: sub._id, scheduledFor: sub.nextBookingDate, state: 'AWAITING_APPROVAL' });
  await Test.updateOne({ _id: testDoc._id }, { isActive: false });
  const res = await app.inject({ method:'POST', url:`/api/subscription-occurrences/${occ._id}/approve`,
    headers:{ authorization:`Bearer ${token}` }, payload:{} });
  assert.equal(res.statusCode, 400);
  assert.equal(await SlotCapacity.countDocuments({ count: { $gt: 0 } }), 0);
});

test('catalog tests and quotes exclude paused or unapproved labs', async () => {
  await Test.updateOne({ _id: testDoc._id }, { catalogCode: 'CBC' });
  const get = (url, opts = {}) => app.inject({ method: opts.method || 'GET', url, headers:{ authorization:`Bearer ${token}` }, payload: opts.payload });
  assert.equal((await get('/api/catalog/tests')).json().items.length, 1);
  assert.equal((await get('/api/catalog/quote', { method:'POST', payload:{ codes:['CBC'] } })).json().labs.length, 1);

  for (const patch of [{ bookingsPausedForDues: true }, { onboardingStatus: 'SUBMITTED' }]) {
    await Lab.updateOne({ _id: lab._id }, { bookingsPausedForDues: false, onboardingStatus: 'APPROVED', ...patch });
    assert.equal((await get('/api/catalog/tests')).json().items.length, 0);
    assert.equal((await get('/api/catalog/quote', { method:'POST', payload:{ codes:['CBC'] } })).json().labs.length, 0);
  }
});

test('subscription job: after a paused-lab SKIP the next cycle books once the lab is unpaused', async () => {
  await Lab.updateOne({ _id: lab._id }, { bookingsPausedForDues: true });
  const { sub, now } = await dueSub();
  const firstDue = sub.nextBookingDate;
  await runSubscriptionsJob({ now });
  assert.equal(await Booking.countDocuments({}), 0);
  const after = await Subscription.findById(sub._id);
  assert.ok(after.nextBookingDate > firstDue, 'nextBookingDate should advance');
  assert.ok(after.lastRunAt);

  await Lab.updateOne({ _id: lab._id }, { bookingsPausedForDues: false });
  const later = new Date(after.nextBookingDate.getTime() - 24 * 3600 * 1000);
  await runSubscriptionsJob({ now: later });
  const b = await Booking.findOne({ subscription: sub._id });
  assert.ok(b, 'expected a booking on the next cycle');
  assert.equal(b.totalAmount, 1029);
});

const PATIENT_PRICING_KEYS = ['collectionFee', 'convenienceFee', 'couponDiscount', 'labPrice', 'patientPays'];
const patientSafe = (b, where) => {
  assert.deepEqual(Object.keys(b.pricing).sort(), PATIENT_PRICING_KEYS, where);
};

test('patient booking responses carry only the patient-facing pricing fields', async () => {
  const headers = { authorization: `Bearer ${token}` };
  const created = await book();
  assert.equal(created.statusCode, 201);
  const id = created.json().booking._id;
  patientSafe(created.json().booking, 'create');
  assert.ok(!/"(commission|commissionRate|owedToLabzy|labEarns)"/.test(created.body), 'create body');
  patientSafe((await app.inject({ method: 'GET', url: `/api/bookings/${id}`, headers })).json().booking, 'get');
  const list = await app.inject({ method: 'GET', url: '/api/bookings', headers });
  patientSafe(list.json().bookings[0], 'list');
  assert.ok(!/"(commission|commissionRate|owedToLabzy|labEarns)"/.test(list.body), 'list body');
  const notes = await app.inject({ method: 'POST', url: `/api/bookings/${id}/visit-notes`, headers, payload: { notes: 'gate 2' } });
  patientSafe(notes.json().booking, 'visit-notes');
  const cancel = await app.inject({ method: 'POST', url: `/api/bookings/${id}/cancel`, headers, payload: {} });
  assert.equal(cancel.statusCode, 200, cancel.body);
  patientSafe(cancel.json().booking, 'cancel');
  // Legacy bookings without a snapshot stay without one.
  const legacy = await Booking.create({ user: (await User.findOne({ email: 'c@x.com' }))._id, lab: lab._id, tests: [testDoc._id],
    scheduledDate: new Date(futureThursday), slot: { start: '15:00' }, collectionType: 'IN_LAB',
    patient: { name: 'Cust', isSelf: true }, totalAmount: 1000, status: 'PENDING' });
  const lg = await app.inject({ method: 'GET', url: `/api/bookings/${legacy._id}`, headers });
  assert.equal(lg.json().booking.pricing, undefined);
});
