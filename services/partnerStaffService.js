import bcrypt from 'bcryptjs';
import mongoose from 'mongoose';
import User from '../models/user.js';
import Session from '../models/session.js';
import { Errors } from '../common/errors.js';

const ROLE = 'LAB_RECEPTIONIST';

// A receptionist is "active" while they hold the role. Deactivating removes the role, so
// requireRoles rejects them on the very next request (verifyJWT reloads the user each time).
const toReceptionist = (u) => ({
  _id: u._id, name: u.name, email: u.email, phone: u.phone, active: (u.roles || []).includes(ROLE),
});

export const listReceptionists = async ({ lab }) => {
  const users = await User.find({ labId: lab._id }).select('name email phone roles').sort({ createdAt: 1 });
  return users.map(toReceptionist);
};

export const createReceptionist = async ({ lab, name, email, phone, password }) => {
  if (await User.exists({ email: email.toLowerCase() })) throw Errors.CONFLICT('Email already in use');
  const user = await User.create({
    name, email, phone, roles: [ROLE], labId: lab._id,
    passwordHash: await bcrypt.hash(password, 12),
  });
  return { _id: user._id, name: user.name, email: user.email };
};

export const setReceptionistActive = async ({ lab, userId, active }) => {
  if (!mongoose.isValidObjectId(userId)) throw Errors.NOT_FOUND('Receptionist');
  const user = await User.findOneAndUpdate(
    { _id: userId, labId: lab._id },
    active ? { $addToSet: { roles: ROLE } } : { $pull: { roles: ROLE } },
    { new: true },
  );
  if (!user) throw Errors.NOT_FOUND('Receptionist');
  // Revoke refresh tokens so a deactivated receptionist cannot keep a session alive.
  if (!active) await Session.deleteMany({ user: user._id });
  return toReceptionist(user);
};
