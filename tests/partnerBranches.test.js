import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import bcrypt from 'bcryptjs';
import { setupTestApp, teardownTestApp } from './helpers/buildApp.js';
import User from '../models/user.js';
import Lab from '../models/lab.js';
import Test from '../models/test.js';
import Booking from '../models/booking.js';
import BookingEvent from '../models/bookingEvent.js';
import LabAssistant from '../models/labAssistant.js';
import { computePricing } from '../services/_shared/pricing.js';

let app, owner, labA, labB, soloLab, testA, testB, customer;
let ownerToken, soloToken, receptionistToken;

const ERR = (code) => `https://labzy.in/errors/${code}`;
const today = () => { const d = new Date(); d.setHours(10, 0, 0, 0); return d; };

const makeLab = (ownerId, name) => Lab.create({
  onboardingStatus: 'APPROVED', owner: ownerId, name,
  location: { type: 'Point', coordinates: [77.5, 12.9] },
  isActive: true, isVerified: true,
});

const makeBooking = (lab, t, extra = {}) => Booking.create({
  user: customer._id, lab: lab._id, tests: [t._id],
  scheduledDate: today(), slot: { start: '10:00', end: '10:30' },
  collectionType: 'IN_LAB', patient: { name: 'Ravi Kumar', isSelf: true },
  totalAmount: t.price, status: 'PENDING', paymentMethod: 'PAY_AT_LAB',
  ...extra,
});

const login = async (email, password = 'pass123') =>
  (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password } })).json().accessToken;

const call = (method, url, token, { labId, payload } = {}) => app.inject({
  method, url, payload,
  headers: { authorization: `Bearer ${token}`, ...(labId ? { 'x-lab-id': String(labId) } : {}) },
});

before(async () => { app = await setupTestApp(); });
after(async () => { await teardownTestApp(app); });

beforeEach(async () => {
  await Promise.all([
    User.deleteMany({}), Lab.deleteMany({}), Test.deleteMany({}),
    Booking.deleteMany({}), BookingEvent.deleteMany({}), LabAssistant.deleteMany({}),
  ]);
  const passwordHash = await bcrypt.hash('pass123', 12);
  owner = await User.create({ name: 'Owner', email: 'pb-owner@x.com', roles: ['LAB_OWNER'], passwordHash });
  const solo = await User.create({ name: 'Solo', email: 'pb-solo@x.com', roles: ['LAB_OWNER'], passwordHash });
  customer = await User.create({ name: 'Ravi Kumar', email: 'pb-cust@x.com', phone: '9876543210', roles: ['CUSTOMER'], passwordHash });
  labA = await makeLab(owner._id, 'Branch A');
  labB = await makeLab(owner._id, 'Branch B');
  soloLab = await makeLab(solo._id, 'Solo Lab');
  testA = await Test.create({ lab: labA._id, name: 'CBC', price: 300, isActive: true });
  testB = await Test.create({ lab: labB._id, name: 'Lipid', price: 500, isActive: true });
  await User.create({ name: 'Recep', email: 'pb-recep@x.com', roles: ['LAB_RECEPTIONIST'], labId: labA._id, passwordHash });

  ownerToken = await login('pb-owner@x.com');
  soloToken = await login('pb-solo@x.com');
  receptionistToken = await login('pb-recep@x.com');
});

test('owner with two labs must send X-Lab-Id', async () => {
  const res = await call('GET', '/api/partner/today', ownerToken);
  assert.equal(res.statusCode, 400);
  assert.equal(res.json().type, ERR('LAB_SELECTION_REQUIRED'));
});

test('owner with two labs sees only the selected branch bookings', async () => {
  const a = await makeBooking(labA, testA);
  await makeBooking(labB, testB);
  const res = await call('GET', '/api/partner/bookings', ownerToken, { labId: labA._id });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json().bookings.map((b) => b._id), [a._id.toString()]);

  const today = await call('GET', '/api/partner/today', ownerToken, { labId: labB._id });
  assert.equal(today.statusCode, 200);
  assert.equal(today.json().lab.name, 'Branch B');
  assert.equal(today.json().stats.total, 1);

  const labs = await call('GET', '/api/partner/labs', ownerToken);
  assert.equal(labs.statusCode, 200);
  assert.deepEqual(labs.json().labs.map((l) => l.name).sort(), ['Branch A', 'Branch B']);
  assert.deepEqual(Object.keys(labs.json().labs[0]).sort(), ['_id', 'bookingsPausedForDues', 'name', 'onboardingStatus']);
});

