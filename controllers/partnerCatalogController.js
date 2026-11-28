import * as catalog from '../services/partnerCatalogService.js';
import { asyncHandler } from '../utils/asyncHandler.js';

// Which branch the request acts on: the web dashboard switches branches with the X-Lab-Id header.
const ctx = (req) => ({ user: req.user, labId: req.headers['x-lab-id'] });

// Responses are the bare document / array (what the dashboard reads), not an envelope.
export const listTests = asyncHandler(async (req, reply) => reply.code(200).send(await catalog.listTests(ctx(req))));

export const createTest = asyncHandler(async (req, reply) =>
  reply.code(201).send(await catalog.createTest({ ...ctx(req), body: req.body })));

export const updateTest = asyncHandler(async (req, reply) =>
  reply.code(200).send(await catalog.updateTest({ ...ctx(req), id: req.params.id, body: req.body })));

export const setTestActive = asyncHandler(async (req, reply) =>
  reply.code(200).send(await catalog.setTestActive({ ...ctx(req), id: req.params.id, isActive: req.body.isActive })));

export const listPackages = asyncHandler(async (req, reply) => reply.code(200).send(await catalog.listPackages(ctx(req))));

export const createPackage = asyncHandler(async (req, reply) =>
  reply.code(201).send(await catalog.createPackage({ ...ctx(req), body: req.body })));

export const updatePackage = asyncHandler(async (req, reply) =>
  reply.code(200).send(await catalog.updatePackage({ ...ctx(req), id: req.params.id, body: req.body })));

export const setPackageActive = asyncHandler(async (req, reply) =>
  reply.code(200).send(await catalog.setPackageActive({ ...ctx(req), id: req.params.id, isActive: req.body.isActive })));

export const listTemplates = asyncHandler(async (req, reply) =>
  reply.code(200).send(await catalog.listTemplates(ctx(req))));

export const adoptTemplate = asyncHandler(async (req, reply) =>
  reply.code(201).send(await catalog.adoptTemplate({ ...ctx(req), id: req.params.id, body: req.body })));
