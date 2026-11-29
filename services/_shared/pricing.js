import { getPlatformSettings } from '../platformSettingsService.js';

// Money is whole rupees. See spec §6.1.
export const computePricing = ({ labPrice, collectionFee, couponDiscount, convenienceFee, commissionRate }) => {
  const patientPays = labPrice + collectionFee + convenienceFee - couponDiscount;
  const commission = Math.round(labPrice * commissionRate);
  const labEarns = labPrice + collectionFee - commission;
  const owedToLabzy = patientPays - labEarns;
  return { labPrice, collectionFee, convenienceFee, couponDiscount, commissionRate, commission, labEarns, owedToLabzy, patientPays };
};

// Lab owners must never see commission, commissionRate or owedToLabzy.
export const stripOwnerHiddenPricing = ({ labPrice, collectionFee, convenienceFee, couponDiscount, labEarns, patientPays }) =>
  ({ labPrice, collectionFee, convenienceFee, couponDiscount, labEarns, patientPays });

// Patients see what they pay and its parts — never the lab's earnings or Labzy's share.
export const patientPricing = ({ labPrice, collectionFee, convenienceFee, couponDiscount, patientPays }) =>
  ({ labPrice, collectionFee, convenienceFee, couponDiscount, patientPays });

// Patient-safe booking payload (legacy bookings without a snapshot stay without one).
export const patientSafeBooking = (b) => {
  if (!b) return b;
  const obj = typeof b.toObject === 'function' ? b.toObject({ virtuals: true }) : { ...b };
  if (obj.pricing?.patientPays != null) obj.pricing = patientPricing(obj.pricing);
  else delete obj.pricing;
  return obj;
};

// Assistants collect the money, so they only need the amount to collect.
export const assistantSafeBooking = (b) => {
  const obj = patientSafeBooking(b);
  if (obj?.pricing) obj.pricing = { patientPays: obj.pricing.patientPays };
  return obj;
};

// Prices a cart for a lab using the live platform settings. The result is stored on the booking
// as an immutable snapshot, so later settings changes never alter an existing booking.
export const priceBooking = async ({ lab, cart, collectionType, couponDiscount = 0 }) => {
  const settings = await getPlatformSettings();
  const labPrice = cart.totalAmount;
  let collectionFee = 0;
  if (collectionType === 'HOME') {
    collectionFee = lab.policy?.homeCollectionFee || 0;
    const waiverThreshold = lab.policy?.homeCollectionWaiverAbove || 0;
    if (waiverThreshold > 0 && labPrice >= waiverThreshold) collectionFee = 0;
  }
  return computePricing({
    labPrice,
    collectionFee,
    couponDiscount,
    convenienceFee: settings.convenienceFee,
    commissionRate: lab.commissionRate ?? settings.defaultCommissionRate,
  });
};
