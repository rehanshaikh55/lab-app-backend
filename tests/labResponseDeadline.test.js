import { test } from 'node:test';
import assert from 'node:assert/strict';
import { labResponseDeadline } from '../services/_shared/labResponse.js';

const day = { open: '09:00', close: '18:00', isClosed: false };
const week = { monday: day, tuesday: day, wednesday: day, thursday: day, friday: day, saturday: day, sunday: { isClosed: true } };
// 2027-01-11 is a Monday. Times are IST.
const at = (d, t) => new Date(`2027-01-${d}T${t}:00+05:30`);
const due = (createdAt, { openingHours = week, date = '2027-01-29', start = '10:00', sla } = {}) =>
  labResponseDeadline({ booking: { createdAt, scheduledDate: new Date(date), slot: { start } }, lab: { openingHours, policy: { responseSlaMinutes: sla } } });

test('while open: 2 hours later', () => assert.deepEqual(due(at(11, '10:00')), at(11, '12:00')));
test('booked at 11 pm: 2 hours after opening', () => assert.deepEqual(due(at(11, '23:00')), at(12, '11:00')));
test('booked before opening: 2 hours after opening', () => assert.deepEqual(due(at(11, '05:00')), at(11, '11:00')));
test('booked an hour before closing: the rest is counted the next day', () => assert.deepEqual(due(at(11, '17:00')), at(12, '10:00')));
test('closed days are skipped', () => assert.deepEqual(due(at(16, '17:30')), at(18, '10:30'))); // Sat -> Mon
test('never later than the slot itself', () =>
  assert.deepEqual(due(at(11, '23:00'), { date: '2027-01-12', start: '09:30' }), at(12, '09:30')));
test('blank or missing hours fall back to clock time', () => {
  for (const openingHours of [null, {}, { monday: { open: '', isClosed: false } }]) {
    assert.deepEqual(due(at(11, '23:00'), { openingHours }), at(12, '01:00'));
  }
});
test('uses the lab policy', () => assert.deepEqual(due(at(11, '10:00'), { sla: 30 }), at(11, '10:30')));
