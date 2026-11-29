import mongoose from 'mongoose';
import Lab from '../models/lab.js';
import Statement from '../models/statement.js';
import LedgerEntry from '../models/ledgerEntry.js';
import Booking from '../models/booking.js';
import { recordPaymentReceived } from './ledgerService.js';
import { saveTransition } from './_shared/transitions.js';
import { recordEvent } from './_shared/events.js';
import { recomputeLabDues } from './statementService.js';
import { Errors } from '../common/errors.js';
import { notify, emailUser, notifyBookingStatus } from './notificationService.js';

// Labzy-admin actions on labs and their money. Callers are admin-only surfaces (AdminJS / admin
// routes); these functions do no authorization of their own.

// Tells the owner the review outcome in-app and by email. Never throws: a notification or email
// failure must not undo or fail the review itself.
const tellOwner = async (lab, { event, title, body }) => {
  try {
    await notify({ userId: lab.owner, event, title, body, data: { labId: lab._id.toString() } });
  } catch (err) {
    console.error(`[adminFinance] ${event} in-app notification failed for lab ${lab._id}:`, err.message);
  }
  try {
    await emailUser({ userId: lab.owner, subject: `${title} — Labzy`, text: body });
  } catch (err) {
    console.error(`[adminFinance] ${event} email failed for lab ${lab._id}:`, err.message);
  }
};

// Only a SUBMITTED lab can be reviewed. The save is conditioned on the status it was read with
// ($where), so two admins reviewing at once cannot both win. Saving the document (rather than an
// updateOne) is deliberate: the Lab pre/post-save hooks notify nearby watchers when a lab
// becomes public, which approval is.
const review = async (labId, apply) => {
  if (!mongoose.isValidObjectId(labId)) throw Errors.LAB_NOT_FOUND();
  const lab = await Lab.findById(labId);
  if (!lab) throw Errors.LAB_NOT_FOUND();
  if (lab.onboardingStatus !== 'SUBMITTED') {
    throw Errors.CONFLICT(`Only a submitted lab can be reviewed; this lab is ${lab.onboardingStatus}`);
  }
  apply(lab);
  lab.$where = { onboardingStatus: 'SUBMITTED' };
  try {
    await lab.save();
  } catch (err) {
    if (err instanceof mongoose.Error.DocumentNotFoundError) throw Errors.CONFLICT('This lab was reviewed by someone else just now');
    throw err;
  }
  return lab;
};

export const approveLab = async ({ labId, adminId }) => {
  const lab = await review(labId, (l) => {
    l.onboardingStatus = 'APPROVED';
    l.isVerified = true;
    l.kyc.reviewedAt = new Date();
    l.kyc.reviewedBy = adminId;
    l.kyc.reviewNote = undefined;
  });
  await tellOwner(lab, {
    event: 'LAB_APPROVED',
    title: 'Your lab is live',
    body: `${lab.name} has been approved and is now visible to patients on Labzy.`,
  });
  return lab;
};

export const rejectLab = async ({ labId, adminId, note }) => {
  const trimmed = typeof note === 'string' ? note.trim() : '';
  if (!trimmed) throw Errors.VALIDATION_ERROR('A note explaining the rejection is required');
  const lab = await review(labId, (l) => {
    l.onboardingStatus = 'REJECTED';
    l.kyc.reviewedAt = new Date();
    l.kyc.reviewedBy = adminId;
    l.kyc.reviewNote = trimmed;
  });
  await tellOwner(lab, {
    event: 'LAB_REJECTED',
    title: 'Your lab needs changes',
    body: `${lab.name} was not approved yet: ${trimmed}. Update the details and submit again.`,
  });
  return lab;
};

// ---- Dues ----------------------------------------------------------------------------------------

const validId = (id, notFound) => {
  if (!mongoose.isValidObjectId(id)) throw notFound();
  return id;
};

