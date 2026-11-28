import PlatformSettings from '../models/platformSettings.js';

const CACHE_TTL_MS = 60_000;
let cached = null;
let cachedAt = 0;

export const invalidatePlatformSettingsCache = () => {
  cached = null;
  cachedAt = 0;
};

// Single-document collection: returns the doc, creating it with defaults if missing.
export const getPlatformSettings = async () => {
  if (cached && Date.now() - cachedAt < CACHE_TTL_MS) return cached;
  let doc = await PlatformSettings.findOne().sort({ createdAt: 1 });
  if (!doc) doc = await PlatformSettings.create({});
  cached = doc;
  cachedAt = Date.now();
  return doc;
};
