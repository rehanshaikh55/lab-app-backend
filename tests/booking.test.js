import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { setupTestApp, teardownTestApp } from './helpers/buildApp.js';
import User from '../models/user.js';
import Lab from '../models/lab.js';
import Test from '../models/test.js';
import BookingEvent from '../models/bookingEvent.js';
import Booking from '../models/booking.js';
import Notification from '../models/notification.js';
import bcrypt from 'bcryptjs';

let app, token, ownerToken, lab, testDoc, addressId;

const openAllWeek = {
  monday:{open:'09:00',close:'18:00'}, tuesday:{open:'09:00',close:'18:00'},
  wednesday:{open:'09:00',close:'18:00'}, thursday:{open:'09:00',close:'18:00'},
  friday:{open:'09:00',close:'18:00'}, saturday:{open:'09:00',close:'18:00'},
  sunday:{open:'09:00',close:'18:00'},
};

before(async () => { app = await setupTestApp(); });
after(async () => { await teardownTestApp(app); });

beforeEach(async () => {
  await Promise.all([User.deleteMany({}), Lab.deleteMany({}), Test.deleteMany({}), BookingEvent.deleteMany({})]);
  const owner = await User.create({ name:'Owner', email:'o@x.com', roles:['LAB_OWNER'], passwordHash: await bcrypt.hash('pass123',12) });
  lab = await Lab.create({ onboardingStatus:'APPROVED',
    owner: owner._id, name:'Lab A',
    location:{ type:'Point', coordinates:[77.5,12.9] },
    openingHours: openAllWeek,
    slotMatrix:{ duration:30, intervalMinutes:30, maxBookingsPerSlot:1 },
    isActive:true, isVerified:true,
  });
  testDoc = await Test.create({ lab: lab._id, name:'CBC', price:300, isActive:true });
  const cust = await User.create({ name:'Cust', email:'c@x.com', roles:['CUSTOMER'], addresses:[{ label:'Home', line1:'12 MG Road', city:'Pune', state:'Maharashtra', zipCode:'411001' }], passwordHash: await bcrypt.hash('pass123',12) });
  addressId = cust.addresses[0]._id.toString();
  const login = await app.inject({ method:'POST', url:'/api/auth/login', payload:{ email:'c@x.com', password:'pass123' } });
  token = login.json().accessToken;
  const ownerLogin = await app.inject({ method:'POST', url:'/api/auth/login', payload:{ email:'o@x.com', password:'pass123' } });
  ownerToken = ownerLogin.json().accessToken;
});

const futureThursday = '2026-06-04'; // a Thursday

test('creates a booking (201) and rejects a second at a capacity-1 slot (409)', async () => {
  const payload = { labId: lab._id.toString(), testIds:[testDoc._id.toString()], scheduledDate: futureThursday, slot:{ start:'10:00' }, collectionType:'IN_LAB' };
  const a = await app.inject({ method:'POST', url:'/api/bookings', headers:{ authorization:`Bearer ${token}` }, payload });
  assert.equal(a.statusCode, 201);
  const b = await app.inject({ method:'POST', url:'/api/bookings', headers:{ authorization:`Bearer ${token}` }, payload });
  assert.equal(b.statusCode, 409);
  assert.equal(b.json().type, 'https://labzy.in/errors/SLOT_UNAVAILABLE');
});

test('cancel releases the slot', async () => {
  const payload = { labId: lab._id.toString(), testIds:[testDoc._id.toString()], scheduledDate: futureThursday, slot:{ start:'12:00' }, collectionType:'IN_LAB' };
  const a = await app.inject({ method:'POST', url:'/api/bookings', headers:{ authorization:`Bearer ${token}` }, payload });
  const id = a.json().booking._id;
  const cancel = await app.inject({ method:'POST', url:`/api/bookings/${id}/cancel`, headers:{ authorization:`Bearer ${token}` }, payload:{} });
  assert.equal(cancel.statusCode, 200);
  const again = await app.inject({ method:'POST', url:'/api/bookings', headers:{ authorization:`Bearer ${token}` }, payload });
  assert.equal(again.statusCode, 201);
});

