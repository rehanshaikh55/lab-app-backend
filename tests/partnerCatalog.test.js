import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import bcrypt from 'bcryptjs';
import { setupTestApp, teardownTestApp } from './helpers/buildApp.js';
import User from '../models/user.js';
import Lab from '../models/lab.js';
import Test from '../models/test.js';
import Booking from '../models/booking.js';
import HealthPackage from '../models/healthPackage.js';
import PlatformSettings from '../models/platformSettings.js';
import SlotCapacity from '../models/slotCapacity.js';
import { invalidatePlatformSettingsCache } from '../services/platformSettingsService.js';

let app, owner, lab, ownerToken, recepToken, custToken;

const ERR = (code) => `https://labzy.in/errors/${code}`;
const openAllWeek = Object.fromEntries(
  ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday']
    .map((d) => [d, { open: '09:00', close: '18:00' }]),
);
const DATE = '2026-06-04';

const login = async (email) =>
  (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: 'pass123' } })).json().accessToken;

const call = (method, url, token, { labId, payload } = {}) => app.inject({
  method, url: `/api${url}`, payload,
  headers: { authorization: `Bearer ${token}`, ...(labId ? { 'x-lab-id': String(labId) } : {}) },
});

const TEST_BODY = {
  name: 'Lipid Profile', price: 500, mrp: 700, turnaroundHours: 12,
  sampleType: 'Blood', fastingHours: 10, homeCollection: true, description: 'Cholesterol panel',
};

let slotN = 0;
const book = (payload) => call('POST', '/bookings', custToken, {
  payload: {
    labId: String(lab._id), scheduledDate: DATE,
    slot: { start: `${String(9 + (slotN++ % 8)).padStart(2, '0')}:00` }, collectionType: 'IN_LAB', ...payload,
  },
});

before(async () => { app = await setupTestApp(); });
after(async () => { await teardownTestApp(app); });

beforeEach(async () => {
  await Promise.all([
    User.deleteMany({}), Lab.deleteMany({}), Test.deleteMany({}), Booking.deleteMany({}),
    HealthPackage.deleteMany({}), PlatformSettings.deleteMany({}), SlotCapacity.deleteMany({}),
  ]);
  invalidatePlatformSettingsCache();
  const passwordHash = await bcrypt.hash('pass123', 12);
  owner = await User.create({ name: 'Owner', email: 'pc-owner@x.com', roles: ['LAB_OWNER'], passwordHash });
  lab = await Lab.create({
    owner: owner._id, name: 'Lab A', location: { type: 'Point', coordinates: [77.5, 12.9] },
    openingHours: openAllWeek, slotMatrix: { duration: 30, intervalMinutes: 30, maxBookingsPerSlot: 5 },
    isActive: true, isVerified: true, onboardingStatus: 'APPROVED',
  });
  await User.create({ name: 'Recep', email: 'pc-recep@x.com', roles: ['LAB_RECEPTIONIST'], labId: lab._id, passwordHash });
  await User.create({ name: 'Cust', email: 'pc-cust@x.com', roles: ['CUSTOMER'], passwordHash });
  [ownerToken, recepToken, custToken] = await Promise.all(['pc-owner@x.com', 'pc-recep@x.com', 'pc-cust@x.com'].map(login));
});

const createTest = async (extra = {}) => {
  const res = await call('POST', '/partner/tests', ownerToken, { payload: { ...TEST_BODY, ...extra } });
  assert.equal(res.statusCode, 201, res.body);
  return res.json();
};

test('owner creates a test (lab forced from the token, catalogCode derived) and lists it', async () => {
  const t = await createTest();
  assert.equal(t.name, 'Lipid Profile');
  assert.equal(t.catalogCode, 'lipid-profile');
  assert.equal(t.isActive, true);
  assert.equal(String(t.lab), String(lab._id));
  const list = await call('GET', '/partner/tests', ownerToken);
  assert.equal(list.statusCode, 200);
  assert.deepEqual(list.json().map((x) => x._id), [t._id]);
});

test('owner edits a test with a full-body PUT; catalogCode is kept when omitted', async () => {
  const t = await createTest({ catalogCode: 'LIPID' });
  assert.equal(t.catalogCode, 'lipid');
  const res = await call('PUT', `/partner/tests/${t._id}`, ownerToken, { payload: { ...TEST_BODY, price: 450, mrp: 700, homeCollection: false } });
  assert.equal(res.statusCode, 200, res.body);
  const body = res.json();
  assert.equal(body.price, 450);
  assert.equal(body.homeCollection, false);
  assert.equal(body.catalogCode, 'lipid');
});

