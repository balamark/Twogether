// Turns a route's generic AI-failure 5xx into a specific 422 when the failure
// was a Claude safety-classifier decline (see lib/aiRefusal.js).
//
// Every AI route catches provider errors and answers its own generic 500
// ("AI 解析失敗，請稍後再試"). Rather than teach ~30 catch blocks about
// refusals, the provider records the decline on the request context and this
// wrapper rewrites only those responses: status 422, error_code AI_REFUSED and
// an actionable message (the axios interceptor surfaces 422 messages as-is).
// Responses the route already handled (200 fallbacks, 4xx gates) pass through.
//
// Mount after localeMiddleware so the rewritten message is translated too.

const { logInfo } = require('../lib/logger');
const { AI_REFUSED, AI_REFUSED_MESSAGE, pendingRefusal } = require('../lib/aiRefusal');

function aiRefusalMiddleware(req, res, next) {
  const originalJson = res.json.bind(res);
  res.json = (body) => {
    const refusal = res.statusCode >= 500 ? pendingRefusal() : null;
    if (!refusal) return originalJson(body);
    logInfo('llm.refusal.response', {
      path: req.originalUrl,
      originalStatus: res.statusCode,
      category: refusal.category,
      model: refusal.model,
    });
    res.status(422);
    // The route's own body is dropped on purpose: its generic message/error
    // fields are exactly the misleading "try again later" this replaces.
    return originalJson({
      success: false,
      message: AI_REFUSED_MESSAGE,
      error_code: AI_REFUSED,
    });
  };
  next();
}

module.exports = { aiRefusalMiddleware };
