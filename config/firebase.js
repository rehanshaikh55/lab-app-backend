import admin from 'firebase-admin';
import { readFileSync } from 'fs';

let initialized = false;
let warned = false;

const unavailable = () => {
  if (!warned) console.warn('Firebase not initialized — push notifications disabled');
  warned = true;
  return null;
};

export const initFirebase = () => {
  if (initialized || admin.apps.length > 0) {
    initialized = true;
    return admin;
  }

  const serviceAccountPath = process.env.FIREBASE_SERVICE_ACCOUNT_PATH;
  if (!serviceAccountPath) return unavailable();

  try {
    const serviceAccount = JSON.parse(readFileSync(serviceAccountPath, 'utf8'));
    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount),
    });
    initialized = true;
    console.log('Firebase initialized successfully');
    return admin;
  } catch {
    return unavailable();
  }
};

export default admin;