test('receptionist can list tests but gets 403 on POST, PUT and PATCH', async () => {
  const t = await createTest();
  assert.equal((await call('GET', '/partner/tests', recepToken)).statusCode, 200);
  assert.equal((await call('GET', '/partner/packages', recepToken)).statusCode, 200);
  assert.equal((await call('POST', '/partner/tests', recepToken, { payload: TEST_BODY })).statusCode, 403);
  assert.equal((await call('PUT', `/partner/tests/${t._id}`, recepToken, { payload: TEST_BODY })).statusCode, 403);
  assert.equal((await call('PATCH', `/partner/tests/${t._id}/active`, recepToken, { payload: { isActive: false } })).statusCode, 403);
  assert.equal((await call('POST', '/partner/packages', recepToken, { payload: { name: 'Pk', tests: [t._id], price: 1, mrp: 1 } })).statusCode, 403);
  assert.equal(await Test.countDocuments(), 1);
});

test('price rules: mrp < price, zero/negative, and fractional prices are 400 INVALID_PRICE', async () => {
  for (const [price, mrp] of [[500, 400], [0, 0], [-5, 10], [99.5, 120], [100, 150.5]]) {
    const res = await call('POST', '/partner/tests', ownerToken, { payload: { ...TEST_BODY, price, mrp } });
    assert.equal(res.statusCode, 400, `${price}/${mrp}`);
    assert.equal(res.json().type, ERR('INVALID_PRICE'));
  }
  const t = await createTest();
  const put = await call('PUT', `/partner/tests/${t._id}`, ownerToken, { payload: { ...TEST_BODY, price: 800, mrp: 700 } });
  assert.equal(put.statusCode, 400);
  assert.equal(put.json().type, ERR('INVALID_PRICE'));
  assert.equal((await Test.findById(t._id)).price, 500);
});

test('body is strict: lab, _id, isActive and unknown keys are rejected with 400', async () => {
  for (const extra of [{ lab: String(lab._id) }, { _id: '64b000000000000000000000' }, { isActive: false }, { foo: 1 }]) {
    const res = await call('POST', '/partner/tests', ownerToken, { payload: { ...TEST_BODY, ...extra } });
    assert.equal(res.statusCode, 400, JSON.stringify(extra));
  }
  assert.equal(await Test.countDocuments(), 0);
});

test('an owner cannot touch another lab test (404) and only sees own tests', async () => {
  const otherOwner = await User.create({ name: 'O2', email: 'o2@x.com', roles: ['LAB_OWNER'] });
  const otherLab = await Lab.create({ owner: otherOwner._id, name: 'B', location: { type: 'Point', coordinates: [77, 12] }, isActive: true, onboardingStatus: 'APPROVED' });
  const foreign = await Test.create({ lab: otherLab._id, name: 'CBC', price: 100 });
  assert.equal((await call('PUT', `/partner/tests/${foreign._id}`, ownerToken, { payload: TEST_BODY })).statusCode, 404);
  assert.equal((await call('PATCH', `/partner/tests/${foreign._id}/active`, ownerToken, { payload: { isActive: false } })).statusCode, 404);
  assert.equal((await call('PUT', '/partner/tests/not-an-id', ownerToken, { payload: TEST_BODY })).statusCode, 404);
  assert.equal((await call('GET', '/partner/tests', ownerToken)).json().length, 0);
  assert.equal((await Test.findById(foreign._id)).isActive, true);
});

test('catalog writes on a SUBMITTED lab are 409 LAB_UNDER_REVIEW; reads still work', async () => {
  const t = await createTest();
  await Lab.updateOne({ _id: lab._id }, { onboardingStatus: 'SUBMITTED' });
  for (const [m, u, p] of [
    ['POST', '/partner/tests', TEST_BODY],
    ['PUT', `/partner/tests/${t._id}`, TEST_BODY],
    ['PATCH', `/partner/tests/${t._id}/active`, { isActive: false }],
    ['POST', '/partner/packages', { name: 'Pk', tests: [t._id], price: 100, mrp: 100 }],
  ]) {
    const res = await call(m, u, ownerToken, { payload: p });
    assert.equal(res.statusCode, 409, `${m} ${u}`);
    assert.equal(res.json().type, ERR('LAB_UNDER_REVIEW'));
  }
  assert.equal((await call('GET', '/partner/tests', ownerToken)).statusCode, 200);
});