// Admin confirms the money arrived. The pendingPayment claim is cleared first with a
// compare-and-set, so a double click or two admins at once write exactly one DUES_PAYMENT entry;
// if the entry write fails the claim is restored. `amount` defaults to what the owner reported.
export const confirmDuesPayment = async ({ labId, statementId, amount, adminId, now = new Date() }) => {
  const notFound = () => Errors.NOT_FOUND('Statement');
  const claimed = await Statement.findOneAndUpdate(
    { _id: validId(statementId, notFound), lab: validId(labId, notFound), pendingPayment: { $ne: null } },
    { $set: { pendingPayment: null } },
  );
  if (!claimed) {
    if (!(await Statement.exists({ _id: statementId, lab: labId }))) throw notFound();
    throw Errors.CONFLICT('There is no payment awaiting confirmation on this statement');
  }
  const paidAmount = amount ?? claimed.pendingPayment.amount;
  try {
    if (!Number.isInteger(paidAmount) || paidAmount <= 0) throw Errors.VALIDATION_ERROR('amount must be a whole number of rupees greater than 0');
    await LedgerEntry.create({
      lab: claimed.lab, type: 'DUES_PAYMENT', amount: -paidAmount, createdBy: adminId,
      note: `Dues payment confirmed (statement ${claimed.code}, UTR ${claimed.pendingPayment.utr ?? 'n/a'})`,
    });
  } catch (err) {
    await Statement.updateOne({ _id: claimed._id, pendingPayment: null }, { $set: { pendingPayment: claimed.pendingPayment } });
    throw err;
  }
  await recomputeLabDues(claimed.lab, now);
  return Statement.findById(claimed._id);
};

// Admin found no matching money for the owner's "I paid" claim. The claim is cleared with a
// compare-and-set (a double click or a concurrent confirm wins only once), then the owner is told
// why; a notification failure never undoes the rejection.
export const rejectPaymentClaim = async ({ statementId, adminId, reason, now = new Date() }) => {
  const notFound = () => Errors.NOT_FOUND('Statement');
  const trimmed = typeof reason === 'string' ? reason.trim() : '';
  if (!trimmed) throw Errors.VALIDATION_ERROR('A reason for rejecting the payment claim is required');
  const claimed = await Statement.findOneAndUpdate(
    { _id: validId(statementId, notFound), pendingPayment: { $ne: null } },
    { $set: { pendingPayment: null } },
  );
  if (!claimed) {
    if (!(await Statement.exists({ _id: statementId }))) throw notFound();
    throw Errors.CONFLICT('There is no payment awaiting confirmation on this statement');
  }
  console.log(`[adminFinance] payment claim on statement ${claimed.code} (UTR ${claimed.pendingPayment.utr ?? 'n/a'}) rejected by ${adminId}`);
  const lab = await Lab.findById(claimed.lab).select('owner name').lean();
  if (lab) {
    await tellOwner(lab, {
      event: 'DUES_PAYMENT_REJECTED',
      title: 'Payment not confirmed',
      body: `We could not confirm your payment of Rs ${claimed.pendingPayment.amount} for statement ${claimed.code}: ${trimmed}. Please check the UTR and mark it paid again.`,
    });
  }
  await recomputeLabDues(claimed.lab, now);
  return Statement.findById(claimed._id);
};

