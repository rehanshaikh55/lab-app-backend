import Booking from '../../models/booking.js';
import { releaseSlot } from '../../services/slotCapacityService.js';
import { notifyBookingStatus } from '../../services/notificationService.js';
import { recordEvent } from '../../services/_shared/events.js';
import { saveTransition } from '../../services/_shared/transitions.js';

// The 10-minute hold is for finishing an online payment. Bookings paid directly to the lab have
// nothing to pay up front: they wait for the lab, and labResponseSlaJob cancels unanswered ones.
export const runSlotHoldSweep = async ({ now = new Date(), log } = {}) => {
  const expired = await Booking.find({
    status: 'PENDING',
    paymentMethod: 'ONLINE',
    slotHoldExpiry: { $lt: now },
  }).limit(200);

  let cancelled = 0;
  for (const b of expired) {
    const fromStatus = b.status;
    b.status = 'CANCELLED';
    b.cancelBy = 'SYSTEM';
    b.cancelReason = 'Hold expired';
    try {
      await saveTransition(b, fromStatus);
    } catch (err) {
      // Paid or accepted after we loaded it: leave it alone.
      if (err?.code === 'INVALID_BOOKING_TRANSITION') continue;
      throw err;
    }
    await releaseSlot({ labId: b.lab, scheduledDate: b.scheduledDate, slotStart: b.slot.start });
    await recordEvent({ booking: b, fromStatus, toStatus: 'CANCELLED', actorType: 'SYSTEM', reason: 'payment-hold-expired' });
    notifyBookingStatus(b).catch(() => {});
    log?.info({ bookingId: b._id }, 'Expired hold released');
    cancelled += 1;
  }
  return cancelled;
};
