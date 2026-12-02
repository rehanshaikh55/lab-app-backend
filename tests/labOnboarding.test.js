import { test, before, after, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import bcrypt from 'bcryptjs';
import { setupTestApp, teardownTestApp } from './helpers/buildApp.js';
import { storage } from '../integrations/storage/storage.js';
import User from '../models/user.js';
import Lab from '../models/lab.js';
import Test from '../models/test.js';
import Notification from '../models/notification.js';
import PlatformSettings from '../models/platformSettings.js';
import { invalidatePlatformSettingsCache } from '../services/platformSettingsService.js';

let app, owner, ownerToken, customerToken, receptionistToken, uploadMock;
let approveLab, rejectLab, backfillLabOnboarding, LabChangeLog;

const ERR = (code) => `https://labzy.in/errors/${code}`;

const NEW_LAB = {
  name: 'Sunrise Diagnostics',
  phone: '9876500000',
  address: { line1: '12 MG Road', line2: 'Near Metro', city: 'Bengaluru', state: 'Karnataka', zipCode: '560001' },
  location: { lat: 12.9716, lng: 77.5946 },
};

const DAY = { open: '08:00', close: '20:00', isClosed: false };
const HOURS = {
  openingHours: { monday: DAY, tuesday: DAY, wednesday: DAY, thursday: DAY, friday: DAY, saturday: DAY, sunday: { isClosed: true } },
  slotMatrix: { duration: 30, intervalMinutes: 30, maxBookingsPerSlot: 4 },
};

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('png-body')]);
const PDF = Buffer.from('%PDF-1.4\n%fake pdf body');

const login = async (email, password = 'pass123') =>
  (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password } })).json().accessToken;

const call = (method, url, token, { labId, payload } = {}) => app.inject({
  method, url, payload,
  headers: { authorization: `Bearer ${token}`, ...(labId ? { 'x-lab-id': String(labId) } : {}) },
});

const BOUNDARY = '----labzykycboundary';
const multipart = ({ type, file }) => {
  const parts = [];
  if (type !== undefined) parts.push(Buffer.from(`--${BOUNDARY}\r\nContent-Disposition: form-data; name="type"\r\n\r\n${type}\r\n`));
  if (file) {
    parts.push(Buffer.from(`--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: ${file.type}\r\n\r\n`));
    parts.push(file.data, Buffer.from('\r\n'));
  }
  parts.push(Buffer.from(`--${BOUNDARY}--\r\n`));
  return Buffer.concat(parts);
};

const uploadKyc = (labId, body, token = ownerToken) => app.inject({
  method: 'POST', url: '/api/partner/lab/kyc',
  headers: {
    authorization: `Bearer ${token}`,
    'x-lab-id': String(labId),
    'content-type': `multipart/form-data; boundary=${BOUNDARY}`,
  },
  payload: body,
});

const createDraft = async (payload = NEW_LAB) => {
  const res = await call('POST', '/api/partner/lab', ownerToken, { payload });
  assert.equal(res.statusCode, 201, res.body);
  return res.json().lab;
};

// Draft lab with everything submit needs.
const completeDraft = async () => {
  const lab = await createDraft();
  assert.equal((await call('PUT', '/api/partner/lab/hours', ownerToken, { labId: lab._id, payload: HOURS })).statusCode, 200);
  assert.equal((await call('PUT', '/api/partner/lab/payment', ownerToken, { labId: lab._id, payload: { upiId: 'sunrise.lab@okhdfc', upiName: 'Sunrise Diagnostics' } })).statusCode, 200);
  assert.equal((await uploadKyc(lab._id, multipart({ type: 'LAB_LICENCE', file: { name: 'licence.pdf', type: 'application/pdf', data: PDF } }))).statusCode, 201);
  await Test.create({ lab: lab._id, name: 'CBC', price: 300, isActive: true });
  return lab;
};

const approvedLab = async () => {
  const lab = await completeDraft();
  assert.equal((await call('POST', '/api/partner/lab/submit', ownerToken, { labId: lab._id })).statusCode, 200);
  await approveLab({ labId: lab._id, adminId: owner._id });
  return lab;
};

before(async () => {
  app = await setupTestApp();
  ({ approveLab, rejectLab } = await import('../services/adminFinanceService.js'));
  ({ backfillLabOnboarding } = await import('../scripts/backfillLabOnboarding.js'));
  ({ default: LabChangeLog } = await import('../models/labChangeLog.js'));
});
after(async () => { mock.restoreAll(); await teardownTestApp(app); });

