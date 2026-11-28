import crypto from 'crypto';
import mongoose from 'mongoose';
import Test from '../models/test.js';
import HealthPackage from '../models/healthPackage.js';
import { Errors } from '../common/errors.js';
import { toCatalogCode } from './_shared/catalogCode.js';
import { getPartnerLab, getEditableLab } from './partnerLabService.js';

// ---------------------------------------------------------------------------------------------
// Lab-owned catalog. Everything is scoped to the lab chosen by getPartnerLab: ids from the URL are
// only ever looked up together with `lab`, and `lab` itself never comes from a request body.
// Nothing is deleted (bookings reference tests and packages); owners deactivate instead.
// Writes go through getEditableLab, so a lab under review is frozen (LAB_UNDER_REVIEW).
// Changing a price never touches existing bookings: they carry their own pricing snapshot.
// ---------------------------------------------------------------------------------------------

const TEST_FIELDS = ['name', 'price', 'mrp', 'turnaroundHours', 'sampleType', 'fastingHours', 'homeCollection', 'description'];
const TEST_SELECT = '-__v';
const PACKAGE_TEST_SELECT = 'name catalogCode price mrp isActive';

const assertPrices = ({ price, mrp }) => {
  if (!Number.isInteger(price) || !Number.isInteger(mrp) || price <= 0 || mrp < price) throw Errors.INVALID_PRICE();
};

const toId = (id, resource) => {
  if (!mongoose.isValidObjectId(id)) throw Errors.NOT_FOUND(resource);
  return id;
};

const normaliseCode = (code) => {
  const normalised = toCatalogCode(code);
  if (!normalised) throw Errors.VALIDATION_ERROR('catalogCode must contain letters or digits');
  return normalised;
};

// Two live tests with one code in the same lab would make quotes and template adoption ambiguous.
const assertCodeFree = async (labId, catalogCode, exceptId) => {
  const clash = await Test.exists({
    lab: labId, catalogCode, isActive: true, ...(exceptId ? { _id: { $ne: exceptId } } : {}),
  });
  if (clash) throw Errors.CONFLICT(`You already have an active test with the code "${catalogCode}"`);
};

const pick = (obj, keys) => Object.fromEntries(keys.filter((k) => obj[k] !== undefined).map((k) => [k, obj[k]]));

// ----- tests ---------------------------------------------------------------------------------

export const listTests = async (ctx) => {
  const lab = await getPartnerLab(ctx);
  return Test.find({ lab: lab._id }).select(TEST_SELECT).sort({ createdAt: 1 }).lean();
};

export const createTest = async ({ body, ...ctx }) => {
  const lab = await getEditableLab(ctx);
  assertPrices(body);
  const data = pick(body, TEST_FIELDS);
  data.catalogCode = normaliseCode(body.catalogCode ?? body.name);
  await assertCodeFree(lab._id, data.catalogCode);
  const test = await Test.create({ ...data, lab: lab._id, isActive: true });
  return Test.findById(test._id).select(TEST_SELECT).lean();
};

const findOwnTest = async (labId, id) => {
  const test = await Test.findOne({ _id: toId(id, 'Test'), lab: labId });
  if (!test) throw Errors.NOT_FOUND('Test');
  return test;
};

// Full replacement of the editable fields (optional ones left out are cleared), except
// catalogCode, which keeps its value: it is the cross-lab key and must not change by accident.
export const updateTest = async ({ id, body, ...ctx }) => {
  const lab = await getEditableLab(ctx);
  assertPrices(body);
  const test = await findOwnTest(lab._id, id);
  const code = body.catalogCode !== undefined ? normaliseCode(body.catalogCode) : test.catalogCode;
  if (test.isActive) await assertCodeFree(lab._id, code, test._id);
  for (const k of TEST_FIELDS) test.set(k, body[k]);
  test.catalogCode = code;
  await test.save();
  return Test.findById(test._id).select(TEST_SELECT).lean();
};

export const setTestActive = async ({ id, isActive, ...ctx }) => {
  const lab = await getEditableLab(ctx);
  const test = await findOwnTest(lab._id, id);
  if (isActive && !test.isActive) await assertCodeFree(lab._id, test.catalogCode, test._id);
  test.isActive = isActive;
  await test.save();
  return Test.findById(test._id).select(TEST_SELECT).lean();
};