test('cancelling a booking records a BookingEvent (CUSTOMER -> CANCELLED)', async () => {
  const payload = { labId: lab._id.toString(), testIds:[testDoc._id.toString()], scheduledDate: futureThursday, slot:{ start:'13:00' }, collectionType:'IN_LAB' };
  const a = await app.inject({ method:'POST', url:'/api/bookings', headers:{ authorization:`Bearer ${token}` }, payload });
  const id = a.json().booking._id;
  const cancel = await app.inject({ method:'POST', url:`/api/bookings/${id}/cancel`, headers:{ authorization:`Bearer ${token}` }, payload:{ reason:'changed my mind' } });
  assert.equal(cancel.statusCode, 200);

  const events = await BookingEvent.find({ booking: id });
  assert.equal(events.length, 1);
  assert.equal(events[0].fromStatus, 'PENDING');
  assert.equal(events[0].toStatus, 'CANCELLED');
  assert.equal(events[0].actorType, 'CUSTOMER');
  assert.equal(events[0].reason, 'changed my mind');
});

test('lab accepting a booking records a BookingEvent (LAB_OWNER -> CONFIRMED)', async () => {
  const payload = { labId: lab._id.toString(), testIds:[testDoc._id.toString()], scheduledDate: futureThursday, slot:{ start:'14:00' }, collectionType:'IN_LAB' };
  const a = await app.inject({ method:'POST', url:'/api/bookings', headers:{ authorization:`Bearer ${token}` }, payload });
  const id = a.json().booking._id;

  const accept = await app.inject({ method:'POST', url:`/api/partner/bookings/${id}/accept`, headers:{ authorization:`Bearer ${ownerToken}` } });
  assert.equal(accept.statusCode, 200);

  const events = await BookingEvent.find({ booking: id });
  assert.equal(events.length, 1);
  assert.equal(events[0].fromStatus, 'PENDING');
  assert.equal(events[0].toStatus, 'CONFIRMED');
  assert.equal(events[0].actorType, 'LAB_OWNER');
});

test('GET /bookings/:id/events returns accumulated events in chronological order', async () => {
  const payload = { labId: lab._id.toString(), testIds:[testDoc._id.toString()], scheduledDate: futureThursday, slot:{ start:'15:00' }, collectionType:'IN_LAB' };
  const a = await app.inject({ method:'POST', url:'/api/bookings', headers:{ authorization:`Bearer ${token}` }, payload });
  const id = a.json().booking._id;

  await app.inject({ method:'POST', url:`/api/partner/bookings/${id}/accept`, headers:{ authorization:`Bearer ${ownerToken}` } });
  const reject = await app.inject({ method:'POST', url:`/api/partner/bookings/${id}/reject`, headers:{ authorization:`Bearer ${ownerToken}` }, payload:{} });
  // acceptBooking moved status to CONFIRMED; rejecting again is an invalid transition (CONFIRMED -> CANCELLED is
  // actually valid per VALID_TRANSITIONS, so this second call succeeds and adds a second event).
  assert.equal(reject.statusCode, 200);

  const res = await app.inject({ method:'GET', url:`/api/bookings/${id}/events`, headers:{ authorization:`Bearer ${token}` } });
  assert.equal(res.statusCode, 200);
  const { events } = res.json();
  assert.equal(events.length, 2);
  assert.equal(events[0].toStatus, 'CONFIRMED');
  assert.equal(events[1].toStatus, 'CANCELLED');
  assert.ok(new Date(events[0].createdAt) <= new Date(events[1].createdAt));
});

const fmtDate = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const daysFromNow = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return d; };

