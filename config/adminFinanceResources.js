import { ValidationError } from 'adminjs';
import Admin from '../models/admin.js';
import * as adminFinanceService from '../services/adminFinanceService.js';
import { invalidatePlatformSettingsCache } from '../services/platformSettingsService.js';
import { recomputeLabDues } from '../services/statementService.js';
import { DomainError } from '../common/errors.js';
import { reviewOnboardingAction } from './adminLabReview.js';

// AdminJS resource options for onboarding approval, dues confirmation, platform settings and the
// money ledger. Every custom action is a thin wrapper over a tested service in
// services/adminFinanceService.js; the services do the work and the validation.
//
// Reject uses the `kyc.reviewNote` saved on the lab's edit page.
// Waive uses the admin's email, and Confirm payment confirms the amount the owner
// reported (`pendingPayment.amount`).

const DAY_MS = 24 * 60 * 60 * 1000;
const NO = { isAccessible: false };

// currentAdmin only carries the email; the services want an Admin _id for the audit fields.
const adminIdOf = async (currentAdmin, findAdmin = (email) => Admin.findOne({ email }).select('_id').lean()) => {
  if (currentAdmin?.id) return currentAdmin.id;
  if (!currentAdmin?.email) return undefined;
  return (await findAdmin(currentAdmin.email))?._id;
};

// Runs `fn`, then answers with the refreshed record and a notice. A DomainError (validation,
// conflict, not found) becomes an error notice instead of a 500.
const runAction = async ({ context, request, currentAdmin }, fn, success) => {
  const { record, h } = context;
  try {
    const adminId = await adminIdOf(currentAdmin);
    await fn({ id: record.id(), params: record.params, adminId, email: currentAdmin?.email });
    const fresh = (await context.resource.findOne(record.id())) || record;
    return {
      record: fresh.toJSON(currentAdmin),
      notice: { message: success, type: 'success' },
      redirectUrl: h?.recordActionUrl?.({ resourceId: context.resource.id(), recordId: record.id(), actionName: 'show' }),
    };
  } catch (err) {
    if (!(err instanceof DomainError)) throw err;
    return { record: record.toJSON(currentAdmin), notice: { message: err.detail || err.message, type: 'error' } };
  }
};

// `services` is injectable so tests can assert which service each action calls.
export const buildLabActions = (services = adminFinanceService) => ({
  reviewOnboarding: reviewOnboardingAction,
  approve: {
    actionType: 'record',
    icon: 'CheckCircle',
    guard: 'Approve this lab? It becomes visible to patients and the owner is notified.',
    isAccessible: ({ record }) => record?.params?.onboardingStatus === 'SUBMITTED',
    handler: async (request, response, context) => runAction({ context, request, currentAdmin: context.currentAdmin },
      ({ id, adminId }) => services.approveLab({ labId: id, adminId }), 'Lab approved'),
  },
  reject: {
    actionType: 'record',
    icon: 'XCircle',
    guard: 'Reject this lab? The note in "KYC review note" (save it on the edit page first) is sent to the owner.',
    isAccessible: ({ record }) => record?.params?.onboardingStatus === 'SUBMITTED',
    handler: async (request, response, context) => runAction({ context, request, currentAdmin: context.currentAdmin },
      ({ id, adminId, params }) => services.rejectLab({ labId: id, adminId, note: params['kyc.reviewNote'] }), 'Lab rejected'),
  },
  overridePause: {
    actionType: 'record',
    label: 'Override pause (7 days)',
    icon: 'PauseCircle',
    guard: 'Keep this lab live for 7 days even though its dues are overdue?',
    handler: async (request, response, context) => runAction({ context, request, currentAdmin: context.currentAdmin },
      ({ id, adminId }) => services.setDuesPauseOverride({ labId: id, adminId, until: new Date(Date.now() + 7 * DAY_MS) }),
      'Pause overridden for 7 days'),
  },
});

