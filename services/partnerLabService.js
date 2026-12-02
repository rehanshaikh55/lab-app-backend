import crypto from 'crypto';
import mongoose from 'mongoose';
import Lab from '../models/lab.js';
import Test from '../models/test.js';
import LabChangeLog from '../models/labChangeLog.js';
import { notifyAdmins } from './notificationService.js';
import { Errors } from '../common/errors.js';
import { discardUpload, storage } from '../integrations/storage/storage.js';
import { matchesSignature } from '../integrations/storage/fileSignature.js';
import { MAX_FILE_SIZE_MB, MAX_FILE_SIZE_BYTES } from '../config/env.js';
import { readUploadBuffer } from './_shared/readUpload.js';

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

// ---------------------------------------------------------------------------------------------
// Onboarding and lab settings (owner-only routes in routes/partnerLabRoutes.js).
//
// Status rules: a new lab starts DRAFT (isActive:true, so getPartnerLab can reach it, but hidden
// from patients by PUBLIC_LAB_FILTER). Submit moves DRAFT/REJECTED -> SUBMITTED; an admin then
// approves or rejects (services/adminFinanceService.js). The settings updates below never touch
// onboardingStatus:
//   - DRAFT / REJECTED: freely editable; a REJECTED lab stays REJECTED until the owner submits.
//   - SUBMITTED: every edit (profile, hours, policy, payment, KYC upload) is refused with
//     LAB_UNDER_REVIEW, so an approval always covers exactly what the admin reviewed.
//   - APPROVED: edits go live and the lab stays APPROVED (no re-review). Changes to the
//     identity/payout fields in CHANGE_TRACKED (name, address, location, upiId, upiName) are
//     appended to LabChangeLog and admins are notified. A KYC document uploaded after approval
//     is PENDING for admin review but does not unpublish the lab.
// ---------------------------------------------------------------------------------------------

export const KYC_TYPES = ['LAB_LICENCE', 'NABL', 'OWNER_ID', 'PAN', 'OTHER'];
export const UPI_PATTERN = '^[\\w.\\-]{2,256}@[a-zA-Z]{2,64}$';
const MAX_KYC_DOCUMENTS = 20;
const DAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];

// The dashboard's view of its own lab. Owners never see their commission rate.
const toDashboardLab = (lab) => {
  const obj = lab.toObject();
  delete obj.commissionRate;
  delete obj.__v;
  return obj;
};

const toPoint = ({ lat, lng }) => ({ type: 'Point', coordinates: [lng, lat] });

export const createLab = async ({ user, name, phone, address, location }) => {
  // Only whitelisted fields are passed; verification and billing fields take their schema
  // defaults (unverified, no commission override, not paused).
  const lab = await Lab.create({
    owner: user._id,
    name,
    phone,
    address,
    location: toPoint(location),
    isActive: true,
    isVerified: false,
    onboardingStatus: 'DRAFT',
  });
  return toDashboardLab(lab);
};

// What a receptionist may see of their own branch: operating details only. No payout bank, KYC
// review internals, commission or dues-override fields.
const STAFF_LAB_FIELDS = [
  '_id', 'name', 'address', 'location', 'phone', 'email', 'openingHours', 'slotMatrix', 'photos',
  'description', 'amenities', 'isActive', 'isVerified', 'onboardingStatus', 'bookingsPausedForDues', 'policy',
];
export const getStaffLab = async ({ user, labId }) => {
  const obj = (await getPartnerLab({ user, labId })).toObject();
  return Object.fromEntries(STAFF_LAB_FIELDS.filter((k) => obj[k] !== undefined).map((k) => [k, obj[k]]));
};

export const getOwnerLab = async ({ user, labId }) => toDashboardLab(await getPartnerLab({ user, labId }));

// The lab an owner may edit: never one that is waiting for review.
export const getEditableLab = async ({ user, labId }) => {
  const lab = await getPartnerLab({ user, labId });
  if (lab.onboardingStatus === 'SUBMITTED') throw Errors.LAB_UNDER_REVIEW();
  return lab;
};

// Normalised snapshots of the fields whose changes on an APPROVED lab are audited.
const ADDRESS_KEYS = ['line1', 'line2', 'city', 'state', 'zipCode'];
const CHANGE_TRACKED = {
  name:     (lab) => lab.name ?? null,
  address:  (lab) => Object.fromEntries(ADDRESS_KEYS.map((k) => [k, lab.address?.[k] ?? null])),
  location: (lab) => {
    const [lng, lat] = lab.location?.coordinates || [];
    return { lat: lat ?? null, lng: lng ?? null };
  },
  upiId:    (lab) => lab.upiId ?? null,
  upiName:  (lab) => lab.upiName ?? null,
};
const snapshot = (lab) => Object.fromEntries(Object.entries(CHANGE_TRACKED).map(([f, read]) => [f, read(lab)]));
const diffSnapshots = (before, after) => Object.keys(CHANGE_TRACKED)
  .filter((f) => JSON.stringify(before[f]) !== JSON.stringify(after[f]))
  .map((field) => ({ field, from: before[field], to: after[field] }));

