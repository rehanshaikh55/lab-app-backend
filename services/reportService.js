import Report from '../models/report.js';
import Booking from '../models/booking.js';
import { getPartnerLab } from './partnerLabService.js';
import { ownerSafeBooking } from './_shared/partnerBooking.js';
import { storage } from '../integrations/storage/storage.js';
import { Errors } from '../common/errors.js';
import { notify } from './notificationService.js';
import { assertTransition } from './_shared/transitions.js';
import { recordEvent } from './_shared/events.js';

// A report file must live in its own booking's folder (where /partner/reports/upload puts it).
// Anything else — another booking's folder, statements/, invoices/, a path with `..` or a
// backslash — would let a lab get any stored file signed through the report-url endpoint.
export const isBookingReportUri = (uri, bookingId) => {
  if (typeof uri !== 'string') return false;
  const prefix = `reports/${bookingId}/`;
  return uri.startsWith(prefix) && uri.length > prefix.length && !uri.includes('..') && !uri.includes('\\');
};

const assertBookingReportUri = (uri, bookingId) => {
  if (!isBookingReportUri(uri, bookingId)) {
    throw Errors.VALIDATION_ERROR(`uri must be a file uploaded for this booking (reports/${bookingId}/...)`);
  }
};

export const linkReport = async ({ booking, uri, checksum, testId, parameters }) => {
  assertBookingReportUri(uri, booking._id);
  const report = await Report.create({
    booking: booking._id,
    test: testId || booking.tests[0],
    file: { uri, storageProvider: 'FIREBASE', checksum },
    parameters: parameters || [],
    issuedAt: new Date(),
    isAccessible: true,
  });

  const linkedTestId = testId || booking.tests[0];
  booking.reports = booking.reports || [];
  // Replace (not duplicate) any existing entry for this test — handles re-linking a report.
  booking.reports = booking.reports.filter((r) => r.test?.toString() !== linkedTestId.toString());
  booking.reports.push({ test: linkedTestId, report: report._id });

  const allTestIds = booking.tests.map((t) => t.toString());
  const reportedTestIds = new Set(booking.reports.map((r) => r.test?.toString()));
  const allReported = allTestIds.every((id) => reportedTestIds.has(id));

  if (allReported && booking.status !== 'COMPLETED') {
    const fromStatus = booking.status;
    assertTransition(fromStatus, 'COMPLETED');
    booking.status = 'COMPLETED';
    await booking.save();
    await recordEvent({ booking, fromStatus, toStatus: 'COMPLETED', actorType: 'SYSTEM', reason: 'all-reports-linked' });
  } else {
    await booking.save();
  }

  return report;
};

export const replaceReport = async ({ user, labId, oldReportId, uri, checksum, parameters, reason }) => {
  if (!reason) throw Errors.VALIDATION_ERROR('A reason is required to replace a report');
  const old = await Report.findById(oldReportId).populate('booking');
  if (!old) throw Errors.NOT_FOUND('Report');
  const lab = await getPartnerLab({ user, labId });
  if (!old.booking || old.booking.lab.toString() !== lab._id.toString()) {
    throw Errors.NOT_FOUND('Report');
  }
  assertBookingReportUri(uri, old.booking._id);

  const fresh = await Report.create({
    booking: old.booking._id,
    test: old.test,
    file: { uri, storageProvider: 'FIREBASE', checksum },
    parameters: parameters || [],
    issuedAt: new Date(),
    isAccessible: true,
  });

  old.isAccessible = false;
  old.replacedAt = new Date();
  old.replacedBy = fresh._id;
  old.replaceReason = reason;
  await old.save();

  const booking = old.booking;
  booking.reports = (booking.reports || []).map((r) =>
    r.report?.toString() === old._id.toString() ? { test: r.test, report: fresh._id } : r);
  await booking.save();

  // Notify the customer (booking owner) whose report changed — not the lab owner performing the replace.
  await notify({
    userId: booking.user,
    event: 'REPORT_REPLACED',
    title: 'Report updated',
    body: `Your previous report was replaced. Reason: ${reason}`,
  }).catch(() => {});

  return fresh;
};

export const getTatBoard = async ({ user, labId }) => {
  const lab = await getPartnerLab({ user, labId });
  const now = new Date();
  const items = await Booking.aggregate([
    { $match: { lab: lab._id, status: 'PROCESSING' } },
    { $lookup: { from: 'tests', localField: 'tests', foreignField: '_id', as: 'testDocs' } },
    { $addFields: { expectedAt: { $add: ['$createdAt',
        { $multiply: [{ $max: '$testDocs.turnaroundHours' }, 3600 * 1000] }] } } },
    { $addFields: {
        dueSoon: { $and: [{ $gt: ['$expectedAt', now] }, { $lt: ['$expectedAt', new Date(now.getTime() + 4 * 3600 * 1000)] }] },
        overdue: { $lt: ['$expectedAt', now] },
    } },
    { $project: { testDocs: 0 } },
    { $sort: { expectedAt: 1 } },
  ]);
  return { items: items.map(ownerSafeBooking) };
};

export const getReportForUser = async ({ userId, reportId }) => {
  const report = await Report.findById(reportId).populate('booking');
  if (!report || !report.isAccessible) throw Errors.REPORT_ACCESS_DENIED();
  if (report.booking.user.toString() !== userId.toString()) throw Errors.REPORT_ACCESS_DENIED();
  const signedUrl = await storage.getSignedUrl(report.file.uri);
  return {
    signedUrl,
    issuedAt: report.issuedAt,
    parameters: report.parameters || [],
  };
};

export const setRetestReminder = async ({ userId, reportId, intervalDays }) => {
  const report = await Report.findById(reportId).populate('booking');
  if (!report) throw Errors.NOT_FOUND('Report');
  if (report.booking.user.toString() !== userId.toString()) throw Errors.REPORT_ACCESS_DENIED();
  report.remindRetestAt = intervalDays > 0
    ? new Date(Date.now() + intervalDays * 24 * 60 * 60 * 1000)
    : null;
  await report.save();
  return { remindRetestAt: report.remindRetestAt };
};
