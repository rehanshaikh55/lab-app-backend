import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { setupTestApp, teardownTestApp } from './helpers/buildApp.js';
import User from '../models/user.js';
import Lab from '../models/lab.js';
import Test from '../models/test.js';
import Booking from '../models/booking.js';
import BookingEvent from '../models/bookingEvent.js';
import SlotCapacity from '../models/slotCapacity.js';
import { runSlotHoldSweep } from '../scheduler/jobs/slotHoldSweepJob.js';
import { reserveSlot } from '../services/slotCapacityService.js';

let app, lab, user, cbc;
before(async () => { app = await setupTestApp(); });
after(async () => { await teardownTestApp(app); });
beforeEach(async () => {
  await Promise.all([User, Lab, Test, Booking, BookingEvent, SlotCapacity].map((m) => m.deleteMany({})));
  const owner = await User.create({ name: 'Owner', email: 'hold-owner@x.com', roles: ['LAB_OWNER'] });
  lab = await Lab.create({ owner: owner._id, name: 'Lab', onboardingStatus: 'APPROVED', isActive: true,
    location: { type: 'Point', coordinates: [77.5, 12.9] } });
  user = await User.create({ name: 'Cust', email: 'hold-cust@x.com', roles: ['CUSTOMER'] });
  cbc = await Test.create({ lab: lab._id, name: 'CBC', price: 300, isActive: true });
});

const expiredHold = async (paymentMethod, start) => {
  await reserveSlot({ labId: lab._id, scheduledDate: '2027-01-14', slotStart: start, maxPerSlot: 1 });
  return Booking.create({
    user: user._id, lab: lab._id, tests: [cbc._id], scheduledDate: new Date('2027-01-14'), slot: { start },
    collectionType: 'IN_LAB', totalAmount: 300, status: 'PENDING', paymentMethod,
    slotHoldExpiry: new Date(Date.now() - 60_000),
  });
};

test('a booking paid directly to the lab is never cancelled by the 10-minute payment hold', async () => {
  const atLab = await expiredHold('PAY_AT_LAB', '10:00');
  const upi = await expiredHold('PAY_LAB_UPI', '10:30');
  assert.equal(await runSlotHoldSweep(), 0);
  for (const b of [atLab, upi]) assert.equal((await Booking.findById(b._id)).status, 'PENDING');
});

test('an unpaid ONLINE hold is cancelled by SYSTEM, recorded, and frees its slot', async () => {
  const b = await expiredHold('ONLINE', '11:00');
  assert.equal(await runSlotHoldSweep(), 1);
  const after = await Booking.findById(b._id);
  assert.equal(after.status, 'CANCELLED');
  assert.equal(after.cancelBy, 'SYSTEM');
  const events = await BookingEvent.find({ booking: b._id });
  assert.equal(events.length, 1);
  assert.equal(events[0].actorType, 'SYSTEM');
  await reserveSlot({ labId: lab._id, scheduledDate: '2027-01-14', slotStart: '11:00', maxPerSlot: 1 });
});