beforeEach(async () => {
  await Promise.all([
    User.deleteMany({}), Lab.deleteMany({}), Test.deleteMany({}),
    Notification.deleteMany({}), PlatformSettings.deleteMany({}),
    // Append-only model: Mongoose refuses deletes, so tests reset it through the driver.
    LabChangeLog.collection.deleteMany({}),
  ]);
  invalidatePlatformSettingsCache();
  const passwordHash = await bcrypt.hash('pass123', 12);
  owner = await User.create({ name: 'Owner', email: 'onb-owner@x.com', roles: ['LAB_OWNER'], passwordHash });
  await User.create({ name: 'Cust', email: 'onb-cust@x.com', roles: ['CUSTOMER'], passwordHash });
  ownerToken = await login('onb-owner@x.com');
  customerToken = await login('onb-cust@x.com');
  mock.restoreAll();
  uploadMock = mock.method(storage, 'uploadBuffer', async (_buf, path) => path);
});

test('POST /partner/lab creates an active, unverified DRAFT lab with a GeoJSON location', async () => {
  const lab = await createDraft();
  assert.equal(lab.onboardingStatus, 'DRAFT');
  assert.equal(lab.isActive, true);
  assert.equal(lab.isVerified, false);
  const row = await Lab.findById(lab._id);
  assert.equal(String(row.owner), String(owner._id));
  assert.deepEqual([...row.location.coordinates], [77.5946, 12.9716]);
  assert.equal(row.address.zipCode, '560001');
});

test('draft lab is hidden from patients', async () => {
  const lab = await createDraft();
  const list = await call('GET', '/api/labs', customerToken);
  assert.equal(list.statusCode, 200);
  assert.equal(list.json().labs.length, 0);
  assert.equal((await call('GET', `/api/labs/${lab._id}`, customerToken)).statusCode, 404);
});

test('POST /partner/lab rejects keys that would set review or billing fields', async () => {
  for (const key of ['onboardingStatus', 'isVerified', 'commissionRate', 'owner', 'bookingsPausedForDues', 'kyc']) {
    const res = await call('POST', '/api/partner/lab', ownerToken, { payload: { ...NEW_LAB, [key]: key === 'onboardingStatus' ? 'APPROVED' : true } });
    assert.equal(res.statusCode, 400, `${key} should be rejected`);
  }
  assert.equal(await Lab.countDocuments(), 0);
});

test('partner lab endpoints are owner-only', async () => {
  const lab = await createDraft();
  const passwordHash = await bcrypt.hash('pass123', 12);
  await User.create({ name: 'Recep', email: 'onb-recep@x.com', roles: ['LAB_RECEPTIONIST'], labId: lab._id, passwordHash });
  receptionistToken = await login('onb-recep@x.com');
  const res = await call('PUT', '/api/partner/lab/payment', receptionistToken, { labId: lab._id, payload: { upiId: 'x.y@okaxis' } });
  assert.equal(res.statusCode, 403);
  assert.equal((await call('POST', '/api/partner/lab/submit', receptionistToken, { labId: lab._id })).statusCode, 403);
});

test('invalid UPI id is a 400', async () => {
  const lab = await createDraft();
  for (const upiId of ['not-a-upi', 'a@b', 'x@ok1', '@okaxis', 'spaces here@okaxis']) {
    const res = await call('PUT', '/api/partner/lab/payment', ownerToken, { labId: lab._id, payload: { upiId } });
    assert.equal(res.statusCode, 400, `${upiId} should be rejected`);
  }
  assert.equal((await Lab.findById(lab._id)).upiId, undefined);
});

test('submit with missing parts returns 422 ONBOARDING_INCOMPLETE listing what is missing', async () => {
  const lab = await createDraft();
  assert.equal((await call('PUT', '/api/partner/lab/hours', ownerToken, { labId: lab._id, payload: HOURS })).statusCode, 200);
  const res = await call('POST', '/api/partner/lab/submit', ownerToken, { labId: lab._id });
  assert.equal(res.statusCode, 422);
  const body = res.json();
  assert.equal(body.type, ERR('ONBOARDING_INCOMPLETE'));
  assert.equal(body.status, 422);
  assert.deepEqual(body.missing, ['upiId', 'LAB_LICENCE', 'tests']);
  assert.equal((await Lab.findById(lab._id)).onboardingStatus, 'DRAFT');
});

