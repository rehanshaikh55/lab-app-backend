// Checks a file's real content against its declared MIME type, so a mislabelled or
// disguised upload (an .exe sent as application/pdf) is refused.
const startsWith = (buf, bytes, offset = 0) =>
  buf.length >= offset + bytes.length && bytes.every((b, i) => buf[offset + i] === b);

const HEIF_BRANDS = ['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'mif1', 'msf1', 'heif'];

const CHECKS = {
  'application/pdf': (b) => startsWith(b, [0x25, 0x50, 0x44, 0x46]), // %PDF
  'image/jpeg': (b) => startsWith(b, [0xff, 0xd8, 0xff]),
  'image/jpg': (b) => startsWith(b, [0xff, 0xd8, 0xff]),
  'image/png': (b) => startsWith(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  // ISO-BMFF: bytes 4..7 are "ftyp", then the major brand.
  'image/heic': (b) => startsWith(b, [0x66, 0x74, 0x79, 0x70], 4) && HEIF_BRANDS.includes(b.subarray(8, 12).toString('latin1')),
  'image/heif': (b) => startsWith(b, [0x66, 0x74, 0x79, 0x70], 4) && HEIF_BRANDS.includes(b.subarray(8, 12).toString('latin1')),
};

export const matchesSignature = (buffer, mimetype) => {
  return Buffer.isBuffer(buffer) && Object.hasOwn(CHECKS, mimetype) && CHECKS[mimetype](buffer);
};