test('changing a price does not alter an existing booking pricing snapshot', async () => {
  const t = await createTest({ price: 1000, mrp: 1000 });
  const res = await book({ testIds: [t._id] });
  assert.equal(res.statusCode, 201, res.body);
  const before = (await Booking.findById(res.json().booking._id)).toObject();
  assert.equal(before.pricing.labPrice, 1000);
  const put = await call('PUT', `/partner/tests/${t._id}`, ownerToken, { payload: { ...TEST_BODY, price: 2000, mrp: 2500 } });
  assert.equal(put.statusCode, 200);
  const after = (await Booking.findById(before._id)).toObject();
  assert.deepEqual(after.pricing, before.pricing);
  assert.equal(after.totalAmount, before.totalAmount);
  const next = await book({ testIds: [t._id] });
  assert.equal(next.json().booking.pricing.labPrice, 2000);
});

test('deactivated test disappears from patient endpoints and cannot be booked; reactivating restores it', async () => {
  const t = await createTest();
  const listed = async () => {
    const body = (await call('GET', `/labs/${lab._id}/tests`, custToken)).json();
    return (body.tests || body).map((x) => x._id);
  };
  assert.ok((await listed()).includes(t._id));

  const off = await call('PATCH', `/partner/tests/${t._id}/active`, ownerToken, { payload: { isActive: false } });
  assert.equal(off.statusCode, 200);
  assert.equal(off.json().isActive, false);

  assert.ok(!(await listed()).includes(t._id));
  const search = await call('GET', '/tests?q=Lipid', custToken);
  assert.ok(!JSON.stringify(search.json()).includes(t._id));
  const quote = await call('POST', '/catalog/quote', custToken, { payload: { codes: ['lipid-profile'] } });
  assert.equal(quote.json().labs.length, 0);
  assert.equal((await book({ testIds: [t._id] })).statusCode, 400);
  assert.equal((await call('GET', '/partner/tests', ownerToken)).json().length, 1);

  assert.equal((await call('PATCH', `/partner/tests/${t._id}/active`, ownerToken, { payload: { isActive: true } })).statusCode, 200);
  assert.ok((await listed()).includes(t._id));
  assert.equal((await book({ testIds: [t._id] })).statusCode, 201);
});

test('PATCH active requires a boolean isActive and nothing else', async () => {
  const t = await createTest();
  for (const payload of [{}, { isActive: 'no' }, { isActive: false, price: 1 }]) {
    assert.equal((await call('PATCH', `/partner/tests/${t._id}/active`, ownerToken, { payload })).statusCode, 400);
  }
});

test('lab submit counts only active tests', async () => {
  const t = await createTest();
  await Lab.updateOne({ _id: lab._id }, { onboardingStatus: 'DRAFT' });
  await call('PATCH', `/partner/tests/${t._id}/active`, ownerToken, { payload: { isActive: false } });
  const res = await call('POST', '/partner/lab/submit', ownerToken);
  assert.equal(res.statusCode, 422);
  assert.ok(res.json().missing.includes('tests'));
});

test('owner creates a package from own tests; foreign or unknown tests are 400', async () => {
  const a = await createTest();
  const b = await createTest({ name: 'CBC' });
  const res = await call('POST', '/partner/packages', ownerToken, { payload: { name: 'Heart Check', tests: [a._id, b._id], price: 900, mrp: 1200 } });
  assert.equal(res.statusCode, 201, res.body);
  const pkg = res.json();
  assert.equal(pkg.isActive, true);
  assert.equal(String(pkg.lab), String(lab._id));
  assert.equal(pkg.templateOf ?? null, null);
  assert.deepEqual(pkg.tests.map((x) => x._id).sort(), [a._id, b._id].sort());
  assert.ok(pkg.tests.every((x) => x.name));

  const other = await Lab.create({ owner: (await User.create({ name: 'O3', email: 'o3@x.com', roles: ['LAB_OWNER'] }))._id, name: 'B', location: { type: 'Point', coordinates: [77, 12] }, isActive: true });
  const foreign = await Test.create({ lab: other._id, name: 'X', price: 10 });
  for (const tests of [[foreign._id], [a._id, '64b000000000000000000000'], ['nope'], []]) {
    const bad = await call('POST', '/partner/packages', ownerToken, { payload: { name: 'Bad', tests, price: 900, mrp: 1200 } });
    assert.equal(bad.statusCode, 400, JSON.stringify(tests));
  }
  const badPrice = await call('POST', '/partner/packages', ownerToken, { payload: { name: 'Bad', tests: [a._id], price: 900, mrp: 100 } });
  assert.equal(badPrice.json().type, ERR('INVALID_PRICE'));
  assert.equal(await HealthPackage.countDocuments(), 1);
});

