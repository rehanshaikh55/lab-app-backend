import { verifyJWT } from '../middlewares/authMiddleware.js';
import { requireRoles } from '../middlewares/rbacMiddleware.js';
import {
  getSummary, getLedger, listStatements, getStatement, getStatementPdf, markPaid,
} from '../controllers/partnerEarningsController.js';

const page = { type: 'integer', minimum: 1, default: 1 };
const limit = { type: 'integer', minimum: 1, maximum: 100, default: 20 };
// Strict querystring: unknown keys are a 400 (Ajv would otherwise strip them silently).
const strictQuery = (properties) => ({
  type: 'object', properties, propertyNames: { enum: Object.keys(properties) }, additionalProperties: false,
});
const idParams = { type: 'object', required: ['id'], properties: { id: { type: 'string', maxLength: 64 } } };

// `propertyNames` turns a stray key into a 400 instead of silently stripping it.
const markPaidBody = {
  type: 'object',
  required: ['amount', 'utr'],
  properties: {
    amount: { type: 'integer', minimum: 1, maximum: 10000000 },
    utr: { type: 'string', pattern: '^[A-Za-z0-9]{6,30}$' },
  },
  propertyNames: { enum: ['amount', 'utr'] },
  additionalProperties: false,
};

// The UTR is trimmed before validation so pasted whitespace is not an error.
const trimUtr = async (req) => {
  if (typeof req.body?.utr === 'string') req.body.utr = req.body.utr.trim();
};

export const partnerEarningsRoutes = async (fastify) => {
  // Owner-only: receptionists never see earnings.
  const ownerAuth = { preHandler: [verifyJWT, requireRoles('LAB_OWNER')] };

  fastify.get('/partner/earnings/summary', {
    ...ownerAuth,
    schema: { querystring: strictQuery({ all: { type: 'boolean', default: false } }) },
  }, getSummary);
  fastify.get('/partner/ledger', {
    ...ownerAuth,
    schema: { querystring: strictQuery({
      from: { type: 'string', maxLength: 40 }, to: { type: 'string', maxLength: 40 }, page, limit,
    }) },
  }, getLedger);
  fastify.get('/partner/statements', {
    ...ownerAuth, schema: { querystring: strictQuery({ page, limit }) },
  }, listStatements);
  fastify.get('/partner/statements/:id', { ...ownerAuth, schema: { params: idParams, querystring: { type: 'object', maxProperties: 0 } } }, getStatement);
  fastify.get('/partner/statements/:id/pdf', { ...ownerAuth, schema: { params: idParams, querystring: { type: 'object', maxProperties: 0 } } }, getStatementPdf);
  fastify.post('/partner/statements/:id/mark-paid', {
    preHandler: ownerAuth.preHandler, preValidation: [trimUtr], schema: { params: idParams, body: markPaidBody },
  }, markPaid);
};
