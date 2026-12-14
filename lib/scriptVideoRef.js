// 番號 (product code) and 預告片連結 (trailer URL) on a role-play script.
// Shared by the in-app upload (routes/custom-scripts.js) and the marketplace
// bot (lib/marketplaceBotScript.js) so both accept and reject the same values.
// Both are optional: an empty value is stored as NULL.

const PRODUCT_CODE_MAX = 60;
const TRAILER_URL_MAX = 2000;

// Letters, digits, and the separators real codes use (JUR-925, FC2-PPV-1234567,
// 0123_45). No quotes, slashes, or angle brackets.
const PRODUCT_CODE_RE = /^[\p{L}\p{N}](?:[\p{L}\p{N} ._-]*[\p{L}\p{N}])?$/u;

const PRODUCT_CODE_MESSAGE =
  `番號只能用英數字、空格、點、底線和連字號，最多 ${PRODUCT_CODE_MAX} 個字（例如 JUR-925）。`;
const TRAILER_URL_MESSAGE =
  '預告片連結必須是 http 或 https 開頭的完整網址（例如 https://www.youtube.com/watch?v=…），不能帶帳號密碼。';
const TRAILER_URL_TOO_LONG_MESSAGE =
  `預告片連結太長，請換一個 ${TRAILER_URL_MAX} 字以內的網址。`;

// Returns { value } (string or null) or { error: { message, error_code } }.
function normalizeProductCode(raw) {
  if (raw == null) return { value: null };
  if (typeof raw !== 'string') {
    return { error: { message: PRODUCT_CODE_MESSAGE, error_code: 'SCRIPT_PRODUCT_CODE_INVALID' } };
  }
  const code = raw.replace(/\s+/g, ' ').trim();
  if (!code) return { value: null };
  if (code.length > PRODUCT_CODE_MAX || !PRODUCT_CODE_RE.test(code)) {
    return { error: { message: PRODUCT_CODE_MESSAGE, error_code: 'SCRIPT_PRODUCT_CODE_INVALID' } };
  }
  return { value: code };
}

// Returns { value } (string or null) or { error: { message, error_code } }.
// The server never fetches the URL; the app only opens it in a new tab.
function normalizeTrailerUrl(raw) {
  if (raw == null) return { value: null };
  if (typeof raw !== 'string') {
    return { error: { message: TRAILER_URL_MESSAGE, error_code: 'SCRIPT_TRAILER_URL_INVALID' } };
  }
  const trimmed = raw.trim();
  if (!trimmed) return { value: null };
  if (trimmed.length > TRAILER_URL_MAX) {
    return { error: { message: TRAILER_URL_TOO_LONG_MESSAGE, error_code: 'SCRIPT_TRAILER_URL_INVALID' } };
  }
  let url;
  try {
    url = new URL(trimmed);
  } catch {
    return { error: { message: TRAILER_URL_MESSAGE, error_code: 'SCRIPT_TRAILER_URL_INVALID' } };
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) {
    return { error: { message: TRAILER_URL_MESSAGE, error_code: 'SCRIPT_TRAILER_URL_INVALID' } };
  }
  return { value: url.toString() };
}

module.exports = {
  PRODUCT_CODE_MAX,
  TRAILER_URL_MAX,
  normalizeProductCode,
  normalizeTrailerUrl,
};
