import mongoose from 'mongoose';
import Lab from '../models/lab.js';
import { Errors } from '../common/errors.js';

const isOwner = (user) => (user.roles || []).includes('LAB_OWNER');

// Resolves which lab a partner request acts on. `labId` comes from the X-Lab-Id header.
// Only active labs are reachable. Owners pick any active lab they own (required when they own
// more than one active lab); receptionists are pinned to user.labId and can never reach
// another branch.
export const getPartnerLab = async ({ user, labId }) => {
  if (labId && !mongoose.isValidObjectId(labId)) throw Errors.LAB_NOT_FOUND();

  if (isOwner(user)) {
    if (labId) {
      const lab = await Lab.findOne({ _id: labId, owner: user._id, isActive: true });
      if (!lab) throw Errors.LAB_NOT_FOUND();
      return lab;
    }
    const labs = await Lab.find({ owner: user._id, isActive: true }).limit(2);
    if (labs.length === 0) throw Errors.LAB_NOT_FOUND();
    if (labs.length > 1) throw Errors.LAB_SELECTION_REQUIRED();
    return labs[0];
  }

  if (!user.labId || (labId && String(labId) !== String(user.labId))) throw Errors.LAB_NOT_FOUND();
  const lab = await Lab.findOne({ _id: user.labId, isActive: true });
  if (!lab) throw Errors.LAB_NOT_FOUND();
  return lab;
};

export const listOwnerLabs = async (user) =>
  Lab.find({ owner: user._id, isActive: true })
    .select('_id name onboardingStatus bookingsPausedForDues')
    .sort({ createdAt: 1 })
    .lean();
