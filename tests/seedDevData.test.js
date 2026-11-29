import { test } from 'node:test';
import assert from 'node:assert/strict';

test('dev seed labs are approved, verified and carry a demo UPI id named after the lab', async () => {
  // Importing the script must not connect or seed: main() only runs when executed directly.
  const { LABS, seedLabDoc } = await import('../scripts/seed-dev-data.js');
  const doc = seedLabDoc(LABS[0], 0, 'owner-id');
  assert.equal(doc.onboardingStatus, 'APPROVED');
  assert.equal(doc.isVerified, true);
  assert.equal(doc.isActive, true);
  assert.equal(doc.upiId, 'demolab@okicici');
  assert.equal(doc.upiName, LABS[0].name);
  assert.equal(doc.owner, 'owner-id');
});
