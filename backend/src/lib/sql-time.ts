/**
 * Write expiries compared with `datetime('now')` using SQL's own clock
 * (`SQL_EXPIRES_IN_SECONDS`), or `toSqlDatetime` when the instant must also
 * travel outside the database. Never bind `toISOString()` directly.
 * See the ADR “CLI sign-in is the device authorization grant” and
 * `0084_web_session_expiry_format.sql`.
 */
export const SQL_EXPIRES_IN_SECONDS = "datetime('now', '+' || ? || ' seconds')";

export const SQL_DATETIME_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;

/**
 * Format a UTC instant, truncating fractional seconds toward earlier expiry.
 * Throws RangeError when the instant is not finite.
 */
export function toSqlDatetime(ms: number): string {
  return new Date(ms).toISOString().slice(0, 19).replace("T", " ");
}
