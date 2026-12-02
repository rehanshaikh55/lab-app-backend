import { Errors } from '../../common/errors.js';
import StorageUsage from '../../models/storageUsage.js';
import { createR2Storage, r2ConfigFromEnv, missingR2Config } from './r2.js';

// Every file in Labzy (KYC documents, prescriptions, test reports, invoices, statements) goes
// through this object. Services keep storing the returned object key in MongoDB and ask for a
// fresh short-lived signed URL each time an authorised user opens a file.
const MB = 1024 * 1024;
const USAGE_ID = 'r2';
const quotaBytes = () => (parseInt(process.env.STORAGE_QUOTA_MB, 10) || 9216) * MB; // 9 GB
const warnBytes = () => (parseInt(process.env.STORAGE_WARN_MB, 10) || 8192) * MB; // 8 GB

let backend;
const getBackend = () => {
  if (backend) return backend;
  const provider = (process.env.STORAGE_PROVIDER || 'r2').trim().toLowerCase();
  if (provider !== 'r2') throw Errors.SERVICE_UNAVAILABLE('File storage is not available right now. Please try again later.');
  const config = r2ConfigFromEnv();
  const missing = missingR2Config(config);
  if (missing.length) {
    console.error(`File storage is not configured: set ${missing.join(', ')}`);
    throw Errors.SERVICE_UNAVAILABLE('File storage is not available right now. Please try again later.');
  }
  backend = createR2Storage(config);
  return backend;
};

// Reserves space atomically; refuses the upload when it would pass the quota.
const reserve = async (size) => {
  await StorageUsage.updateOne({ _id: USAGE_ID }, { $setOnInsert: { bytes: 0, objects: 0 } }, { upsert: true });
  const row = await StorageUsage.findOneAndUpdate(
    { _id: USAGE_ID, bytes: { $lte: quotaBytes() - size } },
    { $inc: { bytes: size, objects: 1 } },
    { new: true },
  );
  if (!row) {
    console.error(`Storage quota reached (${process.env.STORAGE_QUOTA_MB || 9216} MB); upload refused`);
    throw Errors.SERVICE_UNAVAILABLE('Uploads are paused right now. Please try again later.');
  }
  if (row.bytes >= warnBytes() && !row.warnedAt) {
    const marked = await StorageUsage.updateOne(
      { _id: USAGE_ID, warnedAt: { $exists: false } },
      { $set: { warnedAt: new Date() } },
    ).catch(() => null);
    if (marked?.modifiedCount) {
      console.warn(`Storage usage is ${(row.bytes / MB).toFixed(0)} MB, over the ${(warnBytes() / MB).toFixed(0)} MB warning level`);
    }
  }
};
const release = (size) =>
  StorageUsage.updateOne({ _id: USAGE_ID }, { $inc: { bytes: -size, objects: -1 } }).catch(() => {});

// Access audit: object key and purpose only, never patient names or file contents.
const audit = (event, key) =>
  console.info(JSON.stringify({ audit: 'storage', event, key }));

export const storage = {
  async uploadBuffer(buffer, key, contentType = 'application/pdf') {
    const be = getBackend();
    await reserve(buffer.length);
    try {
      await be.put(key, buffer, contentType);
    } catch (err) {
      await release(buffer.length);
      throw err;
    }
    audit('upload', key);
    return key;
  },

  // Returns a short-lived URL, or null when it cannot be signed (callers treat null as
  // "file unavailable"; a raw key is never handed out as a URL).
  async getSignedUrl(key, { expiresIn } = {}) {
    try {
      const url = await getBackend().sign(key, expiresIn);
      audit('signed_url', key);
      return url;
    } catch {
      audit('sign_failed', key);
      return null;
    }
  },

  async downloadBuffer(key) {
    const buf = await getBackend().get(key);
    audit('download', key);
    return buf;
  },

  async getMetadata(key) {
    return getBackend().head(key);
  },

  async deleteFile(key) {
    const be = getBackend();
    const meta = await be.head(key);
    await be.remove(key);
    if (meta?.size) await release(meta.size);
    audit('delete', key);
  },

  async getUsage() {
    const row = await StorageUsage.findById(USAGE_ID).lean();
    return { bytes: row?.bytes || 0, objects: row?.objects || 0, quotaBytes: quotaBytes(), warnBytes: warnBytes() };
  },
};

// Best-effort cleanup for an object whose database write failed, so it is not left orphaned.
export const discardUpload = (key) =>
  storage.deleteFile(key).catch(() => audit('discard_failed', key));

// Test hook: swap the backend for an in-memory fake.
export const __setStorageBackend = (be) => { backend = be; };
