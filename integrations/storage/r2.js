import {
  S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand, HeadObjectCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl as presign } from '@aws-sdk/s3-request-presigner';

// Object keys are built by our services ("kyc/<labId>/<time>-<rand>.pdf"). Anything else,
// including "..", absolute paths or odd characters, is refused before it reaches R2.
const SAFE_KEY = /^[A-Za-z0-9][A-Za-z0-9_\-]*(\/[A-Za-z0-9][A-Za-z0-9_.\-]*)+$/;
export const assertSafeKey = (key) => {
  if (typeof key !== 'string' || key.length > 512 || key.includes('..') || !SAFE_KEY.test(key)) {
    throw new Error('Invalid storage key');
  }
  return key;
};

export const r2ConfigFromEnv = (env = process.env) => {
  const accountId = env.R2_ACCOUNT_ID?.trim();
  const expiry = Number.parseInt(env.R2_SIGNED_URL_EXPIRY, 10);
  return {
    accountId,
    accessKeyId: env.R2_ACCESS_KEY_ID?.trim(),
    secretAccessKey: env.R2_SECRET_ACCESS_KEY?.trim(),
    bucket: env.R2_BUCKET_NAME?.trim() || 'labzy-storage',
    endpoint: env.R2_ENDPOINT?.trim() || (accountId ? `https://${accountId}.r2.cloudflarestorage.com` : undefined),
    region: env.R2_REGION?.trim() || 'auto',
    signedUrlExpiry: Number.isNaN(expiry) ? 300 : Math.min(Math.max(expiry, 30), 3600),
  };
};

export const r2ConfigIssues = ({ accessKeyId, secretAccessKey, endpoint }) => {
  const issues = [];
  if (!accessKeyId) {
    issues.push('R2_ACCESS_KEY_ID is missing');
  } else if (accessKeyId.length !== 32) {
    issues.push('R2_ACCESS_KEY_ID must be the 32-character S3 Access Key ID from Cloudflare R2');
  }
  if (!secretAccessKey) issues.push('R2_SECRET_ACCESS_KEY is missing');
  if (!endpoint) issues.push('R2_ACCOUNT_ID or R2_ENDPOINT is missing');
  return issues;
};

// Thin S3-compatible client for a private Cloudflare R2 bucket. `client` is injectable for tests.
export const createR2Storage = (config, client) => {
  const s3 = client || new S3Client({
    region: config.region,
    endpoint: config.endpoint,
    forcePathStyle: true,
    credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
    // R2 does not support the SDK's newer default CRC checksums on every operation.
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  });
  const Bucket = config.bucket;

  return {
    async put(key, body, contentType) {
      await s3.send(new PutObjectCommand({
        Bucket, Key: assertSafeKey(key), Body: body, ContentType: contentType,
        CacheControl: 'private, no-store',
      }));
      return key;
    },
    async get(key) {
      const res = await s3.send(new GetObjectCommand({ Bucket, Key: assertSafeKey(key) }));
      return Buffer.from(await res.Body.transformToByteArray());
    },
    async head(key) {
      try {
        const res = await s3.send(new HeadObjectCommand({ Bucket, Key: assertSafeKey(key) }));
        return { size: res.ContentLength, contentType: res.ContentType, lastModified: res.LastModified };
      } catch (err) {
        if (err?.name === 'NotFound' || err?.$metadata?.httpStatusCode === 404) return null;
        throw err;
      }
    },
    async remove(key) {
      await s3.send(new DeleteObjectCommand({ Bucket, Key: assertSafeKey(key) }));
    },
    // Signed locally (no request to R2). Private medical files must never sit in a shared cache.
    async sign(key, expiresIn = config.signedUrlExpiry) {
      return presign(s3, new GetObjectCommand({
        Bucket, Key: assertSafeKey(key), ResponseCacheControl: 'private, no-store, max-age=0',
      }), { expiresIn });
    },
  };
};
