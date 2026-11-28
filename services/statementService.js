import mongoose from 'mongoose';
import PDFDocument from 'pdfkit';
import { storage } from '../integrations/storage/storage.js';
import Booking from '../models/booking.js';
import Lab from '../models/lab.js';
import LedgerEntry from '../models/ledgerEntry.js';
import Statement from '../models/statement.js';
import { getPlatformSettings } from './platformSettingsService.js';
import { applyLedgerForTransition } from './ledgerService.js';
import { notify, emailUser } from './notificationService.js';
import { DomainError, Errors } from '../common/errors.js';
import { istIsoWeek, lastEndedIstWeek, formatIstDate, WEEK_MS } from './_shared/dues.js';

// Weekly "Statement of dues" (spec §6.2). Money is whole rupees. Owner-facing output carries
// patient pays / you earn / due to Labzy — never commission, commissionRate or owedToLabzy fields.

const idOf = (ref) => ref?._id ?? ref;
const consoleLog = { info: console.log, warn: console.warn, error: console.error };

export const statementCode = ({ lab, periodStart }) => {
  const { year, week } = istIsoWeek(periodStart);
  return `STM-${year}${String(week).padStart(2, '0')}-${String(idOf(lab)).slice(-4)}`;
};

export const buildUpiLink = ({ upiId, payeeName, amount, note }) =>
  `upi://pay?pa=${encodeURIComponent(upiId)}&pn=${encodeURIComponent(payeeName)}`
  + `&am=${encodeURIComponent(Number(amount).toFixed(2))}&cu=INR&tn=${encodeURIComponent(note)}`;

// ---- Reconciliation sweep --------------------------------------------------------------------
// The ledger write after a status transition is best-effort (a failure is logged, the transition
// stands). Before closing a week, recover entries the hook missed. Both writes are idempotent
// (unique {booking, type} index), so concurrent sweeps are safe. Recovered entries are created now.
const EARNING_STATUSES = ['COLLECTED', 'PROCESSING', 'COMPLETED'];

// Priced bookings matching `match` whose ledger entry types satisfy `typeCond` (applied to the
// array of their entries' types: `$ne` = none of them is that type).
const bookingsMissing = (match, typeCond) => Booking.aggregate([
  { $match: { ...match, 'pricing.owedToLabzy': { $ne: null } } },
  { $lookup: { from: LedgerEntry.collection.name, localField: '_id', foreignField: 'booking', as: 'entries' } },
  { $match: { 'entries.type': typeCond } },
  { $project: { entries: 0 } },
]);

export const reconcileLedger = async ({ log = consoleLog } = {}) => {
  let recovered = 0;
  const missingEarned = await bookingsMissing({ status: { $in: EARNING_STATUSES } }, { $ne: 'BOOKING_EARNED' });
  for (const booking of missingEarned) {
    await applyLedgerForTransition({ booking, fromStatus: 'CONFIRMED', toStatus: 'COLLECTED' });
    log.warn(`ledger reconcile: recovered BOOKING_EARNED for booking ${booking._id}`);
    recovered += 1;
  }
  const missingReversal = await bookingsMissing({ status: 'CANCELLED' }, { $eq: 'BOOKING_EARNED', $ne: 'BOOKING_REVERSAL' });
  for (const booking of missingReversal) {
    await applyLedgerForTransition({ booking, fromStatus: 'COLLECTED', toStatus: 'CANCELLED' });
    log.warn(`ledger reconcile: recovered BOOKING_REVERSAL for booking ${booking._id}`);
    recovered += 1;
  }
  return recovered;
};