test('package PUT replaces fields, PATCH active toggles, list includes inactive; same-named packages get distinct slugs', async () => {
  const a = await createTest();
  const body = { name: 'Heart Check', tests: [a._id], price: 400, mrp: 500 };
  const p1 = (await call('POST', '/partner/packages', ownerToken, { payload: body })).json();
  const p2 = await call('POST', '/partner/packages', ownerToken, { payload: body });
  assert.equal(p2.statusCode, 201);
  const put = await call('PUT', `/partner/packages/${p1._id}`, ownerToken, { payload: { ...body, name: 'Heart Plus', price: 450 } });
  assert.equal(put.statusCode, 200, put.body);
  assert.equal(put.json().name, 'Heart Plus');
  assert.equal(put.json().price, 450);
  const off = await call('PATCH', `/partner/packages/${p1._id}/active`, ownerToken, { payload: { isActive: false } });
  assert.equal(off.json().isActive, false);
  const list = (await call('GET', '/partner/packages', ownerToken)).json();
  assert.equal(list.length, 2);
  assert.equal(list.find((x) => x._id === p1._id).isActive, false);
  const pub = await call('GET', `/packages?lab=${lab._id}`, custToken);
  assert.ok(!JSON.stringify(pub.json()).includes(p1._id));
});

test('booking a deactivated package or one holding a deactivated test is 400', async () => {
  const a = await createTest();
  const p = (await call('POST', '/partner/packages', ownerToken, { payload: { name: 'Pk', tests: [a._id], price: 400, mrp: 500 } })).json();
  assert.equal((await book({ packageId: p._id })).statusCode, 201);
  await call('PATCH', `/partner/tests/${a._id}/active`, ownerToken, { payload: { isActive: false } });
  assert.equal((await book({ packageId: p._id })).statusCode, 400);
  await call('PATCH', `/partner/tests/${a._id}/active`, ownerToken, { payload: { isActive: true } });
  await call('PATCH', `/partner/packages/${p._id}/active`, ownerToken, { payload: { isActive: false } });
  assert.equal((await book({ packageId: p._id })).statusCode, 404);
});

// A template: lab:null package whose tests are platform-seeded Test rows with catalog codes.
const makeTemplate = async (codes = ['cbc', 'lipid-profile']) => {
  const platformLab = await Lab.create({ owner: owner._id, name: 'Platform', location: { type: 'Point', coordinates: [70, 10] }, isActive: false });
  const tests = await Test.create(codes.map((c) => ({ lab: platformLab._id, name: c.toUpperCase(), catalogCode: c, price: 1 })));
  return HealthPackage.create({ lab: null, name: 'Full Body', slug: 'full-body-tpl', tests: tests.map((t) => t._id), price: 1999, mrp: 2999 });
};

test('GET /partner/package-templates lists lab:null packages with populated tests', async () => {
  const tpl = await makeTemplate();
  const a = await createTest();
  await call('POST', '/partner/packages', ownerToken, { payload: { name: 'Own', tests: [a._id], price: 100, mrp: 100 } });
  const res = await call('GET', '/partner/package-templates', recepToken);
  assert.equal(res.statusCode, 200);
  const list = res.json();
  assert.equal(list.length, 1);
  assert.equal(list[0]._id, String(tpl._id));
  assert.deepEqual(list[0].tests.map((t) => t.catalogCode).sort(), ['cbc', 'lipid-profile']);
  assert.ok(list[0].tests.every((t) => t._id && t.name));
});

test('adopting a template creates a priced lab-owned copy mapped by catalogCode', async () => {
  const tpl = await makeTemplate();
  const cbc = await createTest({ name: 'CBC' });
  const lipid = await createTest();
  const res = await call('POST', `/partner/package-templates/${tpl._id}/adopt`, ownerToken, { payload: { price: 1500, mrp: 2500 } });
  assert.equal(res.statusCode, 201, res.body);
  const pkg = res.json();
  assert.equal(String(pkg.lab), String(lab._id));
  assert.equal(String(pkg.templateOf), String(tpl._id));
  assert.equal(pkg.price, 1500);
  assert.equal(pkg.isActive, true);
  assert.equal(pkg.name, 'Full Body');
  assert.deepEqual(pkg.tests.map((t) => t._id).sort(), [cbc._id, lipid._id].sort());
  assert.equal((await HealthPackage.findById(tpl._id)).lab, null);
  assert.equal((await book({ packageId: pkg._id })).statusCode, 201);
});

