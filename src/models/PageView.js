import mongoose from 'mongoose';

const pageViewSchema = new mongoose.Schema(
  {
    date: { type: String, required: true, unique: true, index: true },
    count: { type: Number, default: 0 },
    pages: { type: Object, default: {} },
    uniqueIps: { type: [String], default: [] },
  },
  { timestamps: true }
);

export default mongoose.model('PageView', pageViewSchema);