// ---- Lines (owner-safe) ----------------------------------------------------------------------
// One line per attached entry. Booking entries show the booking's pricing snapshot (signed:
// a reversal shows negative amounts); entries without a booking show their note.
const lineFor = (entry) => {
  const b = entry.booking;
  const base = { date: entry.createdAt, bookingCode: null, patientPays: null, youEarn: null,
    dueToLabzy: entry.amount, note: entry.note ?? null };
  if (!b?.pricing || b.pricing.patientPays == null) return base;
  const bookingCode = b.code || String(b._id);
  if (entry.type === 'BOOKING_EARNED') {
    return { ...base, bookingCode, patientPays: b.pricing.patientPays, youEarn: b.pricing.labEarns };
  }
  if (entry.type === 'BOOKING_REVERSAL') {
    return { ...base, bookingCode, patientPays: -b.pricing.patientPays, youEarn: -b.pricing.labEarns };
  }
  if (entry.type === 'KEPT_FEE_COMMISSION') {
    const fee = b.collectedPayment?.amount ?? 0;
    return { ...base, bookingCode, patientPays: fee, youEarn: fee - entry.amount };
  }
  return { ...base, bookingCode };
};

const attachedEntries = (statementId) => LedgerEntry.find({ statement: statementId })
  .sort({ createdAt: 1, _id: 1 })
  .populate({ path: 'booking', select: 'code pricing.patientPays pricing.labEarns collectedPayment.amount' })
  .lean();

export const getStatementLines = async (statementId) => (await attachedEntries(statementId)).map(lineFor);

const computeFromEntries = (entries) => {
  const totals = { bookings: 0, collectedFromPatients: 0, labEarned: 0, dueToLabzy: 0 };
  let periodNet = 0;
  let net = 0;
  for (const e of entries) {
    net += e.amount;
    if (e.type === 'DUES_PAYMENT') continue;
    periodNet += e.amount;
    if (e.type === 'BOOKING_EARNED') totals.bookings += 1;
    const line = lineFor(e);
    totals.collectedFromPatients += line.patientPays ?? 0;
    totals.labEarned += line.youEarn ?? 0;
  }
  totals.dueToLabzy = periodNet;
  return { totals, periodNet, net };
};

// ---- PDF -------------------------------------------------------------------------------------
const rupees = (n) => (n == null ? '' : `${n < 0 ? '-' : ''}Rs ${Math.abs(n).toLocaleString('en-IN')}`);

export const renderStatementPdf = async ({ statement, lab, lines }) => {
  const doc = new PDFDocument({ size: 'A4', margin: 40, info: { Title: 'Statement of dues', Author: 'Labzy' } });
  const chunks = [];
  doc.on('data', (c) => chunks.push(c));
  const done = new Promise((resolve, reject) => { doc.on('end', resolve); doc.on('error', reject); });

  const periodTo = new Date(new Date(statement.periodEnd).getTime() - 1);
  doc.fontSize(18).text('Statement of dues', { align: 'right' }).moveDown(0.5);
  doc.fontSize(10)
    .text(`Statement: ${statement.code}`)
    .text(`Lab: ${lab?.name ?? ''}`)
    .text(`Period: ${formatIstDate(statement.periodStart)} to ${formatIstDate(periodTo)} (IST)`)
    .text(`Due date: ${formatIstDate(statement.dueDate)}`)
    .moveDown();

  const cols = [
    { label: 'Date', x: 40, w: 80 },
    { label: 'Booking code', x: 120, w: 140 },
    { label: 'Patient pays', x: 260, w: 95, align: 'right' },
    { label: 'You earn', x: 355, w: 95, align: 'right' },
    { label: 'Due to Labzy', x: 450, w: 100, align: 'right' },
  ];
  const row = (values, bold = false) => {
    if (doc.y > 760) doc.addPage();
    const y = doc.y;
    doc.font(bold ? 'Helvetica-Bold' : 'Helvetica');
    cols.forEach((c, i) => doc.text(values[i], c.x, y, { width: c.w, align: c.align || 'left' }));
    doc.x = 40;
    doc.moveDown(0.3);
  };
  row(cols.map((c) => c.label), true);
  for (const l of lines) {
    row([formatIstDate(l.date), l.bookingCode ?? (l.note || ''), rupees(l.patientPays), rupees(l.youEarn), rupees(l.dueToLabzy)]);
  }
  doc.moveDown();
  const t = statement.totals || {};
  row(['Totals', `${t.bookings ?? 0} bookings`, rupees(t.collectedFromPatients ?? 0), rupees(t.labEarned ?? 0), rupees(t.dueToLabzy ?? 0)], true);
  doc.moveDown().font('Helvetica').fontSize(10)
    .text(`Opening balance: ${rupees(statement.openingBalance)}`)
    .text(`This week: ${rupees(statement.periodNet)}`)
    .font('Helvetica-Bold')
    .text(`Closing balance (due to Labzy): ${rupees(statement.closingBalance)}`)
    .font('Helvetica');
  if (statement.closingBalance > 0 && statement.paymentLink) {
    doc.moveDown().text(`Pay by UPI: ${statement.paymentLink}`);
  } else if (statement.closingBalance <= 0) {
    doc.moveDown().text('Nothing to pay this week.');
  }
  doc.end();
  await done;
  return Buffer.concat(chunks);
};

