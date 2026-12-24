import mongoose from 'mongoose';

const settingsSchema = new mongoose.Schema(
  {
    key: { type: String, default: 'site', unique: true, index: true },

    /* General */
    siteName: { type: String, default: 'Trigyaans Tapowon' },
    supportEmail: { type: String, default: 'trigyaanstapowon@gmail.com' },
    whatsappNumber: { type: String, default: '' },
    whatsappCommunityLink: {
      type: String,
      default: 'https://chat.whatsapp.com/JZJS53GazQQ3x0yEo3ix2U',
    },

    /* Discovery call */
    callPriceRupees: { type: Number, default: 199 },
    callDurationLabel: { type: String, default: '45-minute discovery call' },

    /* Tracking */
    pageViewTrackingEnabled: { type: Boolean, default: true },
    metaPixelId: { type: String, default: '1070343082147423' },
  },
  { timestamps: true }
);

export default mongoose.model('Settings', settingsSchema);