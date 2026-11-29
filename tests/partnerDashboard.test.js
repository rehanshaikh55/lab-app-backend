import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import bcrypt from 'bcryptjs';
import { setupTestApp, teardownTestApp } from './helpers/buildApp.js';
import { storage } from '../integrations/storage/storage.js';
import User from '../models/user.js';
import Lab from '../models/lab.js';
import Test from '../models/test.js';
import Booking from '../models/booking.js';
import BookingEvent from '../models/bookingEvent.js';
import LabAssistant from '../models/labAssistant.js';
import Report from '../models/report.js';
import HealthPackage from '../models/healthPackage.js';

// Dashboard asks: staff lab view, collectedAt + turnaroundHours, includeInactive assistants,
// report signed URL, IST analytics, regex-safe package search.
let app, owner, labA, labB, testA, customer, ownerToken, recepToken;

const ERR = (code) => `https://labzy.in/errors/${code}`;
const login = async (email) =>
  (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: 'pass123' } })).json().accessToken;
const call = (method, url, token, { labId, payload } = {}) => app.inject({
  method, url, payload,
  headers: { authorization: `Bearer ${token}`, ...(labId ? { 'x-lab-id': String(labId) } : {}) },
});
const makeLab = (extra = {}) => Lab.create({
  onboardingStatus: 'APPROVED', owner: owner._id, location: { type: 'Point', coordinates: [77.5, 12.9] },
  isActive: true, isVerified: true, ...extra,
});
const todayAt10 = () => { const d = new Date(); d.setHours(10, 0, 0, 0); return d; };
const makeBooking = (lab, extra = {}) => Booking.create({
  user: customer._id, lab: lab._id, tests: [testA._id], scheduledDate: todayAt10(),
  slot: { start: '10:00', end: '10:30' }, collectionType: 'IN_LAB', patient: { name: 'Ravi', isSelf: true },
  totalAmount: 300, status: 'PENDING', paymentMethod: 'PAY_AT_LAB', ...extra,
});

before(async () => { app = await setupTestApp(); });
after(async () => { await teardownTestApp(app); });

beforeEach(async () => {
  await Promise.all([User, Lab, Test, Booking, BookingEvent, LabAssistant, Report, HealthPackage].map((m) => m.deleteMany({})));
  const passwordHash = await bcrypt.hash('pass123', 12);
  owner = await User.create({ name: 'Owner', email: 'pd-owner@x.com', roles: ['LAB_OWNER'], passwordHash });
  customer = await User.create({ name: 'Cust', email: 'pd-cust@x.com', roles: ['CUSTOMER'], passwordHash });
  labA = await makeLab({
    name: 'Lab A', commissionRate: 0.2, payoutBank: { accountName: 'A', accountNumber: '123456', ifsc: 'HDFC0001' },
    kyc: { reviewNote: 'secret note', reviewedBy: owner._id }, upiId: 'a@upi',
  });
  labB = await makeLab({ name: 'Lab B' });
  testA = await Test.create({ lab: labA._id, name: 'CBC', price: 300, isActive: true, turnaroundHours: 12 });
  await User.create({ name: 'Recep', email: 'pd-recep@x.com', roles: ['LAB_RECEPTIONIST'], labId: labA._id, passwordHash });
  ownerToken = await login('pd-owner@x.com');
  recepToken = await login('pd-recep@x.com');
});

test('GET /partner/lab: receptionist gets an owner-safe view of own lab; owner keeps the full view', async () => {
  const res = await call('GET', '/api/partner/lab', recepToken);
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().lab.name, 'Lab A');
  for (const k of ['payoutBank', 'kyc', 'commissionRate', 'duesPauseOverrideUntil']) assert.ok(!(k in res.json().lab), k);
  assert.ok(!/secret note|123456|HDFC0001/.test(res.body));
  const other = await call('GET', '/api/partner/lab', recepToken, { labId: labB._id });
  assert.equal(other.statusCode, 404);
  const full = await call('GET', '/api/partner/lab', ownerToken, { labId: labA._id });
  assert.equal(full.json().lab.payoutBank.ifsc, 'HDFC0001');
  assert.ok(!('commissionRate' in full.json().lab));
  const cust = await call('GET', '/api/partner/lab', await login('pd-cust@x.com'));
  assert.equal(cust.statusCode, 403);
});

test('partner lists include collectedAt and test turnaroundHours', async () => {
  const collected = await makeBooking(labA, { status: 'COLLECTED' });
  const pending = await makeBooking(labA);
  const ev = await BookingEvent.create({ booking: collected._id, fromStatus: 'CONFIRMED', toStatus: 'COLLECTED', actorType: 'LAB_OWNER' });
  for (const url of ['/api/partner/bookings', '/api/partner/bookings/daily']) {
    const res = await call('GET', url, recepToken);
    assert.equal(res.statusCode, 200, url);
    const byId = Object.fromEntries(res.json().bookings.map((b) => [b._id, b]));
    assert.equal(byId[collected._id].collectedAt, ev.createdAt.toISOString(), url);
    assert.equal(byId[pending._id].collectedAt, null, url);
    assert.equal(byId[pending._id].tests[0].turnaroundHours, 12, url);
  }
  const today = await call('GET', '/api/partner/today', recepToken);
  assert.equal(today.json().requests[0].collectedAt, null);
  assert.equal(today.json().requests[0].tests[0].turnaroundHours, 12);
  assert.ok(!/commission|owedToLabzy/.test((await call('GET', '/api/partner/bookings', recepToken)).body));
});

