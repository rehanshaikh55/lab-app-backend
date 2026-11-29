import { registerMultipart } from './_multipart.js';
import { verifyJWT } from '../middlewares/authMiddleware.js';
import { requireRoles } from '../middlewares/rbacMiddleware.js';
import { UPI_PATTERN } from '../services/partnerLabService.js';
import {
  createLab,
  getLab,
  updateProfile,
  updateHours,
  updatePolicy,
  updatePayment,
  uploadKyc,
  submitLab,
} from '../controllers/partnerLabController.js';
import {
  listTests,
  createTest,
  updateTest,
  setTestActive,
  listPackages,
  createPackage,
  updatePackage,
  setPackageActive,
  listTemplates,
  adoptTemplate,
} from '../controllers/partnerCatalogController.js';

// Fastify's Ajv strips unknown keys (removeAdditional) instead of failing. `propertyNames` turns
// a stray key into a 400, so a body can never sneak in onboardingStatus, isVerified,
// commissionRate, owner, bookingsPausedForDues or kyc review fields — the client is told rather
// than silently ignored. Every object below, nested ones included, is built with `strictObject`.
const strictObject = (properties, extra = {}) => ({
  type: 'object',
  properties,
  propertyNames: { enum: Object.keys(properties) },
  additionalProperties: false,
  ...extra,
});

const str = (maxLength, minLength = 0) => ({ type: 'string', minLength, maxLength });

const addressProps = {
  line1:   str(200, 1),
  line2:   str(200),
  city:    str(100, 1),
  state:   str(100, 1),
  zipCode: str(12, 3),
};
const location = strictObject({
  lat: { type: 'number', minimum: -90, maximum: 90 },
  lng: { type: 'number', minimum: -180, maximum: 180 },
}, { required: ['lat', 'lng'] });

const HHMM = { type: 'string', pattern: '^([01]\\d|2[0-3]):[0-5]\\d$' };
const daySchedule = strictObject({ open: HHMM, close: HHMM, isClosed: { type: 'boolean' } });
const DAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];

const money = { type: 'number', minimum: 0, maximum: 100000 };

const createBody = strictObject({
  name: str(120, 2),
  phone: { type: 'string', pattern: '^\\+?[0-9 -]{8,15}$' },
  address: strictObject(addressProps, { required: ['line1', 'city', 'state', 'zipCode'] }),
  location,
}, { required: ['name', 'address', 'location'] });

const profileBody = strictObject({
  name: str(120, 2),
  phone: { type: 'string', pattern: '^\\+?[0-9 -]{8,15}$' },
  email: { type: 'string', format: 'email', maxLength: 200 },
  description: str(2000),
  offerText: str(200),
  amenities: { type: 'array', maxItems: 30, items: str(60, 1) },
  address: strictObject(addressProps, { minProperties: 1 }),
  location,
}, { minProperties: 1 });

const hoursBody = strictObject({
  openingHours: strictObject(Object.fromEntries(DAYS.map((d) => [d, daySchedule])), { minProperties: 1 }),
  slotMatrix: strictObject({
    duration:           { type: 'integer', minimum: 5, maximum: 480 },
    intervalMinutes:    { type: 'integer', minimum: 5, maximum: 480 },
    maxBookingsPerSlot: { type: 'integer', minimum: 1, maximum: 500 },
  }, { minProperties: 1 }),
}, { minProperties: 1 });

const policyBody = strictObject({
  homeCollectionFee:         money,
  homeCollectionWaiverAbove: money,
  cancellationFee:           money,
  cancellationCutoffHours:   { type: 'number', minimum: 0, maximum: 168 },
  noShowFee:                 money,
}, { minProperties: 1 });

const paymentBody = strictObject({
  upiId:   { type: 'string', pattern: UPI_PATTERN },
  upiName: str(100, 1),
}, { required: ['upiId'] });

// Submit takes no input; any body key is refused. No `type`, so a request with no body at all
// (what the dashboard sends) passes — `maxProperties` only constrains objects.
const emptyBody = { maxProperties: 0 };

