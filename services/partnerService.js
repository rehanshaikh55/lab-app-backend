import crypto from 'crypto';
import Booking from '../models/booking.js';
import BookingEvent from '../models/bookingEvent.js';
import User from '../models/user.js';
import LabAssistant from '../models/labAssistant.js';
import { storage } from '../integrations/storage/storage.js';
import { matchesSignature } from '../integrations/storage/fileSignature.js';
import { MAX_FILE_SIZE_BYTES } from '../config/env.js';
import Report from '../models/report.js';
import mongoose from 'mongoose';
import { Errors, DomainError } from '../common/errors.js';
import { escapeRegex } from './_shared/escapeRegex.js';
import { readUploadBuffer } from './_shared/readUpload.js';
import { assertPreCollectionCancel, assertTransition, saveTransition } from './_shared/transitions.js';
import { recordEvent } from './_shared/events.js';
import { toPartnerBooking } from './_shared/partnerBooking.js';
import { getPartnerLab } from './partnerLabService.js';
import * as ledgerService from './ledgerService.js';
import { releaseSlot } from './slotCapacityService.js';
import { linkReport as linkReportDoc, isBookingReportUri } from './reportService.js';
import { notifyBookingStatus } from './notificationService.js';

const DAY_MS = 24 * 60 * 60 * 1000;

const actorTypeOf = (user) => ((user.roles || []).includes('LAB_OWNER') ? 'LAB_OWNER' : 'LAB_RECEPTIONIST');

// Time each booking was collected (first COLLECTED event), or null. One query for the whole list.
const withCollectedAt = async (bookings) => {
  const events = await BookingEvent.find({ booking: { $in: bookings.map((b) => b._id) }, toStatus: 'COLLECTED' })
    .sort({ createdAt: 1 }).select('booking createdAt').lean();
  const at = new Map();
  for (const e of events) if (!at.has(String(e.booking))) at.set(String(e.booking), e.createdAt);
  return bookings.map((b) => ({ ...toPartnerBooking(b), collectedAt: at.get(String(b._id)) ?? null }));
};

const findPartnerBooking = async ({ user, labId, bookingId }, instance) => {
  const lab = await getPartnerLab({ user, labId });
  const booking = await Booking.findOne({ _id: bookingId, lab: lab._id });
  if (!booking) throw Errors.BOOKING_NOT_FOUND(instance);
  return { lab, booking };
};

export const getDailyBookings = async ({ user, labId }) => {
  const lab = await getPartnerLab({ user, labId });
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const tomorrow = new Date(today);
  tomorrow.setDate(tomorrow.getDate() + 1);
  const bookings = await Booking.find({
    lab: lab._id,
    scheduledDate: { $gte: today, $lt: tomorrow },
  })
    .populate('user', 'name phone email')
    .populate('tests', 'name price turnaroundHours')
    .populate('labAssistant', 'name phone')
    .sort({ 'slot.start': 1 });
  return { bookings: await withCollectedAt(bookings), date: today.toISOString().split('T')[0] };
};

// `from`/`to` are inclusive calendar days on scheduledDate. `q` matches the booking code,
// the patient snapshot name, or the booking user's name/phone — case-insensitive and literal.
export const getPartnerBookings = async ({ user, labId, status, from, to, q, page = 1, limit = 20 }) => {
  const lab = await getPartnerLab({ user, labId });
  const query = { lab: lab._id };
  if (status) query.status = status;
  if (from || to) {
    query.scheduledDate = {};
    if (from) query.scheduledDate.$gte = new Date(from);
    if (to) query.scheduledDate.$lt = new Date(new Date(to).getTime() + DAY_MS);
  }
  if (q) {
    const re = new RegExp(escapeRegex(q), 'i');
    const customerIds = await User.find({
      _id: { $in: await Booking.distinct('user', { lab: lab._id }) },
      $or: [{ name: re }, { phone: re }],
    }).distinct('_id');
    query.$or = [{ code: re }, { 'patient.name': re }, { user: { $in: customerIds } }];
  }
  const skip = (parseInt(page) - 1) * parseInt(limit);
  const [bookings, total] = await Promise.all([
    Booking.find(query)
      .populate('user', 'name phone email')
      .populate('tests', 'name price turnaroundHours')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(parseInt(limit)),
    Booking.countDocuments(query),
  ]);
  return {
    bookings: await withCollectedAt(bookings),
    total,
    page: parseInt(page),
    limit: parseInt(limit),
  };
};