// ----- packages ------------------------------------------------------------------------------

const populated = (query) => query.select('-__v').populate('tests', PACKAGE_TEST_SELECT);

const loadPackage = async (id) => populated(HealthPackage.findById(id)).lean();

const uniqueIds = (ids) => [...new Set(ids.map(String))];

// Every test must exist and belong to this lab. Foreign and unknown ids get the same answer.
const assertOwnTests = async (labId, ids) => {
  const notFound = Errors.VALIDATION_ERROR('One or more tests were not found in your lab');
  if (!ids.every((id) => mongoose.isValidObjectId(id))) throw notFound;
  if ((await Test.countDocuments({ _id: { $in: ids }, lab: labId })) !== ids.length) throw notFound;
};

const newSlug = (name) => `${toCatalogCode(name).slice(0, 60) || 'package'}-${crypto.randomBytes(4).toString('hex')}`;

export const listPackages = async (ctx) => {
  const lab = await getPartnerLab(ctx);
  return populated(HealthPackage.find({ lab: lab._id }).sort({ createdAt: 1 })).lean();
};

export const createPackage = async ({ body, ...ctx }) => {
  const lab = await getEditableLab(ctx);
  assertPrices(body);
  const tests = uniqueIds(body.tests);
  await assertOwnTests(lab._id, tests);
  const pkg = await HealthPackage.create({
    ...pick(body, ['name', 'description', 'price', 'mrp']),
    tests,
    lab: lab._id,
    slug: newSlug(body.name),
    isActive: true,
  });
  return loadPackage(pkg._id);
};

const findOwnPackage = async (labId, id) => {
  const pkg = await HealthPackage.findOne({ _id: toId(id, 'Package'), lab: labId });
  if (!pkg) throw Errors.NOT_FOUND('Package');
  return pkg;
};

export const updatePackage = async ({ id, body, ...ctx }) => {
  const lab = await getEditableLab(ctx);
  assertPrices(body);
  const pkg = await findOwnPackage(lab._id, id);
  const tests = uniqueIds(body.tests);
  await assertOwnTests(lab._id, tests);
  pkg.set({ name: body.name, description: body.description, price: body.price, mrp: body.mrp, tests });
  await pkg.save();
  return loadPackage(pkg._id);
};

export const setPackageActive = async ({ id, isActive, ...ctx }) => {
  const lab = await getEditableLab(ctx);
  const pkg = await findOwnPackage(lab._id, id);
  pkg.isActive = isActive;
  await pkg.save();
  return loadPackage(pkg._id);
};

// ----- platform templates --------------------------------------------------------------------

export const listTemplates = async (ctx) => {
  await getPartnerLab(ctx);
  return populated(HealthPackage.find({ lab: null, isActive: true }).sort({ createdAt: 1 })).lean();
};

// Copies a template into this lab at the owner's price. The template's tests are matched to the
// lab's own active tests by catalogCode; the ones it cannot match come back in the 422.
export const adoptTemplate = async ({ id, body, ...ctx }) => {
  const lab = await getEditableLab(ctx);
  assertPrices(body);
  const template = await HealthPackage.findOne({ _id: toId(id, 'Package template'), lab: null, isActive: true })
    .populate('tests', 'name catalogCode');
  if (!template) throw Errors.NOT_FOUND('Package template');

  const codes = [...new Set(template.tests.map((t) => t.catalogCode || toCatalogCode(t.name)))];
  const own = await Test.find({ lab: lab._id, isActive: true, catalogCode: { $in: codes } }).select('catalogCode').lean();
  const byCode = new Map(own.map((t) => [t.catalogCode, t._id]));
  const missing = codes.filter((c) => !byCode.has(c));
  if (missing.length) throw Errors.TEMPLATE_TESTS_MISSING(missing);

  const pkg = await HealthPackage.create({
    lab: lab._id,
    templateOf: template._id,
    name: template.name,
    description: template.description,
    category: template.category,
    icon: template.icon,
    tests: codes.map((c) => byCode.get(c)),
    price: body.price,
    mrp: body.mrp,
    slug: newSlug(template.name),
    isActive: true,
  });
  return loadPackage(pkg._id);
};
