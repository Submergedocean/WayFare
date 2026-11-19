const express = require('express');
const db = require('../db');
const { authenticate } = require('../middleware/auth');

const router = express.Router();

/**
 * GET /api/notifications/my
 * The signed-in user's latest notifications (booking confirmations, KYC and owner-application decisions)
 */
router.get('/my', authenticate, async (req, res) => {
  try {
    const notifications = (await db.notifications.list({ user_id: req.user.id }))
      .slice(0, 30)
      .map(n => ({ id: n.id, channel: n.channel, title: n.title, body: n.body, sent_at: n.sent_at }));
    return res.json({ success: true, count: notifications.length, notifications });
  } catch (err) {
    console.error('Notifications error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load notifications.' });
  }
});

module.exports = router;