export const getPartnerBooking = async ({ user, labId, bookingId }) => {
  const { booking } = await findPartnerBooking({ user, labId, bookingId }, `/partner/bookings/${bookingId}`);
  await booking.populate([
    { path: 'user', select: 'name phone email' },
    { path: 'tests', select: 'name price turnaroundHours' },
    { path: 'labAssistant', select: 'name phone' },
    { path: 'reports.report' },
  ]);
  const events = await BookingEvent.find({ booking: booking._id }).sort({ createdAt: 1 });
  return { booking: toPartnerBooking(booking), events };
};

export const getTodaySummary = async ({ user, labId }) => {
  const lab = await getPartnerLab({ user, labId });
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const tomorrow = new Date(today);
  tomorrow.setDate(tomorrow.getDate() + 1);
  const match = { lab: lab._id, scheduledDate: { $gte: today, $lt: tomorrow } };
  const [total, pending, inProgress, done, requests] = await Promise.all([
    Booking.countDocuments(match),
    Booking.countDocuments({ ...match, status: 'PENDING' }),
    Booking.countDocuments({ ...match, status: { $in: ['CONFIRMED', 'COLLECTED', 'PROCESSING'] } }),
    Booking.countDocuments({ ...match, status: 'COMPLETED' }),
    Booking.find({ ...match, status: 'PENDING' })
      .populate('user', 'name phone')
      .populate('tests', 'name price turnaroundHours')
      .sort({ createdAt: 1 })
      .limit(10),
  ]);
  return {
    lab: { id: lab._id, name: lab.name },
    stats: { total, pending, inProgress, done },
    requests: await withCollectedAt(requests),
  };
};

export const acceptBooking = async ({ user, labId, bookingId }) => {
  const { booking } = await findPartnerBooking({ user, labId, bookingId }, `/partner/bookings/${bookingId}`);
  assertTransition(booking.status, 'CONFIRMED', `Cannot confirm a ${booking.status} booking`);
  const fromStatus = booking.status;
  booking.status = 'CONFIRMED';
  await saveTransition(booking, fromStatus);
  await recordEvent({ booking, fromStatus, toStatus: 'CONFIRMED', actorType: actorTypeOf(user), actorId: user._id });
  notifyBookingStatus(booking).catch(() => {});
  return toPartnerBooking(booking);
};

export const rejectBooking = async ({ user, labId, bookingId, reason }) => {
  const { booking } = await findPartnerBooking({ user, labId, bookingId }, `/partner/bookings/${bookingId}`);
  assertPreCollectionCancel(booking.status, `Cannot reject a ${booking.status} booking`);
  const fromStatus = booking.status;
  booking.status = 'CANCELLED';
  booking.cancelBy = 'LAB';
  booking.cancelReason = reason || 'Rejected by lab';
  await saveTransition(booking, fromStatus);
  await recordEvent({ booking, fromStatus, toStatus: 'CANCELLED', actorType: actorTypeOf(user), actorId: user._id, reason: booking.cancelReason });
  await releaseSlot({ labId: booking.lab, scheduledDate: booking.scheduledDate, slotStart: booking.slot.start });
  notifyBookingStatus(booking).catch(() => {});
  return toPartnerBooking(booking);
};

const advance = async ({ user, labId, bookingId, toStatus, allowedFrom }) => {
  const { booking } = await findPartnerBooking({ user, labId, bookingId }, `/partner/bookings/${bookingId}`);
  if (!allowedFrom.includes(booking.status)) {
    throw Errors.INVALID_BOOKING_TRANSITION(`Cannot move booking from ${booking.status} to ${toStatus}`);
  }
  assertTransition(booking.status, toStatus, `Cannot move booking from ${booking.status} to ${toStatus}`);
  const fromStatus = booking.status;
  booking.status = toStatus;
  await saveTransition(booking, fromStatus);
  await recordEvent({ booking, fromStatus, toStatus, actorType: actorTypeOf(user), actorId: user._id });
  notifyBookingStatus(booking).catch(() => {});
  return toPartnerBooking(booking);
};

