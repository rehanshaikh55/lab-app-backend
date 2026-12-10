# Cloudflare R2 storage

Labzy stores KYC documents, prescriptions, test reports, invoices, and statements in a private R2 bucket. MongoDB stores object keys. The API generates signed URLs after the relevant access checks. Firebase remains the push notification provider.

## Set up the bucket and credentials

1. In Cloudflare **R2 Object Storage**, create `labzy-storage` with Automatic location and the Standard storage class. Leave the public development URL disabled and leave custom domains empty. [Cloudflare bucket setup](https://developers.cloudflare.com/r2/buckets/create-buckets/)
2. In **Account Details**, open **Manage** next to **API Tokens**. Create an account API token with **Object Read & Write** scoped to `labzy-storage`. Copy the Account ID, Access Key ID, and Secret Access Key. [Cloudflare R2 authentication](https://developers.cloudflare.com/r2/api/tokens/)
3. In the Labzy backend service on Render, open **Environment**. Set `R2_ACCOUNT_ID` to the Cloudflare account ID, `R2_ACCESS_KEY_ID` to the 32-character S3 **Access Key ID**, and `R2_SECRET_ACCESS_KEY` to the **Secret Access Key** from the same R2 key pair. Save the changes and redeploy. For local development, use the same variables in an untracked `.env`.

## Settings

| Variable | Default |
| --- | --- |
| `STORAGE_PROVIDER` | `r2` |
| `R2_BUCKET_NAME` | `labzy-storage` |
| `R2_ENDPOINT` | Derived as `https://<R2_ACCOUNT_ID>.r2.cloudflarestorage.com`. Set explicitly only to override it. |
| `R2_REGION` | `auto` |
| `R2_SIGNED_URL_EXPIRY` | `300` seconds, bounded to 30–3,600 |
| `MAX_FILE_SIZE_MB` | `10` MiB per incoming upload |
| `STORAGE_WARN_MB` | `8192` MiB |
| `STORAGE_QUOTA_MB` | `9216` MiB |

The warning and quota apply to usage recorded by Labzy in MongoDB. R2 bills independently for storage and operations. [Cloudflare R2 pricing](https://developers.cloudflare.com/r2/pricing/)

## Object keys

| Files | Key pattern |
| --- | --- |
| KYC documents | `kyc/<labId>/<timestamp>-<random>.<ext>` |
| Prescriptions | `prescriptions/<userId>/<timestamp>-<random>.<ext>` |
| Test reports | `reports/<bookingId>/<timestamp>-<random>.pdf`. Uploads without a valid booking ID use `reports/tmp/`. |
| Invoices | `invoices/<invoiceNumber>-<invoiceId>.pdf` |
| Statements | `statements/<labId>/<statementId>-<generationId>.pdf` |

## Cutover

The implementation plan records that production Firebase Storage was never configured and production uploads failed. This cutover leaves local Firebase files in place.

After deployment, verify `/health`, upload a synthetic PDF or image through an authenticated app flow, and open the resulting signed URL as an authorized user. Startup logs identify missing R2 settings and Access Key IDs of the wrong length. Uploads return HTTP 503 for those configuration errors while the backend continues to serve other features.
