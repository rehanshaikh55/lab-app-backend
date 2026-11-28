import mongoose from 'mongoose';

export const STATEMENT_STATUSES = ['OPEN', 'PART_PAID', 'PAID', 'OVERDUE', 'WAIVED'];

// Weekly "Statement of dues" for one lab (never a tax invoice). Money is whole rupees.
// Owner-facing: it carries totals only — never per-booking commission / owedToLabzy.
const pendingPaymentSchema = new mongoose.Schema({
  amount: { type: Number, required: true },
  utr:    { type: String },
  at:     { type: Date },
}, { _id: false });

const statementSchema = new mongoose.Schema({
  lab:         { type: mongoose.Schema.Types.ObjectId, ref: 'Lab', required: true },
  code:        { type: String, required: true },        // STM-YYYYWW-<last 4 of lab id>
  periodStart: { type: Date, required: true },           // Monday 00:00 IST
  periodEnd:   { type: Date, required: true },           // next Monday 00:00 IST (exclusive)
  // Σ attached entries other than DUES_PAYMENT (what the lab's activity added this period).
  periodNet:      { type: Number, default: 0 },
  openingBalance: { type: Number, default: 0 },
  closingBalance: { type: Number, default: 0 },          // opening + Σ all attached entries
  totals: {
    bookings:              { type: Number, default: 0 },
    collectedFromPatients: { type: Number, default: 0 },
    labEarned:             { type: Number, default: 0 },
    dueToLabzy:            { type: Number, default: 0 },
  },
  amountPaid:     { type: Number, default: 0 },
  waivedAmount:   { type: Number, default: 0 },          // set when an admin waives the statement (its ADJUSTMENT credit)
  dueDate:        { type: Date, required: true },        // periodEnd + 7 days
  status:         { type: String, enum: STATEMENT_STATUSES, default: 'OPEN' },
  pendingPayment: { type: pendingPaymentSchema, default: null },
  paymentLink:    { type: String, default: null },       // upi://pay?… only when closingBalance > 0
  pdfUri:         { type: String, default: null },       // storage path, not a public URL
  // Set once totals are computed from the attached entries. A statement left null here by a crash
  // mid-close is finished by the next job run.
  closedAt:       { type: Date, default: null },
}, { timestamps: true });

// One statement per lab per week: a second job run (restart, second instance) cannot duplicate it.
statementSchema.index({ lab: 1, periodStart: 1 }, { unique: true });
statementSchema.index({ closedAt: 1, periodStart: 1 }); // pending-close lookups and the hourly no-op check

export default mongoose.model('Statement', statementSchema);
