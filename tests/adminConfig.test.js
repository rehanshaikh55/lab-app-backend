import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { setupTestApp, teardownTestApp } from './helpers/buildApp.js';
import User from '../models/user.js';
import Lab from '../models/lab.js';
import LedgerEntry from '../models/ledgerEntry.js';
import Statement from '../models/statement.js';
import PlatformSettings from '../models/platformSettings.js';
import LabChangeLog from '../models/labChangeLog.js';

// The AdminJS UI can't be driven here: these check the resource wiring and that each custom action
// is a thin wrapper that calls the right (separately tested) service.
let app, admin, cfg, setup, DuesOverview, ensureDuesOverviewView, svc;
let Errors;

before(async () => {
  app = await setupTestApp();
  setup = await import('../config/setup.js');
  admin = setup.admin;
  cfg = await import('../config/adminFinanceResources.js');
  ({ default: DuesOverview, ensureDuesOverviewView } = await import('../models/duesOverview.js'));
  svc = await import('../services/platformSettingsService.js');
  ({ Errors } = await import('../common/errors.js'));
});
after(async () => { await teardownTestApp(app); });
beforeEach(async () => {
  await LedgerEntry.collection.deleteMany({}); // raw: the model refuses deletes
  await Promise.all([Lab, Statement, PlatformSettings, User].map((m) => m.deleteMany({})));
  svc.invalidatePlatformSettingsCache();
});

const optionsFor = (model) => admin.options.resources.find((r) => r.resource === model)?.options;
const LAB_ID = '64b000000000000000000001';

const fakeServices = () => {
  const calls = [];
  const rec = (name) => async (args) => { calls.push([name, args]); };
  return {
    calls,
    approveLab: rec('approveLab'), rejectLab: rec('rejectLab'), setDuesPauseOverride: rec('setDuesPauseOverride'),
    confirmDuesPayment: rec('confirmDuesPayment'), waiveStatement: rec('waiveStatement'),
    rejectPaymentClaim: rec('rejectPaymentClaim'), cancelCollectedBooking: rec('cancelCollectedBooking'),
  };
};

const ctxFor = (params, id = 'rec1') => {
  const record = { id: () => id, params, toJSON: () => ({ id, params }) };
  const resource = { id: () => 'R', findOne: async () => null };
  return { record, resource, h: {}, currentAdmin: { id: 'admin1', email: 'boss@labzy.test' } };
};

test('all finance resources are registered with the right restrictions', () => {
  for (const model of [Lab, PlatformSettings, Statement, LedgerEntry, LabChangeLog, DuesOverview]) {
    assert.ok(optionsFor(model), `${model.modelName} registered`);
  }
  const lab = optionsFor(Lab);
  assert.ok(lab.listProperties.includes('onboardingStatus') && lab.listProperties.includes('bookingsPausedForDues'));
  for (const a of ['approve', 'reject', 'overridePause']) assert.equal(lab.actions[a].actionType, 'record', a);
  assert.equal(lab.properties.onboardingStatus.isDisabled.edit, true);
  const st = optionsFor(Statement);
  assert.ok(st.filterProperties.includes('status'));
  assert.equal(st.actions.confirmPayment.actionType, 'record');
  assert.equal(st.actions.waive.actionType, 'record');
  // append-only data: no edit/delete anywhere; ledger "new" is the only writer
  const ledger = optionsFor(LedgerEntry);
  for (const a of ['edit', 'delete', 'bulkDelete']) assert.equal(ledger.actions[a].isAccessible, false, `ledger ${a}`);
  assert.equal(typeof ledger.actions.new.before, 'function');
  const log = optionsFor(LabChangeLog);
  for (const a of ['new', 'edit', 'delete', 'bulkDelete']) assert.equal(log.actions[a].isAccessible, false, `changelog ${a}`);
  assert.equal(optionsFor(PlatformSettings).actions.delete.isAccessible, false);
  assert.equal(admin.findResource('Lab') != null && admin.findResource('LedgerEntry') != null, true);
});

test('Lab actions call the matching service and are only offered when they apply', async () => {
  const s = fakeServices();
  const a = cfg.buildLabActions(s);
  assert.equal(a.approve.isAccessible({ record: { params: { onboardingStatus: 'SUBMITTED' } } }), true);
  assert.equal(a.approve.isAccessible({ record: { params: { onboardingStatus: 'APPROVED' } } }), false);
  assert.equal(a.reject.isAccessible({ record: { params: { onboardingStatus: 'DRAFT' } } }), false);

  const ok = await a.approve.handler({}, {}, ctxFor({ onboardingStatus: 'SUBMITTED' }, LAB_ID));
  assert.deepEqual(s.calls[0], ['approveLab', { labId: LAB_ID, adminId: 'admin1' }]);
  assert.equal(ok.notice.type, 'success');

  await a.reject.handler({}, {}, ctxFor({ onboardingStatus: 'SUBMITTED', 'kyc.reviewNote': 'Licence unreadable' }, LAB_ID));
  assert.deepEqual(s.calls[1], ['rejectLab', { labId: LAB_ID, adminId: 'admin1', note: 'Licence unreadable' }]);

  const before = Date.now();
  await a.overridePause.handler({}, {}, ctxFor({}, LAB_ID));
  const [name, args] = s.calls[2];
  assert.equal(name, 'setDuesPauseOverride');
  assert.equal(args.labId, LAB_ID);
  const days = (args.until.getTime() - before) / 864e5;
  assert.ok(days > 6.99 && days < 7.01, `7 days, got ${days}`);
});