test('submit on a bare lab lists openingHours too', async () => {
  const lab = await createDraft();
  const res = await call('POST', '/api/partner/lab/submit', ownerToken, { labId: lab._id });
  assert.equal(res.statusCode, 422);
  assert.deepEqual(res.json().missing, ['openingHours', 'upiId', 'LAB_LICENCE', 'tests']);
});

test('KYC upload stores a storage path with status PENDING', async () => {
  const lab = await createDraft();
  const res = await uploadKyc(lab._id, multipart({ type: 'OWNER_ID', file: { name: 'id.png', type: 'image/png', data: PNG } }));
  assert.equal(res.statusCode, 201, res.body);
  const docs = res.json().kyc.documents;
  assert.equal(docs.length, 1);
  assert.equal(docs[0].type, 'OWNER_ID');
  assert.equal(docs[0].status, 'PENDING');
  assert.match(docs[0].uri, new RegExp(`^kyc/${lab._id}/.+\\.png$`));
  assert.equal(uploadMock.mock.callCount(), 1);
  assert.equal(uploadMock.mock.calls[0].arguments[2], 'image/png');
});

test('KYC upload discards the object if the lab enters review during upload', async () => {
  const lab = await createDraft();
  uploadMock.mock.mockImplementationOnce(async (_buffer, key) => {
    await Lab.updateOne({ _id: lab._id }, { onboardingStatus: 'SUBMITTED' });
    return key;
  });
  const deleted = mock.method(storage, 'deleteFile', async () => {});
  const res = await uploadKyc(lab._id, multipart({
    type: 'PAN', file: { name: 'pan.pdf', type: 'application/pdf', data: PDF },
  }));
  assert.equal(res.statusCode, 409);
  assert.match(res.body, /LAB_UNDER_REVIEW/);
  assert.equal(deleted.mock.callCount(), 1);
  assert.equal(deleted.mock.calls[0].arguments[0], uploadMock.mock.calls[0].arguments[1]);
});

test('KYC upload rejects an unknown type, a disallowed file, and a missing file with 400', async () => {
  const lab = await createDraft();
  const badType = await uploadKyc(lab._id, multipart({ type: 'SELFIE', file: { name: 'a.pdf', type: 'application/pdf', data: PDF } }));
  assert.equal(badType.statusCode, 400);
  const badFile = await uploadKyc(lab._id, multipart({ type: 'PAN', file: { name: 'a.txt', type: 'text/plain', data: Buffer.from('hello') } }));
  assert.equal(badFile.statusCode, 400);
  assert.match(badFile.json().detail, /PDF, JPEG or PNG/);
  const spoofed = await uploadKyc(lab._id, multipart({ type: 'PAN', file: { name: 'a.pdf', type: 'application/pdf', data: Buffer.from('MZ not a pdf') } }));
  assert.equal(spoofed.statusCode, 400);
  const noFile = await uploadKyc(lab._id, multipart({ type: 'PAN' }));
  assert.equal(noFile.statusCode, 400);
  assert.equal(uploadMock.mock.callCount(), 0);
  assert.equal((await Lab.findById(lab._id)).kyc.documents.length, 0);
});

test('KYC upload over 10 MB is a 400', async () => {
  const lab = await createDraft();
  const big = Buffer.concat([PDF, Buffer.alloc(10 * 1024 * 1024 + 10, 1)]);
  const res = await uploadKyc(lab._id, multipart({ type: 'LAB_LICENCE', file: { name: 'big.pdf', type: 'application/pdf', data: big } }));
  assert.equal(res.statusCode, 400);
  assert.match(res.json().detail, /10 MB/);
  assert.equal(uploadMock.mock.callCount(), 0);
});

test('complete submit moves the lab to SUBMITTED with kyc.submittedAt', async () => {
  const lab = await completeDraft();
  const res = await call('POST', '/api/partner/lab/submit', ownerToken, { labId: lab._id });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().lab.onboardingStatus, 'SUBMITTED');
  const row = await Lab.findById(lab._id);
  assert.equal(row.onboardingStatus, 'SUBMITTED');
  assert.ok(row.kyc.submittedAt instanceof Date);
  // Still hidden until approved.
  assert.equal((await call('GET', '/api/labs', customerToken)).json().labs.length, 0);
});

