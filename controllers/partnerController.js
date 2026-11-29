import * as partnerService from '../services/partnerService.js';
import * as partnerLabService from '../services/partnerLabService.js';
import * as partnerStaffService from '../services/partnerStaffService.js';
import * as reportService from '../services/reportService.js';
import { asyncHandler } from '../utils/asyncHandler.js';

// Who is acting and on which branch: the web dashboard switches branches with the X-Lab-Id header.
const partnerCtx = (req) => ({ user: req.user, labId: req.headers['x-lab-id'] });

export const listLabs = asyncHandler(async (req, reply) =>
  reply.code(200).send({ labs: await partnerLabService.listOwnerLabs(req.user) }));

export const getDailyBookings = asyncHandler(async (req, reply) =>
  reply.code(200).send(await partnerService.getDailyBookings(partnerCtx(req))));

export const getPartnerBookings = asyncHandler(async (req, reply) =>
  reply.code(200).send(await partnerService.getPartnerBookings({
    status: req.query.status, from: req.query.from, to: req.query.to, q: req.query.q,
    page: req.query.page, limit: req.query.limit,
    ...partnerCtx(req),
  })));

export const getPartnerBooking = asyncHandler(async (req, reply) =>
  reply.code(200).send(await partnerService.getPartnerBooking({
    ...partnerCtx(req),
    bookingId: req.params.id,
  })));

export const getToday = asyncHandler(async (req, reply) =>
  reply.code(200).send(await partnerService.getTodaySummary(partnerCtx(req))));

export const acceptBooking = asyncHandler(async (req, reply) =>
  reply.code(200).send({
    booking: await partnerService.acceptBooking({
      ...partnerCtx(req),
      bookingId: req.params.id,
    }),
  }));

export const rejectBooking = asyncHandler(async (req, reply) =>
  reply.code(200).send({
    booking: await partnerService.rejectBooking({
      ...partnerCtx(req),
      bookingId: req.params.id,
      reason: req.body?.reason,
    }),
  }));

export const markCollected = asyncHandler(async (req, reply) =>
  reply.code(200).send({
    booking: await partnerService.markCollected({
      ...partnerCtx(req),
      bookingId: req.params.id,
    }),
  }));

export const recordPaymentReceived = asyncHandler(async (req, reply) =>
  reply.code(200).send({
    booking: await partnerService.recordPaymentReceived({
      ...partnerCtx(req),
      bookingId: req.params.id,
      amount: req.body.amount,
      method: req.body.method,
    }),
  }));

export const markProcessing = asyncHandler(async (req, reply) =>
  reply.code(200).send({
    booking: await partnerService.markProcessing({
      ...partnerCtx(req),
      bookingId: req.params.id,
    }),
  }));

export const reassignAssistant = asyncHandler(async (req, reply) =>
  reply.code(200).send({
    booking: await partnerService.reassignAssistant({
      ...partnerCtx(req),
      bookingId: req.params.id,
      assistantId: req.body.assistantId,
    }),
  }));

export const uploadReport = asyncHandler(async (req, reply) =>
  reply.code(200).send(await partnerService.uploadReportFile({
    ...partnerCtx(req),
    fileData: await req.file(),
  })));

export const linkReport = asyncHandler(async (req, reply) =>
  reply.code(201).send({
    report: await partnerService.linkReport({
      uri: req.body.uri, checksum: req.body.checksum, testId: req.body.testId, parameters: req.body.parameters,
      ...partnerCtx(req),
      bookingId: req.params.id,
    }),
  }));

export const listAssistants = asyncHandler(async (req, reply) =>
  reply.code(200).send({
    assistants: await partnerService.listAssistants({
      ...partnerCtx(req),
      // Only owners may see deactivated assistants; for staff the flag is ignored.
      includeInactive: req.query?.includeInactive === true && (req.user.roles || []).includes('LAB_OWNER'),
    }),
  }));

export const getReportUrl = asyncHandler(async (req, reply) =>
  reply.code(200).send(await partnerService.getReportUrl({
    ...partnerCtx(req),
    bookingId: req.params.id,
    reportId: req.params.reportId,
  })));

export const createAssistant = asyncHandler(async (req, reply) =>
  reply.code(201).send({
    assistant: await partnerService.createAssistant({
      ...partnerCtx(req),
      name: req.body.name,
      phone: req.body.phone,
      assistantUserId: req.body.userId,
    }),
  }));

export const updateAssistant = asyncHandler(async (req, reply) =>
  reply.code(200).send({
    assistant: await partnerService.updateAssistant({
      ...partnerCtx(req),
      assistantId: req.params.id,
      update: req.body,
    }),
  }));

export const setAssistantAvailability = asyncHandler(async (req, reply) =>
  reply.code(200).send({
    assistant: await partnerService.setAssistantAvailability({
      ...partnerCtx(req),
      assistantId: req.params.id,
      availability: req.body,
    }),
  }));

export const getAnalyticsOverview = asyncHandler(async (req, reply) =>
  reply.code(200).send(await partnerService.getAnalyticsOverview(partnerCtx(req))));

export const getRevenueAnalytics = asyncHandler(async (req, reply) =>
  reply.code(200).send(await partnerService.getRevenueAnalytics({
    from: req.query.from, to: req.query.to,
    ...partnerCtx(req),
  })));

export const getSlotsAnalytics = asyncHandler(async (req, reply) =>
  reply.code(200).send(await partnerService.getSlotsAnalytics(partnerCtx(req))));

export const getCustomerHistory = asyncHandler(async (req, reply) =>
  reply.code(200).send(await partnerService.getCustomerHistory({
    ...partnerCtx(req),
    customerId: req.params.customerId,
  })));

export const getTatBoard = asyncHandler(async (req, reply) =>
  reply.code(200).send(await reportService.getTatBoard(partnerCtx(req))));

export const listStaff = asyncHandler(async (req, reply) => {
  const lab = await partnerLabService.getPartnerLab(partnerCtx(req));
  return reply.code(200).send({ receptionists: await partnerStaffService.listReceptionists({ lab }) });
});

export const createStaff = asyncHandler(async (req, reply) => {
  const lab = await partnerLabService.getPartnerLab(partnerCtx(req));
  const { name, email, phone, password } = req.body;
  return reply.code(201).send({
    receptionist: await partnerStaffService.createReceptionist({ lab, name, email, phone, password }),
  });
});

export const updateStaff = asyncHandler(async (req, reply) => {
  const lab = await partnerLabService.getPartnerLab(partnerCtx(req));
  return reply.code(200).send({
    receptionist: await partnerStaffService.setReceptionistActive({ lab, userId: req.params.id, active: req.body.active }),
  });
});
