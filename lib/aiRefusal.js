// Claude safety-classifier declines (stop_reason: "refusal").
//
// Haiku 5.5 runs safety classifiers that can decline a request (HTTP 200 with
// stop_reason "refusal" and a stop_details.category), and unlike the larger
// models it has no server-side fallback. Without handling, a decline looks like
// "no tool_use block" and every route answers its generic "AI 失敗，請稍後再試",
// which is wrong advice: retrying the same text gets the same decline.
//
// The provider throws AiRefusalError and records it on the request context;
// middleware/aiRefusal.js rewrites the route's 5xx into a 422 that says what
// happened and what to do. A caller that swallows the error on purpose (the
// fail-open reflection judge) calls clearRefusal() so a later unrelated 500 in
// the same request isn't mislabelled.

const { getRequestContext } = require('../middleware/request-context');

const AI_REFUSED = 'AI_REFUSED';
const AI_REFUSED_MESSAGE =
  'AI 這次沒有處理這段內容（內容觸發了安全審查）。請換個說法，或刪去較激烈、敏感的細節後再試一次；也可以先不用 AI，自己直接寫下來。';

class AiRefusalError extends Error {
  constructor({ category = null, model = null } = {}) {
    super(AI_REFUSED_MESSAGE);
    this.name = 'AiRefusalError';
    this.code = AI_REFUSED;
    this.error_code = AI_REFUSED;
    this.status = 422;
    this.category = category;
    this.model = model;
  }
}

function markRefusal(err) {
  const ctx = getRequestContext();
  if (ctx) ctx.aiRefusal = { category: err.category, model: err.model };
}

function clearRefusal() {
  const ctx = getRequestContext();
  if (ctx) ctx.aiRefusal = null;
}

function pendingRefusal() {
  const ctx = getRequestContext();
  return (ctx && ctx.aiRefusal) || null;
}

module.exports = {
  AI_REFUSED,
  AI_REFUSED_MESSAGE,
  AiRefusalError,
  markRefusal,
  clearRefusal,
  pendingRefusal,
};
