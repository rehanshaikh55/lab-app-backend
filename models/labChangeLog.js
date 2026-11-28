import mongoose from 'mongoose';

// Audit trail of owner edits to an APPROVED lab's identity and payout details (name, address,
// location, upiId, upiName). Those edits go live without re-review, so every change is recorded
// here and admins are told. Append-only: rows are never updated or deleted. Raw driver calls
// (LabChangeLog.collection.*) bypass these guards; do not use them outside tests.
const labChangeLogSchema = new mongoose.Schema({
  lab:       { type: mongoose.Schema.Types.ObjectId, ref: 'Lab', required: true },
  field:     { type: String, required: true },
  from:      { type: mongoose.Schema.Types.Mixed },
  to:        { type: mongoose.Schema.Types.Mixed },
  changedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
}, { timestamps: { createdAt: true, updatedAt: false } });

labChangeLogSchema.index({ lab: 1, createdAt: -1 });

const appendOnlyError = (what) => new Error(`LabChangeLog is append-only: ${what} is not allowed`);

const BLOCKED_QUERY_OPS = [
  'updateOne', 'updateMany', 'findOneAndUpdate', 'replaceOne', 'findOneAndReplace',
  'deleteOne', 'deleteMany', 'findOneAndDelete',
];

labChangeLogSchema.pre(BLOCKED_QUERY_OPS, { document: false, query: true }, function guardQuery() {
  throw appendOnlyError(this.op);
});

labChangeLogSchema.pre(['deleteOne', 'updateOne'], { document: true, query: false }, function guardDoc() {
  throw appendOnlyError('changing a saved row');
});

labChangeLogSchema.pre('save', function guardSave() {
  if (!this.isNew) throw appendOnlyError('changing a saved row');
});

export default mongoose.model('LabChangeLog', labChangeLogSchema);