// Catalog bodies. Price and mrp are plain numbers here so that a fractional or non-positive price
// reaches the service and gets the specific INVALID_PRICE error rather than a generic 400.
const price = { type: 'number' };
const SAMPLE_TYPES = ['Blood', 'Urine', 'Stool', 'Swab', 'Imaging', 'Other'];
const objectId = { type: 'string', minLength: 1, maxLength: 64 };
const idParams = { type: 'object', required: ['id'], properties: { id: { type: 'string', maxLength: 64 } } };

const testBody = strictObject({
  name: str(120, 2),
  catalogCode: str(80, 1),
  price,
  mrp: price,
  turnaroundHours: { type: 'integer', minimum: 1, maximum: 720 },
  sampleType: { type: 'string', enum: SAMPLE_TYPES },
  fastingHours: { type: 'integer', minimum: 0, maximum: 48 },
  homeCollection: { type: 'boolean' },
  description: str(2000),
}, { required: ['name', 'price', 'mrp', 'turnaroundHours', 'sampleType', 'homeCollection'] });

const packageBody = strictObject({
  name: str(120, 2),
  description: str(2000),
  tests: { type: 'array', minItems: 1, maxItems: 100, items: objectId },
  price,
  mrp: price,
}, { required: ['name', 'tests', 'price', 'mrp'] });

const adoptBody = strictObject({ price, mrp: price }, { required: ['price', 'mrp'] });
const activeBody = strictObject({ isActive: { type: 'boolean' } }, { required: ['isActive'] });

export const partnerLabRoutes = async (fastify) => {
  await registerMultipart(fastify);
  // Onboarding and lab settings are owner-only. Every route except create acts on the lab
  // chosen by X-Lab-Id (via getPartnerLab).
  const ownerAuth = { preHandler: [verifyJWT, requireRoles('LAB_OWNER')] };
  const staffAuth = { preHandler: [verifyJWT, requireRoles('LAB_OWNER', 'LAB_RECEPTIONIST')] };

  // Creates a DRAFT lab; also how an owner adds another branch.
  fastify.post('/partner/lab', { ...ownerAuth, schema: { body: createBody } }, createLab);
  fastify.get('/partner/lab', staffAuth, getLab);
  fastify.put('/partner/lab', { ...ownerAuth, schema: { body: profileBody } }, updateProfile);
  fastify.put('/partner/lab/hours', { ...ownerAuth, schema: { body: hoursBody } }, updateHours);
  fastify.put('/partner/lab/policy', { ...ownerAuth, schema: { body: policyBody } }, updatePolicy);
  fastify.put('/partner/lab/payment', { ...ownerAuth, schema: { body: paymentBody } }, updatePayment);
  // multipart/form-data: a `type` field, then the `file` part (validated in the service).
  fastify.post('/partner/lab/kyc', ownerAuth, uploadKyc);
  fastify.post('/partner/lab/submit', { ...ownerAuth, schema: { body: emptyBody } }, submitLab);

  // Catalog: staff (owner and receptionist) read, only the owner writes.
  const body = (schema) => ({ ...ownerAuth, schema: { body: schema } });
  const withId = (schema) => ({ ...ownerAuth, schema: { params: idParams, body: schema } });

  fastify.get('/partner/tests', staffAuth, listTests);
  fastify.post('/partner/tests', body(testBody), createTest);
  fastify.put('/partner/tests/:id', withId(testBody), updateTest);
  fastify.patch('/partner/tests/:id/active', withId(activeBody), setTestActive);

  fastify.get('/partner/packages', staffAuth, listPackages);
  fastify.post('/partner/packages', body(packageBody), createPackage);
  fastify.put('/partner/packages/:id', withId(packageBody), updatePackage);
  fastify.patch('/partner/packages/:id/active', withId(activeBody), setPackageActive);

  fastify.get('/partner/package-templates', staffAuth, listTemplates);
  fastify.post('/partner/package-templates/:id/adopt', withId(adoptBody), adoptTemplate);
};