export const markCollected  = (args) => advance({ ...args, toStatus: 'COLLECTED',  allowedFrom: ['CONFIRMED'] });
export const markProcessing = (args) => advance({ ...args, toStatus: 'PROCESSING', allowedFrom: ['COLLECTED'] });

// Lab confirms what the patient paid. Same branch scoping as every partner booking lookup
// ({ _id, lab }): a booking of another branch is a 404.
export const recordPaymentReceived = async ({ user, labId, bookingId, amount, method }) => {
  const lab = await getPartnerLab({ user, labId });
  const booking = await ledgerService.recordPaymentReceived({ lab, bookingId, amount, method, actor: user });
  return toPartnerBooking(booking);
};

export const reassignAssistant = async ({ user, labId, bookingId, assistantId }) => {
  const { lab, booking } = await findPartnerBooking({ user, labId, bookingId }, `/partner/bookings/${bookingId}`);
  const assistant = await LabAssistant.findOne({ _id: assistantId, lab: lab._id, isActive: true });
  if (!assistant) throw Errors.ASSISTANT_UNAVAILABLE();
  const fromStatus = booking.status;
  booking.labAssistant = assistantId;
  if (!booking.visitOtp) {
    booking.visitOtp = String(crypto.randomInt(1000, 9999));
  }
  if (booking.status === 'CONFIRMED') {
    assertTransition(booking.status, 'ASSISTANT_ASSIGNED');
    booking.status = 'ASSISTANT_ASSIGNED';
  }
  await booking.save();
  if (booking.status !== fromStatus) {
    await recordEvent({ booking, fromStatus, toStatus: booking.status, actorType: actorTypeOf(user), actorId: user._id });
  }
  return toPartnerBooking(booking);
};

export const uploadReportFile = async ({ user, labId, fileData }) => {
  await getPartnerLab({ user, labId });
  if (!fileData) throw Errors.VALIDATION_ERROR('No file uploaded');
  if (fileData.mimetype !== 'application/pdf') throw Errors.INVALID_FILE_TYPE();
  const buffer = await readUploadBuffer(fileData, MAX_FILE_SIZE_BYTES);
  if (!matchesSignature(buffer, 'application/pdf')) throw Errors.INVALID_FILE_TYPE();
  const checksum = crypto.createHash('sha256').update(buffer).digest('hex');
  const bookingId = fileData.fields?.bookingId?.value;
  const folder = mongoose.isValidObjectId(bookingId) ? String(bookingId).toLowerCase() : 'tmp';
  const filePath = `reports/${folder}/${Date.now()}-${crypto.randomBytes(4).toString('hex')}.pdf`;
  await storage.uploadBuffer(buffer, filePath, 'application/pdf');
  return { uri: filePath, checksum };
};

export const linkReport = async ({ user, labId, bookingId, uri, checksum, testId, parameters }) => {
  const { booking } = await findPartnerBooking({ user, labId, bookingId }, `/partner/bookings/${bookingId}/report`);
  const report = await linkReportDoc({ booking, uri, checksum, testId, parameters });
  notifyBookingStatus(booking).catch(() => {});
  return report;
};

// Short-lived signed URL for one report of a booking of this lab (another lab's is a 404).
export const getReportUrl = async ({ user, labId, bookingId, reportId }) => {
  const instance = `/partner/bookings/${bookingId}/reports/${reportId}/url`;
  const { booking } = await findPartnerBooking({ user, labId, bookingId }, instance);
  if (!mongoose.isValidObjectId(reportId)) throw Errors.NOT_FOUND('Report', instance);
  const report = await Report.findOne({ _id: reportId, booking: booking._id });
  // Never sign a stored uri outside this booking's folder (legacy or tampered rows).
  if (!report || !isBookingReportUri(report.file?.uri, booking._id)) throw Errors.NOT_FOUND('Report', instance);
  const url = await storage.getSignedUrl(report.file.uri);
  // Storage returns null if signing fails.
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) {
    throw new DomainError('REPORT_UNAVAILABLE', 503, 'The report file is not available right now, please try again shortly', instance);
  }
  return { url };
};

export const listAssistants = async ({ user, labId, includeInactive = false }) => {
  const lab = await getPartnerLab({ user, labId });
  return LabAssistant.find({ lab: lab._id, ...(includeInactive ? {} : { isActive: true }) });
};

