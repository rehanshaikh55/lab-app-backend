import mongoose from 'mongoose';
import PDFDocument from 'pdfkit';
import { discardUpload, storage } from '../integrations/storage/storage.js';
import Booking from '../models/booking.js';
import Lab from '../models/lab.js';
import LedgerEntry from '../models/ledgerEntry.js';
import Statement from '../models/statement.js';
import { getPlatformSettings } from './platformSettingsService.js';
import { applyLedgerForTransition } from './ledgerService.js';
import { notify, emailUser } from './notificationService.js';
import { istIsoWeek, lastEndedIstWeek, formatIstDate, allocateDues, WEEK_MS } from './_shared/dues.js';
import { Errors, DomainError } from '../common/errors.js';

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
// One line per attached entry, with a `kind`:
// - BOOKING (BOOKING_EARNED / BOOKING_REVERSAL): date, booking code, patient pays, you earn from the
//   booking's pricing snapshot (a reversal is negative). No per-booking Due to Labzy (spec 6.1):
//   the key is absent, and the PDF leaves that cell blank.
// - FEE (KEPT_FEE_COMMISSION, "Cancellation fee kept"), ADJUSTMENT, PAYMENT (DUES_PAYMENT), and any
//   other type: their own amount in Due to Labzy, with the note.
const KIND_BY_TYPE = { DUES_PAYMENT: 'PAYMENT', KEPT_FEE_COMMISSION: 'FEE', ADJUSTMENT: 'ADJUSTMENT' };
const BOOKING_TYPES = ['BOOKING_EARNED', 'BOOKING_REVERSAL'];

const lineFor = (entry) => {
  const b = entry.booking;
  const bookingCode = b ? (b.code || String(b._id)) : null;
  if (BOOKING_TYPES.includes(entry.type) && b?.pricing?.patientPays != null) {
    const sign = entry.type === 'BOOKING_REVERSAL' ? -1 : 1;
    return { kind: 'BOOKING', date: entry.createdAt, bookingCode,
      patientPays: sign * b.pricing.patientPays, youEarn: sign * b.pricing.labEarns, note: entry.note ?? null };
  }
  return {
    kind: KIND_BY_TYPE[entry.type] || 'OTHER', date: entry.createdAt, bookingCode,
    patientPays: null, youEarn: null, dueToLabzy: entry.amount,
    note: entry.type === 'KEPT_FEE_COMMISSION' ? 'Cancellation fee kept' : (entry.note ?? null),
  };
};

const attachedEntries = (statementId) => LedgerEntry.find({ statement: statementId })
  .sort({ createdAt: 1, _id: 1 })
  .populate({ path: 'booking', select: 'code pricing.patientPays pricing.labEarns' })
  .lean();

export const getStatementLines = async (statementId) => (await attachedEntries(statementId)).map(lineFor);

