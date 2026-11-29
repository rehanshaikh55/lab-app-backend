import * as partnerLabService from '../services/partnerLabService.js';
import { asyncHandler } from '../utils/asyncHandler.js';

// Which branch the request acts on: the web dashboard switches branches with the X-Lab-Id header.
const partnerCtx = (req) => ({ user: req.user, labId: req.headers['x-lab-id'] });

export const createLab = asyncHandler(async (req, reply) =>
  reply.code(201).send({
    lab: await partnerLabService.createLab({
      user: req.user,
      name: req.body.name,
      phone: req.body.phone,
      address: req.body.address,
      location: req.body.location,
    }),
  }));

export const getLab = asyncHandler(async (req, reply) => {
  const isOwner = (req.user.roles || []).includes('LAB_OWNER');
  const lab = isOwner
    ? await partnerLabService.getOwnerLab(partnerCtx(req))
    : await partnerLabService.getStaffLab(partnerCtx(req));
  return reply.code(200).send({ lab });
});

export const updateProfile = asyncHandler(async (req, reply) =>
  reply.code(200).send({ lab: await partnerLabService.updateLabProfile({ ...partnerCtx(req), update: req.body }) }));

export const updateHours = asyncHandler(async (req, reply) =>
  reply.code(200).send({
    lab: await partnerLabService.updateLabHours({
      ...partnerCtx(req),
      openingHours: req.body.openingHours,
      slotMatrix: req.body.slotMatrix,
    }),
  }));

export const updatePolicy = asyncHandler(async (req, reply) =>
  reply.code(200).send({ lab: await partnerLabService.updateLabPolicy({ ...partnerCtx(req), policy: req.body }) }));

export const updatePayment = asyncHandler(async (req, reply) =>
  reply.code(200).send({
    lab: await partnerLabService.updateLabPayment({
      ...partnerCtx(req),
      upiId: req.body.upiId,
      upiName: req.body.upiName,
    }),
  }));

export const uploadKyc = asyncHandler(async (req, reply) =>
  reply.code(201).send(await partnerLabService.uploadKycDocument({
    ...partnerCtx(req),
    fileData: await req.file(),
  })));

export const submitLab = asyncHandler(async (req, reply) =>
  reply.code(200).send({ lab: await partnerLabService.submitLab(partnerCtx(req)) }));
