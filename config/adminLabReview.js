import { fileURLToPath } from 'node:url';
import { ComponentLoader, flat } from 'adminjs';
import mongoose from 'mongoose';
import { assertSafeKey } from '../integrations/storage/r2.js';
import { storage } from '../integrations/storage/storage.js';
import Lab from '../models/lab.js';
import Test from '../models/test.js';

export const adminComponentLoader = new ComponentLoader();
const reviewView = fileURLToPath(new URL('./adminLabReviewView.jsx', import.meta.url));
const reviewComponent = adminComponentLoader.add('LabOnboardingReview', reviewView);

const documentPath = (rootPath, labId, index) => `${rootPath}/lab-documents/${labId}/${index}`;

function documentKey(labId, uri) {
  if (typeof uri !== 'string' || !uri.startsWith(`kyc/${labId}/`)) return null;
  try {
    return assertSafeKey(uri);
  } catch {
    return null;
  }
}

export const reviewOnboardingAction = {
  actionType: 'record',
  icon: 'FileText',
  component: reviewComponent,
  isAccessible: ({ currentAdmin }) => Boolean(currentAdmin?.email),
  handler: async (_request, reply, { record, currentAdmin, _admin, h }) => {
    reply.header('Cache-Control', 'private, no-store');
    const { id, title, recordActions, bulkActions } = record.toJSON(currentAdmin);
    const lab = flat.unflatten(record.params);
    const owner = record.populated.owner?.params;
    const documents = (lab.kyc?.documents ?? []).map((document, index) => ({
      index,
      type: document.type,
      status: document.status,
      note: document.note,
      openUrl: documentKey(id, document.uri) ? documentPath(_admin.options.rootPath, id, index) : null,
    })).reverse();
    const activeTestCount = await Test.countDocuments({ lab: id, isActive: true });

    return {
      record: {
        id, title, recordActions, bulkActions, populated: {}, errors: {},
        params: {
          onboardingStatus: lab.onboardingStatus,
          onboardingReview: {
            lab: {
              name: lab.name,
              email: lab.email,
              phone: lab.phone,
              address: lab.address,
              coordinates: lab.location?.coordinates,
              upiId: lab.upiId,
              upiName: lab.upiName,
            },
            owner: owner && { name: owner.name, email: owner.email, phone: owner.phone },
            openingHours: lab.openingHours,
            slotMatrix: lab.slotMatrix,
            policy: lab.policy,
            documents,
            submittedAt: lab.kyc?.submittedAt,
            reviewedAt: lab.kyc?.reviewedAt,
            reviewNote: lab.kyc?.reviewNote,
            activeTestCount,
            testsUrl: h.listUrl('Test', `?${new URLSearchParams({ 'filters.lab': id })}`),
          },
        },
      },
    };
  },
};

export function registerLabDocumentRoute(app, admin) {
  const { rootPath, loginPath } = admin.options;
  app.get(documentPath(rootPath, ':labId', ':index'), async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    reply.header('Referrer-Policy', 'no-referrer');
    if (!request.session.get('adminUser')?.email) return reply.redirect(loginPath);

    const { labId, index } = request.params;
    if (!mongoose.isObjectIdOrHexString(labId) || !/^(0|[1-9]\d*)$/.test(index)) {
      return reply.code(404).type('text/plain').send('Document not found.');
    }
    const lab = await Lab.findById(labId).select('kyc.documents').lean();
    const key = lab && documentKey(lab._id, lab.kyc?.documents?.[Number(index)]?.uri);
    if (!key) return reply.code(404).type('text/plain').send('Document not found.');

    try {
      if (!(await storage.getMetadata(key))) {
        return reply.code(404).type('text/plain').send('This document is no longer available.');
      }
      const url = await storage.getSignedUrl(key);
      if (url) return reply.redirect(url);
    } catch (error) {
      request.log.error({ storageError: error?.name }, 'Admin could not open a KYC document');
    }
    return reply.code(503).type('text/plain').send('Document storage is temporarily unavailable. Try opening the document again.');
  });
}
