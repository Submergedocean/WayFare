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

// Sanitize untrusted chat history (protects both local handler and future Bedrock integration)
function sanitizeHistory(raw) {
  if (!Array.isArray(raw)) return [];
  const clean = [];
  for (const entry of raw.slice(-10)) {
    if (!entry || typeof entry !== 'object') continue;
    if (entry.role !== 'user' && entry.role !== 'assistant') continue;
    if (typeof entry.content !== 'string') continue;
    const content = entry.content.trim().slice(0, 500);
    if (content) clean.push({ role: entry.role, content });
  }
  return clean;
}

/**
 * POST /api/ai/chat
 * Body: { message: string, history?: Array }
 */
router.post('/chat', chatLimiter, async (req, res) => {
  try {
    const { message, history } = req.body || {};
    if (!message || typeof message !== 'string' || !message.trim() || message.length > 500) {
      return res.status(400).json({
        success: false,
        message: 'Message must be text of at most 500 characters.'
      });
    }

    const response = await AIAssistant.chat(message.trim(), sanitizeHistory(history));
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