test('approveLab makes the lab APPROVED, verified and visible; owner is notified', async () => {
  const lab = await approvedLab();
  const row = await Lab.findById(lab._id);
  assert.equal(row.onboardingStatus, 'APPROVED');
  assert.equal(row.isVerified, true);
  assert.ok(row.kyc.reviewedAt instanceof Date);
  const list = await call('GET', '/api/labs', customerToken);
  assert.deepEqual(list.json().labs.map((l) => l._id), [String(lab._id)]);
  assert.equal(await Notification.countDocuments({ user: owner._id, event: 'LAB_APPROVED' }), 1);
});

test('approveLab refuses a lab that was not submitted', async () => {
  const lab = await createDraft();
  await assert.rejects(approveLab({ labId: lab._id, adminId: owner._id }), (err) => err.statusCode === 409);
  assert.equal((await Lab.findById(lab._id)).onboardingStatus, 'DRAFT');
});

test('a notification failure never fails approval', async () => {
  const lab = await completeDraft();
  await call('POST', '/api/partner/lab/submit', ownerToken, { labId: lab._id });
  const createMock = mock.method(Notification, 'create', async () => { throw new Error('boom'); });
  process.env.BREVO_API_KEY = 'test-brevo-key';
  const fetchMock = mock.method(globalThis, 'fetch', async () => { throw new Error('network down'); });
  try {
    const result = await approveLab({ labId: lab._id, adminId: owner._id });
    assert.equal(result.onboardingStatus, 'APPROVED');
  } finally {
    delete process.env.BREVO_API_KEY;
    createMock.mock.restore();
    fetchMock.mock.restore();
  }
  assert.equal((await Lab.findById(lab._id)).onboardingStatus, 'APPROVED');
});

test('rejectLab records the note; editing keeps REJECTED; resubmitting moves to SUBMITTED', async () => {
  const lab = await completeDraft();
  await call('POST', '/api/partner/lab/submit', ownerToken, { labId: lab._id });
  await rejectLab({ labId: lab._id, adminId: owner._id, note: 'Licence is expired' });
  let row = await Lab.findById(lab._id);
  assert.equal(row.onboardingStatus, 'REJECTED');
  assert.equal(row.kyc.reviewNote, 'Licence is expired');
  assert.equal(await Notification.countDocuments({ user: owner._id, event: 'LAB_REJECTED' }), 1);

  const edit = await call('PUT', '/api/partner/lab', ownerToken, { labId: lab._id, payload: { name: 'Sunrise Diagnostics LLP' } });
  assert.equal(edit.statusCode, 200);
  assert.equal(edit.json().lab.onboardingStatus, 'REJECTED');

  const resubmit = await call('POST', '/api/partner/lab/submit', ownerToken, { labId: lab._id });
  assert.equal(resubmit.statusCode, 200);
  row = await Lab.findById(lab._id);
  assert.equal(row.onboardingStatus, 'SUBMITTED');
  assert.equal(row.name, 'Sunrise Diagnostics LLP');
});

test('GET /api/labs/:id exposes payment info with the platform convenience fee', async () => {
  const lab = await approvedLab();
  const res = await call('GET', `/api/labs/${lab._id}`, customerToken);
  assert.equal(res.statusCode, 200);
  const { payment } = res.json().lab;
  assert.equal(payment.convenienceFee, 29);
  assert.equal(payment.acceptsUpi, true);
  assert.equal(payment.upiId, 'sunrise.lab@okhdfc');
  assert.equal(payment.upiName, 'Sunrise Diagnostics');
});

test('GET /partner/lab returns the dashboard view without commissionRate', async () => {
  const lab = await createDraft();
  await Lab.updateOne({ _id: lab._id }, { commissionRate: 0.1 });
  const res = await call('GET', '/api/partner/lab', ownerToken, { labId: lab._id });
  assert.equal(res.statusCode, 200);
  const body = res.json().lab;
  assert.equal(body.onboardingStatus, 'DRAFT');
  assert.equal(body.bookingsPausedForDues, false);
  assert.ok(body.kyc);
  assert.deepEqual(body.location.coordinates, [77.5946, 12.9716]);
  assert.equal('commissionRate' in body, false);
});

