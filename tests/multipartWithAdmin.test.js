import { test, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import bcrypt from 'bcryptjs';
import { setupTestApp, teardownTestApp } from './helpers/buildApp.js';
import { storage } from '../integrations/storage/storage.js';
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