const tellAdminsAboutChanges = async (lab, changes) => {
  const fields = changes.map((c) => c.field).join(', ');
  try {
    await notifyAdmins({
      event: 'LAB_DETAILS_CHANGED',
      title: 'An approved lab changed its details',
      body: `${lab.name} changed ${fields}.`,
      data: { labId: lab._id.toString(), fields },
    });
  } catch (err) {
    console.error(`[partnerLab] admin notification failed for lab ${lab._id}:`, err.message);
  }
};

// Applies `mutate` to an editable lab and saves it.
// - The save is conditioned on the status that was read ($where), so an edit racing a submit
//   cannot land on a lab that is now under review.
// - On an APPROVED lab, each tracked field whose value actually changed gets a LabChangeLog row.
//   Rows are written BEFORE the lab is saved: if the audit cannot be written, the change does not
//   go live (an unaudited payout-detail change is the worse failure). In the rare case the save
//   then loses a race, the row records an attempted change.
const editLab = async ({ user, labId }, mutate) => {
  const lab = await getEditableLab({ user, labId });
  const status = lab.onboardingStatus;
  const before = status === 'APPROVED' ? snapshot(lab) : null;
  mutate(lab);
  const changes = before ? diffSnapshots(before, snapshot(lab)) : [];
  if (changes.length) {
    await LabChangeLog.insertMany(changes.map((c) => ({ lab: lab._id, ...c, changedBy: user._id })));
  }
  lab.$where = { onboardingStatus: status };
  try {
    await lab.save();
  } catch (err) {
    if (!(err instanceof mongoose.Error.DocumentNotFoundError)) throw err;
    const now = await Lab.findById(lab._id).select('onboardingStatus').lean();
    if (now?.onboardingStatus === 'SUBMITTED') throw Errors.LAB_UNDER_REVIEW();
    throw Errors.CONFLICT('The lab changed while saving; reload and try again');
  }
  if (changes.length) await tellAdminsAboutChanges(lab, changes);
  return toDashboardLab(lab);
};

const PROFILE_FIELDS = ['name', 'phone', 'email', 'description', 'offerText', 'amenities'];

export const updateLabProfile = async ({ user, labId, update }) => editLab({ user, labId }, (lab) => {
  for (const key of PROFILE_FIELDS) if (update[key] !== undefined) lab.set(key, update[key]);
  if (update.address) {
    for (const [key, value] of Object.entries(update.address)) lab.set(`address.${key}`, value);
  }
  if (update.location) lab.set('location', toPoint(update.location));
});

const toMinutes = (hhmm) => { const [h, m] = hhmm.split(':').map(Number); return h * 60 + m; };

export const updateLabHours = async ({ user, labId, openingHours, slotMatrix }) => {
  for (const [day, hours] of Object.entries(openingHours || {})) {
    if (!hours.isClosed) {
      if (!hours.open || !hours.close) throw Errors.VALIDATION_ERROR(`${day}: give both open and close times, or mark it closed`);
      if (toMinutes(hours.open) >= toMinutes(hours.close)) throw Errors.VALIDATION_ERROR(`${day}: closing time must be after opening time`);
    }
  }
  return editLab({ user, labId }, (lab) => {
    for (const [day, hours] of Object.entries(openingHours || {})) {
      lab.set(`openingHours.${day}`, { open: hours.open, close: hours.close, isClosed: !!hours.isClosed });
    }
    for (const [key, value] of Object.entries(slotMatrix || {})) lab.set(`slotMatrix.${key}`, value);
  });
};

export const updateLabPolicy = async ({ user, labId, policy }) => editLab({ user, labId }, (lab) => {
  for (const [key, value] of Object.entries(policy)) lab.set(`policy.${key}`, value);
});

export const updateLabPayment = async ({ user, labId, upiId, upiName }) => editLab({ user, labId }, (lab) => {
  lab.upiId = upiId;
  if (upiName !== undefined) lab.upiName = upiName;
});

// The declared MIME type must be one of these AND the bytes must start with the matching
// signature, so a file is refused if the client mislabels its content type.
const KYC_FILE_TYPES = {
  'application/pdf': 'pdf',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
};
const BAD_FILE = 'KYC documents must be a PDF, JPEG or PNG file';

