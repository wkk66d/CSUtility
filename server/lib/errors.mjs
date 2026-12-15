/**
 * Shared error type for the CSUtility local backend.
 *
 * HttpError carries everything the API layer needs to build a JSON error
 * response: HTTP status, a human readable Chinese message, optional per-field
 * messages ({ map, side, utility, throwName, text, imageDataUrl }), an optional
 * diagnostic `detail` (e.g. git stdout/stderr) and extra response properties.
 */
export class HttpError extends Error {
  /**
   * @param {number} status
   * @param {string} message
   * @param {{ fields?: Record<string, string>, detail?: string, extra?: Record<string, unknown> }} [options]
   */
  constructor(status, message, options = {}) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.fields = options.fields;
    this.detail = options.detail;
    this.extra = options.extra;
  }
}

/** Error thrown by the admin fetch wrapper / used for network failures. */
export class RequestError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RequestError';
  }
}

/** Truncate a diagnostic string so API responses stay bounded. */
export function boundText(value, limit = 4000) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}\n…（已截断，共 ${text.length} 字符）`;
}