test('HOME collectionType applies lab.policy.homeCollectionFee to totalAmount and stores it', async () => {
  await Lab.findByIdAndUpdate(lab._id, { 'policy.homeCollectionFee': 50, 'policy.homeCollectionWaiverAbove': 1000 });
  const payload = { labId: lab._id.toString(), testIds:[testDoc._id.toString()], scheduledDate: futureThursday, slot:{ start:'09:00' }, collectionType:'HOME', userAddressId: addressId };
  const res = await app.inject({ method:'POST', url:'/api/bookings', headers:{ authorization:`Bearer ${token}` }, payload });
  assert.equal(res.statusCode, 201);
  const { booking } = res.json();
  assert.equal(booking.homeCollectionFee, 50);
  assert.equal(booking.totalAmount, testDoc.price + 50 + 29); // + convenience fee
});

test('HOME collectionType fee is waived when cart total is at/above homeCollectionWaiverAbove', async () => {
  await Lab.findByIdAndUpdate(lab._id, { 'policy.homeCollectionFee': 50, 'policy.homeCollectionWaiverAbove': 100 });
  const payload = { labId: lab._id.toString(), testIds:[testDoc._id.toString()], scheduledDate: futureThursday, slot:{ start:'09:30' }, collectionType:'HOME', userAddressId: addressId };
  const res = await app.inject({ method:'POST', url:'/api/bookings', headers:{ authorization:`Bearer ${token}` }, payload });
  assert.equal(res.statusCode, 201);
  const { booking } = res.json();
  assert.equal(booking.homeCollectionFee, 0);
  assert.equal(booking.totalAmount, testDoc.price + 29); // + convenience fee
});

test('a new booking alerts the lab owner in-app and by email, without patient or test details', async (t) => {
  const sent = [];
  process.env.BREVO_API_KEY = 'test-brevo';
  t.mock.method(globalThis, 'fetch', async (_url, init) => { sent.push(JSON.parse(init.body)); return new Response('{}', { status: 201 }); });
  t.after(() => { delete process.env.BREVO_API_KEY; });
  await Notification.deleteMany({});
  const payload = { labId: lab._id.toString(), testIds:[testDoc._id.toString()], scheduledDate: '2036-06-05', slot:{ start:'10:00' }, collectionType:'IN_LAB' };
  const res = await app.inject({ method:'POST', url:'/api/bookings', headers:{ authorization:`Bearer ${token}` }, payload });
  assert.equal(res.statusCode, 201);
  const { booking } = res.json();
  for (let i = 0; i < 100 && !sent.length; i += 1) await new Promise((r) => { setTimeout(r, 20); });

  const alert = await Notification.findOne({ user: lab.owner, event: 'NEW_BOOKING' });
  assert.equal(alert.data.bookingId, booking._id);
  assert.equal(sent.length, 1);
  const mail = JSON.stringify(sent[0]);
  assert.match(mail, /o@x\.com/);
  assert.ok(mail.includes(booking.code));
  assert.ok(mail.includes('10:00'));
  assert.ok(!mail.includes('Cust') && !mail.includes('CBC'));
});

test('booking detail offers the lab UPI link only between lab acceptance and payment', async () => {
  await Lab.findByIdAndUpdate(lab._id, { upiId: 'laba@okaxis', upiName: 'Lab A Diagnostics' });
  const headers = { authorization:`Bearer ${token}` };
  const payload = { labId: lab._id.toString(), testIds:[testDoc._id.toString()], scheduledDate: futureThursday, slot:{ start:'16:00' }, collectionType:'IN_LAB' };
  const created = (await app.inject({ method:'POST', url:'/api/bookings', headers, payload })).json().booking;
  const detail = async () => (await app.inject({ method:'GET', url:`/api/bookings/${created._id}`, headers })).json().booking;

  assert.equal((await detail()).upiPayment, null); // not accepted yet: it could still be cancelled
  await app.inject({ method:'POST', url:`/api/partner/bookings/${created._id}/accept`, headers:{ authorization:`Bearer ${ownerToken}` } });
  const { upiPayment } = await detail();
  assert.equal(upiPayment.upiId, 'laba@okaxis');
  assert.equal(upiPayment.name, 'Lab A Diagnostics');
  assert.equal(upiPayment.amount, created.totalAmount);
  const link = new URL(upiPayment.link);
  assert.equal(link.searchParams.get('pa'), 'laba@okaxis');
  assert.equal(link.searchParams.get('am'), `${created.totalAmount}.00`);
  assert.equal(link.searchParams.get('tn'), created.code);

  await Booking.updateOne({ _id: created._id }, { collectedPayment: { amount: created.totalAmount, method: 'UPI', at: new Date() } });
  assert.equal((await detail()).upiPayment, null);
});

