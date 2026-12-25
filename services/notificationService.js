import User from '../models/user.js';
import Notification from '../models/notification.js';
import { FCM_ENABLED } from '../config/env.js';
import { initFirebase } from '../config/firebase.js';
import { brevoTransport } from '../integrations/email/brevo.js';
import { labResponseDeadline } from './_shared/labResponse.js';
import { formatIstDate } from './_shared/dues.js';

// userId -> Set<socket>
const sockets = new Map();

export const registerSocket = (userId, socket) => {
  const key = userId.toString();
  if (!sockets.has(key)) sockets.set(key, new Set());
  sockets.get(key).add(socket);
};

export const unregisterSocket = (userId, socket) => {
  const key = userId.toString();
  sockets.get(key)?.delete(socket);
  if (sockets.get(key)?.size === 0) sockets.delete(key);
};

const broadcast = (userId, payload) => {
  const set = sockets.get(userId.toString());
  if (!set) return;
  for (const s of set) {
    try {
      if (s.readyState === 1) s.send(JSON.stringify(payload));
    } catch {
      /* ignore broken socket */
    }
  }
};

const sendPush = async (userId, title, body, data) => {
  if (!FCM_ENABLED) return;
  try {
    const fb = initFirebase();
    if (!fb) return;
    const user = await User.findById(userId).select('fcmToken');
    if (!user?.fcmToken) return;
    await fb.messaging().send({
      token: user.fcmToken,
      notification: { title, body },
      data: Object.fromEntries(Object.entries(data || {}).map(([k, v]) => [k, String(v)])),
    });
  } catch {
    /* never block the request on push failure */
  }
};

export const notify = async ({ userId, event, title, body, data }) => {
  const payload = { event, title, body, data, at: new Date().toISOString() };
  let doc = null;
  try {
    doc = await Notification.create({ user: userId, event, title, body, data });
  } catch {
    /* model may not yet exist in some tests; broadcast anyway */
  }
  broadcast(userId, doc ? { id: doc._id.toString(), ...payload } : payload);
  await sendPush(userId, title, body, data);
  return doc;
};

// In-app/push notification to every Labzy admin user (role ADMIN). Throws on lookup failure;
// callers that must not fail decide how to log it.
export const notifyAdmins = async ({ event, title, body, data }) => {
  const admins = await User.find({ roles: 'ADMIN' }).select('_id').lean();
  for (const admin of admins) await notify({ userId: admin._id, event, title, body, data });
  return admins.length;
};

const HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]);

// Emails a user through Brevo (the provider that works on Render, which blocks SMTP).
// Returns false when no provider is configured or the user has no email; throws on send
// failure — callers that must not fail decide how to log it.
export const emailUser = async ({ userId, subject, text, html }) => {
  const apiKey = process.env.BREVO_API_KEY;
  if (!apiKey) return false;
  const user = await User.findById(userId).select('email');
  if (!user?.email) return false;
  await brevoTransport(apiKey).sendMail({ to: user.email, subject, text, html: html || `<p>${escapeHtml(text)}</p>` });
  return true;
};

const STATUS_COPY = {
  CONFIRMED:  ['Booking confirmed', 'Your lab booking is confirmed.'],
  COLLECTED:  ['Sample collected', 'Your sample has been collected.'],
  PROCESSING: ['Processing your sample', 'Your sample is now being processed.'],
  COMPLETED:  ['Report ready', 'Your report is ready to view.'],
  CANCELLED:  ['Booking cancelled', 'Your booking was cancelled.'],
};

export const notifyBookingStatus = async (booking) => {
  const copy = STATUS_COPY[booking.status];
  if (!copy) return;
  await notify({
    userId: booking.user,
    event: 'BOOKING_STATUS',
    title: copy[0],
    body: copy[1],
    data: { bookingId: booking._id.toString(), status: booking.status },
  });
};

const formatIstDateTime = (date) => new Date(date).toLocaleString('en-IN', {
  timeZone: 'Asia/Kolkata', weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit',
});

// Tells the lab owner about a new booking, in-app and by email, and by when to answer it.
// Email is not private enough for health data: no patient name, address or tests. Never throws.
export const notifyLabOfNewBooking = async ({ booking, lab }) => {
  try {
    const title = `New booking ${booking.code}`;
    const kind = booking.collectionType === 'HOME' ? 'Home collection' : 'Lab visit';
    const body = `${kind} at ${lab.name} on ${formatIstDate(booking.scheduledDate)}, ${booking.slot.start}. `
      + `Accept or reject it by ${formatIstDateTime(labResponseDeadline({ booking, lab }))}, or it will be cancelled automatically.`;
    await notify({ userId: lab.owner, event: 'NEW_BOOKING', title, body,
      data: { bookingId: booking._id.toString(), labId: lab._id.toString() } });
    const site = process.env.PARTNER_DASHBOARD_URL?.trim().replace(/\/+$/, '');
    const text = `${body} ${site ? `Open the booking: ${site}/bookings/${booking._id}` : 'Open it in your Labzy partner dashboard.'}`;
    const sent = await emailUser({ userId: lab.owner, subject: `${title} — Labzy`, text });
    if (!sent) console.warn(`[booking] new-booking email for ${booking._id} not sent: no email provider or owner address`);
  } catch (err) {
    console.error(`[booking] new-booking alert failed for ${booking._id}:`, err.message);
  }
};

export const listNotifications = async ({ userId, page = 1, limit = 20 }) => {
  const skip = (parseInt(page) - 1) * parseInt(limit);
  const [items, total, unread] = await Promise.all([
    Notification.find({ user: userId }).sort({ createdAt: -1 }).skip(skip).limit(parseInt(limit)),
    Notification.countDocuments({ user: userId }),
    Notification.countDocuments({ user: userId, readAt: null }),
  ]);
  return { items, total, unread, page: parseInt(page), limit: parseInt(limit) };
};

export const markRead = async ({ userId, id }) =>
  Notification.findOneAndUpdate({ _id: id, user: userId }, { readAt: new Date() }, { new: true });

export const markAllRead = async ({ userId }) => {
  const r = await Notification.updateMany({ user: userId, readAt: null }, { readAt: new Date() });
  return { matched: r.matchedCount, modified: r.modifiedCount };
};

export const unreadCount = async ({ userId }) => ({
  unread: await Notification.countDocuments({ user: userId, readAt: null }),
});