test('X-Lab-Id of another owner lab → 404 LAB_NOT_FOUND', async () => {
  const res = await call('GET', '/api/partner/today', ownerToken, { labId: soloLab._id });
  assert.equal(res.statusCode, 404);
  assert.equal(res.json().type, ERR('LAB_NOT_FOUND'));
  const bad = await call('GET', '/api/partner/today', ownerToken, { labId: 'not-an-id' });
  assert.equal(bad.statusCode, 404);
  assert.equal(bad.json().type, ERR('LAB_NOT_FOUND'));
});

test('owner with one lab works without header (existing behaviour)', async () => {
  const res = await call('GET', '/api/partner/today', soloToken);
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().lab.name, 'Solo Lab');
});

test('receptionist can GET /partner/today but gets 403 on /partner/analytics/overview and /partner/staff', async () => {
  const res = await call('GET', '/api/partner/today', receptionistToken);
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().lab.name, 'Branch A');
  for (const url of ['/api/partner/analytics/overview', '/api/partner/staff', '/api/partner/labs']) {
    const forbidden = await call('GET', url, receptionistToken);
    assert.equal(forbidden.statusCode, 403, url);
  }
});

test('receptionist cannot act on another branch', async () => {
  const other = await makeBooking(labB, testB);
  const viaOwnLab = await call('POST', `/api/partner/bookings/${other._id}/accept`, receptionistToken);
  assert.equal(viaOwnLab.statusCode, 404);
  const viaHeader = await call('POST', `/api/partner/bookings/${other._id}/accept`, receptionistToken, { labId: labB._id });
  assert.equal(viaHeader.statusCode, 404);
  assert.equal(viaHeader.json().type, ERR('LAB_NOT_FOUND'));
  assert.equal((await Booking.findById(other._id)).status, 'PENDING');

  const mine = await makeBooking(labA, testA);
  const ok = await call('POST', `/api/partner/bookings/${mine._id}/accept`, receptionistToken);
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.json().booking.status, 'CONFIRMED');
});

test('partner booking payload has labEarns and patientPays but no commission fields', async () => {
  const pricing = computePricing({ labPrice: 300, collectionFee: 0, couponDiscount: 0, convenienceFee: 29, commissionRate: 0.15 });
  const priced = await makeBooking(labA, testA, { pricing });
  const legacy = await makeBooking(labA, testA, { slot: { start: '11:00', end: '11:30' } });
  const assertSafe = (b, where) => {
    if (b._id === legacy._id.toString()) { assert.equal(b.pricing, undefined, where); return; }
    assert.equal(b.pricing.labEarns, pricing.labEarns, where);
    assert.equal(b.pricing.patientPays, pricing.patientPays, where);
    for (const k of ['commission', 'commissionRate', 'owedToLabzy']) assert.ok(!(k in b.pricing), `${where}: ${k}`);
  };
  const opts = { labId: labA._id };

  for (const url of ['/api/partner/bookings', '/api/partner/bookings/daily', `/api/partner/customers/${customer._id}/history`]) {
    const res = await call('GET', url, ownerToken, opts);
    assert.equal(res.statusCode, 200, url);
    assert.equal(res.json().bookings.length, 2, url);
    res.json().bookings.forEach((b) => assertSafe(b, url));
  }
  const today = await call('GET', '/api/partner/today', ownerToken, opts);
  today.json().requests.forEach((b) => assertSafe(b, 'today'));
  const detail = await call('GET', `/api/partner/bookings/${priced._id}`, ownerToken, opts);
  assertSafe(detail.json().booking, 'detail');
  const accepted = await call('POST', `/api/partner/bookings/${priced._id}/accept`, ownerToken, opts);
  assert.equal(accepted.statusCode, 200);
  assertSafe(accepted.json().booking, 'accept');

  await Booking.updateOne({ _id: priced._id }, { status: 'PROCESSING' });
  const tat = await call('GET', '/api/partner/tat-board', ownerToken, opts);
  assert.equal(tat.json().items.length, 1);
  assertSafe(tat.json().items[0], 'tat-board');
});

