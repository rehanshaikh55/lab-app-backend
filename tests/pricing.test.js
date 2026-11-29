import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setupTestApp, teardownTestApp } from './helpers/buildApp.js';
import { computePricing, stripOwnerHiddenPricing } from '../services/_shared/pricing.js';
import { getPlatformSettings, invalidatePlatformSettingsCache } from '../services/platformSettingsService.js';

let app;
before(async () => { app = await setupTestApp(); });
after(async () => { await teardownTestApp(app); });

test('standard booking', () => {
  const p = computePricing({ labPrice: 1000, collectionFee: 100, couponDiscount: 50, convenienceFee: 29, commissionRate: 0.15 });
  assert.deepEqual(
    [p.commission, p.labEarns, p.patientPays, p.owedToLabzy],
    [150, 950, 1079, 129]);
});
test('coupon bigger than Labzy share → negative owed (credit to lab)', () => {
  const p = computePricing({ labPrice: 200, collectionFee: 0, couponDiscount: 100, convenienceFee: 29, commissionRate: 0.15 });
  assert.equal(p.commission, 30); assert.equal(p.labEarns, 170);
  assert.equal(p.patientPays, 129); assert.equal(p.owedToLabzy, -41);
});
test('commission rounds to whole rupee', () => {
  assert.equal(computePricing({ labPrice: 333, collectionFee: 0, couponDiscount: 0, convenienceFee: 0, commissionRate: 0.15 }).commission, 50);
});
test('home collection fee is not commissioned', () => {
  const p = computePricing({ labPrice: 500, collectionFee: 150, couponDiscount: 0, convenienceFee: 29, commissionRate: 0.10 });
  assert.equal(p.commission, 50); assert.equal(p.labEarns, 600);
});
test('stripOwnerHiddenPricing removes commission fields', () => {
  const s = stripOwnerHiddenPricing(computePricing({ labPrice: 1000, collectionFee: 0, couponDiscount: 0, convenienceFee: 29, commissionRate: 0.15 }));
  assert.equal('commission' in s, false); assert.equal('commissionRate' in s, false); assert.equal('owedToLabzy' in s, false);
  assert.deepEqual(Object.keys(s).sort(), ['collectionFee', 'convenienceFee', 'couponDiscount', 'labEarns', 'labPrice', 'patientPays']);
});
test('getPlatformSettings creates defaults once', async () => {
  const a = await getPlatformSettings(); invalidatePlatformSettingsCache(); const b = await getPlatformSettings();
  assert.equal(String(a._id), String(b._id)); assert.equal(a.defaultCommissionRate, 0.15); assert.equal(a.convenienceFee, 29);
  assert.equal(a.duesGraceDays, 14); assert.equal(a.paymentMode, 'LAB_COLLECTS'); assert.equal(a.labzyUpiName, 'Labzy');
});

test('commissionRate is a fraction between 0 and 1 on labs and platform settings', async () => {
  const Lab = (await import('../models/lab.js')).default;
  const PlatformSettings = (await import('../models/platformSettings.js')).default;
  const base = { owner: '64b000000000000000000001', name: 'L', location: { type: 'Point', coordinates: [77.5, 12.9] } };
  for (const bad of [-0.01, 1.01, 15]) {
    assert.ok(new Lab({ ...base, commissionRate: bad }).validateSync()?.errors?.commissionRate, `lab ${bad}`);
    assert.ok(new PlatformSettings({ defaultCommissionRate: bad }).validateSync()?.errors?.defaultCommissionRate, `settings ${bad}`);
  }
  for (const ok of [0, 0.15, 1, null]) {
    assert.equal(new Lab({ ...base, commissionRate: ok }).validateSync()?.errors?.commissionRate, undefined, `lab ${ok}`);
  }
});
