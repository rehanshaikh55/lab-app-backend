import 'dotenv/config';
import mongoose from 'mongoose';
import Lab from '../models/lab.js';
import { connectDB } from '../config/connect.js';

// Labs created before onboarding existed have no `onboardingStatus` and are hidden from patients
// by PUBLIC_LAB_FILTER until this runs. They were already live, so they are marked APPROVED and
// verified. Only labs with no status (missing or null) are touched, so running it again is a
// no-op. Uses the raw collection: going through Mongoose would apply the 'DRAFT' default on read.
//
//   node scripts/backfillLabOnboarding.js            # apply
//   node scripts/backfillLabOnboarding.js --dry-run  # count only, change nothing
const LEGACY_FILTER = { onboardingStatus: null };

export async function backfillLabOnboarding({ dryRun = false } = {}) {
  const matched = await Lab.collection.countDocuments(LEGACY_FILTER);
  if (dryRun || matched === 0) return { matched, modified: 0 };
  const res = await Lab.collection.updateMany(LEGACY_FILTER, {
    $set: { onboardingStatus: 'APPROVED', isVerified: true },
  });
  return { matched, modified: res.modifiedCount };
}

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  // Same connection path (and MONGO_URI from .env) as the app itself.
  await connectDB(process.env.MONGO_URI);
  try {
    const { matched, modified } = await backfillLabOnboarding({ dryRun });
    if (dryRun) console.log(`[dry-run] ${matched} lab(s) without onboardingStatus would be marked APPROVED + verified`);
    else console.log(`Marked ${modified} of ${matched} legacy lab(s) APPROVED + verified`);
  } finally {
    await mongoose.disconnect();
  }
}

if (process.argv[1]?.endsWith('backfillLabOnboarding.js')) {
  main().then(
    () => process.exit(0),
    (err) => { console.error(err); process.exit(1); },
  );
}
