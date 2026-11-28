import { buildTimeline } from './transitions.js';
import { stripOwnerHiddenPricing } from './pricing.js';

// The single place partner (lab owner / receptionist) booking payloads are shaped.
// Commission fields never leave the server; legacy bookings without a snapshot stay without one.
export const ownerSafeBooking = (b) => {
  if (!b) return b;
  const obj = typeof b.toObject === 'function' ? b.toObject({ virtuals: true }) : { ...b };
  if (obj.pricing?.patientPays != null) obj.pricing = stripOwnerHiddenPricing(obj.pricing);
  else delete obj.pricing;
  return obj;
};

export const toPartnerBooking = (b) => {
  if (!b) return b;
  const obj = ownerSafeBooking(b);
  return { ...obj, timeline: buildTimeline(obj.status) };
};
