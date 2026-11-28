import BookingEvent from '../../models/bookingEvent.js';
import { applyLedgerForTransition } from '../ledgerService.js';

// Records a booking status change and applies its ledger effect. The ledger write must never
// break the transition: duplicates are already swallowed inside the ledger service, and any
// other failure is logged here (with the booking id, for manual follow-up) instead of thrown.
export const recordEvent = async ({ booking, fromStatus, toStatus, actorType, actorId, reason, meta }) => {
  const event = await BookingEvent.create({ booking: booking._id, fromStatus, toStatus, actorType, actorId, reason, meta });
  try {
    await applyLedgerForTransition({ booking, fromStatus, toStatus, actorId });
  } catch (err) {
    console.error(`Ledger write failed for booking ${booking._id} (${fromStatus} -> ${toStatus}):`, err);
  }
  return event;
};
