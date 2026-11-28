import * as earnings from '../services/earningsService.js';
import { markStatementPaid } from '../services/statementService.js';
import { getPartnerLab } from '../services/partnerLabService.js';
import { asyncHandler } from '../utils/asyncHandler.js';

const ctx = (req) => ({ user: req.user, labId: req.headers['x-lab-id'] });

export const getSummary = asyncHandler(async (req, reply) =>
  reply.send(await earnings.getEarningsSummary({ ...ctx(req), all: req.query.all === true })));

export const getLedger = asyncHandler(async (req, reply) =>
  reply.send(await earnings.listLedger({ from: req.query.from, to: req.query.to, page: req.query.page, limit: req.query.limit, ...ctx(req) })));

export const listStatements = asyncHandler(async (req, reply) =>
  reply.send(await earnings.listStatements({ page: req.query.page, limit: req.query.limit, ...ctx(req) })));

export const getStatement = asyncHandler(async (req, reply) =>
  reply.send(await earnings.getStatementDetail({ ...ctx(req), id: req.params.id })));

export const getStatementPdf = asyncHandler(async (req, reply) => {
  const url = await earnings.getStatementPdfUrl({ ...ctx(req), id: req.params.id });
  if ((req.headers.accept || '').includes('application/json')) return reply.send({ url });
  return reply.redirect(url, 302);
});

export const markPaid = asyncHandler(async (req, reply) => {
  const lab = await getPartnerLab(ctx(req));
  const statement = await markStatementPaid({
    lab, statementId: req.params.id, amount: req.body.amount, utr: req.body.utr,
  });
  return reply.send(earnings.toStatementView(statement));
});
