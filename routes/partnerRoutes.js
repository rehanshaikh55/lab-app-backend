import { registerMultipart } from './_multipart.js';
import { verifyJWT } from '../middlewares/authMiddleware.js';
import { requireRoles } from '../middlewares/rbacMiddleware.js';
import { NAME_SCHEMA } from './_schemas.js';
import {
  getDailyBookings,
  getPartnerBookings,
  getToday,
  acceptBooking,
  rejectBooking,
  markCollected,
  markProcessing,
  recordPaymentReceived,
  reassignAssistant,
  uploadReport,
  linkReport,
  listAssistants,
  getReportUrl,
  createAssistant,
  updateAssistant,
  setAssistantAvailability,
  getAnalyticsOverview,
  getRevenueAnalytics,
  getSlotsAnalytics,
  getCustomerHistory,
  getTatBoard,
  listLabs,
  getPartnerBooking,
  listStaff,
  createStaff,
  updateStaff,
} from '../controllers/partnerController.js';

export const partnerRoutes = async (fastify) => {
  await registerMultipart(fastify);
  // Owner-only: analytics, staff, settings, earnings, branch list, assistant management.
  const ownerAuth = { preHandler: [verifyJWT, requireRoles('LAB_OWNER')] };
  // Day-to-day desk work, open to receptionists of the branch as well.
  const staffAuth = { preHandler: [verifyJWT, requireRoles('LAB_OWNER', 'LAB_RECEPTIONIST')] };
  const idParams = { type: 'object', required: ['id'], properties: { id: { type: 'string' } } };

  fastify.get('/partner/labs', ownerAuth, listLabs);

  fastify.get('/partner/today',           staffAuth, getToday);
  fastify.get('/partner/bookings/daily',  staffAuth, getDailyBookings);

  fastify.get('/partner/bookings', {
    ...staffAuth,
    schema: {
      querystring: {
        type: 'object',
        properties: {
          status: { type: 'string', enum: ['PENDING', 'CONFIRMED', 'COLLECTED', 'PROCESSING', 'COMPLETED', 'CANCELLED'] },
          page:   { type: 'integer', default: 1 },
          limit:  { type: 'integer', default: 20 },
          from:   { type: 'string', format: 'date' },
          to:     { type: 'string', format: 'date' },
          q:      { type: 'string', minLength: 1, maxLength: 100 },
        },
      },
    },
  }, getPartnerBookings);

  fastify.get('/partner/bookings/:id', { ...staffAuth, schema: { params: idParams } }, getPartnerBooking);

  fastify.post('/partner/bookings/:id/accept', {
    ...staffAuth,
    schema: { params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } } },
  }, acceptBooking);

  fastify.post('/partner/bookings/:id/reject', {
    ...staffAuth,
    schema: {
      params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
      body: {
        type: 'object',
        properties: { reason: { type: 'string' } },
        additionalProperties: false,
      },
    },
  }, rejectBooking);

  fastify.post('/partner/bookings/:id/mark-collected', {
    ...staffAuth,
    schema: { params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } } },
  }, markCollected);

  fastify.post('/partner/bookings/:id/mark-processing', {
    ...staffAuth,
    schema: { params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } } },
  }, markProcessing);

  fastify.post('/partner/bookings/:id/payment-received', {
    ...staffAuth,
    schema: {
      params: idParams,
      body: {
        type: 'object',
        required: ['amount', 'method'],
        properties: {
          amount: { type: 'number', exclusiveMinimum: 0 },
          method: { type: 'string', enum: ['CASH', 'UPI', 'CARD'] },
        },
        // Unknown keys are a 400 rather than silently stripped (see PUT /partner/assistants/:id).
        propertyNames: { enum: ['amount', 'method'] },
        additionalProperties: false,
      },
    },
  }, recordPaymentReceived);

  fastify.post('/partner/bookings/:id/reassign', {
    ...staffAuth,
    schema: {
      params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
      body: {
        type: 'object',
        required: ['assistantId'],
        properties: { assistantId: { type: 'string' } },
        additionalProperties: false,
      },
    },
  }, reassignAssistant);

  fastify.get('/partner/bookings/:id/reports/:reportId/url', {
    ...staffAuth,
    schema: { params: { type: 'object', required: ['id', 'reportId'], properties: { id: { type: 'string' }, reportId: { type: 'string' } } } },
  }, getReportUrl);

  fastify.post('/partner/reports/upload', staffAuth, uploadReport);

  fastify.post('/partner/bookings/:id/report', {
    ...staffAuth,
    schema: {
      params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
      body: {
        type: 'object',
        required: ['uri', 'checksum'],
        properties: {
          uri:        { type: 'string' },
          checksum:   { type: 'string' },
          testId:     { type: 'string' },
          parameters: {
            type: 'array',
            items: {
              type: 'object',
              required: ['name', 'value'],
              properties: {
                name:    { type: 'string' },
                value:   { type: 'string' },
                unit:    { type: 'string' },
                refLow:  { type: 'number' },
                refHigh: { type: 'number' },
                flag:    { type: 'string', enum: ['LOW', 'NORMAL', 'HIGH'] },
              },
              additionalProperties: false,
            },
          },
        },
        additionalProperties: false,
      },
    },
  }, linkReport);

  fastify.get('/partner/assistants', {
    ...staffAuth,
    schema: { querystring: { type: 'object', properties: { includeInactive: { type: 'boolean' } } } },
  }, listAssistants);

  fastify.post('/partner/assistants', {
    ...ownerAuth,
    schema: {
      body: {
        type: 'object',
        required: ['name'],
        properties: {
          name:   { type: 'string' },
          phone:  { type: 'string' },
          userId: { type: 'string' },
        },
        additionalProperties: false,
      },
    },
  }, createAssistant);

  fastify.put('/partner/assistants/:id', {
    ...ownerAuth,
    schema: {
      params: idParams,
      body: {
        type: 'object',
        properties: {
          name:     { type: 'string' },
          phone:    { type: 'string' },
          isActive: { type: 'boolean' },
        },
        // Fastify's Ajv strips unknown keys (removeAdditional); propertyNames makes them a 400
        // so a client trying to set `lab` or `user` is told so instead of silently ignored.
        propertyNames: { enum: ['name', 'phone', 'isActive'] },
        additionalProperties: false,
      },
    },
  }, updateAssistant);

  fastify.put('/partner/assistants/:id/availability', {
    ...ownerAuth,
    schema: { params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } } },
  }, setAssistantAvailability);

  fastify.get('/partner/analytics/overview', ownerAuth, getAnalyticsOverview);

  fastify.get('/partner/analytics/revenue', {
    ...ownerAuth,
    schema: {
      querystring: {
        type: 'object',
        properties: {
          from: { type: 'string', format: 'date' },
          to:   { type: 'string', format: 'date' },
        },
      },
    },
  }, getRevenueAnalytics);

  fastify.get('/partner/analytics/slots', ownerAuth, getSlotsAnalytics);

  fastify.get('/partner/customers/:customerId/history', {
    ...staffAuth,
    schema: { params: { type: 'object', required: ['customerId'], properties: { customerId: { type: 'string' } } } },
  }, getCustomerHistory);

  fastify.get('/partner/tat-board', staffAuth, getTatBoard);

  fastify.get('/partner/staff', ownerAuth, listStaff);

  fastify.post('/partner/staff', {
    ...ownerAuth,
    schema: {
      body: {
        type: 'object',
        required: ['name', 'email', 'password'],
        properties: {
          name:     NAME_SCHEMA,
          email:    { type: 'string', format: 'email' },
          phone:    { type: 'string' },
          password: { type: 'string', minLength: 6 },
        },
        additionalProperties: false,
      },
    },
  }, createStaff);

  fastify.patch('/partner/staff/:id', {
    ...ownerAuth,
    schema: {
      params: idParams,
      body: {
        type: 'object',
        required: ['active'],
        properties: { active: { type: 'boolean' } },
        additionalProperties: false,
      },
    },
  }, updateStaff);
};