test('booking detail has no UPI payment when the lab has no UPI ID', async () => {
  const headers = { authorization:`Bearer ${token}` };
  const payload = { labId: lab._id.toString(), testIds:[testDoc._id.toString()], scheduledDate: futureThursday, slot:{ start:'16:30' }, collectionType:'IN_LAB' };
  const { _id } = (await app.inject({ method:'POST', url:'/api/bookings', headers, payload })).json().booking;
  await app.inject({ method:'POST', url:`/api/partner/bookings/${_id}/accept`, headers:{ authorization:`Bearer ${ownerToken}` } });
  assert.equal((await app.inject({ method:'GET', url:`/api/bookings/${_id}`, headers })).json().booking.upiPayment, null);
});

test('HOME booking without a valid saved address is rejected and holds no slot', async () => {
  const headers = { authorization:`Bearer ${token}` };
  const payload = { labId: lab._id.toString(), testIds:[testDoc._id.toString()], scheduledDate: futureThursday, slot:{ start:'11:00' }, collectionType:'HOME' };
  const deleted = new mongoose.Types.ObjectId().toString();
  for (const p of [payload, { ...payload, userAddressId: deleted }]) {
    const res = await app.inject({ method:'POST', url:'/api/bookings', headers, payload: p });
    assert.equal(res.statusCode, 400);
    assert.equal(res.json().type, 'https://labzy.in/errors/ADDRESS_REQUIRED');
    assert.match(res.json().detail, /address/i);
  }
  // The slot has a capacity of 1, so this only succeeds if nothing above reserved it.
  const ok = await app.inject({ method:'POST', url:'/api/bookings', headers, payload: { ...payload, userAddressId: addressId } });
  assert.equal(ok.statusCode, 201);
  assert.equal(ok.json().booking.userAddress.line1, '12 MG Road');
});

test('new booking slotHoldExpiry is ~10 minutes out (not 15)', async () => {
  const before = Date.now();
  const payload = { labId: lab._id.toString(), testIds:[testDoc._id.toString()], scheduledDate: futureThursday, slot:{ start:'17:00' }, collectionType:'IN_LAB' };
  const res = await app.inject({ method:'POST', url:'/api/bookings', headers:{ authorization:`Bearer ${token}` }, payload });
  assert.equal(res.statusCode, 201);
  const { booking } = res.json();
  const delta = new Date(booking.slotHoldExpiry).getTime() - before;
  assert.ok(Math.abs(delta - 10 * 60 * 1000) < 5000, `expected ~10min hold, got ${delta}ms`);
});

test('rescheduleBooking more than the cutoff hours before the slot succeeds and increments rescheduleCount', async () => {
  const scheduledDate = fmtDate(daysFromNow(3));
  const payload = { labId: lab._id.toString(), testIds:[testDoc._id.toString()], scheduledDate, slot:{ start:'10:00' }, collectionType:'IN_LAB' };
  const created = await app.inject({ method:'POST', url:'/api/bookings', headers:{ authorization:`Bearer ${token}` }, payload });
  assert.equal(created.statusCode, 201);
  const id = created.json().booking._id;

  const newDate = fmtDate(daysFromNow(4));
  const res = await app.inject({
    method:'POST', url:`/api/bookings/${id}/reschedule`, headers:{ authorization:`Bearer ${token}` },
    payload: { scheduledDate: newDate, slot:{ start:'11:00' } },
  });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().booking.rescheduleCount, 1);
});

