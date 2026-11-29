import { Errors } from '../../common/errors.js';

export const VALID_TRANSITIONS = {
  PENDING:            ['CONFIRMED', 'CANCELLED'],
  CONFIRMED:          ['ASSISTANT_ASSIGNED', 'COLLECTED', 'RESCHEDULED', 'CANCELLED', 'NO_SHOW'],
  ASSISTANT_ASSIGNED: ['ON_THE_WAY', 'ASSISTANT_ASSIGNED', 'CANCELLED', 'NO_SHOW'],
  ON_THE_WAY:         ['ARRIVED', 'CANCELLED', 'NO_SHOW'],
  ARRIVED:            ['COLLECTED', 'NO_SHOW'],
  COLLECTED:          ['PROCESSING', 'CANCELLED'],
  PROCESSING:         ['COMPLETED'],
  COMPLETED:          [],
  RESCHEDULED:        ['CONFIRMED'],
  CANCELLED:          [],
  NO_SHOW:            [],
};

// Partner reject and customer cancel are allowed only before the sample is collected. Cancelling a
// COLLECTED booking reverses Labzy's dues, so that is an admin-only action
// (adminFinanceService.cancelCollectedBooking).
export const PRE_COLLECTION_STATUSES = ['PENDING', 'CONFIRMED', 'ASSISTANT_ASSIGNED', 'ON_THE_WAY', 'ARRIVED'];

export const assertPreCollectionCancel = (from, detail) => {
  if (!PRE_COLLECTION_STATUSES.includes(from)) throw Errors.INVALID_BOOKING_TRANSITION(detail);
  assertTransition(from, 'CANCELLED', detail);
};

export const canTransition = (from, to) =>
  VALID_TRANSITIONS[from]?.includes(to) ?? false;

export const assertTransition = (from, to, detail) => {
  if (!canTransition(from, to)) {
    throw Errors.INVALID_BOOKING_TRANSITION(detail || `Cannot move booking from ${from} to ${to}`);
  }
};

export const TIMELINE_STEPS = ['Booked', 'Confirmed', 'On the way', 'Sample collected', 'Processing', 'Report ready'];

const STATUS_TO_TIMELINE_INDEX = {
  PENDING: 0, CONFIRMED: 1, ASSISTANT_ASSIGNED: 1,
  ON_THE_WAY: 2, ARRIVED: 2,
  COLLECTED: 3, PROCESSING: 4, COMPLETED: 5,
  RESCHEDULED: 1, NO_SHOW: -1, CANCELLED: -1,
};

export const buildTimeline = (status) => {
  const idx = STATUS_TO_TIMELINE_INDEX[status] ?? -1;
  return TIMELINE_STEPS.map((label, i) => ({
    label, state: i < idx ? 'done' : i === idx ? 'active' : 'pending',
  }));
};

// Persists a status change only if the booking is still `fromStatus` in the database (atomic
// compare-and-set via Mongoose's doc.$where on save). Two requests that both loaded the same
// booking — e.g. a customer cancel and a lab mark-collected — can no longer both win: the
// later save matches nothing and gets a 409, before any event or ledger entry is written.
export const saveTransition = async (booking, fromStatus) => {
  booking.$where = { status: fromStatus };
  try {
    await booking.save();
  } catch (err) {
    if (err?.name === 'DocumentNotFoundError') {
      throw Errors.INVALID_BOOKING_TRANSITION(`Booking is no longer ${fromStatus}; it was changed by someone else`);
    }
    throw err;
  } finally {
    booking.$where = undefined;
  }
};
