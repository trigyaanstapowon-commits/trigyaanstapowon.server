import express from 'express';
import crypto from 'crypto';
import PageView from '../models/PageView.js';

const router = express.Router();

/* -------------------------------------------------------------------------- */
/*  HELPERS                                                                    */
/* -------------------------------------------------------------------------- */

function getTodayIST() {
  const now = new Date();
  const istOffset = 5.5 * 60 * 60 * 1000;
  const istDate = new Date(now.getTime() + istOffset);
  return istDate.toISOString().split('T')[0]; // YYYY-MM-DD
}

function buildFullWeek(rawData) {
  const days = [];
  const istOffset = 5.5 * 60 * 60 * 1000;
  const now = new Date(Date.now() + istOffset);
  for (let i = 6; i >= 0; i--) {
    const d = new Date(now);
    d.setUTCDate(now.getUTCDate() - i);
    const key = d.toISOString().slice(0, 10);
    const found = (rawData || []).find((x) => x.date === key || x._id === key);
    days.push({
      _id: key,
      count: found ? found.count : 0,
    });
  }
  return days;
}

/* -------------------------------------------------------------------------- */
/*  POST /view — public tracking                                               */
/* -------------------------------------------------------------------------- */

router.post('/view', async (req, res) => {
  try {
    const today = getTodayIST();

    const ip =
      (req.headers['x-forwarded-for'] || '').split(',')[0].trim() ||
      req.socket?.remoteAddress ||
      'unknown';

    const ipHash = crypto.createHash('sha256').update(ip).digest('hex');

    const path = (req.body?.path || '/').toString().slice(0, 200);

    await PageView.findOneAndUpdate(
      { date: today },
      {
        $inc: { count: 1, [`pages.${path}`]: 1 },
        $addToSet: { uniqueIps: ipHash },
      },
      { upsert: true, new: true }
    );

    return res.json({ success: true });
  } catch (err) {
    console.error('[Analytics view] error:', err);
    return res.status(500).json({ success: false });
  }
});

/* -------------------------------------------------------------------------- */
/*  GET /stats — admin dashboard                                              */
/* -------------------------------------------------------------------------- */

router.get('/stats', async (_req, res) => {
  try {
    const today = getTodayIST();

    const sevenDaysAgo = new Date();
    sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 6);
    const startDate = sevenDaysAgo.toISOString().slice(0, 10);

    const rawLast7 = await PageView.find({
      date: { $gte: startDate },
    })
      .sort({ date: 1 })
      .lean();

    const last7Days = buildFullWeek(rawLast7);

    const todayDoc = last7Days.find((d) => d._id === today);
    const todayViews = todayDoc?.count || 0;

    const lifetimeAgg = await PageView.aggregate([
      { $group: { _id: null, total: { $sum: '$count' } } },
    ]);
    const lifetimeViews = lifetimeAgg[0]?.total || 0;

    return res.json({
      success: true,
      todayViews,
      lifetimeViews,
      last7Days,
    });
  } catch (err) {
    console.error('[Analytics stats] error:', err);
    return res.status(500).json({
      success: false,
      message: 'Failed to load analytics stats.',
    });
  }
});

export default router;