import { test, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import bcrypt from 'bcryptjs';
import { setupTestApp, teardownTestApp } from './helpers/buildApp.js';
import { storage } from '../integrations/storage/storage.js';
import Admin from '../models/admin.js';
import Lab from '../models/lab.js';
import Test from '../models/test.js';
import User from '../models/user.js';

// Production builds the app with AdminJS, which registers @fastify/multipart with
// attachFieldsToBody. If that leaks onto the root it consumes every multipart body
// before a route's req.file() runs, and uploads fail with "Attach the document in a file field".
let app, token;

before(async () => {
  app = await setupTestApp({ withAdmin: true });
  await User.create({ name: 'Cust', email: 'mp-cust@x.com', roles: ['CUSTOMER'], passwordHash: await bcrypt.hash('pass123', 12) });
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'mp-cust@x.com', password: 'pass123' } });
  token = login.json().accessToken;
  mock.method(storage, 'uploadBuffer', async () => {});
});
after(async () => { mock.restoreAll(); await teardownTestApp(app); });

const BOUNDARY = '----labzyadminboundary';

test('multipart uploads still reach the route when AdminJS is mounted', async () => {
  const payload = Buffer.concat([
    Buffer.from(`--${BOUNDARY}\r\nContent-Disposition: form-data; name="note"\r\n\r\nDr. Rao\r\n`),
    Buffer.from(`--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="rx.png"\r\nContent-Type: image/png\r\n\r\n`),
    Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from('\r\n'),
    Buffer.from(`--${BOUNDARY}--\r\n`),
  ]);
  const res = await app.inject({
    method: 'POST', url: '/api/me/prescriptions', payload,
    headers: { 'content-type': `multipart/form-data; boundary=${BOUNDARY}`, authorization: `Bearer ${token}` },
  });
  assert.equal(res.statusCode, 201, res.body);
});

test('the AdminJS panel is still served', async () => {
  const res = await app.inject({ method: 'GET', url: '/admin/login' });
  assert.equal(res.statusCode, 200);
});

test('AdminJS can review a lab and open only its own private onboarding documents', async (t) => {
  const email = 'review-admin@example.test';
  const password = 'test-password-123';
  await Admin.create({ name: 'Reviewer', email, password: await bcrypt.hash(password, 10) });
  const session = await app.inject({
    method: 'POST',
    url: '/admin/login',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    payload: new URLSearchParams({ email, password }).toString(),
  });
  assert.equal(session.statusCode, 302);
  const headers = { cookie: session.cookies.map(({ name, value }) => `${name}=${value}`).join('; ') };

  const owner = await User.create({ name: 'Lab owner', email: 'review-owner@example.test', roles: ['LAB_OWNER'], passwordHash: 'private-fixture' });
  const lab = await Lab.create({
    name: 'Submitted Lab',
    owner: owner._id,
    onboardingStatus: 'SUBMITTED',
    location: { type: 'Point', coordinates: [72.58, 23.02] },
    openingHours: { monday: { open: '09:00', close: '18:00' } },
    upiId: 'test-lab@upi',
  });
  const key = `kyc/${lab.id}/test-licence.pdf`;
  lab.kyc.documents.push(
    { type: 'LAB_LICENCE', status: 'PENDING', uri: key },
    { type: 'NABL', status: 'PENDING', uri: 'kyc/000000000000000000000000/another-lab.pdf' },
  );
  await lab.save();
  await Test.create({ lab: lab._id, name: 'CBC', price: 300, isActive: true });
  await Test.create({ lab: lab._id, name: 'Inactive test', price: 200, isActive: false });

  const reviewUrl = `/admin/api/resources/Lab/records/${lab.id}/reviewOnboarding`;
  const anonymousReview = await app.inject({ url: reviewUrl });
  assert.equal(anonymousReview.headers.location, '/admin/login');
  const review = await app.inject({ url: reviewUrl, headers });
  assert.equal(review.statusCode, 200, review.body);
  const details = review.json().record.params.onboardingReview;
  assert.equal(details.owner.email, owner.email);
  assert.equal(details.openingHours.monday.open, '09:00');
  assert.equal(details.lab.upiId, 'test-lab@upi');
  assert.equal(details.activeTestCount, 1);
  assert.equal(new URL(details.testsUrl, 'https://admin.example.test').searchParams.get('filters.lab'), lab.id);
  assert.ok(!review.body.includes(key));
  assert.ok(!review.body.includes('private-fixture'));
  assert.match(review.headers['cache-control'], /no-store/);

  const licence = details.documents.find(({ type }) => type === 'LAB_LICENCE');
  assert.equal(licence.status, 'PENDING');
  assert.equal(details.documents.find(({ type }) => type === 'NABL').openUrl, null);
  const metadata = t.mock.method(storage, 'getMetadata', async () => ({ size: 42, contentType: 'application/pdf' }));
  const signedUrl = 'https://storage.example.test/private-licence.pdf?signature=fixture';
  const sign = t.mock.method(storage, 'getSignedUrl', async () => signedUrl);
  const denied = await app.inject({ url: licence.openUrl });
  assert.equal(denied.headers.location, '/admin/login');
  assert.equal((await app.inject({ url: licence.openUrl.replace(/\/0$/, '/1'), headers })).statusCode, 404);
  assert.equal(sign.mock.callCount(), 0);

  const download = await app.inject({ url: licence.openUrl, headers });
  assert.equal(download.statusCode, 302, download.body);
  assert.equal(download.headers.location, signedUrl);
  assert.match(download.headers['cache-control'], /no-store/);
  assert.deepEqual(metadata.mock.calls[0].arguments, [key]);
  assert.deepEqual(sign.mock.calls[0].arguments, [key]);

  metadata.mock.mockImplementationOnce(async () => null);
  const missing = await app.inject({ url: licence.openUrl, headers });
  assert.equal(missing.statusCode, 404);
  assert.equal(sign.mock.callCount(), 1);
});
