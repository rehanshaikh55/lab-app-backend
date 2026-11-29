import mongoose from 'mongoose';
import Lab from '../models/lab.js';
import LedgerEntry from '../models/ledgerEntry.js';
import Statement from '../models/statement.js';
import { DomainError, Errors } from '../common/errors.js';
import { storage } from '../integrations/storage/storage.js';
import { getPartnerLab } from './partnerLabService.js';
import { getLabBalance } from './ledgerService.js';
import { getPlatformSettings } from './platformSettingsService.js';
import { generateStatementPdf } from './statementService.js';
import { istWeekBounds } from './_shared/dues.js';

// Owner-facing earnings (spec 6.1). Booking rows show date, booking code, patientPays and
// labEarns; non-booking rows (dues payments, adjustments, kept-fee commission) show their amount
// as dueToLabzy. Commission, commissionRate, owedToLabzy and a per-booking dueToLabzy are never
// returned.

const UNPAID_STATUSES = ['OPEN', 'PART_PAID', 'OVERDUE'];
const BOOKING_POPULATE = { path: 'booking', select: 'code pricing.patientPays pricing.labEarns' };

const hasSnapshot = (b) => b?.pricing?.patientPays != null;
const KEPT_FEE_LABEL = 'Cancellation fee kept';

// Owner-safe ledger row (a reversal shows negative amounts).
export const toLedgerRow = (entry) => {
  const b = entry.booking;
  const row = {
    _id: entry._id, type: entry.type, createdAt: entry.createdAt, date: entry.createdAt,
    booking: b ? { _id: b._id, code: b.code ?? null } : null, note: entry.note ?? null,
  };
  if ((entry.type === 'BOOKING_EARNED' || entry.type === 'BOOKING_REVERSAL') && hasSnapshot(b)) {
    const sign = entry.type === 'BOOKING_REVERSAL' ? -1 : 1;
    return { ...row, patientPays: sign * b.pricing.patientPays, labEarns: sign * b.pricing.labEarns };
  }
  // A kept-fee row is always shown with its fixed label, never its stored note (older rows said
  // "Commission on ₹X fee kept").
  if (entry.type === 'KEPT_FEE_COMMISSION') {
    return { ...row, label: KEPT_FEE_LABEL, note: KEPT_FEE_LABEL, amount: entry.amount, dueToLabzy: entry.amount };
  }
  return { ...row, amount: entry.amount, dueToLabzy: entry.amount };
};

export const toStatementView = (s) => ({
  _id: s._id,
  lab: s.lab,
  code: s.code,
  periodStart: s.periodStart,
  periodEnd: s.periodEnd,
  openingBalance: s.openingBalance,
  periodNet: s.periodNet,
  closingBalance: s.closingBalance,
  totals: s.totals ? {
    bookings: s.totals.bookings,
    collectedFromPatients: s.totals.collectedFromPatients,
    labEarned: s.totals.labEarned,
    dueToLabzy: s.totals.dueToLabzy,
  } : null,
  amountPaid: s.amountPaid,
  dueDate: s.dueDate,
  status: s.status,
  pendingPayment: s.pendingPayment ?? null,
  paymentLink: s.paymentLink ?? null,
  hasPdf: Boolean(s.pdfUri),
  closedAt: s.closedAt,
  createdAt: s.createdAt,
});

const paging = ({ page = 1, limit = 20 }) => ({ page, limit, skip: (page - 1) * limit });

// ---- Summary ---------------------------------------------------------------------------------
// Only entries not yet on a statement: an entry created this week but attached to an older
// statement (a waiver's ADJUSTMENT) belongs to that statement, not to this week.
const thisWeekFor = async (labId, now) => {
  const { start, end } = istWeekBounds(now);
  const entries = await LedgerEntry
    .find({ lab: labId, statement: null, createdAt: { $gte: start, $lt: end }, type: { $ne: 'DUES_PAYMENT' } })
    .populate(BOOKING_POPULATE)
    .lean();
  const week = { periodStart: start, bookings: 0, collectFromPatients: 0, labEarned: 0, dueToLabzy: 0 };
  for (const e of entries) {
    week.dueToLabzy += e.amount;
    if (e.type === 'BOOKING_EARNED') week.bookings += 1;
    const row = toLedgerRow(e);
    week.collectFromPatients += row.patientPays ?? 0;
    week.labEarned += row.labEarns ?? 0;
  }
  return week;
};

const summaryFor = async (lab, now) => {
  const [thisWeek, balance, oldest] = await Promise.all([
    thisWeekFor(lab._id, now),
    getLabBalance(lab._id),
    Statement.findOne({ lab: lab._id, closedAt: { $ne: null }, status: { $in: UNPAID_STATUSES } })
      .sort({ periodStart: 1 }).select('_id dueDate').lean(),
  ]);
  return {
    thisWeek,
    balance,
    oldestUnpaidDueDate: oldest?.dueDate ?? null,
    oldestUnpaidStatementId: oldest?._id ?? null,
    bookingsPausedForDues: Boolean(lab.bookingsPausedForDues),
  };
};

