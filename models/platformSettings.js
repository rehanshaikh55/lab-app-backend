import mongoose from 'mongoose';

const platformSettingsSchema = new mongoose.Schema({
  defaultCommissionRate: { type: Number, default: 0.15, min: 0, max: 1 },
  convenienceFee:        { type: Number, default: 29, min: 0 },
  duesGraceDays:         { type: Number, default: 14, min: 0 },
  paymentMode:           { type: String, enum: ['LAB_COLLECTS', 'ROUTE'], default: 'LAB_COLLECTS' },
  labzyUpiId:            { type: String, default: '' },
  labzyUpiName:          { type: String, default: 'Labzy' },
}, { timestamps: true });

export default mongoose.model('PlatformSettings', platformSettingsSchema);
