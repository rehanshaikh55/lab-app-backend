import Booking from '../../models/booking.js';
import Lab from '../../models/lab.js';
import { releaseSlot } from '../../services/slotCapacityService.js';
import { notifyBookingStatus } from '../../services/notificationService.js';
import { recordEvent } from '../../services/_shared/events.js';
import { saveTransition } from '../../services/_shared/transitions.js';
import { labResponseDeadline } from '../../services/_shared/labResponse.js';

// PRD §6.4 FR-10: if a lab doesn't respond to a PENDING booking within its response SLA (counted
// while the lab is open, see labResponseDeadline), auto cancel with full refund (slot release). `createdAt <= now - 1h` is just a cheap Mongo-level
// pre-filter to keep the candidate set small (the default SLA is 2h, so nothing younger than 1h
// could ever be overdue); the authoritative check is the per-lab deadline comparison below. No
// limit: bookings waiting for a lab to open must not crowd out the overdue ones.
export const runLabResponseSlaSweep = async ({ now = new Date(), log } = {}) => {
  const candidates = await Booking.find({
    status: 'PENDING',
    createdAt: { $lte: new Date(now.getTime() - 60 * 60 * 1000) },
  });
  let cancelled = 0;
  for (const b of candidates) {
    const lab = await Lab.findById(b.lab).select('policy openingHours');
    if (now < labResponseDeadline({ booking: b, lab })) continue;
    const fromStatus = b.status;
    b.status = 'CANCELLED';
    b.cancelBy = 'SYSTEM';
    b.cancelReason = 'Lab did not respond within SLA';
    try {
      await saveTransition(b, fromStatus);
    } catch (err) {
      // The lab acted on it after we loaded it: leave it alone.
      if (err?.code === 'INVALID_BOOKING_TRANSITION') continue;
      throw err;
    }
    await releaseSlot({ labId: b.lab, scheduledDate: b.scheduledDate, slotStart: b.slot.start });
    await recordEvent({ booking: b, fromStatus, toStatus: 'CANCELLED', actorType: 'SYSTEM',
      reason: 'lab-response-sla' });
    notifyBookingStatus(b).catch(() => {});
    cancelled += 1;
  }
  log?.info({ cancelled }, 'Lab response SLA sweep complete');
  return cancelled;
};