// Renders and stores the PDF; on any failure logs and returns null (statement stays valid, the
// PDF can be regenerated later). Returns the storage path, never a public URL.
export const generateStatementPdf = async ({ statement, lab, log = consoleLog }) => {
  try {
    const buffer = await renderStatementPdf({ statement, lab, lines: await getStatementLines(statement._id) });
    const path = `statements/${idOf(statement.lab)}/${statement._id}.pdf`;
    await storage.uploadBuffer(buffer, path, 'application/pdf');
    await Statement.updateOne({ _id: statement._id }, { $set: { pdfUri: path } });
    return path;
  } catch (err) {
    log.error(`statement ${statement._id}: PDF generation/upload failed, pdfUri left null: ${err.message}`);
    return null;
  }
};

const notifyOwner = async ({ statement, lab, log }) => {
  try {
    if (!lab?.owner) return;
    const amountText = statement.closingBalance > 0
      ? `₹${statement.closingBalance} due to Labzy by ${formatIstDate(statement.dueDate)}.`
      : 'Nothing to pay this week.';
    const body = `Your Statement of dues ${statement.code} is ready. ${amountText}`;
    await notify({
      userId: lab.owner, event: 'STATEMENT_READY', title: 'Statement of dues ready', body,
      data: { statementId: String(statement._id), labId: String(lab._id) },
    });
    await emailUser({ userId: lab.owner, subject: `Labzy Statement of dues ${statement.code}`, text: body });
  } catch (err) {
    log.error(`statement ${statement._id}: owner notification failed: ${err.message}`);
  }
};

// ---- Closing ---------------------------------------------------------------------------------

// Attaches the lab's un-statemented entries (createdAt < periodEnd) to the statement and
// computes its money fields from exactly the attached set. Idempotent; only the caller that
// flips closedAt from null gets the document back (and does the PDF + notification).
const finalizeStatement = async ({ statement, log }) => {
  const labId = idOf(statement.lab);
  await LedgerEntry.updateMany(
    { lab: labId, statement: null, createdAt: { $lt: statement.periodEnd } },
    { $set: { statement: statement._id } },
  );
  const entries = await attachedEntries(statement._id);
  const { totals, periodNet, net } = computeFromEntries(entries);

  const [prior] = await LedgerEntry.aggregate([
    { $match: { lab: labId, statement: { $nin: [null, statement._id] } } },
    { $group: { _id: null, sum: { $sum: '$amount' } } },
  ]);
  const openingBalance = prior?.sum ?? 0;
  const closingBalance = openingBalance + net;

  let paymentLink = null;
  if (closingBalance > 0) {
    const settings = await getPlatformSettings();
    if (settings.labzyUpiId) {
      paymentLink = buildUpiLink({ upiId: settings.labzyUpiId, payeeName: settings.labzyUpiName || 'Labzy',
        amount: closingBalance, note: statement.code });
    } else {
      log.warn(`statement ${statement.code}: PlatformSettings.labzyUpiId is not set, no payment link`);
    }
  }

  return Statement.findOneAndUpdate(
    { _id: statement._id, closedAt: null },
    { $set: {
      totals, periodNet, openingBalance, closingBalance, paymentLink,
      status: closingBalance > 0 ? 'OPEN' : 'PAID', closedAt: new Date(),
    } },
    { new: true },
  );
};

