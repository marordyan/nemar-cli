/**
 * The one request validator every route uses: `@hono/zod-validator`'s `zValidator`, with a 400
 * body this file states instead of the one the library derives from zod.
 *
 * The library answers a failed parse with `c.json(result, 400)`, the whole safe-parse result, so
 * the body is whatever `JSON.stringify` makes of zod's `ZodError`. Under zod 3 that held the error's
 * own `issues` array; under zod 4 it holds only `name` and `message`, because zod 4 keeps `issues`
 * off the enumerable properties. The command-line client reads `error.issues` from that body to
 * name the field at fault (`describeErrorField` in `src/lib/api/client.ts`), so the body is
 * written out here, field by field, and does not depend on how a zod version serializes an error.
 *
 * A route's own hook still runs first, and its answer wins; a hook that answers nothing (a
 * success, or a failure it chose not to word) falls through to this body.
 */

import { zValidator as honoZodValidator } from "@hono/zod-validator";
import type { Context } from "hono";

/** The 400 body of a request that failed its schema: the shape the client parses. */
export interface ValidationFailureBody {
  success: false;
  error: { name: "ZodError"; issues: readonly unknown[] };
}

/** The 400 body for a failed parse's issues. */
export function validationFailureBody(issues: readonly unknown[]): ValidationFailureBody {
  return { success: false, error: { name: "ZodError", issues } };
}

type ParseResult = { success: true } | { success: false; error: { issues: readonly unknown[] } };
type RouteHook = (result: ParseResult, c: Context) => unknown;
type Validator = typeof honoZodValidator;

function validatorWithFailureBody(
  target: Parameters<Validator>[0],
  schema: Parameters<Validator>[1],
  hook?: RouteHook,
  options?: Parameters<Validator>[3],
): ReturnType<Validator> {
  const answer = async (result: ParseResult, c: Context) => {
    if (hook) {
      const own = await hook(result, c);
      if (own) return own as Response;
    }
    if (!result.success) return c.json(validationFailureBody(result.error.issues), 400);
  };
  return honoZodValidator(target, schema, answer as never, options);
}

/** `@hono/zod-validator`'s `zValidator`, with the same overloads, answering a failure with {@link validationFailureBody}. */
export const zValidator = validatorWithFailureBody as unknown as Validator;