test('a service DomainError becomes an error notice, other errors propagate', async () => {
  const a = cfg.buildLabActions({ ...fakeServices(), rejectLab: async () => { throw Errors.VALIDATION_ERROR('A note explaining the rejection is required'); } });
  const res = await a.reject.handler({}, {}, ctxFor({ onboardingStatus: 'SUBMITTED' }, LAB_ID));
  assert.equal(res.notice.type, 'error');
  assert.match(res.notice.message, /note explaining/);
  const boom = cfg.buildLabActions({ ...fakeServices(), approveLab: async () => { throw new Error('db down'); } });
  await assert.rejects(boom.approve.handler({}, {}, ctxFor({}, LAB_ID)), /db down/);
});

test('Statement actions: confirm uses the owner-reported amount, waive passes a note', async () => {
  const s = fakeServices();
  const a = cfg.buildStatementActions(s);
  const pending = { lab: LAB_ID, 'pendingPayment.amount': 129, status: 'OVERDUE', closedAt: '2026-01-01' };
  assert.equal(a.confirmPayment.isAccessible({ record: { params: pending } }), true);
  assert.equal(a.confirmPayment.isAccessible({ record: { params: { lab: LAB_ID } } }), false);
  assert.equal(a.waive.isAccessible({ record: { params: pending } }), true);
  assert.equal(a.waive.isAccessible({ record: { params: { ...pending, status: 'PAID' } } }), false);
  for (const k of ['new', 'edit', 'delete', 'bulkDelete']) assert.equal(a[k].isAccessible, false);

  await a.confirmPayment.handler({}, {}, ctxFor(pending, 'stmt1'));
  assert.deepEqual(s.calls[0], ['confirmDuesPayment', { labId: LAB_ID, statementId: 'stmt1', adminId: 'admin1' }]);
  await a.waive.handler({}, {}, ctxFor(pending, 'stmt1'));
  assert.equal(s.calls[1][0], 'waiveStatement');
  assert.equal(s.calls[1][1].statementId, 'stmt1');
  assert.match(s.calls[1][1].note, /boss@labzy\.test/);
  // Reject claim: offered only while a claim awaits confirmation.
  assert.equal(a.rejectClaim.actionType, 'record');
  assert.equal(a.rejectClaim.isAccessible({ record: { params: pending } }), true);
  assert.equal(a.rejectClaim.isAccessible({ record: { params: { lab: LAB_ID } } }), false);
  await a.rejectClaim.handler({}, {}, ctxFor(pending, 'stmt1'));
  assert.equal(s.calls[2][0], 'rejectPaymentClaim');
  assert.equal(s.calls[2][1].statementId, 'stmt1');
  assert.equal(s.calls[2][1].adminId, 'admin1');
  assert.ok(s.calls[2][1].reason);
  assert.equal(optionsFor(Statement).actions.rejectClaim.actionType, 'record');
});

test('Booking action: cancel after collection is offered only on COLLECTED and calls the admin service', async () => {
  const s = fakeServices();
  const a = cfg.buildBookingActions(s);
  assert.equal(a.cancelCollected.actionType, 'record');
  assert.equal(a.cancelCollected.isAccessible({ record: { params: { status: 'COLLECTED' } } }), true);
  for (const status of ['CONFIRMED', 'PROCESSING', 'CANCELLED']) {
    assert.equal(a.cancelCollected.isAccessible({ record: { params: { status } } }), false, status);
  }
  await a.cancelCollected.handler({}, {}, ctxFor({ status: 'COLLECTED', cancelReason: 'Sample lost' }, 'bk1'));
  assert.deepEqual(s.calls[0], ['cancelCollectedBooking', { bookingId: 'bk1', adminId: 'admin1', reason: 'Sample lost' }]);
  await a.cancelCollected.handler({}, {}, ctxFor({ status: 'COLLECTED' }, 'bk2'));
  assert.match(s.calls[1][1].reason, /boss@labzy\.test/);
  const Booking = (await import('../models/booking.js')).default;
  assert.equal(optionsFor(Booking).actions.cancelCollected.actionType, 'record');
});

