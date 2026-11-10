const express = require('express');
const AIAssistant = require('../services/aiAssistant');
const rateLimiter = require('../middleware/rateLimiter');

const router = express.Router();

// Public endpoint; once backed by Bedrock every call costs money, so cap it per IP
const chatLimiter = rateLimiter({
  name: 'ai-chat',
  windowMs: 60 * 1000,
  max: 20,
  message: 'The assistant is receiving too many messages from you. Please wait a minute.'
});

/**
 * POST /api/ai/chat
 * Body: { message: string, history?: Array }
 */
router.post('/chat', chatLimiter, async (req, res) => {
  try {
    const { message, history } = req.body || {};
    if (!message || typeof message !== 'string' || message.length > 500) {
      return res.status(400).json({
        success: false,
        message: 'Message must be text of at most 500 characters.'
      });
    }

    const response = await AIAssistant.chat(message, Array.isArray(history) ? history : []);
    return res.json({
      success: true,
      data: response
    });
  } catch (err) {
    console.error('AI chat endpoint error:', err);
    return res.status(500).json({
      success: false,
      message: 'Failed to process AI assistant request.'
    });
  }
});

module.exports = router;