test('rescheduleBooking within the cutoff window throws RESCHEDULE_CUTOFF_PASSED (409)', async () => {
  const scheduledDate = fmtDate(daysFromNow(3));
  const payload = { labId: lab._id.toString(), testIds:[testDoc._id.toString()], scheduledDate, slot:{ start:'12:00' }, collectionType:'IN_LAB' };
  const created = await app.inject({ method:'POST', url:'/api/bookings', headers:{ authorization:`Bearer ${token}` }, payload });
  const id = created.json().booking._id;

  // Push the booking's own slot to just 1 hour from now (inside the default 4h cutoff).
  const Booking = (await import('../models/booking.js')).default;
  const soon = new Date(Date.now() + 60 * 60 * 1000);
  const hh = String(soon.getHours()).padStart(2, '0');
  const mm = String(soon.getMinutes()).padStart(2, '0');
  await Booking.findByIdAndUpdate(id, { scheduledDate: soon, slot: { start: `${hh}:${mm}`, end: `${hh}:${mm}` } });

  const res = await app.inject({
    method:'POST', url:`/api/bookings/${id}/reschedule`, headers:{ authorization:`Bearer ${token}` },
    payload: { scheduledDate: fmtDate(daysFromNow(5)), slot:{ start:'13:00' } },
  });
  assert.equal(res.statusCode, 409);
  assert.equal(res.json().type, 'https://labzy.in/errors/RESCHEDULE_CUTOFF_PASSED');
});

test('rescheduleBooking called more than maxReschedulesPerBooking times throws RESCHEDULE_LIMIT_REACHED (409)', async () => {
  const scheduledDate = fmtDate(daysFromNow(3));
  const payload = { labId: lab._id.toString(), testIds:[testDoc._id.toString()], scheduledDate, slot:{ start:'08:00' }, collectionType:'IN_LAB' };
  const created = await app.inject({ method:'POST', url:'/api/bookings', headers:{ authorization:`Bearer ${token}` }, payload });
  const id = created.json().booking._id;

  // default maxReschedulesPerBooking = 2 — first two succeed, third is rejected.
  const first = await app.inject({
    method:'POST', url:`/api/bookings/${id}/reschedule`, headers:{ authorization:`Bearer ${token}` },
    payload: { scheduledDate: fmtDate(daysFromNow(4)), slot:{ start:'08:30' } },
  });
  assert.equal(first.statusCode, 200);
  const second = await app.inject({
    method:'POST', url:`/api/bookings/${id}/reschedule`, headers:{ authorization:`Bearer ${token}` },
    payload: { scheduledDate: fmtDate(daysFromNow(5)), slot:{ start:'08:45' } },
  });
  assert.equal(second.statusCode, 200);
  assert.equal(second.json().booking.rescheduleCount, 2);

  const third = await app.inject({
    method:'POST', url:`/api/bookings/${id}/reschedule`, headers:{ authorization:`Bearer ${token}` },
    payload: { scheduledDate: fmtDate(daysFromNow(6)), slot:{ start:'09:15' } },
  });
  assert.equal(third.statusCode, 409);
  assert.equal(third.json().type, 'https://labzy.in/errors/RESCHEDULE_LIMIT_REACHED');
});

test('invalid transition still throws INVALID_BOOKING_TRANSITION (confirm an already-COMPLETED booking)', async () => {
  const payload = { labId: lab._id.toString(), testIds:[testDoc._id.toString()], scheduledDate: futureThursday, slot:{ start:'16:00' }, collectionType:'IN_LAB' };
  const a = await app.inject({ method:'POST', url:'/api/bookings', headers:{ authorization:`Bearer ${token}` }, payload });
  const id = a.json().booking._id;

  const Booking = (await import('../models/booking.js')).default;
  await Booking.findByIdAndUpdate(id, { status: 'COMPLETED' });

  const accept = await app.inject({ method:'POST', url:`/api/partner/bookings/${id}/accept`, headers:{ authorization:`Bearer ${ownerToken}` } });
  assert.equal(accept.statusCode, 409);
  assert.equal(accept.json().type, 'https://labzy.in/errors/INVALID_BOOKING_TRANSITION');

  const events = await BookingEvent.find({ booking: id });
  assert.equal(events.length, 0);
});