test('PlatformSettings edit hook invalidates the cached settings', async () => {
  const doc = await svc.getPlatformSettings();
  assert.equal(doc.convenienceFee, 29);
  await PlatformSettings.updateOne({ _id: doc._id }, { $set: { convenienceFee: 35 } });
  assert.equal((await svc.getPlatformSettings()).convenienceFee, 29, 'still cached');
  const response = { record: {} };
  const out = await optionsFor(PlatformSettings).actions.edit.after(response, {}, {});
  assert.equal(out, response);
  assert.equal((await svc.getPlatformSettings()).convenienceFee, 35);
});

test('LedgerEntry new: forced to ADJUSTMENT, whitelisted fields, validated; hook recomputes the lab', async () => {
  const before = optionsFor(LedgerEntry).actions.new.before;
  const ctx = { currentAdmin: { id: 'admin1' } };
  const out = await before({ method: 'post', payload: {
    lab: LAB_ID, amount: '-50', note: ' goodwill ', type: 'DUES_PAYMENT', booking: LAB_ID, statement: LAB_ID, oncePerBooking: true,
  } }, ctx);
  assert.deepEqual(out.payload, { lab: LAB_ID, amount: -50, note: ' goodwill ', type: 'ADJUSTMENT', createdBy: 'admin1' });
  assert.equal((await before({ method: 'get' }, ctx)).method, 'get');
  await assert.rejects(before({ method: 'post', payload: { lab: LAB_ID, amount: 0, note: 'x' } }, ctx), (e) => e.name === 'ValidationError');
  await assert.rejects(before({ method: 'post', payload: { lab: LAB_ID, amount: 1.5, note: 'x' } }, ctx), (e) => e.name === 'ValidationError');
  await assert.rejects(before({ method: 'post', payload: { lab: LAB_ID, amount: 5, note: '  ' } }, ctx), (e) => e.name === 'ValidationError');

  const recomputed = [];
  const resp = { record: { params: { lab: LAB_ID }, errors: {} } };
  await cfg.afterAdjustment(resp, { method: 'post' }, ctx, async (id) => recomputed.push(id));
  await cfg.afterAdjustment({ record: { params: { lab: LAB_ID }, errors: { amount: {} } } }, { method: 'post' }, ctx, async (id) => recomputed.push(id));
  await cfg.afterAdjustment(resp, { method: 'get' }, ctx, async (id) => recomputed.push(id));
  assert.deepEqual(recomputed, [LAB_ID]);
});

test('Dues overview view: balance, oldest unpaid due date, paused flag', async () => {
  const owner = await User.create({ name: 'O', email: 'do@x.com', roles: ['LAB_OWNER'], passwordHash: 'x' });
  const mk = (name, extra = {}) => Lab.create({
    owner: owner._id, name, onboardingStatus: 'APPROVED', isActive: true, isVerified: true,
    location: { type: 'Point', coordinates: [77, 12] }, ...extra,
  });
  const owing = await mk('Owing Lab', { bookingsPausedForDues: true });
  const clean = await mk('Clean Lab');
  await mk('Draft Lab', { onboardingStatus: 'DRAFT' });
  await LedgerEntry.create({ lab: owing._id, type: 'ADJUSTMENT', amount: 200, note: 'a' });
  await LedgerEntry.create({ lab: owing._id, type: 'DUES_PAYMENT', amount: -50, note: 'b' });
  const early = new Date('2026-01-10T00:00:00Z');
  const base = { lab: owing._id, periodEnd: early, closedAt: early };
  let week = 0;
  await Statement.create({ ...base, periodStart: new Date(2026, 0, 1 + (week += 1)), code: 'S1', dueDate: new Date('2026-02-01T00:00:00Z'), status: 'OVERDUE' });
  await Statement.create({ ...base, periodStart: new Date(2026, 0, 1 + (week += 1)), code: 'S2', dueDate: new Date('2026-01-20T00:00:00Z'), status: 'OPEN' });
  await Statement.create({ ...base, periodStart: new Date(2026, 0, 1 + (week += 1)), code: 'S3', dueDate: new Date('2026-01-01T00:00:00Z'), status: 'PAID' });

  await ensureDuesOverviewView();
  await ensureDuesOverviewView(); // idempotent
  const rows = await DuesOverview.find().sort({ name: 1 }).lean();
  assert.deepEqual(rows.map((r) => r.name), ['Clean Lab', 'Owing Lab']);
  const o = rows.find((r) => r.name === 'Owing Lab');
  assert.equal(o.balance, 150);
  assert.equal(o.bookingsPausedForDues, true);
  assert.equal(o.oldestUnpaidDueDate.toISOString(), '2026-01-20T00:00:00.000Z');
  const c = rows.find((r) => r.name === 'Clean Lab');
  assert.equal(c.balance, 0);
  assert.ok(c.oldestUnpaidDueDate == null);
  assert.equal(String(clean._id).length, 24);
});