// Balance block: Opening + This week + Payments received = Closing.
export const statementSummary = (statement) => ({
  openingBalance: statement.openingBalance,
  thisWeek: statement.periodNet,
  paymentsReceived: statement.closingBalance - statement.openingBalance - statement.periodNet,
  closingBalance: statement.closingBalance,
  ...(statement.waivedAmount > 0 ? { waived: statement.waivedAmount } : {}), // shown on its own line, not as a payment
});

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
  // Table: activity lines (payments are listed in the balance block). Its totals row is
  // statement.totals, whose Due to Labzy (= periodNet) also covers the booking rows, whose
  // per-booking cell is blank.
  row(cols.map((c) => c.label), true);
  const activity = lines.filter((l) => l.kind !== 'PAYMENT');
  for (const l of activity) {
    const label = l.kind === 'BOOKING' ? l.bookingCode : [l.note, l.bookingCode].filter(Boolean).join(' - ');
    row([formatIstDate(l.date), label, rupees(l.patientPays), rupees(l.youEarn), l.kind === 'BOOKING' ? '' : rupees(l.dueToLabzy)]);
  }
  doc.moveDown();
  const t = statement.totals || {};
  row(['Totals', `${t.bookings ?? 0} bookings`, rupees(t.collectedFromPatients ?? 0), rupees(t.labEarned ?? 0), rupees(t.dueToLabzy ?? 0)], true);

  const sum = statementSummary(statement);
  doc.moveDown().font('Helvetica').fontSize(10)
    .text(`Opening balance: ${rupees(sum.openingBalance)}`)
    .text(`This week: ${rupees(sum.thisWeek)}`)
    .text(`Payments received: ${rupees(sum.paymentsReceived)}`);
  if (sum.waived) doc.text(`Waived by Labzy: ${rupees(sum.waived)}`);
  for (const p of lines.filter((l) => l.kind === 'PAYMENT')) {
    doc.text(`    ${formatIstDate(p.date)}  ${p.note ?? ''}  ${rupees(p.dueToLabzy)}`);
  }
  doc.font('Helvetica-Bold')
    .text(`Closing balance (due to Labzy): ${rupees(sum.closingBalance)}`)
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
  if (statement.pdfUri) return statement.pdfUri;
  const path = `statements/${idOf(statement.lab)}/${statement._id}-${new mongoose.Types.ObjectId()}.pdf`;
  try {
    const buffer = await renderStatementPdf({ statement, lab, lines: await getStatementLines(statement._id) });
    await storage.uploadBuffer(buffer, path, 'application/pdf');
    const result = await Statement.updateOne({ _id: statement._id, pdfUri: null }, { $set: { pdfUri: path } })
      .catch(async (err) => {
        await discardUpload(path);
        throw err;
      });
    if (result.matchedCount) return path;
    await discardUpload(path);
    const saved = await Statement.findById(statement._id).select('pdfUri').lean();
    return saved?.pdfUri ?? null;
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

// Finishes a statement (attach + compute), then, only for the run that finished it, the PDF and
// the owner notification. Returns the finished statement, or null if another run finished it.
const finishStatement = async ({ statement, lab, log }) => {
  const closed = await finalizeStatement({ statement, log });
  if (!closed) return null;
  const labId = idOf(statement.lab);
  log.info(`statement ${closed.code} closed for lab ${labId}: closing balance ${closed.closingBalance}`);
  const labDoc = lab?.owner ? lab : await Lab.findById(labId).select('name owner').lean();
  const pdfUri = await generateStatementPdf({ statement: closed, lab: labDoc, log });
  if (pdfUri) closed.pdfUri = pdfUri;
  await notifyOwner({ statement: closed, lab: labDoc, log });
  return closed;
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
  return finishStatement({ statement, lab, log });
};

// Finishes statements left mid-close (closedAt null) by a crash, for any week before `before`,
// oldest first, so each opening balance builds on the earlier ones. Safe alongside a concurrent
// run: only one finalize wins per statement.
export const finishPendingStatements = async ({ before, log = consoleLog } = {}) => {
  const pending = await Statement.find({ closedAt: null, ...(before ? { periodStart: { $lt: before } } : {}) })
    .sort({ periodStart: 1, _id: 1 });
  let finished = 0;
  for (const statement of pending) {
    try {
      if (await finishStatement({ statement, log })) finished += 1;
    } catch (err) {
      log.error(`finishing pending statement ${statement._id} failed: ${err.message}`);
    }
  }
  return finished;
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
  const hasPending = await Statement.exists({ closedAt: null, periodStart: { $lt: week.start } });
  if (!hasPending && (await labsNeedingStatement(week)).length === 0) {
    return { closed: 0, recovered: 0, periodStart: week.start };
  }

  // Older weeks left mid-close first (a pending statement for the last ended week itself is
  // resumed by closeWeekForLab below), so the new week's opening balances are right.
  let closed = await finishPendingStatements({ before: week.start, log });
  const recovered = await reconcileLedger({ log });
  const labIds = await labsNeedingStatement(week);
  const labs = await Lab.find({ _id: { $in: labIds } }).select('name owner').lean();
  for (const lab of labs) {
    try {
      if (await closeWeekForLab({ lab, periodStart: week.start, periodEnd: week.end, log })) closed += 1;
    } catch (err) {
      log.error(`weekly statement for lab ${lab._id} failed: ${err.message}`);
    }
  }
  log.info(`weekly statements: closed ${closed} (week starting ${week.start.toISOString()} and any pending), recovered ${recovered} ledger entries`);
  return { closed, recovered, periodStart: week.start };
};

// ---- Dues: mark paid, allocation, auto-pause -----------------------------------------------------

// What the owner sees: a reported-but-unconfirmed payment shows as PENDING_CONFIRMATION.
export const statementDisplayStatus = (statement) =>
  (statement.pendingPayment != null && !['PAID', 'WAIVED'].includes(statement.status) ? 'PENDING_CONFIRMATION' : statement.status);

const UTR_RE = /^[A-Za-z0-9]{6,30}$/;
const UNPAID_STATUSES = ['OPEN', 'PART_PAID', 'OVERDUE'];

// Owner says "I paid": records the claim on the statement. Money only moves once an admin confirms
// (confirmDuesPayment). One claim at a time per statement.
export const markStatementPaid = async ({ lab, statementId, amount, utr }) => {
  const instance = `/partner/statements/${statementId}/mark-paid`;
  const trimmedUtr = typeof utr === 'string' ? utr.trim() : '';
  if (!Number.isInteger(amount) || amount <= 0) throw Errors.VALIDATION_ERROR('amount must be a whole number of rupees greater than 0');
  if (!UTR_RE.test(trimmedUtr)) throw Errors.VALIDATION_ERROR('utr must be 6 to 30 letters or digits');
  if (!mongoose.isValidObjectId(statementId)) throw Errors.NOT_FOUND('Statement', instance);

  const labId = idOf(lab);
  const updated = await Statement.findOneAndUpdate(
    { _id: statementId, lab: labId, closedAt: { $ne: null }, status: { $nin: ['PAID', 'WAIVED'] }, pendingPayment: null },
    { $set: { pendingPayment: { amount, utr: trimmedUtr, at: new Date() } } },
    { new: true },
  );
  if (updated) return updated;

  const existing = await Statement.findOne({ _id: statementId, lab: labId, closedAt: { $ne: null } }).lean();
  if (!existing) throw Errors.NOT_FOUND('Statement', instance);
  if (existing.status === 'PAID' || existing.status === 'WAIVED') {
    throw Errors.CONFLICT(`This statement is already ${existing.status.toLowerCase()}`);
  }
  throw new DomainError('PAYMENT_ALREADY_PENDING', 409, 'A payment on this statement is already awaiting confirmation', instance);
};

const tellOwnerQuietly = async ({ lab, event, title, body, log }) => {
  try {
    await notify({ userId: lab.owner, event, title, body, data: { labId: String(lab._id) } });
  } catch (err) {
    log.error(`dues: ${event} notification for lab ${lab._id} failed: ${err.message}`);
  }
};

// The inputs a recompute depends on besides the statements' own amounts: confirmed payments and
// waivers. Read at the start and again just before writing, to catch a concurrent confirm / waive.
const duesFingerprint = async (labId) => {
  const [[pay], waived] = await Promise.all([
    LedgerEntry.aggregate([{ $match: { lab: labId, type: 'DUES_PAYMENT' } }, { $group: { _id: null, sum: { $sum: '$amount' }, count: { $sum: 1 } } }]),
    Statement.countDocuments({ lab: labId, status: 'WAIVED' }),
  ]);
  return { sum: pay?.sum ?? 0, count: pay?.count ?? 0, waived };
};
const sameFingerprint = (a, b) => a.sum === b.sum && a.count === b.count && a.waived === b.waived;
const MAX_RECOMPUTE_ATTEMPTS = 3;

// Re-derives every closed statement's paid amount and status from the ledger (FIFO), then
// pauses or unpauses the lab. Safe to run any time and repeatedly: it only $sets status/amountPaid
// (never touching pendingPayment) on statements that are not WAIVED. An unexpired
// `duesPauseOverrideUntil` forces the lab live. If a payment or waiver lands between reading the
// inputs and writing, the result is stale: nothing is written and it recomputes (bounded retries),
// so a stale "overdue" can never re-pause a lab that has just paid. Returns { pause, paused }.
export const recomputeLabDues = async (labId, now = new Date(), { log = consoleLog } = {}) => {
  const id = new mongoose.Types.ObjectId(String(idOf(labId)));
  for (let attempt = 1; attempt <= MAX_RECOMPUTE_ATTEMPTS; attempt += 1) {
    const [statements, fingerprint, settings] = await Promise.all([
      Statement.find({ lab: id, closedAt: { $ne: null } }).sort({ periodStart: 1 }).lean(),
      duesFingerprint(id),
      getPlatformSettings(),
    ]);
    const { updates, pause } = allocateDues({
      statements: statements.map((s) => ({ id: s._id, periodStart: s.periodStart, periodNet: s.periodNet, dueDate: s.dueDate, status: s.status })),
      paymentsTotal: -fingerprint.sum, now, graceDays: settings.duesGraceDays ?? 14,
    });

    const lab = await Lab.findById(id);
    if (!lab) return { pause, paused: false };
    if (!sameFingerprint(fingerprint, await duesFingerprint(id))) {
      log.warn(`dues recompute for lab ${id}: payments changed mid-run, retrying (${attempt}/${MAX_RECOMPUTE_ATTEMPTS})`);
      continue;
    }

    const before = new Map(statements.map((s) => [String(s._id), s]));
    for (const u of updates) {
      const old = before.get(String(u.id));
      if (old.status === u.status && old.amountPaid === u.amountPaid) continue;
      await Statement.updateOne({ _id: u.id, status: { $ne: 'WAIVED' } }, { $set: { status: u.status, amountPaid: u.amountPaid } });
    }
    const overridden = lab.duesPauseOverrideUntil && lab.duesPauseOverrideUntil > now;
    const shouldPause = pause && !overridden;
    if (lab.bookingsPausedForDues !== shouldPause) {
      // A document save (not updateOne) so the lab's visibility hook runs when it becomes public again.
      lab.bookingsPausedForDues = shouldPause;
      await lab.save();
      await tellOwnerQuietly(shouldPause ? {
        lab, log, event: 'BOOKINGS_PAUSED_FOR_DUES', title: 'Bookings paused',
        body: `${lab.name} is hidden from patients until your overdue Labzy dues are paid.`,
      } : {
        lab, log, event: 'BOOKINGS_RESUMED', title: 'Bookings resumed',
        body: `${lab.name} is visible to patients again.`,
      });
    }
    return { pause, paused: shouldPause };
  }
  // Payments kept changing; whoever made the last change recomputes after it, so leave the state alone.
  log.warn(`dues recompute for lab ${id}: gave up after ${MAX_RECOMPUTE_ATTEMPTS} attempts, left unchanged`);
  return { pause: null, paused: null };
};

// Daily: recompute every lab that has an unpaid closed statement (so a lab crosses the grace
// threshold even when nothing else touches it) plus every lab currently paused (so one whose
// statements are all PAID/WAIVED is unpaused). A failing lab is logged, never aborts the loop.
export const runDuesEnforcement = async ({ now = new Date(), log = consoleLog } = {}) => {
  const [unpaid, paused] = await Promise.all([
    Statement.distinct('lab', { closedAt: { $ne: null }, status: { $in: UNPAID_STATUSES } }),
    Lab.find({ bookingsPausedForDues: true }).distinct('_id'),
  ]);
  const labIds = [...new Map([...unpaid, ...paused].map((l) => [String(l), l])).values()];
  let processed = 0;
  let failed = 0;
  for (const labId of labIds) {
    try {
      await recomputeLabDues(labId, now, { log });
      processed += 1;
    } catch (err) {
      failed += 1;
      log.error(`dues enforcement for lab ${labId} failed: ${err.message}`);
    }
  }
  log.info(`dues enforcement: ${processed} labs recomputed, ${failed} failed`);
  return { processed, failed };
};
