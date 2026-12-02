import mongoose from 'mongoose';

// One row per storage provider: running totals kept by the storage facade so uploads can be
// refused before the bucket outgrows the free allowance (counting objects in R2 costs requests).
const storageUsageSchema = new mongoose.Schema({
  _id: { type: String },
  bytes: { type: Number, default: 0 },
  objects: { type: Number, default: 0 },
  warnedAt: { type: Date },
}, { timestamps: true });

export default mongoose.models.StorageUsage || mongoose.model('StorageUsage', storageUsageSchema);
