import mongoose from 'mongoose';
import Lab from '../models/lab.js';
import { Errors } from '../common/errors.js';
import { notify, emailUser } from './notificationService.js';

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
