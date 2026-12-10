import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as envConfig from '../config/env.js';
const { assertRequiredEnv } = envConfig;

test('checkStorageEnv reports missing credentials and accepts either endpoint source', () => {
  assert.deepEqual(envConfig.checkStorageEnv({}), [
    'R2_ACCESS_KEY_ID is missing', 'R2_SECRET_ACCESS_KEY is missing', 'R2_ACCOUNT_ID or R2_ENDPOINT is missing',
  ]);
  const credentials = { R2_ACCESS_KEY_ID: 'a'.repeat(32), R2_SECRET_ACCESS_KEY: 'secret' };
  assert.deepEqual(envConfig.checkStorageEnv({ ...credentials, R2_ACCOUNT_ID: 'account' }), []);
  assert.deepEqual(envConfig.checkStorageEnv({ ...credentials, R2_ENDPOINT: 'https://example.test' }), []);
});

test('checkStorageEnv diagnoses a malformed R2 Access Key ID without exposing its value', () => {
  const key = 'a'.repeat(53);
  const issues = envConfig.checkStorageEnv({
    R2_ACCESS_KEY_ID: key,
    R2_SECRET_ACCESS_KEY: 'secret',
    R2_ACCOUNT_ID: 'account',
  });
  assert.equal(issues.length, 1);
  assert.match(issues[0], /R2_ACCESS_KEY_ID.*32-character.*S3 Access Key ID/);
  assert.ok(!issues[0].includes(key));
});

test('assertRequiredEnv throws when a required var is missing', () => {
  const saved = process.env.MONGO_URI;
  delete process.env.MONGO_URI;
  process.env.JWT_SECRET = 'x';
  process.env.COOKIE_PASSWORD = 'y';
  assert.throws(() => assertRequiredEnv(), /MONGO_URI/);
  process.env.MONGO_URI = saved;
});

test('assertRequiredEnv passes when all present', () => {
  process.env.JWT_SECRET = 'x';
  process.env.MONGO_URI = 'mongodb://localhost/x';
  process.env.COOKIE_PASSWORD = 'y';
  assert.doesNotThrow(() => assertRequiredEnv());
});