export const buildStatementActions = (services = adminFinanceService) => ({
  new: NO, edit: NO, delete: NO, bulkDelete: NO,
  confirmPayment: {
    actionType: 'record',
    label: 'Confirm payment',
    icon: 'DollarSign',
    guard: 'Confirm the money arrived? This records a dues payment for the amount the owner reported.',
    isAccessible: ({ record }) => record?.params?.['pendingPayment.amount'] != null,
    handler: async (request, response, context) => runAction({ context, request, currentAdmin: context.currentAdmin },
      // amount is left undefined: the service defaults it to pendingPayment.amount.
      ({ id, params, adminId }) => services.confirmDuesPayment({ labId: String(params.lab), statementId: id, adminId }),
      'Payment confirmed'),
  },
  rejectClaim: {
    actionType: 'record',
    label: 'Reject payment claim',
    icon: 'XCircle',
    guard: 'Reject the owner\'s payment claim? The claim is cleared and the owner is asked to check the UTR.',
    isAccessible: ({ record }) => record?.params?.['pendingPayment.amount'] != null,
    handler: async (request, response, context) => runAction({ context, request, currentAdmin: context.currentAdmin },
      ({ id, adminId, email }) => services.rejectPaymentClaim({
        statementId: id, adminId, reason: `No matching payment found (checked by ${email || 'admin'})`,
      }),
      'Payment claim rejected'),
  },
  waive: {
    actionType: 'record',
    icon: 'Slash',
    guard: 'Waive the dues on this statement? This writes the amount off with an ADJUSTMENT credit.',
    // The service refuses (409 notice) a statement with a payment claim pending or part paid.
    isAccessible: ({ record }) => !!record?.params?.closedAt && ['OPEN', 'PART_PAID', 'OVERDUE'].includes(record.params.status),
    handler: async (request, response, context) => runAction({ context, request, currentAdmin: context.currentAdmin },
      ({ id, adminId, email }) => services.waiveStatement({ statementId: id, adminId, note: `Waived by ${email || 'admin'} in AdminJS` }),
      'Statement waived'),
  },
});

// Bookings: the only way to cancel after the sample is collected (writes the dues reversal). The
// reason is read from the record's `cancelReason` (edit, save, then Cancel), else generated from the
// admin's email. A kept fee is recorded through the service (keptFee), not from this action.
export const buildBookingActions = (services = adminFinanceService) => ({
  cancelCollected: {
    actionType: 'record',
    label: 'Cancel after collection',
    icon: 'XCircle',
    guard: 'Cancel this collected booking? The dues Labzy is owed for it are reversed and the patient is notified.',
    isAccessible: ({ record }) => record?.params?.status === 'COLLECTED',
    handler: async (request, response, context) => runAction({ context, request, currentAdmin: context.currentAdmin },
      ({ id, adminId, email, params }) => services.cancelCollectedBooking({
        bookingId: id, adminId, reason: params.cancelReason || `Cancelled by ${email || 'admin'} in AdminJS`,
      }),
      'Booking cancelled'),
  },
});

export const bookingOptions = (services) => ({
  listProperties: ['user', 'lab', 'tests', 'scheduledDate', 'status', 'totalAmount'],
  actions: buildBookingActions(services),
});

export const labOptions = (services) => ({
  listProperties: ['name', 'address', 'email', 'phone', 'isVerified', 'onboardingStatus', 'bookingsPausedForDues', 'location.coordinates'],
  filterProperties: ['name', 'onboardingStatus', 'bookingsPausedForDues', 'isVerified'],
  properties: {
    // Changed only through Approve / Reject / the dues job, never by hand.
    onboardingStatus: { isDisabled: { edit: true } },
    bookingsPausedForDues: { isDisabled: { edit: true } },
    commissionRate: { description: 'Fraction, e.g. 0.15 = 15%. Empty = platform default.' },
    'kyc.documents': { isVisible: false },
    'kyc.reviewNote': { description: 'Rejection note shown to the owner. Save it here, then use the Reject action.' },
  },
  actions: buildLabActions(services),
});