test('GET /bookings returns richer payloads with catalog fields and lab photos', async () => {
  const payload = { labId: lab._id.toString(), testIds:[testDoc._id.toString()], scheduledDate: futureThursday, slot:{ start:'11:00' }, collectionType:'IN_LAB' };
  const created = await app.inject({ method:'POST', url:'/api/bookings', headers:{ authorization:`Bearer ${token}` }, payload });
  assert.equal(created.statusCode, 201);

  const res = await app.inject({ method:'GET', url:'/api/bookings', headers:{ authorization:`Bearer ${token}` } });
  assert.equal(res.statusCode, 200);
  const { bookings } = res.json();
  assert.equal(bookings.length, 1);

  // Verify test fields are populated
  assert.ok(bookings[0].tests[0].catalogCode !== undefined, 'catalogCode should be defined');
  assert.ok(bookings[0].tests[0].turnaroundHours !== undefined, 'turnaroundHours should be defined');

  // Verify lab.photos is an array
  assert.ok(Array.isArray(bookings[0].lab.photos), 'lab.photos should be an array');
});

// ---- PATCH /bookings/:id/payment-method ----
const makeBooking = async (start, extra = {}) => {
  const payload = { labId: lab._id.toString(), testIds:[testDoc._id.toString()], scheduledDate: futureThursday, slot:{ start }, collectionType:'IN_LAB', ...extra };
  const res = await app.inject({ method:'POST', url:'/api/bookings', headers:{ authorization:`Bearer ${token}` }, payload });
  assert.equal(res.statusCode, 201);
  return res.json().booking;
};
const patchPm = (id, tok = token, payload = { paymentMethod: 'PAY_AT_LAB' }) =>
  app.inject({ method:'PATCH', url:`/api/bookings/${id}/payment-method`, headers:{ authorization:`Bearer ${tok}` }, payload });

test('PATCH payment-method switches a PENDING ONLINE booking to PAY_AT_LAB, keeping totals and slot', async () => {
  const b = await makeBooking('10:00');
  // Simulate a legacy ONLINE booking (new bookings are coerced to PAY_AT_LAB under LAB_COLLECTS).
  await Booking.updateOne({ _id: b._id }, { paymentMethod: 'ONLINE' });
  const res = await patchPm(b._id);
  assert.equal(res.statusCode, 200);
  const out = res.json().booking;
  assert.equal(out.paymentMethod, 'PAY_AT_LAB');
  assert.equal(out.status, 'PENDING');
  assert.equal(out.totalAmount, b.totalAmount);
  assert.deepEqual(out.slot, b.slot);
  assert.ok(Array.isArray(out.timeline));
});

test('PATCH payment-method by another user returns 404', async () => {
  const b = await makeBooking('11:00');
  await User.create({ name:'Other', email:'c2@x.com', roles:['CUSTOMER'], passwordHash: await bcrypt.hash('pass123',12) });
  const login = await app.inject({ method:'POST', url:'/api/auth/login', payload:{ email:'c2@x.com', password:'pass123' } });
  const res = await patchPm(b._id, login.json().accessToken);
  assert.equal(res.statusCode, 404);
});

test('PATCH payment-method on a non-PENDING booking is rejected', async () => {
  const b = await makeBooking('12:00');
  const Booking = (await import('../models/booking.js')).default;
  await Booking.findByIdAndUpdate(b._id, { status: 'CONFIRMED' });
  const res = await patchPm(b._id);
  assert.equal(res.statusCode, 409);
  assert.equal(res.json().type, 'https://labzy.in/errors/INVALID_BOOKING_TRANSITION');
  assert.match(res.json().detail, /can no longer change its payment method/);
});

test('PATCH payment-method on an already PAY_AT_LAB booking is rejected', async () => {
  const b = await makeBooking('13:00', { paymentMethod: 'PAY_AT_LAB' });
  const res = await patchPm(b._id);
  assert.equal(res.statusCode, 409);
  assert.equal(res.json().type, 'https://labzy.in/errors/INVALID_BOOKING_TRANSITION');
});