test('adopt with unmatched or deactivated codes is 422 TEMPLATE_TESTS_MISSING listing them', async () => {
  const tpl = await makeTemplate(['cbc', 'lipid-profile', 'tsh']);
  await createTest({ name: 'CBC' });
  const lipid = await createTest();
  await call('PATCH', `/partner/tests/${lipid._id}/active`, ownerToken, { payload: { isActive: false } });
  const res = await call('POST', `/partner/package-templates/${tpl._id}/adopt`, ownerToken, { payload: { price: 1500, mrp: 2500 } });
  assert.equal(res.statusCode, 422);
  const body = res.json();
  assert.equal(body.type, ERR('TEMPLATE_TESTS_MISSING'));
  assert.deepEqual([...body.missing].sort(), ['lipid-profile', 'tsh']);
  assert.equal(await HealthPackage.countDocuments({ lab: lab._id }), 0);
});

test('adopt validates price, rejects extra keys, unknown templates and lab-owned packages', async () => {
  const tpl = await makeTemplate(['cbc']);
  await createTest({ name: 'CBC' });
  const url = `/partner/package-templates/${tpl._id}/adopt`;
  const bad = await call('POST', url, ownerToken, { payload: { price: 3000, mrp: 2000 } });
  assert.equal(bad.json().type, ERR('INVALID_PRICE'));
  assert.equal((await call('POST', url, ownerToken, { payload: { price: 1, mrp: 2, templateOf: 'x' } })).statusCode, 400);
  assert.equal((await call('POST', url, recepToken, { payload: { price: 1, mrp: 2 } })).statusCode, 403);
  assert.equal((await call('POST', '/partner/package-templates/64b000000000000000000000/adopt', ownerToken, { payload: { price: 1, mrp: 2 } })).statusCode, 404);
  const ownPkg = await HealthPackage.create({ lab: lab._id, name: 'Mine', slug: 'mine-x', tests: [], price: 1 });
  assert.equal((await call('POST', `/partner/package-templates/${ownPkg._id}/adopt`, ownerToken, { payload: { price: 1, mrp: 2 } })).statusCode, 404);
});

test('booking a lab:null template package is 400', async () => {
  const tpl = await makeTemplate();
  const res = await book({ packageId: String(tpl._id) });
  assert.equal(res.statusCode, 400);
});

test('there is no DELETE for tests or packages', async () => {
  const t = await createTest();
  assert.equal((await call('DELETE', `/partner/tests/${t._id}`, ownerToken)).statusCode, 404);
  assert.equal(await Test.countDocuments(), 1);
});

test('public packages list and slug lookup only expose packages of public labs', async () => {
  const mk = async (name, labDoc) => {
    const t = await Test.create({ lab: labDoc._id, name: `T-${name}`, price: 10 });
    return HealthPackage.create({ lab: labDoc._id, name, slug: `slug-${name}`, tests: [t._id], price: 10 });
  };
  const loc = { type: 'Point', coordinates: [77, 12] };
  const mkLab = async (extra) => Lab.create({
    owner: (await User.create({ name: 'X', email: `${Math.random()}@x.com`, roles: ['LAB_OWNER'] }))._id,
    name: 'L', location: loc, isActive: true, ...extra,
  });
  const good = await mk('good', lab);
  const draft = await mk('draft', await mkLab({ onboardingStatus: 'DRAFT' }));
  const submitted = await mk('submitted', await mkLab({ onboardingStatus: 'SUBMITTED' }));
  const paused = await mk('paused', await mkLab({ onboardingStatus: 'APPROVED', bookingsPausedForDues: true }));
  const inactive = await mk('inactive', await mkLab({ onboardingStatus: 'APPROVED', isActive: false }));
  const tpl = await makeTemplate();

  const list = await call('GET', '/packages', custToken);
  assert.equal(list.statusCode, 200);
  const listed = list.json().packages.map((p) => p._id);
  assert.deepEqual(listed, [String(good._id)]);
  assert.equal(list.json().total, 1);

  assert.equal((await call('GET', `/packages/${good.slug}`, custToken)).statusCode, 200);
  for (const p of [draft, submitted, paused, inactive, tpl]) {
    assert.equal((await call('GET', `/packages/${p.slug}`, custToken)).statusCode, 404, p.slug);
  }
});