export const createAssistant = async ({ user, labId, name, phone, assistantUserId }) => {
  const lab = await getPartnerLab({ user, labId });
  return LabAssistant.create({
    lab: lab._id,
    user: assistantUserId || user._id,
    name,
    phone,
  });
};

// Only these fields are editable; `lab` and `user` must never be reassigned through an update.
const ASSISTANT_EDITABLE = ['name', 'phone', 'isActive'];

export const updateAssistant = async ({ user, labId, assistantId, update }) => {
  const lab = await getPartnerLab({ user, labId });
  const $set = {};
  for (const k of ASSISTANT_EDITABLE) if (update?.[k] !== undefined) $set[k] = update[k];
  const assistant = await LabAssistant.findOneAndUpdate(
    { _id: assistantId, lab: lab._id },
    { $set },
    { new: true },
  );
  if (!assistant) throw Errors.NOT_FOUND('Assistant');
  return assistant;
};

export const setAssistantAvailability = async ({ user, labId, assistantId, availability }) => {
  const lab = await getPartnerLab({ user, labId });
  const assistant = await LabAssistant.findOneAndUpdate(
    { _id: assistantId, lab: lab._id },
    { availability },
    { new: true },
  );
  if (!assistant) throw Errors.NOT_FOUND('Assistant');
  return assistant;
};

export const getAnalyticsOverview = async ({ user, labId }) => {
  const lab = await getPartnerLab({ user, labId });
  const [totalBookings, completedBookings, cancelledBookings, revenueResult] = await Promise.all([
    Booking.countDocuments({ lab: lab._id }),
    Booking.countDocuments({ lab: lab._id, status: 'COMPLETED' }),
    Booking.countDocuments({ lab: lab._id, status: 'CANCELLED' }),
    Booking.aggregate([
      { $match: { lab: lab._id, status: 'COMPLETED' } },
      { $group: { _id: null, total: { $sum: '$totalAmount' } } },
    ]),
  ]);
  const topTests = await Booking.aggregate([
    { $match: { lab: lab._id, status: { $in: ['CONFIRMED', 'COLLECTED', 'PROCESSING', 'COMPLETED'] } } },
    { $unwind: '$tests' },
    { $group: { _id: '$tests', count: { $sum: 1 } } },
    { $sort: { count: -1 } },
    { $limit: 5 },
    { $lookup: { from: 'tests', localField: '_id', foreignField: '_id', as: 'test' } },
    { $unwind: '$test' },
    { $project: { name: '$test.name', count: 1 } },
  ]);
  return {
    totalBookings,
    completedBookings,
    cancelledBookings,
    totalRevenue: revenueResult[0]?.total || 0,
    topTests,
  };
};

export const getRevenueAnalytics = async ({ user, labId, from, to }) => {
  const lab = await getPartnerLab({ user, labId });
  const match = { lab: lab._id, status: 'COMPLETED' };
  if (from || to) {
    // Calendar days in IST: `from` starts at 00:00 IST, `to` includes the whole IST day.
    match.createdAt = {};
    if (from) match.createdAt.$gte = new Date(`${from}T00:00:00+05:30`);
    if (to) match.createdAt.$lt = new Date(new Date(`${to}T00:00:00+05:30`).getTime() + DAY_MS);
  }
  const revenue = await Booking.aggregate([
    { $match: match },
    {
      $group: {
        _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: '+05:30' } },
        revenue: { $sum: '$totalAmount' },
        count: { $sum: 1 },
      },
    },
    { $sort: { _id: 1 } },
  ]);
  return { revenue };
};

export const getSlotsAnalytics = async ({ user, labId }) => {
  const lab = await getPartnerLab({ user, labId });
  const peakSlots = await Booking.aggregate([
    { $match: { lab: lab._id, status: { $in: ['CONFIRMED', 'COLLECTED', 'PROCESSING', 'COMPLETED'] } } },
    { $group: { _id: '$slot.start', count: { $sum: 1 } } },
    { $sort: { count: -1 } },
    { $limit: 10 },
  ]);
  return { peakSlots };
};

export const getCustomerHistory = async ({ user, labId, customerId }) => {
  const lab = await getPartnerLab({ user, labId });
  const bookings = await Booking.find({ lab: lab._id, user: customerId })
    .populate('tests', 'name price')
    .populate('reports.report')
    .sort({ createdAt: -1 });
  return { bookings: bookings.map(toPartnerBooking) };
};