export const uploadKycDocument = async ({ user, labId, fileData }) => {
  const lab = await getEditableLab({ user, labId });
  if (!fileData) throw Errors.VALIDATION_ERROR('Attach the document in a "file" field');
  const type = fileData.fields?.type?.value;
  if (!KYC_TYPES.includes(type)) {
    throw Errors.VALIDATION_ERROR(`Send a "type" field before the file, one of: ${KYC_TYPES.join(', ')}`);
  }
  if (!Object.hasOwn(KYC_FILE_TYPES, fileData.mimetype)) throw Errors.VALIDATION_ERROR(BAD_FILE);
  const ext = KYC_FILE_TYPES[fileData.mimetype];

  let buffer;
  try {
    buffer = await readUploadBuffer(fileData, MAX_FILE_SIZE_BYTES);
  } catch (err) {
    if (err?.code === 'FILE_TOO_LARGE') throw Errors.VALIDATION_ERROR(`KYC documents must be ${MAX_FILE_SIZE_MB} MB or smaller`);
    throw err;
  }
  if (!matchesSignature(buffer, fileData.mimetype)) {
    throw Errors.VALIDATION_ERROR(`${BAD_FILE}; the file content does not match its type`);
  }

  // A storage path, not a public URL: documents are only ever served via short-lived signed URLs.
  const uri = `kyc/${lab._id}/${Date.now()}-${crypto.randomBytes(4).toString('hex')}.${ext}`;
  await storage.uploadBuffer(buffer, uri, fileData.mimetype === 'image/jpg' ? 'image/jpeg' : fileData.mimetype);

  // Re-checks "not under review" atomically: a submit may have landed during the upload.
  const updated = await Lab.findOneAndUpdate(
    {
      _id: lab._id,
      onboardingStatus: { $ne: 'SUBMITTED' },
      [`kyc.documents.${MAX_KYC_DOCUMENTS - 1}`]: { $exists: false },
    },
    { $push: { 'kyc.documents': { type, uri, status: 'PENDING' } } },
    { new: true },
  ).catch(async (err) => {
    await discardUpload(uri);
    throw err;
  });
  if (!updated) {
    await discardUpload(uri);
    const now = await Lab.findById(lab._id).select('onboardingStatus').lean();
    if (now?.onboardingStatus === 'SUBMITTED') throw Errors.LAB_UNDER_REVIEW();
    throw Errors.CONFLICT(`A lab can hold at most ${MAX_KYC_DOCUMENTS} KYC documents`);
  }
  return { document: updated.kyc.documents.at(-1).toObject(), kyc: updated.kyc.toObject() };
};

const filled = (s) => typeof s === 'string' && s.trim().length > 0;

// Keys (and their order) are a contract with the dashboard, which links each to the screen that
// fixes it: name, address, location, openingHours, upiId, LAB_LICENCE, tests.
const missingForSubmit = async (lab) => {
  const missing = [];
  if (!filled(lab.name)) missing.push('name');
  const a = lab.address || {};
  if (!filled(a.line1) || !filled(a.city) || !filled(a.state) || !filled(a.zipCode)) missing.push('address');
  const c = lab.location?.coordinates || [];
  if (c.length !== 2 || !c.every(Number.isFinite) || (c[0] === 0 && c[1] === 0)) missing.push('location');
  const hasOpenDay = DAYS.some((d) => {
    const h = lab.openingHours?.[d];
    return h && !h.isClosed && h.open && h.close;
  });
  if (!hasOpenDay) missing.push('openingHours');
  if (!filled(lab.upiId)) missing.push('upiId');
  if (!(lab.kyc?.documents || []).some((d) => d.type === 'LAB_LICENCE' && d.status !== 'REJECTED')) missing.push('LAB_LICENCE');
  if (!(await Test.exists({ lab: lab._id, isActive: true }))) missing.push('tests');
  return missing;
};

export const submitLab = async ({ user, labId }) => {
  const lab = await getPartnerLab({ user, labId });
  if (lab.onboardingStatus === 'APPROVED') throw Errors.CONFLICT('This lab is already approved');
  if (lab.onboardingStatus === 'SUBMITTED') return toDashboardLab(lab); // already waiting for review

  const missing = await missingForSubmit(lab);
  if (missing.length) throw Errors.ONBOARDING_INCOMPLETE(missing);

  // Compare-and-set so a concurrent admin review is never overwritten.
  const updated = await Lab.findOneAndUpdate(
    { _id: lab._id, onboardingStatus: { $in: ['DRAFT', 'REJECTED'] } },
    { $set: { onboardingStatus: 'SUBMITTED', 'kyc.submittedAt': new Date() } },
    { new: true },
  );
  if (!updated) throw Errors.CONFLICT('The lab status changed while submitting; reload and try again');
  return toDashboardLab(updated);
};
