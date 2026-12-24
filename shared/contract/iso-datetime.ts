/**
 * The ISO 8601 date-times the API reads, stated once (issue #1316).
 *
 * zod 3's `.datetime()` took the seconds as optional (`2026-01-01T10:00Z`), and zod 4's requires
 * them, so a client that sent the minute form (`nemar admin notices create --expires
 * 2026-12-20T10:00Z`) would be refused after the move to zod 4. These schemas keep zod 3's forms:
 * the date, `T`, hours and minutes, optional seconds with an optional fraction, then `Z`, or with
 * `offset` also a `+HH:MM` / `-HH:MM` offset.
 *
 * Narrower than zod 3 on purpose: an offset without a colon (`+0100`), an hour-only offset (`+01`)
 * and an offset whose hours or minutes cannot exist (`+99:99`) are refused. SQLite's `datetime()`
 * turned those into NULL anyway.
 *
 * Built with `z.stringFormat("datetime", ...)`, so a refusal is zod's own `invalid_format` issue
 * and the OpenAPI document still reads `format: date-time`.
 */

import { z } from "zod";

/** zod 3's calendar date: a real day of a real month, 29 February in leap years only. */
const DATE =
  "(?:(?:\\d\\d[2468][048]|\\d\\d[13579][26]|\\d\\d0[48]|[02468][048]00|[13579][26]00)-02-29|\\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\\d|30)|02-(?:0[1-9]|1\\d|2[0-8])))";
const HOUR_MINUTE = "(?:[01]\\d|2[0-3]):[0-5]\\d";
const TIME = `${HOUR_MINUTE}(?::[0-5]\\d(?:\\.\\d+)?)?`;

/** A UTC date-time: `Z` only. */
export const ISO_DATETIME_UTC_RE = new RegExp(`^${DATE}T${TIME}Z$`);
/** A date-time with `Z` or a `+HH:MM` / `-HH:MM` offset. */
export const ISO_DATETIME_OFFSET_RE = new RegExp(`^${DATE}T${TIME}(?:Z|[+-]${HOUR_MINUTE})$`);

/** An ISO 8601 date-time string as zod 3's `.datetime()` (or `.datetime({ offset: true })`) took it. */
export function isoDateTime(options: { offset?: boolean } = {}) {
  return z.stringFormat(
    "datetime",
    options.offset === true ? ISO_DATETIME_OFFSET_RE : ISO_DATETIME_UTC_RE,
  );
}