test('editing an APPROVED lab keeps it APPROVED; hours and policy are saved', async () => {
  const lab = await approvedLab();
  const profile = await call('PUT', '/api/partner/lab', ownerToken, { labId: lab._id, payload: { phone: '9000000001', description: 'Open early' } });
  assert.equal(profile.statusCode, 200);
  const policy = await call('PUT', '/api/partner/lab/policy', ownerToken, { labId: lab._id, payload: { homeCollectionFee: 100, homeCollectionWaiverAbove: 1000, cancellationFee: 50, cancellationCutoffHours: 6, noShowFee: 75 } });
  assert.equal(policy.statusCode, 200, policy.body);
  const row = await Lab.findById(lab._id);
  assert.equal(row.onboardingStatus, 'APPROVED');
  assert.equal(row.phone, '9000000001');
  assert.equal(row.policy.homeCollectionFee, 100);
  assert.equal(row.policy.noShowFee, 75);
  assert.equal(row.policy.responseSlaMinutes, 120, 'untouched policy fields keep their values');
  assert.equal(row.openingHours.monday.open, '08:00');
  assert.equal(row.slotMatrix.maxBookingsPerSlot, 4);
});

test('settings bodies reject stray keys and bad values', async () => {
  const lab = await createDraft();
  const cases = [
    ['PUT', '/api/partner/lab', { name: 'X', onboardingStatus: 'APPROVED' }],
    ['PUT', '/api/partner/lab', { isVerified: true }],
    ['PUT', '/api/partner/lab/policy', { cancellationFee: 10, commissionRate: 0 }],
    ['PUT', '/api/partner/lab/policy', { cancellationFee: -1 }],
    ['PUT', '/api/partner/lab/payment', { upiId: 'ok.id@okaxis', bookingsPausedForDues: false }],
    ['PUT', '/api/partner/lab/hours', { openingHours: { monday: { open: '25:00', close: '18:00' } } }],
    ['POST', '/api/partner/lab/submit', { onboardingStatus: 'APPROVED' }],
  ];
  for (const [method, url, payload] of cases) {
    const res = await call(method, url, ownerToken, { labId: lab._id, payload });
    assert.equal(res.statusCode, 400, `${method} ${url} ${JSON.stringify(payload)}`);
  }
  const row = await Lab.findById(lab._id);
  assert.equal(row.onboardingStatus, 'DRAFT');
  assert.equal(row.isVerified, false);
});

test('an owner cannot edit another owner\'s lab', async () => {
  const lab = await createDraft();
  const passwordHash = await bcrypt.hash('pass123', 12);
  await User.create({ name: 'Other', email: 'onb-other@x.com', roles: ['LAB_OWNER'], passwordHash });
  const otherToken = await login('onb-other@x.com');
  const res = await call('PUT', '/api/partner/lab/payment', otherToken, { labId: lab._id, payload: { upiId: 'thief@okaxis' } });
  assert.equal(res.statusCode, 404);
});

test('backfill marks legacy labs APPROVED + verified, is idempotent, and dry-run changes nothing', async () => {
  const base = { owner: owner._id, location: { type: 'Point', coordinates: [77.5, 12.9] }, isActive: true, isVerified: false };
  await Lab.collection.insertMany([{ ...base, name: 'Legacy A' }, { ...base, name: 'Legacy B' }]);
  const draft = await createDraft();

  const dry = await backfillLabOnboarding({ dryRun: true });
  assert.equal(dry.matched, 2);
  assert.equal(dry.modified, 0);
  assert.equal(await Lab.collection.countDocuments({ onboardingStatus: { $exists: false } }), 2);

  const first = await backfillLabOnboarding();
  assert.equal(first.matched, 2);
  assert.equal(first.modified, 2);
  const legacy = await Lab.collection.find({ name: /^Legacy/ }).toArray();
  assert.ok(legacy.every((l) => l.onboardingStatus === 'APPROVED' && l.isVerified === true));
  assert.equal((await Lab.findById(draft._id)).onboardingStatus, 'DRAFT', 'labs that already have a status are untouched');

  const second = await backfillLabOnboarding();
  assert.equal(second.matched, 0);
  assert.equal(second.modified, 0);
  const after = await Lab.collection.find({ name: /^Legacy/ }).toArray();
  assert.deepEqual(after.map((l) => [l.onboardingStatus, l.isVerified]), legacy.map((l) => [l.onboardingStatus, l.isVerified]));
});

