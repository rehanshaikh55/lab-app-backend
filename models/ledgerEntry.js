import mongoose from 'mongoose';

export const LEDGER_TYPES = [
  'BOOKING_EARNED', 'BOOKING_REVERSAL', 'KEPT_FEE_COMMISSION',
  'DUES_PAYMENT', 'ADJUSTMENT', 'PLAN_FEE', 'LISTING_FEE',
];

// At most one entry of each of these types per booking (enforced by a unique partial index),
// so a retried or concurrent transition can never double-charge a lab.
export const ONCE_PER_BOOKING_TYPES = ['BOOKING_EARNED', 'BOOKING_REVERSAL', 'KEPT_FEE_COMMISSION'];

// Append-only money ledger. amount is whole rupees: + = lab owes Labzy, − = credit to the lab.
// Lab balance = Σ amount. Entries are never edited or deleted; corrections are new entries.
const ledgerEntrySchema = new mongoose.Schema({
  lab:       { type: mongoose.Schema.Types.ObjectId, ref: 'Lab', required: true },
  booking:   { type: mongoose.Schema.Types.ObjectId, ref: 'Booking' },
  statement: { type: mongoose.Schema.Types.ObjectId, ref: 'Statement' }, // set once, when the week closes
  type:      { type: String, enum: LEDGER_TYPES, required: true },
  amount:    { type: Number, required: true },
  note:      { type: String },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  // Derived from `type` on create (never set by callers). true only for ONCE_PER_BOOKING_TYPES;
  // it exists so the unique index can use an equality partial filter, which every MongoDB
  // version supports (`$in` in partialFilterExpression needs 6.0+).
  oncePerBooking: { type: Boolean },
}, { timestamps: true });

ledgerEntrySchema.pre('validate', function markOncePerBooking() {
  if (this.isNew) this.oncePerBooking = ONCE_PER_BOOKING_TYPES.includes(this.type) ? true : undefined;
});

ledgerEntrySchema.index({ lab: 1, createdAt: 1 });
ledgerEntrySchema.index({ statement: 1 });
ledgerEntrySchema.index(
  { booking: 1, type: 1 },
  { unique: true, partialFilterExpression: { oncePerBooking: true } },
);

// ---- Append-only guard -------------------------------------------------------------------
// The one permitted change is attaching an entry to its weekly statement, once: a query update
// whose only field is `statement` (Mongoose's own `updatedAt` is tolerated) AND whose filter
// requires `statement: null` (or `{ $exists: false }`), so an already-statemented entry can never
// be moved. Everything else — other field updates, replaces, deletes, document saves that change
// any field — throws. Raw driver calls (LedgerEntry.collection.*) and bulkWrite bypass Mongoose
// middleware; do not use them on this collection outside tests.
const MUTABLE_FIELDS = new Set(['statement', 'updatedAt']);
const appendOnlyError = (what) => new Error(`LedgerEntry is append-only: ${what} is not allowed`);

const isStatementOnlyUpdate = (update) => {
  if (!update || Array.isArray(update)) return false;
  const fields = [];
  for (const [key, value] of Object.entries(update)) {
    if (key === '$set') fields.push(...Object.keys(value || {}));
    // Mongoose timestamps always add $setOnInsert.createdAt; harmless without upsert (refused below).
    else if (key === '$setOnInsert' && Object.keys(value || {}).every((f) => f === 'createdAt')) continue;
    else if (key.startsWith('$')) return false;
    else fields.push(key);
  }
  return fields.includes('statement') && fields.every((f) => MUTABLE_FIELDS.has(f));
};

// The filter must pin `statement` to unset at the top level (not inside $or/$and).
const filterRequiresNoStatement = (filter) => {
  const cond = filter?.statement;
  if (cond === null) return true;
  if (cond && typeof cond === 'object' && !(cond instanceof mongoose.Types.ObjectId)) {
    const keys = Object.keys(cond);
    if (keys.length !== 1) return false;
    if (keys[0] === '$exists') return cond.$exists === false;
    if (keys[0] === '$eq') return cond.$eq === null;
  }
  return false;
};

const UPDATE_OPS = ['updateOne', 'updateMany', 'findOneAndUpdate'];
const BLOCKED_OPS = ['replaceOne', 'findOneAndReplace', 'deleteOne', 'deleteMany', 'findOneAndDelete'];

ledgerEntrySchema.pre(UPDATE_OPS, { document: false, query: true }, function guardUpdate() {
  if (this.getOptions().upsert || !isStatementOnlyUpdate(this.getUpdate())) {
    throw appendOnlyError(this.op);
  }
  if (!filterRequiresNoStatement(this.getFilter())) {
    throw appendOnlyError(`${this.op} of statement without a { statement: null } filter (statement is set once)`);
  }
});

ledgerEntrySchema.pre(BLOCKED_OPS, { document: false, query: true }, function guardDelete() {
  throw appendOnlyError(this.op);
});

ledgerEntrySchema.pre('deleteOne', { document: true, query: false }, function guardDocDelete() {
  throw appendOnlyError('deleteOne');
});

ledgerEntrySchema.pre('save', function guardSave() {
  if (this.isNew) return;
  // Statements are attached only through the filtered query update above, never via save().
  const changed = this.modifiedPaths().filter((p) => p !== 'updatedAt');
  if (changed.length) throw appendOnlyError(`changing ${changed.join(', ')}`);
});

export default mongoose.model('LedgerEntry', ledgerEntrySchema);
