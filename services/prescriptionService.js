import crypto from 'node:crypto';
import Ticket from '../models/ticket.js';
import { discardUpload, storage } from '../integrations/storage/storage.js';
import { matchesSignature } from '../integrations/storage/fileSignature.js';
import { MAX_FILE_SIZE_BYTES } from '../config/env.js';
import { Errors } from '../common/errors.js';
import { readUploadBuffer } from './_shared/readUpload.js';

const EXT_BY_MIME = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/heic': 'heic', 'image/heif': 'heif', 'image/jpg': 'jpg' };
const INVALID_FILE = 'Please upload a JPG, PNG, HEIC or HEIF photo of your prescription.';
const MAX_NOTE_LENGTH = 500;
const DEFAULT_NOTE = 'Please add the tests on my prescription.';

export const uploadPrescription = async ({ userId, fileData }) => {
  if (!fileData) throw Errors.VALIDATION_ERROR('No file uploaded');
  const ext = EXT_BY_MIME[fileData.mimetype];
  if (!Object.hasOwn(EXT_BY_MIME, fileData.mimetype)) throw Errors.INVALID_FILE_TYPE(INVALID_FILE);

  const buffer = await readUploadBuffer(fileData, MAX_FILE_SIZE_BYTES);
  if (!matchesSignature(buffer, fileData.mimetype)) throw Errors.INVALID_FILE_TYPE(INVALID_FILE);
  const uri = `prescriptions/${userId}/${Date.now()}-${crypto.randomBytes(4).toString('hex')}.${ext}`;
  await storage.uploadBuffer(buffer, uri, fileData.mimetype);

  const noteValue = fileData.fields?.note?.value;
  const note = typeof noteValue === 'string' ? noteValue : '';
  const ticket = await Ticket.create({
    user: userId,
    category: 'PRESCRIPTION',
    priority: 'HIGH',
    subject: 'Prescription uploaded',
    messages: [{
      fromUserId: userId,
      fromRole: 'CUSTOMER',
      text: note ? note.slice(0, MAX_NOTE_LENGTH) : DEFAULT_NOTE,
      attachments: [{ uri }],
    }],
  }).catch(async (err) => {
    await discardUpload(uri);
    throw err;
  });
  return { _id: ticket._id, state: ticket.state, category: ticket.category };
};