export const statementOptions = (services) => ({
  navigation: { name: 'Finance', icon: 'DollarSign' },
  sort: { sortBy: 'periodStart', direction: 'desc' },
  listProperties: ['code', 'lab', 'periodStart', 'closingBalance', 'status', 'dueDate', 'pendingPayment.amount'],
  filterProperties: ['status', 'lab', 'periodStart', 'dueDate'],
  actions: buildStatementActions(services),
});

export const platformSettingsOptions = {
  navigation: { name: 'Finance', icon: 'DollarSign' },
  actions: {
    new: NO, delete: NO, bulkDelete: NO,
    // The settings document is cached in-process for 60s; drop it so the change applies at once.
    edit: { after: async (response) => { invalidatePlatformSettingsCache(); return response; } },
  },
};

const ADJUSTMENT_FIELDS = ['lab', 'amount', 'note'];

// Append-only ledger: list and show only. "New" can only write an ADJUSTMENT (a correction), and
// only these fields; type/booking/statement can't be set from the form.
export const prepareAdjustment = async (request, context) => {
  if (request.method !== 'post') return request;
  const payload = Object.fromEntries(ADJUSTMENT_FIELDS.filter((k) => request.payload?.[k] !== undefined).map((k) => [k, request.payload[k]]));
  const amount = Number(payload.amount);
  if (!Number.isInteger(amount) || amount === 0) {
    throw new ValidationError({ amount: { message: 'Amount must be a non-zero whole number of rupees (+ = lab owes Labzy, - = credit to the lab)' } });
  }
  if (!payload.note || !String(payload.note).trim()) {
    throw new ValidationError({ note: { message: 'A note explaining the adjustment is required' } });
  }
  payload.amount = amount;
  payload.type = 'ADJUSTMENT';
  const adminId = await adminIdOf(context?.currentAdmin);
  if (adminId) payload.createdBy = String(adminId);
  return { ...request, payload };
};

// A new adjustment changes the lab's balance: refresh its statements and pause flag right away.
export const afterAdjustment = async (response, request, context, recompute = recomputeLabDues) => {
  const labId = response?.record?.params?.lab;
  if (request.method === 'post' && labId && !Object.keys(response.record.errors || {}).length) {
    await recompute(labId);
  }
  return response;
};

export const ledgerEntryOptions = {
  navigation: { name: 'Finance', icon: 'DollarSign' },
  sort: { sortBy: 'createdAt', direction: 'desc' },
  listProperties: ['createdAt', 'lab', 'type', 'amount', 'booking', 'statement', 'note'],
  filterProperties: ['lab', 'type', 'statement', 'createdAt'],
  editProperties: ['lab', 'amount', 'note'],
  properties: {
    amount: { description: 'Whole rupees. + = lab owes Labzy, - = credit to the lab.' },
    note: { isRequired: true },
  },
  actions: {
    edit: NO, delete: NO, bulkDelete: NO,
    new: { before: prepareAdjustment, after: afterAdjustment },
  },
};

export const labChangeLogOptions = {
  navigation: { name: 'Finance', icon: 'DollarSign' },
  sort: { sortBy: 'createdAt', direction: 'desc' },
  listProperties: ['createdAt', 'lab', 'field', 'from', 'to', 'changedBy'],
  filterProperties: ['lab', 'field', 'createdAt'],
  actions: { new: NO, edit: NO, delete: NO, bulkDelete: NO },
};

export const duesOverviewOptions = {
  id: 'DuesOverview',
  navigation: { name: 'Finance', icon: 'DollarSign' },
  sort: { sortBy: 'balance', direction: 'desc' },
  listProperties: ['name', 'balance', 'oldestUnpaidDueDate', 'bookingsPausedForDues'],
  filterProperties: ['name', 'bookingsPausedForDues'],
  properties: { balance: { description: 'Rupees the lab owes Labzy (negative = credit).' } },
  actions: { new: NO, edit: NO, delete: NO, bulkDelete: NO },
};