test('assistants: includeInactive is owner-only, default unchanged', async () => {
  await LabAssistant.create({ lab: labA._id, user: owner._id, name: 'On', isActive: true });
  await LabAssistant.create({ lab: labA._id, user: owner._id, name: 'Off', isActive: false });
  const names = (r) => r.json().assistants.map((a) => a.name).sort();
  assert.deepEqual(names(await call('GET', '/api/partner/assistants', ownerToken, { labId: labA._id })), ['On']);
  assert.deepEqual(names(await call('GET', '/api/partner/assistants?includeInactive=true', ownerToken, { labId: labA._id })), ['Off', 'On']);
  assert.deepEqual(names(await call('GET', '/api/partner/assistants?includeInactive=true', recepToken)), ['On']);
});

test('report url: signed, lab scoped, 503 on non-http result', async () => {
  const booking = await makeBooking(labA);
  const otherBooking = await makeBooking(labB);
  const report = await Report.create({ booking: booking._id, file: { uri: `reports/${booking._id}/1.pdf` } });
  const orig = storage.getSignedUrl;
  try {
    storage.getSignedUrl = async (p) => `https://signed.example/${p}?sig=1`;
    const ok = await call('GET', `/api/partner/bookings/${booking._id}/reports/${report._id}/url`, recepToken);
    assert.equal(ok.statusCode, 200);
    assert.deepEqual(ok.json(), { url: `https://signed.example/reports/${booking._id}/1.pdf?sig=1` });
    // the report belongs to a lab A booking; asking through a lab B booking id is a 404
    const cross = await call('GET', `/api/partner/bookings/${otherBooking._id}/reports/${report._id}/url`, ownerToken, { labId: labB._id });
    assert.equal(cross.statusCode, 404);
    const crossLab = await call('GET', `/api/partner/bookings/${booking._id}/reports/${report._id}/url`, ownerToken, { labId: labB._id });
    assert.equal(crossLab.statusCode, 404);
    assert.equal(crossLab.json().type, ERR('BOOKING_NOT_FOUND'));
    const bad = await call('GET', `/api/partner/bookings/${booking._id}/reports/not-an-id/url`, recepToken);
    assert.equal(bad.statusCode, 404);
    // A legacy report whose stored uri points outside this booking's folder is never signed.
    for (const uri of ['statements/s.pdf', `reports/${otherBooking._id}/1.pdf`, `reports/${booking._id}/../x.pdf`]) {
      const legacy = await Report.create({ booking: booking._id, file: { uri } });
      const res = await call('GET', `/api/partner/bookings/${booking._id}/reports/${legacy._id}/url`, recepToken);
      assert.equal(res.statusCode, 404, uri);
    }
    storage.getSignedUrl = async (p) => p; // the helper's failure fallback
    const down = await call('GET', `/api/partner/bookings/${booking._id}/reports/${report._id}/url`, recepToken);
    assert.equal(down.statusCode, 503);
    assert.equal(down.json().type, ERR('REPORT_UNAVAILABLE'));
  } finally {
    storage.getSignedUrl = orig;
  }
});

test('revenue analytics: `to` includes the whole IST day, buckets by IST day', async () => {
  await makeBooking(labA, { status: 'COMPLETED', totalAmount: 100, createdAt: new Date('2026-03-10T18:00:00Z') }); // 23:30 IST on the 10th
  await makeBooking(labA, { status: 'COMPLETED', totalAmount: 200, createdAt: new Date('2026-03-10T19:00:00Z') }); // 00:30 IST on the 11th
  await makeBooking(labA, { status: 'COMPLETED', totalAmount: 400, createdAt: new Date('2026-03-11T18:29:00Z') }); // 23:59 IST on the 11th
  await makeBooking(labA, { status: 'COMPLETED', totalAmount: 800, createdAt: new Date('2026-03-11T18:31:00Z') }); // 12th IST
  const res = await call('GET', '/api/partner/analytics/revenue?from=2026-03-10&to=2026-03-11', ownerToken, { labId: labA._id });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json().revenue, [
    { _id: '2026-03-10', revenue: 100, count: 1 },
    { _id: '2026-03-11', revenue: 600, count: 2 },
  ]);
});

test('package search treats q as literal text, not a regex', async () => {
  await HealthPackage.create({ lab: labA._id, name: 'Full Body (Basic)', slug: 'full-body', price: 999 });
  const lit = await app.inject({ method: 'GET', url: '/api/packages?q=' + encodeURIComponent('(Basic)') });
  assert.equal(lit.statusCode, 200);
  assert.equal(lit.json().packages.length, 1);
  const bad = await app.inject({ method: 'GET', url: '/api/packages?q=' + encodeURIComponent('(((') });
  assert.equal(bad.statusCode, 200, 'an invalid regex must not 500');
  assert.equal(bad.json().packages.length, 0);
  const wild = await app.inject({ method: 'GET', url: '/api/packages?q=' + encodeURIComponent('.*') });
  assert.equal(wild.json().packages.length, 0);
});
