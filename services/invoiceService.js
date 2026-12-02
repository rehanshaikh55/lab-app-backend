import PDFDocument from 'pdfkit';
import { Types } from 'mongoose';
import { discardUpload, storage } from '../integrations/storage/storage.js';
import Invoice from '../models/invoice.js';

const nextInvoiceNumber = async () => {
  const last = await Invoice.findOne().sort({ createdAt: -1 });
  const lastN = last ? parseInt(last.number.split('-').pop(), 10) || 0 : 0;
  return `LBZ-INV-${new Date().getFullYear()}-${String(lastN + 1).padStart(6, '0')}`;
};

// PDF rendering and R2 upload are best-effort.
// Continue processing the payment webhook when PDF generation or upload fails.
const renderAndUploadPdf = async ({ number, invoiceId, booking, lines, total }) => {
  try {
    const doc = new PDFDocument();
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.fontSize(18).text('Labzy Invoice', { align: 'right' }).moveDown();
    doc.fontSize(11).text(`Invoice: ${number}`).text(`Booking: ${booking.code || booking._id}`).moveDown();
    for (const l of lines) doc.text(`${l.description} — ₹${l.amount}`);
    doc.moveDown().text(`Total: ₹${total}`);
    doc.end();
    await new Promise((resolve, reject) => {
      doc.on('end', resolve);
      doc.on('error', reject);
    });
    const pdfPath = `invoices/${number}-${invoiceId}.pdf`;
    await storage.uploadBuffer(Buffer.concat(chunks), pdfPath, 'application/pdf');
    return pdfPath;
  } catch (err) {
    console.warn('Invoice PDF generation/upload failed, continuing without pdfUri:', err.message);
    return null;
  }
};

export const generateInvoice = async ({ user, booking, transaction, tests }) => {
  const number = await nextInvoiceNumber();
  const invoiceId = new Types.ObjectId();
  const lines = (tests || []).map((t) => ({ description: t.name, amount: t.price, qty: 1 }));
  const subtotal = lines.reduce((s, l) => s + l.amount * l.qty, 0);
  const total = subtotal;
  const pdfUri = await renderAndUploadPdf({ number, invoiceId, booking, lines, total });
  return Invoice.create({
    _id: invoiceId,
    user: user?._id || user, booking: booking._id, transaction: transaction._id,
    number, lines, subtotal, total, pdfUri,
  }).catch(async (err) => {
    if (pdfUri) await discardUpload(pdfUri);
    throw err;
  });
};
