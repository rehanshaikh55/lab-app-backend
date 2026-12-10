import assert from 'node:assert/strict';
import { test } from 'node:test';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { PutObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';
import { assertSafeKey, createR2Storage, r2ConfigFromEnv } from '../integrations/storage/r2.js';
import { matchesSignature } from '../integrations/storage/fileSignature.js';
import { __setStorageBackend, storage } from '../integrations/storage/storage.js';
import StorageUsage from '../models/storageUsage.js';

const key = 'kyc/abc/1-ff.pdf';
const MB = 1024 * 1024;

test('R2 object keys require safe relative paths', () => {
  assert.equal(assertSafeKey(key), key);
  assert.equal(assertSafeKey('invoices/LBZ-INV-2026-000001.pdf'), 'invoices/LBZ-INV-2026-000001.pdf');
  for (const invalid of ['../x', '/abs/x', 'a//b', 'kyc/../x', 'kyc/a b.pdf', 'nofolder.pdf', 'a/b\n']) {
    assert.throws(() => assertSafeKey(invalid), /Invalid storage key/);
  }
});

test('R2 settings derive the endpoint and bound expiry', () => {
  const config = r2ConfigFromEnv({ R2_ACCOUNT_ID: 'acc' });
  assert.equal(config.endpoint, 'https://acc.r2.cloudflarestorage.com');
  assert.equal(config.bucket, 'labzy-storage');
  assert.equal(config.signedUrlExpiry, 300);
  assert.equal(r2ConfigFromEnv({ R2_SIGNED_URL_EXPIRY: '0' }).signedUrlExpiry, 30);
  assert.equal(r2ConfigFromEnv({ R2_SIGNED_URL_EXPIRY: '9999' }).signedUrlExpiry, 3600);
});

test('R2 writes private objects, handles missing metadata, and signs cache-controlled URLs', async () => {
  const config = r2ConfigFromEnv({
    R2_ACCOUNT_ID: 'acc', R2_ACCESS_KEY_ID: 'test', R2_SECRET_ACCESS_KEY: 'test',
  });
  const body = Buffer.from('%PDF');
  const adapter = createR2Storage(config, {
    async send(command) {
      if (command instanceof HeadObjectCommand) throw Object.assign(new Error(), { name: 'NotFound' });
      assert.ok(command instanceof PutObjectCommand);
      assert.deepEqual(command.input, {
        Bucket: 'labzy-storage', Key: key, Body: body, ContentType: 'application/pdf',
        CacheControl: 'private, no-store',
      });
    },
  });
  assert.equal(await adapter.put(key, body, 'application/pdf'), key);
  assert.equal(await adapter.head(key), null);
  const url = new URL(await createR2Storage(config).sign(key));
  assert.equal(url.hostname, 'acc.r2.cloudflarestorage.com');
  assert.equal(url.pathname, '/labzy-storage/' + key);
  assert.equal(url.searchParams.get('X-Amz-Expires'), '300');
  assert.equal(url.searchParams.get('response-cache-control'), 'private, no-store, max-age=0');
});

test('file signatures match supported MIME types only', () => {
  const pdf = Buffer.from('%PDF');
  assert.ok(matchesSignature(pdf, 'application/pdf'));
  assert.ok(matchesSignature(Buffer.from('89504e470d0a1a0a', 'hex'), 'image/png'));
  assert.ok(matchesSignature(Buffer.from('ffd8ff', 'hex'), 'image/jpeg'));
  assert.ok(matchesSignature(Buffer.from('000000186674797068656963', 'hex'), 'image/heic'));
  assert.equal(matchesSignature(pdf, 'image/png'), false);
  assert.equal(matchesSignature(pdf, 'text/plain'), false);
  assert.equal(matchesSignature(pdf, 'constructor'), false);
});

test('missing R2 credentials cause an upload to return 503', async (t) => {
  for (const variable of ['STORAGE_PROVIDER', 'R2_ACCOUNT_ID', 'R2_ENDPOINT', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY']) {
    const previous = process.env[variable];
    delete process.env[variable];
    t.after(() => { if (previous !== undefined) process.env[variable] = previous; });
  }
  await assert.rejects(storage.uploadBuffer(Buffer.from('%PDF'), key), { statusCode: 503 });
});

test('a malformed R2 Access Key ID returns 503 before reserving upload quota', async (t) => {
  for (const [name, value] of Object.entries({
    STORAGE_PROVIDER: 'r2',
    R2_ENDPOINT: 'https://example.test',
    R2_ACCESS_KEY_ID: 'a'.repeat(53),
    R2_SECRET_ACCESS_KEY: 'secret',
  })) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }
  const reserve = t.mock.method(StorageUsage, 'updateOne', async () => {
    throw new Error('An invalid credential should be caught before reserving quota');
  });
  await assert.rejects(storage.uploadBuffer(Buffer.from('%PDF'), key), {
    code: 'SERVICE_UNAVAILABLE',
    statusCode: 503,
  });
  assert.equal(reserve.mock.callCount(), 0);
});

test('storage accounts for writes and deletes and rolls back failed puts', async (t) => {
  const mongo = await MongoMemoryServer.create();
  const oldQuota = process.env.STORAGE_QUOTA_MB;
  const oldWarning = process.env.STORAGE_WARN_MB;
  process.env.STORAGE_QUOTA_MB = '1';
  process.env.STORAGE_WARN_MB = '1';
  t.after(async () => {
    __setStorageBackend(undefined);
    if (oldQuota === undefined) delete process.env.STORAGE_QUOTA_MB;
    else process.env.STORAGE_QUOTA_MB = oldQuota;
    if (oldWarning === undefined) delete process.env.STORAGE_WARN_MB;
    else process.env.STORAGE_WARN_MB = oldWarning;
    await mongoose.disconnect();
    await mongo.stop();
  });
  await mongoose.connect(mongo.getUri());
  const objects = new Map();
  __setStorageBackend({
    async put(path, buffer) {
      if (path === 'kyc/failed.pdf') throw new Error('put failed');
      objects.set(path, buffer);
    },
    async head(path) { return objects.has(path) ? { size: objects.get(path).length } : null; },
    async remove(path) { objects.delete(path); },
    async sign() { throw new Error('sign failed'); },
  });
  await assert.rejects(storage.uploadBuffer(Buffer.alloc(2 * MB), key), { statusCode: 503 });
  await assert.rejects(storage.uploadBuffer(Buffer.from('%PDF'), 'kyc/failed.pdf'), /put failed/);
  assert.equal((await storage.getUsage()).bytes, 0);
  const updateOne = StorageUsage.updateOne.bind(StorageUsage);
  t.mock.method(StorageUsage, 'updateOne', (filter, update, options) => {
    if (update.$set?.warnedAt) return Promise.reject(new Error('warning write failed'));
    return updateOne(filter, update, options);
  });
  await storage.uploadBuffer(Buffer.alloc(MB), key);
  await assert.rejects(storage.uploadBuffer(Buffer.from('%PDF'), 'kyc/extra.pdf'), { statusCode: 503 });
  assert.equal((await storage.getUsage()).bytes, MB);
  assert.equal((await storage.getUsage()).objects, 1);
  assert.equal(await storage.getSignedUrl(key), null);
  await storage.deleteFile(key);
  assert.equal((await storage.getUsage()).bytes, 0);
  assert.equal((await storage.getUsage()).objects, 0);
});
