/**
 * `nemar admin dataset publish approve` on a standing fixture (#1474).
 *
 * Approving `nm099998`, the standing anonymous deposit, as a NAMED release de-anonymizes it and
 * retires it as a fixture for good (ADR 0065). The Worker has no guard for that, on purpose, so the
 * command is the only place a person is told. These tests run the real command against the real
 * backend app over a real local database (`helpers/admin-publish-cli.ts`); what they read is what
 * the command printed, what it posted, and the request row afterwards. The ids come from where they
 * are declared (`DEV_OWNED_FIXTURE_IDS`, `ABSENT_DATASET_ID`), never from a guess.
 *
 * Mutation checks (each turns a named test red): never warn; warn for an anonymous release; warn
 * for every id; refuse under `--yes` instead of proceeding; skip the warning when the release's
 * kind could not be read; ask the ordinary question for a fixture; treat a status without the
 * `anonymous` field as a known named release; skip the fixture question in `publish next`.
 *
 * CI TIER: unit-pure. Hermetic: an in-process backend over a local database, the CLI spawned
 * against it, stand-ins only at GitHub and the EMAIL binding, no live network.
 */

import { afterAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { ABSENT_DATASET_ID, DEV_OWNED_FIXTURE_IDS } from "../backend/src/services/datasetId";
import {
  DONE,
  seedPublicationReview,
  seedScreenedRequest,
} from "../backend/test/helpers/publication-review";
import { ANONYMOUS_DEPOSIT_FIXTURE_ID } from "../shared/dev-owned-fixtures";
import { fixtureApprovalWarning } from "../src/commands/admin-publish-approve";
import { type CliResult, startPublishCli } from "./helpers/admin-publish-cli";
import { DATASET } from "./helpers/approve-seeds";

setDefaultTimeout(60_000);

const ADMIN_KEY = "fixture-warning-admin-key-0123456789abcdef0123456789abcdef";

/** The standing anonymous deposit, as the code declares it; the fixture whose loss this is about. */
const DEPOSIT = ANONYMOUS_DEPOSIT_FIXTURE_ID;
const OTHER_FIXTURES = [...DEV_OWNED_FIXTURE_IDS].filter((id) => id !== DEPOSIT).sort();

const WARNING_HEADLINE = "WARNING: a standing fixture";
const DEPOSIT_TEXT = "is the standing anonymous deposit";
const RETIRED_TEXT = "permanently retires it as a fixture";
const GENERIC_TEXT = "is a standing test fixture owned by the dev worker";

const h = startPublishCli();
afterAll(() => h.stop());

beforeEach(async () => {
  h.reset();
  await h.admin("fixtureadmin", ADMIN_KEY);
  h.setEnv({ PUBLICATION_REVIEW_ENABLED: "1" });
});

const approveBodies = (id: string) =>
  h.posted.filter((p) => p.path === `/admin/publish/${id}/approve`).map((p) => p.body);

const requestStatus = (requestId: number) =>
  h.db
    .query<{ status: string }, [number]>("SELECT status FROM publication_requests WHERE id = ?")
    .get(requestId)?.status;

/** A request for `id` that has run every step but the no-ops, with a passing review in force. */
function seed(id: string, anonymous = false): number {
  const { requestId } = seedScreenedRequest(h.db, { datasetId: id, anonymous });
  h.db.run("UPDATE publication_requests SET steps_completed = ? WHERE id = ?", [
    JSON.stringify(DONE),
    requestId,
  ]);
  seedPublicationReview(h.db, { requestId, datasetId: id, state: "reported", anonymous });
  return requestId;
}

const approve = (id: string, flags: string[], opts: Parameters<typeof h.cli>[1] = {}) =>
  h.cli(["admin", "dataset", "publish", "approve", id, ...flags], opts);

const output = (r: CliResult) => `${r.stdout}\n${r.stderr}`;

describe("the standing anonymous deposit, approved as a named release", () => {
  test("the warning names what is destroyed, and --yes still approves", async () => {
    const requestId = seed(DEPOSIT);

    const r = await approve(DEPOSIT, ["--resume", "--yes"]);

    expect(r.stdout).toContain(WARNING_HEADLINE);
    expect(r.stdout).toContain(`${DEPOSIT} ${DEPOSIT_TEXT}`);
    expect(r.stdout).toContain(RETIRED_TEXT);
    expect(r.stdout).toContain("ADR 0065");
    expect(r.stdout).toContain("An ANONYMOUS release of it is fine.");
    // A warning, not a gate: the answer proceeded, and the Worker recorded the publication.
    expect(r.exitCode).toBe(0);
    expect(approveBodies(DEPOSIT)).toHaveLength(1);
    expect(requestStatus(requestId)).toBe("published");
  });

  test("it is printed before the question, which declines or confirms on its own words", async () => {
    const requestId = seed(DEPOSIT);

    const declined = await approve(DEPOSIT, ["--resume"], {
      terminal: async (t) => {
        const asked = await t.waitFor("as a named publication anyway?");
        // The warning is on the screen above the question, not after it.
        expect(t.transcript().indexOf(WARNING_HEADLINE)).toBeGreaterThan(-1);
        expect(t.transcript().indexOf(WARNING_HEADLINE)).toBeLessThan(asked);
        t.type("n\n");
        await t.waitFor("Cancelled", { after: asked });
      },
    });
    expect(declined.exitCode).toBe(1);
    expect(approveBodies(DEPOSIT)).toEqual([]);
    expect(requestStatus(requestId)).not.toBe("published");

    const confirmed = await approve(DEPOSIT, ["--resume"], {
      terminal: async (t) => {
        const asked = await t.waitFor("as a named publication anyway?");
        t.type("y\n");
        await t.waitFor("Dataset published successfully", { after: asked });
      },
    });
    expect(confirmed.exitCode).toBe(0);
    expect(approveBodies(DEPOSIT)).toHaveLength(1);
    expect(requestStatus(requestId)).toBe("published");
  });

  test("no --yes and no terminal: the warning is shown, nothing is posted, exit 1", async () => {
    const requestId = seed(DEPOSIT);

    const r = await approve(DEPOSIT, ["--resume"]);

    expect(r.stdout).toContain(`${DEPOSIT} ${DEPOSIT_TEXT}`);
    expect(r.exitCode).toBe(1);
    expect(approveBodies(DEPOSIT)).toEqual([]);
    expect(requestStatus(requestId)).not.toBe("published");
  });

  test("--no declines it, and nothing is posted", async () => {
    seed(DEPOSIT);

    const r = await approve(DEPOSIT, ["--resume", "--no"]);

    expect(r.stdout).toContain(RETIRED_TEXT);
    expect(r.exitCode).toBe(1);
    expect(approveBodies(DEPOSIT)).toEqual([]);
  });

  test("an ANONYMOUS release of it is what it is for: no warning", async () => {
    seed(DEPOSIT, true);

    const r = await approve(DEPOSIT, ["--resume", "--yes"]);

    expect(output(r)).not.toContain(WARNING_HEADLINE);
    expect(output(r)).not.toContain(RETIRED_TEXT);
    expect(r.stdout).toContain("This is an ANONYMOUS RELEASE and will run");
    expect(r.exitCode).toBe(0);
    expect(approveBodies(DEPOSIT)).toHaveLength(1);
  });

  test("when the release's kind cannot be read it still warns, and says so", async () => {
    seed(DEPOSIT);
    // Neither the review nor the status can be read, so the command cannot tell the kind.
    h.hookDb({
      statement(sql) {
        if (/FROM publication_reviews/.test(sql) || /requested_by_username/.test(sql)) {
          throw new Error("simulated read failure");
        }
      },
    });

    const r = await approve(DEPOSIT, ["--resume", "--no"]);

    expect(r.stdout).toContain("Could not read the request's state");
    expect(r.stdout).toContain(`${DEPOSIT} ${DEPOSIT_TEXT}`);
    expect(r.stdout).toContain("could not be read, so assume it is NAMED");
    expect(approveBodies(DEPOSIT)).toEqual([]);
  });
});

describe("a status that does not say whether the release is anonymous", () => {
  test("is unknown, not named-and-known: the banner and the warning both say they could not tell", async () => {
    seed(DEPOSIT, true);
    // The review cannot be read, so the status is the only source, and it leaves the field out.
    h.hookDb({
      statement(sql) {
        if (/FROM publication_reviews/.test(sql)) throw new Error("simulated read failure");
      },
    });
    h.rewrite(`GET /datasets/${DEPOSIT}/publish/status`, (body) => {
      Reflect.deleteProperty(body, "anonymous");
      return body;
    });

    const r = await approve(DEPOSIT, ["--resume", "--no"]);

    expect(r.stdout).toContain("the status did not say whether the release is anonymous");
    expect(r.stdout).toContain("could not be read, so assume it is NAMED");
    expect(r.stdout).toContain(`${DEPOSIT} ${DEPOSIT_TEXT}`);
    expect(approveBodies(DEPOSIT)).toEqual([]);
  });
});

describe("the other declared fixtures", () => {
  test("the set has more than the deposit, so the loop below is not empty", () => {
    expect(OTHER_FIXTURES.length).toBeGreaterThan(0);
  });

  for (const id of OTHER_FIXTURES) {
    test(`${id}: a named release gets the general warning, not the deposit's, and --yes proceeds`, async () => {
      const requestId = seed(id);

      const r = await approve(id, ["--resume", "--yes"]);

      expect(r.stdout).toContain(WARNING_HEADLINE);
      expect(r.stdout).toContain(`${id} ${GENERIC_TEXT}`);
      expect(r.stdout).not.toContain(DEPOSIT_TEXT);
      expect(r.exitCode).toBe(0);
      expect(requestStatus(requestId)).toBe("published");
    });
  }
});

describe("datasets that are not declared fixtures get no warning", () => {
  for (const id of [DATASET, ABSENT_DATASET_ID, "nm099999"]) {
    test(`${id}`, async () => {
      expect(DEV_OWNED_FIXTURE_IDS.has(id)).toBe(false);
      const requestId = seed(id);

      const r = await approve(id, ["--resume", "--yes"]);

      expect(output(r)).not.toContain(WARNING_HEADLINE);
      expect(r.exitCode).toBe(0);
      expect(requestStatus(requestId)).toBe("published");
    });
  }
});

describe("the declaration", () => {
  test("names the deposit as a member, so the specific text is reachable", () => {
    expect(DEV_OWNED_FIXTURE_IDS.has(DEPOSIT)).toBe(true);
  });

  test("the warning is empty for an anonymous release and for any id outside the set", () => {
    expect(fixtureApprovalWarning(DEPOSIT, { anonymous: true, kindKnown: true })).toEqual([]);
    expect(fixtureApprovalWarning(DATASET, { anonymous: false, kindKnown: true })).toEqual([]);
  });
});

describe("publish next, on a card for a standing fixture", () => {
  const NEXT = ["admin", "dataset", "publish", "next"];
  const QUESTION = `Approve ${DEPOSIT}, a standing fixture, as a named publication anyway? [y/N]`;
  const next = (input: string) => h.cli(NEXT, { input });

  test("y shows the warning and asks the fixture question; y again approves", async () => {
    const requestId = seed(DEPOSIT);

    const r = await next("y\ny\n");

    expect(r.stdout).toContain(WARNING_HEADLINE);
    expect(r.stdout).toContain(`${DEPOSIT} ${DEPOSIT_TEXT}`);
    expect(r.stdout).toContain(QUESTION);
    expect(r.exitCode).toBe(0);
    expect(approveBodies(DEPOSIT)).toHaveLength(1);
    expect(requestStatus(requestId)).toBe("published");
  });

  test("n at the fixture question posts nothing, and the card asks again", async () => {
    const requestId = seed(DEPOSIT);

    const r = await next("y\nn\nq\n");

    expect(r.stdout).toContain(QUESTION);
    expect(r.stdout).toContain("Cancelled. Nothing was sent.");
    expect(approveBodies(DEPOSIT)).toEqual([]);
    expect(requestStatus(requestId)).not.toBe("published");
    expect(r.exitCode).toBe(0);
  });

  test("an anonymous release of it is approved by y alone, with no warning", async () => {
    const requestId = seed(DEPOSIT, true);

    const r = await next("y\n");

    expect(output(r)).not.toContain(WARNING_HEADLINE);
    expect(output(r)).not.toContain(QUESTION);
    expect(approveBodies(DEPOSIT)).toHaveLength(1);
    expect(requestStatus(requestId)).toBe("published");
  });

  test("an ordinary dataset is approved by y alone", async () => {
    const requestId = seed(DATASET);

    const r = await next("y\n");

    expect(output(r)).not.toContain(WARNING_HEADLINE);
    expect(requestStatus(requestId)).toBe("published");
  });
});