export const getEarningsSummary = async ({ user, labId, all = false, now = new Date() }) => {
  if (all) {
    const labs = await Lab.find({ owner: user._id, isActive: true })
      .select('name bookingsPausedForDues').sort({ createdAt: 1 }).lean();
    const branches = [];
    for (const lab of labs) {
      const s = await summaryFor(lab, now);
      branches.push({
        labId: lab._id, name: lab.name, thisWeek: s.thisWeek, balance: s.balance,
        oldestUnpaidDueDate: s.oldestUnpaidDueDate, bookingsPausedForDues: s.bookingsPausedForDues,
      });
    }
    const sum = (f) => branches.reduce((t, b) => t + f(b), 0);
    const week = {
      bookings: sum((b) => b.thisWeek.bookings),
      collectFromPatients: sum((b) => b.thisWeek.collectFromPatients),
      labEarned: sum((b) => b.thisWeek.labEarned),
      dueToLabzy: sum((b) => b.thisWeek.dueToLabzy),
    };
    // Flat totals, plus `thisWeek` repeating the same figures for the dashboard's grouped shape.
    return { branches, totals: { ...week, balance: sum((b) => b.balance), thisWeek: { ...week } } };
  }
  const lab = await getPartnerLab({ user, labId });
  const [summary, settings] = await Promise.all([summaryFor(lab, now), getPlatformSettings()]);
  return { ...summary, labzyUpi: { upiId: settings.labzyUpiId || null, name: settings.labzyUpiName || 'Labzy' } };
};

// ---- Ledger ----------------------------------------------------------------------------------
const DAY_MS = 24 * 60 * 60 * 1000;
// A date-only value is an IST calendar day: `from` is its start, `to` includes the whole day.
const parseBound = (value, { endOfDay }) => {
  if (!value) return null;
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(value);
  const d = new Date(dateOnly ? `${value}T00:00:00.000+05:30` : value);
  if (Number.isNaN(d.getTime())) throw Errors.VALIDATION_ERROR(`Invalid date: ${value}`);
  return dateOnly && endOfDay ? new Date(d.getTime() + DAY_MS) : d;
};

export const listLedger = async ({ user, labId, from, to, page, limit }) => {
  const lab = await getPartnerLab({ user, labId });
  const filter = { lab: lab._id };
  const gte = parseBound(from, { endOfDay: false });
  const lt = parseBound(to, { endOfDay: true });
  if (gte || lt) filter.createdAt = { ...(gte ? { $gte: gte } : {}), ...(lt ? { $lt: lt } : {}) };
  const p = paging({ page, limit });
  const [rows, total] = await Promise.all([
    LedgerEntry.find(filter).sort({ createdAt: -1, _id: -1 }).skip(p.skip).limit(p.limit)
      .populate(BOOKING_POPULATE).lean(),
    LedgerEntry.countDocuments(filter),
  ]);
  return { entries: rows.map(toLedgerRow), total, page: p.page, limit: p.limit };
};

// ---- Statements ------------------------------------------------------------------------------
export const listStatements = async ({ user, labId, page, limit }) => {
  const lab = await getPartnerLab({ user, labId });
  const filter = { lab: lab._id, closedAt: { $ne: null } };
  const p = paging({ page, limit });
  const [rows, total] = await Promise.all([
    Statement.find(filter).sort({ periodStart: -1 }).skip(p.skip).limit(p.limit).lean(),
    Statement.countDocuments(filter),
  ]);
  return { statements: rows.map(toStatementView), total, page: p.page, limit: p.limit };
};

// A closed statement of this branch, or 404 (also for malformed ids and other owners' ids).
const findOwnStatement = async ({ user, labId, id, instance }) => {
  const lab = await getPartnerLab({ user, labId });
  if (!mongoose.isValidObjectId(id)) throw Errors.NOT_FOUND('Statement', instance);
  const statement = await Statement.findOne({ _id: id, lab: lab._id, closedAt: { $ne: null } });
  if (!statement) throw Errors.NOT_FOUND('Statement', instance);
  return { lab, statement };
};

export const getStatementDetail = async ({ user, labId, id }) => {
  const { statement } = await findOwnStatement({ user, labId, id, instance: `/partner/statements/${id}` });
  const entries = await LedgerEntry.find({ statement: statement._id }).sort({ createdAt: 1, _id: 1 })
    .populate(BOOKING_POPULATE).lean();
  return { statement: toStatementView(statement), entries: entries.map(toLedgerRow) };
};

// Short-lived signed URL for the statement PDF; renders and stores it first if it is missing.
export const getStatementPdfUrl = async ({ user, labId, id }) => {
  const { lab, statement } = await findOwnStatement({ user, labId, id, instance: `/partner/statements/${id}/pdf` });
  const path = statement.pdfUri || await generateStatementPdf({ statement, lab });
  const unavailable = () => new DomainError('PDF_UNAVAILABLE', 503, 'The statement PDF could not be prepared, please try again shortly');
  if (!path) throw unavailable();
  const url = await storage.getSignedUrl(path);
  // The storage helper falls back to returning the raw path when signing fails; never hand that out.
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) throw unavailable();
  return url;
};
