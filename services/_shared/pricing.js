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
