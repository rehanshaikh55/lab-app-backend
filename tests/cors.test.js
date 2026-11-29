import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setupTestApp, teardownTestApp } from './helpers/buildApp.js';

let app;
before(async () => {
  process.env.PARTNER_DASHBOARD_URL = 'https://partner.labzy.test';
  app = await setupTestApp();
});
after(async () => { await teardownTestApp(app); });

test('preflight from the dashboard origin allows authorization and x-lab-id', async () => {
  const res = await app.inject({
    method: 'OPTIONS', url: '/api/partner/today',
    headers: {
      origin: 'https://partner.labzy.test',
      'access-control-request-method': 'GET',
      'access-control-request-headers': 'authorization,x-lab-id',
    },
  });
  assert.equal(res.statusCode, 204);
  assert.equal(res.headers['access-control-allow-origin'], 'https://partner.labzy.test');
  const allowed = res.headers['access-control-allow-headers'].toLowerCase();
  assert.ok(allowed.includes('x-lab-id'));
  assert.ok(allowed.includes('authorization'));
});
