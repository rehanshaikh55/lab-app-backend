import assert from 'node:assert/strict';
import { test } from 'node:test';
import { storage } from '../integrations/storage/storage.js';
import Invoice from '../models/invoice.js';
import { generateInvoice } from '../services/invoiceService.js';

test('competing invoice writes use independent PDF keys and discard only the losing upload', async (t) => {
  t.mock.method(Invoice, 'findOne', () => ({ sort: async () => null }));
  const uploaded = t.mock.method(storage, 'uploadBuffer', async () => {});
  const deleted = t.mock.method(storage, 'deleteFile', async () => {});
  let winner;
  t.mock.method(Invoice, 'create', async (invoice) => {
    if (winner) throw new Error('duplicate invoice number');
    winner = invoice;
    return invoice;
  });

  const results = await Promise.allSettled(['first', 'second'].map((id) =>
    generateInvoice({ user: id, booking: { _id: id }, transaction: { _id: id }, tests: [] })));
  assert.equal(results.filter(({ status }) => status === 'fulfilled').length, 1);
  const keys = uploaded.mock.calls.map(({ arguments: [, key] }) => key);
  assert.equal(new Set(keys).size, 2);
  assert.deepEqual(deleted.mock.calls.map(({ arguments: [key] }) => key), keys.filter((key) => key !== winner.pdfUri));
});