// ---- Fix round 1 --------------------------------------------------------------------------

const HIDDEN = ['kyc', 'commissionRate', 'payoutBank', 'bookingsPausedForDues'];

test('public lab list, nearby and detail never expose billing or KYC fields', async () => {
  const lab = await approvedLab();
  await Lab.updateOne({ _id: lab._id }, { commissionRate: 0.1, payoutBank: { accountName: 'S', accountNumber: '123', ifsc: 'HDFC0001' } });

  const list = await call('GET', '/api/labs', customerToken);
  assert.equal(list.statusCode, 200);
  const nearby = await call('GET', `/api/labs/nearby?lat=${NEW_LAB.location.lat}&lng=${NEW_LAB.location.lng}`, customerToken);
  assert.equal(nearby.statusCode, 200);
  const detail = await call('GET', `/api/labs/${lab._id}`, customerToken);
  assert.equal(detail.statusCode, 200);

  const items = [...list.json().labs, ...nearby.json().labs, detail.json().lab];
  assert.equal(items.length, 3);
  for (const item of items) {
    assert.equal(item.name, 'Sunrise Diagnostics');
    for (const key of HIDDEN) assert.equal(key in item, false, `${key} leaked`);
  }
});

const UNDER_REVIEW = "Your lab is under review. You can edit it again once we've finished.";

test('a SUBMITTED lab refuses every owner edit with 409 LAB_UNDER_REVIEW', async () => {
  const lab = await completeDraft();
  assert.equal((await call('POST', '/api/partner/lab/submit', ownerToken, { labId: lab._id })).statusCode, 200);
  const before = (await Lab.findById(lab._id)).toObject();

  const responses = [
    await call('PUT', '/api/partner/lab', ownerToken, { labId: lab._id, payload: { name: 'Changed Name' } }),
    await call('PUT', '/api/partner/lab/hours', ownerToken, { labId: lab._id, payload: { slotMatrix: { maxBookingsPerSlot: 9 } } }),
    await call('PUT', '/api/partner/lab/policy', ownerToken, { labId: lab._id, payload: { cancellationFee: 99 } }),
    await call('PUT', '/api/partner/lab/payment', ownerToken, { labId: lab._id, payload: { upiId: 'other@okaxis' } }),
    await uploadKyc(lab._id, multipart({ type: 'PAN', file: { name: 'pan.pdf', type: 'application/pdf', data: PDF } })),
  ];
  for (const res of responses) {
    assert.equal(res.statusCode, 409, res.body);
    assert.equal(res.json().type, ERR('LAB_UNDER_REVIEW'));
    assert.equal(res.json().detail, UNDER_REVIEW);
  }
  const after = await Lab.findById(lab._id);
  assert.equal(after.name, before.name);
  assert.equal(after.upiId, before.upiId);
  assert.equal(after.slotMatrix.maxBookingsPerSlot, before.slotMatrix.maxBookingsPerSlot);
  assert.equal(after.policy.cancellationFee, before.policy.cancellationFee);
  assert.equal(after.kyc.documents.length, before.kyc.documents.length);
  assert.equal(uploadMock.mock.callCount(), 1, 'only the licence uploaded before submit');
});

test('changing upiId on an APPROVED lab logs the change and notifies admins; the lab stays live', async () => {
  const admin = await User.create({ name: 'Ops', email: 'onb-admin@x.com', roles: ['ADMIN'] });
  const lab = await approvedLab();

  const res = await call('PUT', '/api/partner/lab/payment', ownerToken, { labId: lab._id, payload: { upiId: 'new.account@okicici', upiName: 'Sunrise Diagnostics' } });
  assert.equal(res.statusCode, 200, res.body);

  const rows = await LabChangeLog.find({ lab: lab._id }).lean();
  assert.equal(rows.length, 1, 'upiName was unchanged, so only upiId is logged');
  assert.equal(rows[0].field, 'upiId');
  assert.equal(rows[0].from, 'sunrise.lab@okhdfc');
  assert.equal(rows[0].to, 'new.account@okicici');
  assert.equal(String(rows[0].changedBy), String(owner._id));
  assert.ok(rows[0].createdAt instanceof Date);

  const notif = await Notification.findOne({ user: admin._id, event: 'LAB_DETAILS_CHANGED' });
  assert.ok(notif, 'admin should be notified');
  assert.match(notif.body, /upiId/);

  const row = await Lab.findById(lab._id);
  assert.equal(row.onboardingStatus, 'APPROVED');
  assert.equal(row.upiId, 'new.account@okicici');
  const list = await call('GET', '/api/labs', customerToken);
  assert.deepEqual(list.json().labs.map((l) => l._id), [String(lab._id)]);
});