test('POST /partner/staff creates a receptionist who can log in', async () => {
  const created = await call('POST', '/api/partner/staff', ownerToken, {
    labId: labB._id, payload: { name: 'Front Desk', email: 'desk@x.com', phone: '9000000000', password: 'secret123' },
  });
  assert.equal(created.statusCode, 201);
  assert.equal(created.json().receptionist.email, 'desk@x.com');
  assert.ok(!('passwordHash' in created.json().receptionist));

  const dup = await call('POST', '/api/partner/staff', ownerToken, {
    labId: labB._id, payload: { name: 'Front Desk', email: 'desk@x.com', password: 'secret123' },
  });
  assert.equal(dup.statusCode, 409);

  const deskToken = await login('desk@x.com', 'secret123');
  assert.ok(deskToken);
  const me = await call('GET', '/api/me', deskToken);
  assert.equal(me.json().user.labId, labB._id.toString());
  assert.deepEqual(me.json().user.roles, ['LAB_RECEPTIONIST']);
  const today = await call('GET', '/api/partner/today', deskToken);
  assert.equal(today.json().lab.name, 'Branch B');

  const list = await call('GET', '/api/partner/staff', ownerToken, { labId: labB._id });
  assert.equal(list.statusCode, 200);
  assert.deepEqual(list.json().receptionists.map((r) => [r.email, r.active]), [['desk@x.com', true]]);
  // Branch A's receptionist is not listed under Branch B.
  const listA = await call('GET', '/api/partner/staff', ownerToken, { labId: labA._id });
  assert.deepEqual(listA.json().receptionists.map((r) => r.email), ['pb-recep@x.com']);

  const id = created.json().receptionist._id;
  const crossBranch = await call('PATCH', `/api/partner/staff/${id}`, ownerToken, { labId: labA._id, payload: { active: false } });
  assert.equal(crossBranch.statusCode, 404);
  const off = await call('PATCH', `/api/partner/staff/${id}`, ownerToken, { labId: labB._id, payload: { active: false } });
  assert.equal(off.statusCode, 200);
  assert.equal((await call('GET', '/api/partner/today', deskToken)).statusCode, 403);
  const on = await call('PATCH', `/api/partner/staff/${id}`, ownerToken, { labId: labB._id, payload: { active: true } });
  assert.equal(on.statusCode, 200);
  assert.equal((await call('GET', '/api/partner/today', deskToken)).statusCode, 200);
});

test('GET /partner/bookings/:id returns booking + events; another branch id → 404', async () => {
  const mine = await makeBooking(labA, testA);
  await call('POST', `/api/partner/bookings/${mine._id}/accept`, receptionistToken);
  const res = await call('GET', `/api/partner/bookings/${mine._id}`, receptionistToken);
  assert.equal(res.statusCode, 200);
  const { booking, events } = res.json();
  assert.equal(booking._id, mine._id.toString());
  assert.equal(booking.user.phone, '9876543210');
  assert.equal(booking.tests[0].name, 'CBC');
  assert.deepEqual(events.map((e) => e.toStatus), ['CONFIRMED']);

  const other = await makeBooking(labB, testB);
  const miss = await call('GET', `/api/partner/bookings/${other._id}`, receptionistToken);
  assert.equal(miss.statusCode, 404);
  assert.equal(miss.json().type, ERR('BOOKING_NOT_FOUND'));
});