export const closeWeekForLab = async ({ lab, periodStart, periodEnd, log = consoleLog }) => {
  const labId = idOf(lab);
  if (!(await LedgerEntry.exists({ lab: labId, createdAt: { $lt: periodEnd } }))) return null;

  let statement = await Statement.findOne({ lab: labId, periodStart });
  if (statement?.closedAt) return null; // already closed
  if (!statement) {
    try {
      statement = await Statement.create({
        lab: labId, code: statementCode({ lab: labId, periodStart }), periodStart, periodEnd,
        dueDate: new Date(periodEnd.getTime() + WEEK_MS),
      });
    } catch (err) {
      if (err?.code === 11000) return null; // another run is closing (or closed) this week
      throw err;
    }
  }

  const closed = await finalizeStatement({ statement, log });
  if (!closed) return null; // a concurrent run finished it first
  log.info(`statement ${closed.code} closed for lab ${labId}: closing balance ${closed.closingBalance}`);

  const labDoc = lab?.owner ? lab : await Lab.findById(labId).select('name owner').lean();
  const pdfUri = await generateStatementPdf({ statement: closed, lab: labDoc, log });
  if (pdfUri) closed.pdfUri = pdfUri;
  await notifyOwner({ statement: closed, lab: labDoc, log });
  return closed;
};

// Labs that have ledger entries before `end` but no finished statement for the week.
const labsNeedingStatement = async ({ start, end }) => {
  const [labs, closed] = await Promise.all([
    LedgerEntry.distinct('lab', { createdAt: { $lt: end } }),
    Statement.distinct('lab', { periodStart: start, closedAt: { $ne: null } }),
  ]);
  const done = new Set(closed.map(String));
  return labs.filter((l) => !done.has(String(l)));
};

// Closes the last fully-ended IST week for every lab with entries. Cheap no-op when every such
// lab already has a statement for that week (the scheduler calls this hourly).
export const runWeeklyStatements = async ({ now = new Date(), log = consoleLog } = {}) => {
  const week = lastEndedIstWeek(now);
  if ((await labsNeedingStatement(week)).length === 0) return { closed: 0, recovered: 0, periodStart: week.start };

  const recovered = await reconcileLedger({ log });
  const labIds = await labsNeedingStatement(week);
  const labs = await Lab.find({ _id: { $in: labIds } }).select('name owner').lean();
  let closed = 0;
  for (const lab of labs) {
    try {
      if (await closeWeekForLab({ lab, periodStart: week.start, periodEnd: week.end, log })) closed += 1;
    } catch (err) {
      log.error(`weekly statement for lab ${lab._id} failed: ${err.message}`);
    }
  }
  log.info(`weekly statements: closed ${closed} for week starting ${week.start.toISOString()}, recovered ${recovered} ledger entries`);
  return { closed, recovered, periodStart: week.start };
};

// ---- Owner payment claim ---------------------------------------------------------------------
// Records the owner's claim (amount + UTR) on a statement; Labzy confirms it later (Task 8 turns
// a confirmed claim into a DUES_PAYMENT entry). One claim at a time per statement.
export const markStatementPaid = async ({ lab, statementId, amount, utr }) => {
  const instance = `/partner/statements/${statementId}/mark-paid`;
  const labId = idOf(lab);
  if (!mongoose.isValidObjectId(statementId)) throw Errors.NOT_FOUND('Statement', instance);
  const updated = await Statement.findOneAndUpdate(
    { _id: statementId, lab: labId, closedAt: { $ne: null }, status: { $in: ['OPEN', 'PART_PAID', 'OVERDUE'] }, pendingPayment: null },
    { $set: { pendingPayment: { amount, utr, at: new Date() } } },
    { new: true },
  );
  if (updated) return updated;
  const existing = await Statement.findOne({ _id: statementId, lab: labId, closedAt: { $ne: null } }).lean();
  if (!existing) throw Errors.NOT_FOUND('Statement', instance);
  if (existing.pendingPayment) {
    throw new DomainError('PAYMENT_ALREADY_PENDING', 409, 'A payment is already awaiting confirmation for this statement', instance);
  }
  throw Errors.CONFLICT('This statement has nothing left to pay');
};
