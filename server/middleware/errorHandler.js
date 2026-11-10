// Last-resort error handler. Client errors (4xx) keep their message; server errors (5xx) are logged
// and answered with a generic message so internal details never reach the browser.
function errorHandler(err, req, res, next) {
  if (res.headersSent) {
    return next(err);
  }

  if (err.name === 'MulterError') {
    const message = err.code === 'LIMIT_FILE_SIZE'
      ? 'Each file must be 5 MB or smaller.'
      : `File upload error: ${err.message}`;
    return res.status(400).json({ success: false, message });
  }

  if (err.type === 'entity.too.large') {
    return res.status(413).json({ success: false, message: 'Request body is too large.' });
  }
  if (err.type === 'entity.parse.failed') {
    return res.status(400).json({ success: false, message: 'Request body is not valid JSON.' });
  }

  const status = Number(err.status || err.statusCode) || 500;
  if (status < 500) {
    return res.status(status).json({ success: false, message: err.message || 'Bad request.' });
  }

  console.error('Unhandled Application Error:', err);
  return res.status(500).json({ success: false, message: 'Internal server error.' });
}

module.exports = errorHandler;
