import { missingR2Config, r2ConfigFromEnv } from '../integrations/storage/r2.js';

export const PORT = parseInt(process.env.PORT) || 3000;
export const NODE_ENV = process.env.NODE_ENV || 'development';
export const JWT_SECRET = process.env.JWT_SECRET;
export const JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || (process.env.JWT_SECRET + '_refresh');
export const MONGO_URI = process.env.MONGO_URI;
export const DB_NAME = process.env.DB_NAME || 'labzy';
export const COOKIE_PASSWORD = process.env.COOKIE_PASSWORD;
export const EMAIL_USER = process.env.EMAIL_USER;
export const EMAIL_PASS = process.env.EMAIL_PASS;
export const FRONTEND_URL = process.env.FRONTEND_URL || 'http://localhost:3000';
export const CORS_ORIGINS = [...new Set([
  FRONTEND_URL,
  'https://labzy.co.in',
  'https://www.labzy.co.in',
  'https://labzy-web.onrender.com',
  ...(process.env.PARTNER_DASHBOARD_URL ? [process.env.PARTNER_DASHBOARD_URL.trim()] : []), // lab-owner web dashboard
  ...(process.env.CORS_ORIGINS || '').split(',').map((origin) => origin.trim()).filter(Boolean),
])];
// Hostname that serves the AdminJS panel (e.g. apus.labzy.co.in); unset = /admin on any host.
export const ADMIN_HOST = (process.env.ADMIN_HOST || '').trim().toLowerCase() || undefined;
export const FIREBASE_SERVICE_ACCOUNT_PATH = process.env.FIREBASE_SERVICE_ACCOUNT_PATH;
const fileSizeMb = Number.parseInt(process.env.MAX_FILE_SIZE_MB, 10);
export const MAX_FILE_SIZE_MB = fileSizeMb > 0 ? fileSizeMb : 10;
export const MAX_FILE_SIZE_BYTES = MAX_FILE_SIZE_MB * 1024 * 1024;
export const GOOGLE_MAPS_API_KEY = process.env.GOOGLE_MAPS_API_KEY;
export const FCM_ENABLED = process.env.FCM_ENABLED === 'true';
const REQUIRED_ENV = ['JWT_SECRET', 'MONGO_URI', 'COOKIE_PASSWORD'];

export const checkStorageEnv = (env = process.env) =>
  (env.STORAGE_PROVIDER || 'r2').trim().toLowerCase() === 'r2'
    ? missingR2Config(r2ConfigFromEnv(env))
    : [];

export const assertRequiredEnv = () => {
  const missing = REQUIRED_ENV.filter((k) => !process.env[k]);
  if (missing.length) {
    throw new Error(`FATAL: missing required env vars: ${missing.join(', ')}`);
  }
};
