/**
 * CI TIER: process. It spawns the real CLI and serves a loopback stand-in backend.
 *
 * #2878: `nemar dataset publish status` explains a denial's reason. An agent denial writes its
 * reason codes comma-joined, so each known code is shown with its sentence and an unknown code is
 * kept as it is; an administrator's denial is free text and is printed exactly as stored, never
 * split at its commas.
 */
import { expect, test } from "bun:test";
import { startIsolatedCli } from "./helpers/isolated-cli";

test("an agent denial explains known reason codes and keeps unknown ones", async () => {
  const cli = startIsolatedCli(() =>
    Response.json({
      dataset_id: "nm099999",
      status: "denied",
      denied_reason: "question_failed, future_reason",
      denied_by_kind: "agent",
    }),
  );
  try {
    const result = await cli.run(["dataset", "publish", "status", "nm099999"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(
      "question_failed (A question of the review failed.); future_reason",
    );
    expect(cli.requests.filter((r) => r.path.includes("publish"))).toHaveLength(1);
  } finally {
    cli.stop();
  }
});

test("an administrator denial prints its free text exactly, commas and all", async () => {
  const cli = startIsolatedCli(() =>
    Response.json({
      dataset_id: "nm099998",
      status: "denied",
      denied_reason: "Add a README, then request again.",
      denied_by_kind: "administrator",
    }),
  );
  try {
    const result = await cli.run(["dataset", "publish", "status", "nm099998"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Add a README, then request again.");
    expect(result.stdout).not.toContain("Add a README; then request again.");
    expect(cli.requests.filter((r) => r.path.includes("publish"))).toHaveLength(1);
  } finally {
    cli.stop();
  }
});