test('APPROVED lab profile changes log one row per changed tracked field; unchanged values log nothing', async () => {
  await User.create({ name: 'Ops', email: 'onb-admin@x.com', roles: ['ADMIN'] });
  const lab = await approvedLab();

  // Same values as today, plus an untracked field: no rows.
  const same = await call('PUT', '/api/partner/lab', ownerToken, { labId: lab._id, payload: { name: NEW_LAB.name, address: { city: 'Bengaluru' }, location: NEW_LAB.location, description: 'New text' } });
  assert.equal(same.statusCode, 200);
  const samePay = await call('PUT', '/api/partner/lab/payment', ownerToken, { labId: lab._id, payload: { upiId: 'sunrise.lab@okhdfc' } });
  assert.equal(samePay.statusCode, 200);
  assert.equal(await LabChangeLog.countDocuments({ lab: lab._id }), 0);
  assert.equal(await Notification.countDocuments({ event: 'LAB_DETAILS_CHANGED' }), 0);

  const changed = await call('PUT', '/api/partner/lab', ownerToken, { labId: lab._id, payload: { name: 'Sunrise Labs', address: { city: 'Mysuru' }, location: { lat: 12.3, lng: 76.6 } } });
  assert.equal(changed.statusCode, 200);
  const rows = await LabChangeLog.find({ lab: lab._id }).sort({ field: 1 }).lean();
  assert.deepEqual(rows.map((r) => r.field), ['address', 'location', 'name']);
  const address = rows.find((r) => r.field === 'address');
  assert.equal(address.from.city, 'Bengaluru');
  assert.equal(address.to.city, 'Mysuru');
  assert.equal(address.to.line1, '12 MG Road');
  assert.deepEqual(rows.find((r) => r.field === 'location').to, { lat: 12.3, lng: 76.6 });
  assert.equal((await Lab.findById(lab._id)).onboardingStatus, 'APPROVED');
});

test('DRAFT and REJECTED edits write no change log', async () => {
  const lab = await completeDraft(); // sets name, hours and UPI while DRAFT
  await call('PUT', '/api/partner/lab', ownerToken, { labId: lab._id, payload: { name: 'Draft Rename' } });
  await call('POST', '/api/partner/lab/submit', ownerToken, { labId: lab._id });
  await rejectLab({ labId: lab._id, adminId: owner._id, note: 'Blurry licence' });
  assert.equal((await call('PUT', '/api/partner/lab/payment', ownerToken, { labId: lab._id, payload: { upiId: 'fixed@okaxis' } })).statusCode, 200);
  assert.equal(await LabChangeLog.countDocuments({}), 0);
});

test('an admin notification failure never fails an APPROVED lab edit', async () => {
  await User.create({ name: 'Ops', email: 'onb-admin@x.com', roles: ['ADMIN'] });
  const lab = await approvedLab();
  const findMock = mock.method(User, 'find', () => { throw new Error('boom'); });
  try {
    const res = await call('PUT', '/api/partner/lab/payment', ownerToken, { labId: lab._id, payload: { upiId: 'after.fail@okaxis' } });
    assert.equal(res.statusCode, 200);
  } finally {
    findMock.mock.restore();
  }
  assert.equal(await LabChangeLog.countDocuments({ lab: lab._id, field: 'upiId' }), 1);
});

test('LabChangeLog is append-only', async () => {
  const row = await LabChangeLog.create({ lab: owner._id, field: 'upiId', from: 'a@okaxis', to: 'b@okaxis', changedBy: owner._id });
  await assert.rejects(LabChangeLog.updateOne({ _id: row._id }, { to: 'c@okaxis' }), /append-only/);
  await assert.rejects(LabChangeLog.deleteOne({ _id: row._id }), /append-only/);
  row.to = 'c@okaxis';
  await assert.rejects(row.save(), /append-only/);
  assert.equal((await LabChangeLog.findById(row._id)).to, 'b@okaxis');
});
