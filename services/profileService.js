import User from '../models/user.js';
import Session from '../models/session.js';
import { geocodeAddress, reverseGeocode } from './locationService.js';
import { notify } from './notificationService.js';
import { Errors } from '../common/errors.js';

const SAFE_SELECT = '-passwordHash -resetToken -resetTokenExpiry';
const GRACE_DAYS = 30;

// Legacy users predate the registration flow and have no stored value: read them as fully registered (2).
export const withRegistrationStep = (user) =>
  (user ? { ...user.toJSON(), registrationStep: user.registrationStep ?? 2 } : user);

export const getProfile = async (userId) => {
  const user = await User.findById(userId).select(SAFE_SELECT);
  if (!user) throw Errors.NOT_FOUND('User');
  return withRegistrationStep(user);
};

// birthDate = today minus `age` years (same month/day).
const birthDateFromAge = (age) => {
  const d = new Date();
  d.setFullYear(d.getFullYear() - age);
  return d;
};

export const updateProfile = async ({ userId, body }) => {
  const update = {};
  for (const k of ['name', 'phone', 'fcmToken', 'gender']) {
    if (body[k] !== undefined) update[k] = body[k];
  }
  for (const k of ['weight', 'height', 'bloodGroup']) {
    if (body[k] !== undefined) update[k] = body[k];
  }
  if (body.birthDate !== undefined) update.birthDate = new Date(body.birthDate);
  if (body.age !== undefined) update.birthDate = birthDateFromAge(body.age);
  const ops = { $set: update };
  // Only ever increases: $max is atomic, so concurrent requests cannot lower the stored value.
  if (body.registrationStep !== undefined) ops.$max = { registrationStep: body.registrationStep };
  const user = await User.findByIdAndUpdate(userId, ops, { new: true }).select(SAFE_SELECT);
  return withRegistrationStep(user);
};

// The parts of an address that decide where it is. Landmark (line2) is left out: it misleads the lookup.
const PLACE_FIELDS = ['line1', 'city', 'state', 'zipCode', 'country'];

// [lng, lat] for an address, or undefined when it cannot be found. Never blocks saving the address.
const locateAddress = async (addr) => {
  // Without a key geocodeAddress returns a made-up Bangalore location; do not store that.
  if (!process.env.GOOGLE_MAPS_API_KEY) return undefined;
  try {
    const geo = await geocodeAddress(PLACE_FIELDS.map((k) => addr[k]).filter(Boolean).join(', '));
    return geo.coordinates;
  } catch (err) {
    console.warn(`Address lookup failed: ${err.message}`);
    return undefined;
  }
};

export const addAddress = async ({ userId, body }) => {
  const user = await User.findById(userId);
  if (!user) throw Errors.NOT_FOUND('User');
  const { label, line1, line2, city, state, zipCode } = body;
  const country = body.country || 'India';
  const coordinates = body.coordinates ?? await locateAddress({ line1, city, state, zipCode, country });
  user.addresses.push({ label, line1, line2, city, state, zipCode, country, coordinates });
  await user.save();
  return user.addresses;
};

export const updateAddress = async ({ userId, addressId, body }) => {
  const user = await User.findById(userId);
  if (!user) throw Errors.NOT_FOUND('User');
  const addr = user.addresses.id(addressId);
  if (!addr) throw Errors.NOT_FOUND('Address');
  const moved = PLACE_FIELDS.some((k) => body[k] !== undefined && body[k] !== addr[k]);
  for (const k of ['label', 'line1', 'line2', 'city', 'state', 'zipCode', 'country', 'coordinates']) {
    if (body[k] !== undefined) addr[k] = k === 'coordinates' && body[k] === null ? [] : body[k];
  }
  if (body.coordinates === undefined && (moved || addr.coordinates?.length !== 2)) {
    addr.coordinates = (await locateAddress(addr)) ?? [];
  }
  await user.save();
  return user.addresses;
};

export const deleteAddress = async ({ userId, addressId }) => {
  const user = await User.findById(userId);
  if (!user) throw Errors.NOT_FOUND('User');
  user.addresses = user.addresses.filter((a) => a._id.toString() !== addressId);
  await user.save();
  return user.addresses;
};

