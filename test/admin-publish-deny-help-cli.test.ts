/**
 * What `nemar admin dataset publish deny --help-all` says about the denials the API refuses (ADR 0105,
 * decision 11, #1730).
 *
 * `deny` is refused for a request whose approval is running, and for one whose approval has already
 * run a step that publishes something (the dataset may be public, and the depositor must not be
 * told it was denied). Both answers come from the Worker, in its own words; the help says so before
 * a person meets them. The real command runs against the real backend app
 * (`helpers/admin-publish-cli.ts`); only the help text is read.
 *
 * Mutation check (turns the test red): drop any of these sentences from the help of `deny`.
 *
 * CI TIER: unit-pure. Hermetic: an in-process backend over a local database, the CLI spawned
 * against it, stand-ins only at GitHub and the EMAIL binding, no live network; it sets its own default
 * timeout.
 */

import { afterAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { DENY_AFTER_PUBLISHING_MESSAGE } from "../shared/contract/publication";
import { startPublishCli } from "./helpers/admin-publish-cli";

setDefaultTimeout(60_000);

const h = startPublishCli();
afterAll(() => h.stop());

beforeEach(async () => {
  h.reset();
  await h.admin("denyhelpadmin", "deny-help-key-0123456789abcdef0123456789abcdef");
});

test("--help-all says that a running approval, and one that has published a step, block a denial", async () => {
  const r = await h.cli(["admin", "dataset", "publish", "deny", "--help-all"]);

  expect(r.exitCode).toBe(0);
  const text = r.stdout.replace(/\s+/g, " ");
  expect(text).toContain("cannot be denied while an approval of it is running");
  expect(text).toContain("once an approval has run a step that publishes");
  // What is left to do is the Worker's sentence (`DENY_AFTER_PUBLISHING_MESSAGE`) from "A blocked
  // request" on, read from the constant so the two cannot drift: a blocked request waits for its
  // depositor, and for any other the administrator checks whether approving again can finish it, or
  // repairs it by hand. It promises no finish.
  const start = DENY_AFTER_PUBLISHING_MESSAGE.indexOf("A blocked request");
  expect(start).toBeGreaterThan(0);
  const advice = DENY_AFTER_PUBLISHING_MESSAGE.slice(start);
  expect(text).toContain(`${advice[0].toLowerCase()}${advice.slice(1)}`);
  expect(text).not.toContain("can be finished by approving it again");
  // Nothing was asked of the API for a help screen.
  expect(h.requests).toEqual([]);
});

test("no help text of `admin dataset publish` names a live dataset in an example (nm000103 to nm000107)", async () => {
  // The examples of approve, deny, list and screen are the lines an administrator copies; a live
  // dataset's id there is one paste from an approval or a denial of a published dataset. They name
  // the end-to-end dataset instead, which exists to be approved and denied.
  const commands = [
    ["approve"],
    ["deny"],
    ["list"],
    ["screen"],
    ["show"],
    ["start"],
    ["next"],
    [] as string[],
  ];
  for (const sub of commands) {
    const r = await h.cli(["admin", "dataset", "publish", ...sub, "--help-all"]);
    expect(r.exitCode).toBe(0);
    expect(r.stdout, `admin publish ${sub.join(" ")}`).not.toMatch(/nm00010[3-7]/);
  }
});