// Writes off a closed statement's dues. The ADJUSTMENT (-periodNet) is created already attached to
// the waived statement, so it is not counted again as a credit in a later week, and later
// statements pick it up through their openingBalance. The waived statement's own closingBalance is
// left as closed; `waivedAmount` records the write-off (shown on its own line, not as a payment).
// A statement with a payment claim awaiting confirmation, or one already part paid, cannot be
// waived (409): the claim must be confirmed or rejected first, and a part-paid statement is
// corrected with an ADJUSTMENT. If the ledger write fails, the status change is reverted.
export const waiveStatement = async ({ statementId, adminId, note, now = new Date() }) => {
  const notFound = () => Errors.NOT_FOUND('Statement');
  const trimmed = typeof note === 'string' ? note.trim() : '';
  if (!trimmed) throw Errors.VALIDATION_ERROR('A note explaining the waiver is required');
  const original = await Statement.findOneAndUpdate(
    { _id: validId(statementId, notFound), closedAt: { $ne: null }, periodNet: { $gt: 0 }, status: { $in: ['OPEN', 'PART_PAID', 'OVERDUE'] },
      pendingPayment: null, amountPaid: { $not: { $gt: 0 } } },
    [{ $set: { status: 'WAIVED', pendingPayment: null, waivedAmount: '$periodNet', paymentLink: null } }],
    { new: false },
  );
  if (!original) {
    const current = await Statement.findById(statementId).select('pendingPayment amountPaid').lean();
    if (!current) throw notFound();
    if (current.pendingPayment) throw Errors.CONFLICT('Confirm or reject the payment claim first');
    if (current.amountPaid > 0) throw Errors.CONFLICT('Use an adjustment for a part-paid statement');
    throw Errors.CONFLICT('Only a closed statement with dues outstanding can be waived');
  }
  try {
    await LedgerEntry.create({
      lab: original.lab, statement: original._id, type: 'ADJUSTMENT', amount: -original.periodNet, createdBy: adminId,
      note: `Waived statement ${original.code}: ${trimmed}`,
    });
  } catch (err) {
    await Statement.updateOne({ _id: original._id, status: 'WAIVED' }, { $set: {
      status: original.status, pendingPayment: original.pendingPayment ?? null,
      waivedAmount: original.waivedAmount ?? 0, paymentLink: original.paymentLink ?? null,
    } });
    throw err;
  }
  await recomputeLabDues(original.lab, now);
  return Statement.findById(original._id);
};

// Keeps a lab live despite overdue dues until `until` (null clears it). Recomputing at once applies
// it to a lab that is already paused.
export const setDuesPauseOverride = async ({ labId, until, adminId, now = new Date() }) => {
  const date = until == null ? null : new Date(until);
  if (date && Number.isNaN(date.getTime())) throw Errors.VALIDATION_ERROR('until must be a valid date');
  const lab = await Lab.findByIdAndUpdate(validId(labId, () => Errors.LAB_NOT_FOUND()), { $set: { duesPauseOverrideUntil: date } });
  if (!lab) throw Errors.LAB_NOT_FOUND();
  console.log(`[adminFinance] dues pause override for lab ${labId} set to ${date?.toISOString() ?? 'none'} by ${adminId}`);
  await recomputeLabDues(labId, now);
  return Lab.findById(labId);
};

// ---- Bookings ------------------------------------------------------------------------------------

// Cancels a booking after its sample was collected. Partners and patients can only cancel before
// collection; this admin-only path is the one way to COLLECTED → CANCELLED, which writes the
// BOOKING_REVERSAL (via recordEvent). The save is a compare-and-set on COLLECTED. If the lab kept
// a fee (`keptFee`, whole rupees), it is recorded exactly as a lab's payment-received on a
// cancelled booking: collectedPayment is set and Labzy takes commission on that fee only.
export const cancelCollectedBooking = async ({ bookingId, adminId, reason, keptFee, keptFeeMethod }) => {
  const trimmed = typeof reason === 'string' ? reason.trim() : '';
  if (!trimmed) throw Errors.VALIDATION_ERROR('A reason for the cancellation is required');
  if (keptFee != null && (!Number.isInteger(keptFee) || keptFee <= 0)) {
    throw Errors.VALIDATION_ERROR('keptFee must be a whole number of rupees greater than 0');
  }
  const booking = await Booking.findById(validId(bookingId, () => Errors.BOOKING_NOT_FOUND()));
  if (!booking) throw Errors.BOOKING_NOT_FOUND();
  if (booking.status !== 'COLLECTED') {
    throw Errors.INVALID_BOOKING_TRANSITION(`Only a COLLECTED booking can be cancelled here; this one is ${booking.status}`);
  }
  booking.status = 'CANCELLED';
  booking.cancelBy = 'ADMIN';
  booking.cancelReason = trimmed;
  await saveTransition(booking, 'COLLECTED');
  await recordEvent({ booking, fromStatus: 'COLLECTED', toStatus: 'CANCELLED', actorType: 'ADMIN', actorId: adminId, reason: trimmed });
  if (keptFee != null) {
    await recordPaymentReceived({ lab: { _id: booking.lab }, bookingId: booking._id, amount: keptFee, method: keptFeeMethod, actor: { _id: adminId } });
  }
  notifyBookingStatus(booking).catch(() => {});
  return Booking.findById(booking._id);
};
