import mongoose from 'mongoose';

// Read-only MongoDB view for the AdminJS "Dues overview" list: one row per approved lab with its
// ledger balance (Σ amount; + = owes Labzy), the oldest unpaid statement due date and whether
// bookings are paused. It is computed from labs / ledgerentries / statements on every read; nothing
// is stored. Never write to it.
export const DUES_OVERVIEW_VIEW = 'duesoverviews';

export const duesOverviewPipeline = () => [
  { $match: { onboardingStatus: 'APPROVED' } },
  { $lookup: { from: 'ledgerentries', localField: '_id', foreignField: 'lab', pipeline: [{ $project: { amount: 1 } }], as: 'entries' } },
  { $lookup: {
    from: 'statements',
    let: { labId: '$_id' },
    pipeline: [
      { $match: { $expr: { $eq: ['$lab', '$$labId'] }, closedAt: { $ne: null }, status: { $in: ['OPEN', 'PART_PAID', 'OVERDUE'] } } },
      { $sort: { dueDate: 1 } },
      { $limit: 1 },
      { $project: { dueDate: 1 } },
    ],
    as: 'oldest',
  } },
  { $project: {
    name: 1,
    bookingsPausedForDues: { $ifNull: ['$bookingsPausedForDues', false] },
    balance: { $sum: '$entries.amount' },
    oldestUnpaidDueDate: { $arrayElemAt: ['$oldest.dueDate', 0] },
  } },
];

const schema = new mongoose.Schema({
  name: String,
  balance: Number,
  oldestUnpaidDueDate: Date,
  bookingsPausedForDues: Boolean,
}, { autoCreate: false, autoIndex: false, versionKey: false });

const DuesOverview = mongoose.models.DuesOverview || mongoose.model('DuesOverview', schema, DUES_OVERVIEW_VIEW);
export default DuesOverview;

// Creates the view, or updates its pipeline when it already exists. Safe to call on every boot.
export const ensureDuesOverviewView = async (connection = mongoose.connection) => {
  const db = connection.db;
  const exists = (await db.listCollections({ name: DUES_OVERVIEW_VIEW }).toArray()).length > 0;
  if (exists) {
    await db.command({ collMod: DUES_OVERVIEW_VIEW, viewOn: 'labs', pipeline: duesOverviewPipeline() });
  } else {
    await db.createCollection(DUES_OVERVIEW_VIEW, { viewOn: 'labs', pipeline: duesOverviewPipeline() });
  }
};
