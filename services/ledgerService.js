import mongoose from 'mongoose';
import Booking from '../models/booking.js';
import LedgerEntry from '../models/ledgerEntry.js';
import { Errors } from '../common/errors.js';

// Ledger maths per spec §6.1. The ledger always uses the booking's `pricing` snapshot, never the
// cash recorded in `collectedPayment`. Bookings without a snapshot (legacy) never produce entries.

const hasPricing = (booking) => booking?.pricing?.owedToLabzy != null;
const idOf = (ref) => ref?._id ?? ref;

// Writes an entry whose type is once-per-booking. A duplicate (retry, race, owner and
// assistant both marking collected) hits the unique {booking, type} index and is ignored.
const createOnce = async (doc) => {
  try {
    return await LedgerEntry.create(doc);
  } catch (err) {
    if (err?.code === 11000) return null;
    throw err;
  }
};

export const applyLedgerForTransition = async ({ booking, fromStatus, toStatus, actorId }) => {
  if (!hasPricing(booking)) return;
  const { owedToLabzy } = booking.pricing;
  const base = { lab: idOf(booking.lab), booking: booking._id, createdBy: actorId };

  if (toStatus === 'COLLECTED') {
    await createOnce({ ...base, type: 'BOOKING_EARNED', amount: owedToLabzy, note: 'Sample collected' });
    return;
  }

  if (toStatus === 'CANCELLED' && (fromStatus === 'COLLECTED' || fromStatus === 'PROCESSING')) {
    const earned = await LedgerEntry.exists({ booking: booking._id, type: 'BOOKING_EARNED' });
    if (!earned) return;
    await createOnce({ ...base, type: 'BOOKING_REVERSAL', amount: 0 - owedToLabzy, note: 'Cancelled after collection' });
  }
};

// A fee the lab keeps is commissionable only when the patient caused the loss: a no-show, or a
// cancellation by the patient (or one an admin cancelled after collection and recorded a kept fee
// for). A lab rejection or a system cancel earns Labzy nothing (spec §3), and an ONLINE booking's
// money never passes through the lab.
const keptFeeIsCommissionable = (booking) => booking.paymentMethod !== 'ONLINE' && (
  booking.status === 'NO_SHOW'
  || (booking.status === 'CANCELLED' && ['CUSTOMER', 'ADMIN'].includes(booking.cancelBy)));

// Records what the lab says it received from the patient. Re-recording overwrites
// collectedPayment. On a no-show / patient-cancelled booking the money is a fee the lab kept, so
// Labzy takes commission on that fee only (no convenience fee) — written once per booking. The
// note is owner-visible, so it never names commission or the fee's rupee base.
export const recordPaymentReceived = async ({ lab, bookingId, amount, method, actor }) => {
  const booking = await Booking.findOne({ _id: bookingId, lab: lab._id });
  if (!booking) throw Errors.BOOKING_NOT_FOUND(`/partner/bookings/${bookingId}/payment-received`);

  booking.collectedPayment = { amount, method, confirmedBy: actor?._id, at: new Date() };
  await booking.save();

  if (keptFeeIsCommissionable(booking) && hasPricing(booking)) {
    await createOnce({
      lab: lab._id,
      booking: booking._id,
      type: 'KEPT_FEE_COMMISSION',
      amount: Math.round(amount * booking.pricing.commissionRate),
      note: booking.code ? `Cancellation fee kept (${booking.code})` : 'Cancellation fee kept',
      createdBy: actor?._id,
    });
  }
  return booking;
};

export const getLabBalance = async (labId) => {
  const [row] = await LedgerEntry.aggregate([
    { $match: { lab: new mongoose.Types.ObjectId(String(labId)) } },
    { $group: { _id: null, balance: { $sum: '$amount' } } },
  ]);
  return row?.balance ?? 0;
};
