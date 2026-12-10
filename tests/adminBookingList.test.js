import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import bcrypt from 'bcryptjs';
import mongoose from 'mongoose';
import { setupTestApp, teardownTestApp } from './helpers/buildApp.js';
import Admin from '../models/admin.js';
import Lab from '../models/lab.js';
import Test from '../models/test.js';
import User from '../models/user.js';
import Booking from '../models/booking.js';

let app;
before(async () => { app = await setupTestApp({ withAdmin: true }); });
after(async () => { await teardownTestApp(app); });

// Booking references HealthPackage, Subscription, LabAssistant and Report. AdminJS returned 500
// on the Booking list until those models were registered as resources.
test('AdminJS lists and shows bookings that reference packages, subscriptions and assistants', async () => {
  await Admin.create({ name: 'A', email: 'a@x.test', password: await bcrypt.hash('pw-123456', 10) });
  const s = await app.inject({ method: 'POST', url: '/admin/login', headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: 'email=a%40x.test&password=pw-123456' });
  const headers = { cookie: s.cookies.map(({ name, value }) => `${name}=${value}`).join('; ') };
  const u = await User.create({ name: 'U', email: 'u@x.test', roles: ['CUSTOMER'], passwordHash: 'x' });
  const lab = await Lab.create({ name: 'L', owner: u._id, location: { type: 'Point', coordinates: [72, 23] } });
  const t1 = await Test.create({ lab: lab._id, name: 'CBC', price: 100 });
  const booking = await Booking.create({ user: u._id, lab: lab._id, tests: [t1._id], package: new mongoose.Types.ObjectId(), subscription: new mongoose.Types.ObjectId(), labAssistant: new mongoose.Types.ObjectId(), scheduledDate: new Date(), slot: { start: '10:00', end: '10:30' }, collectionType: 'HOME', totalAmount: 100 });
  const r = await app.inject({ url: '/admin/api/resources/Booking/actions/list', headers });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().records.length, 1);
  const show = await app.inject({ url: `/admin/api/resources/Booking/records/${booking.id}/show`, headers });
  assert.equal(show.statusCode, 200, show.body);
});