test('GET /partner/bookings?q=<code> finds the booking', async () => {
  const hit = await makeBooking(labA, testA, { code: 'LBZ-7Q4K' });
  await makeBooking(labA, testA, { code: 'LBZ-ZZZZ', patient: { name: 'Someone Else', isSelf: false } });
  const ids = async (qs) => (await call('GET', `/api/partner/bookings?${qs}`, ownerToken, { labId: labA._id }))
    .json().bookings.map((b) => b._id);

  assert.deepEqual(await ids('q=lbz-7q4k'), [hit._id.toString()]);
  assert.equal((await ids('q=ravi')).length, 2); // patient name (both bookings are by the same customer)
  assert.equal((await ids('q=someone')).length, 1);
  assert.equal((await ids('q=98765')).length, 2); // customer phone
  assert.deepEqual(await ids('q=.*'), []); // regex metacharacters are literal

  const d = today().toISOString().slice(0, 10);
  assert.equal((await ids(`from=${d}&to=${d}`)).length, 2);
  const tomorrow = new Date(today().getTime() + 86400000).toISOString().slice(0, 10);
  assert.equal((await ids(`from=${tomorrow}`)).length, 0);
});

test('a deactivated lab is unreachable for its owner and receptionist', async () => {
  await Lab.updateOne({ _id: labA._id }, { isActive: false });
  const owner = await call('GET', '/api/partner/today', ownerToken, { labId: labA._id });
  assert.equal(owner.statusCode, 404);
  assert.equal(owner.json().type, ERR('LAB_NOT_FOUND'));
  const recep = await call('GET', '/api/partner/today', receptionistToken);
  assert.equal(recep.statusCode, 404);
  assert.equal(recep.json().type, ERR('LAB_NOT_FOUND'));
});

test('owner with one active and one inactive lab works without the header', async () => {
  await Lab.updateOne({ _id: labA._id }, { isActive: false });
  const res = await call('GET', '/api/partner/today', ownerToken);
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().lab.name, 'Branch B');
  const labs = await call('GET', '/api/partner/labs', ownerToken);
  assert.deepEqual(labs.json().labs.map((l) => l.name), ['Branch B']);
});

test('PUT /partner/assistants/:id cannot move an assistant to another lab or user', async () => {
  const assistant = await LabAssistant.create({ user: owner._id, lab: soloLab._id, name: 'Asha', phone: '1' });
  const moved = await call('PUT', `/api/partner/assistants/${assistant._id}`, soloToken, { payload: { lab: labA._id.toString() } });
  assert.equal(moved.statusCode, 400);
  const reUser = await call('PUT', `/api/partner/assistants/${assistant._id}`, soloToken, { payload: { user: customer._id.toString() } });
  assert.equal(reUser.statusCode, 400);
  const after = await LabAssistant.findById(assistant._id);
  assert.equal(after.lab.toString(), soloLab._id.toString());
  assert.equal(after.user.toString(), owner._id.toString());

  const renamed = await call('PUT', `/api/partner/assistants/${assistant._id}`, soloToken, { payload: { name: 'Asha K', phone: '2' } });
  assert.equal(renamed.statusCode, 200);
  assert.equal(renamed.json().assistant.name, 'Asha K');
  assert.equal(renamed.json().assistant.phone, '2');
});

test('request query/body can never override the auth context (user, labId, bookingId)', async () => {
  const mine = await makeBooking(labA, testA, { status: 'PROCESSING' });
  const theirs = await makeBooking(soloLab, testA, { status: 'PROCESSING' });
  for (const q of [`labId=${soloLab._id}`, `user=${soloLab.owner}`]) {
    const list = await call('GET', `/api/partner/bookings?${q}`, ownerToken, { labId: labA._id });
    assert.equal(list.statusCode, 200, `${q}: ${list.body}`);
    assert.deepEqual(list.json().bookings.map((b) => b._id), [String(mine._id)], q);
    const rev = await call('GET', `/api/partner/analytics/revenue?${q}`, ownerToken, { labId: labA._id });
    assert.equal(rev.statusCode, 200, `${q}: ${rev.body}`);
  }
  const link = await call('POST', `/api/partner/bookings/${mine._id}/report`, ownerToken, { labId: labA._id, payload: {
    uri: `reports/${mine._id}/a.pdf`, checksum: 'x', bookingId: String(theirs._id), labId: String(soloLab._id), user: { _id: String(soloLab.owner) },
  } });
  assert.equal(link.statusCode, 201, link.body);
  assert.equal(link.json().report.booking, String(mine._id));
});