export const updateLocation = async ({ userId, address, latitude, longitude }) => {
  const hasCoords = latitude !== undefined && longitude !== undefined;
  let coords = [longitude ?? 0, latitude ?? 0];
  let resolvedAddress = address;
  let addressDetails = null;
  if (address && !hasCoords) {
    try {
      const geo = await geocodeAddress(address);
      coords = geo.coordinates || coords;
      resolvedAddress = geo.address || address;
    } catch { /* keep originals */ }
  } else if (hasCoords && !address) {
    try {
      const geo = await reverseGeocode(latitude, longitude);
      resolvedAddress = geo.address || `${latitude},${longitude}`;
      if (geo.city || geo.state || geo.zipCode) {
        addressDetails = {
          line1: geo.address || '', city: geo.city || '', state: geo.state || '',
          zipCode: geo.zipCode || '', country: geo.country || 'India',
        };
      }
    } catch (err) {
      console.warn(`Location name lookup failed: ${err.message}`);
      resolvedAddress = `${latitude},${longitude}`;
    }
  }
  const user = await User.findByIdAndUpdate(
    userId,
    { location: { type: 'Point', coordinates: coords } },
    { new: true },
  ).select(SAFE_SELECT);
  return { user, resolvedAddress, addressDetails };
};

// Dependents (Phase 2 Task 18)

export const listDependents = async (userId) => {
  const user = await User.findById(userId).select('dependents');
  if (!user) throw Errors.NOT_FOUND('User');
  return user.dependents || [];
};

export const addDependent = async ({ userId, body }) => {
  const user = await User.findById(userId);
  if (!user) throw Errors.NOT_FOUND('User');
  const { name, relation, gender, birthDate } = body;
  const bd = body.age !== undefined ? birthDateFromAge(body.age) : (birthDate ? new Date(birthDate) : undefined);
  user.dependents.push({ name, relation, gender, birthDate: bd });
  await user.save();
  return user.dependents;
};

export const updateDependent = async ({ userId, dependentId, body }) => {
  const user = await User.findById(userId);
  if (!user) throw Errors.NOT_FOUND('User');
  const dep = user.dependents.id(dependentId);
  if (!dep) throw Errors.NOT_FOUND('Dependent');
  for (const k of ['name', 'relation', 'gender']) {
    if (body[k] !== undefined) dep[k] = body[k];
  }
  if (body.birthDate !== undefined) dep.birthDate = body.birthDate ? new Date(body.birthDate) : undefined;
  if (body.age !== undefined) dep.birthDate = birthDateFromAge(body.age);
  await user.save();
  return user.dependents;
};

export const deleteDependent = async ({ userId, dependentId }) => {
  const user = await User.findById(userId);
  if (!user) throw Errors.NOT_FOUND('User');
  user.dependents = user.dependents.filter((d) => d._id.toString() !== dependentId);
  await user.save();
  return user.dependents;
};

// Account deletion grace period (Task 24, PRD §6.1 FR-7): "30-day grace period,
// irreversible after." Requesting deletion also logs the account out everywhere
// (all Session rows are dropped) since a scheduled-for-deletion account shouldn't
// keep active sessions around; login itself is still allowed during the grace
// period per the plan (no extra blocking behavior beyond what's specified).

export const requestAccountDeletion = async ({ userId }) => {
  const user = await User.findById(userId);
  if (!user) throw Errors.NOT_FOUND('User');
  user.deletionScheduledAt = new Date(Date.now() + GRACE_DAYS * 24 * 3600 * 1000);
  await user.save();
  await Session.deleteMany({ user: userId });
  await notify({
    userId,
    event: 'ACCOUNT_DELETION_REQUESTED',
    title: 'Account deletion scheduled',
    body: `Your account will be deleted on ${user.deletionScheduledAt.toDateString()}. You can cancel until then.`,
  });
  return { deletionScheduledAt: user.deletionScheduledAt };
};

export const cancelAccountDeletion = async ({ userId }) => {
  const user = await User.findById(userId);
  if (!user) throw Errors.NOT_FOUND('User');
  if (!user.deletionScheduledAt) throw Errors.VALIDATION_ERROR('No deletion is scheduled');
  if (user.deletionScheduledAt < new Date()) throw Errors.VALIDATION_ERROR('Grace period has elapsed');
  user.deletionScheduledAt = null;
  await user.save();
  return { message: 'Account deletion cancelled' };
};
