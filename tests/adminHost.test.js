import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { registerAdminHost } from '../common/adminHost.js';

const build = async (adminHost) => {
  const app = Fastify({ trustProxy: true });
  registerAdminHost(app, adminHost);
  app.get('/', async () => 'root');
  app.get('/admin', async () => 'admin');
  app.get('/admin/resources/x', async () => 'admin-x');
  app.get('/administrator', async () => 'not-admin');
  app.get('/api/ping', async () => 'pong');
  await app.ready();
  return app;
};
const get = (app, url, host) => app.inject({ method: 'GET', url, headers: host ? { host } : {} });

test('with ADMIN_HOST: / on the admin host redirects to /admin', async () => {
  const app = await build('apus.labzy.co.in');
  const res = await get(app, '/', 'apus.labzy.co.in');
  assert.equal(res.statusCode, 302);
  assert.equal(res.headers.location, '/admin');
  await app.close();
});

test('with ADMIN_HOST: honours X-Forwarded-Host', async () => {
  const app = await build('apus.labzy.co.in');
  const res = await app.inject({ method: 'GET', url: '/', headers: { host: 'svc.onrender.com', 'x-forwarded-host': 'apus.labzy.co.in' } });
  assert.equal(res.statusCode, 302);
  await app.close();
});

test('with ADMIN_HOST: /admin* is 404 on other hosts, served on the admin host', async () => {
  const app = await build('apus.labzy.co.in');
  assert.equal((await get(app, '/admin', 'svc.onrender.com')).statusCode, 404);
  assert.equal((await get(app, '/admin/resources/x?a=1', 'svc.onrender.com')).statusCode, 404);
  assert.equal((await get(app, '/admin', 'apus.labzy.co.in')).statusCode, 200);
  assert.equal((await get(app, '/admin/resources/x', 'apus.labzy.co.in')).statusCode, 200);
  assert.equal((await get(app, '/administrator', 'svc.onrender.com')).statusCode, 200);
  await app.close();
});

test('with ADMIN_HOST: /api works on every host and / on other hosts is unchanged', async () => {
  const app = await build('apus.labzy.co.in');
  assert.equal((await get(app, '/api/ping', 'svc.onrender.com')).statusCode, 200);
  assert.equal((await get(app, '/api/ping', 'apus.labzy.co.in')).statusCode, 200);
  assert.equal((await get(app, '/', 'svc.onrender.com')).statusCode, 200);
  await app.close();
});

test('without ADMIN_HOST: behaviour is unchanged', async () => {
  const app = await build(undefined);
  assert.equal((await get(app, '/admin', 'anything.test')).statusCode, 200);
  assert.equal((await get(app, '/', 'anything.test')).statusCode, 200);
  await app.close();
});
