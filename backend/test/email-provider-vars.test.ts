/** Configuration pins for "Email moves to the Cloudflare Email Service". */
import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

type WorkerConfig = {
  vars?: Record<string, unknown>;
  send_email?: unknown;
};

const toml = readFileSync(join(import.meta.dir, "../wrangler-sccn.toml"), "utf8");
const config = Bun.TOML.parse(toml) as WorkerConfig & { env?: Record<string, WorkerConfig> };

describe("outbound Worker mail configuration", () => {
  test("the production and staging vars blocks exist", () => {
    expect(config.vars?.ENVIRONMENT).toBe("production");
    expect(config.env?.dev?.vars?.ENVIRONMENT).toBe("development");
  });

  test("the two EMAIL bindings and their sender lists are pinned", () => {
    expect(config.send_email).toEqual([
      { name: "EMAIL", allowed_sender_addresses: ["noreply@nemar.org", "support@nemar.org"] },
    ]);
    expect(config.env?.dev?.send_email).toEqual([
      {
        name: "EMAIL",
        allowed_sender_addresses: ["noreply@test.nemar.org", "support@test.nemar.org"],
      },
    ]);
    expect(config.vars?.FROM_EMAIL).toBe("NEMAR Archive <noreply@nemar.org>");
    expect(config.vars?.REPLY_TO).toBe("support@nemar.org");
    expect(config.env?.dev?.vars?.FROM_EMAIL).toBe("NEMAR Staging <noreply@test.nemar.org>");
    expect(config.env?.dev?.vars?.REPLY_TO).toBe("support@test.nemar.org");
  });

  test("no Worker vars table can select another provider or fallback", () => {
    const settings = ["EMAIL_" + "PROVIDER", "EMAIL_" + "FALLBACK"];
    const owners = [config, ...Object.values(config.env ?? {})];
    expect(
      owners.flatMap(({ vars }) => Object.keys(vars ?? {}).filter((key) => settings.includes(key))),
    ).toEqual([]);
    expect(toml.toLowerCase()).not.toContain("resend");
  });

  test("source has no reads of retired provider settings", () => {
    const retired = [
      "RESEND" + "_",
      ["api", "resend", "com"].join("."),
      "EMAIL_" + "FALLBACK",
      "EMAIL_" + "PROVIDER",
      "resend" + "ApiKey",
    ];
    const root = join(import.meta.dir, "../..");
    const files = ["backend/src", "shared", "src"].flatMap((dir) =>
      readdirSync(join(root, dir), { recursive: true, encoding: "utf8" })
        .filter((file) => file.endsWith(".ts"))
        .map((file) => join(dir, file)),
    );
    expect(files.length).toBeGreaterThan(100);
    const offenders = files.filter((file) => {
      const source = readFileSync(join(root, file), "utf8");
      return retired.some((setting) => source.includes(setting));
    });
    expect(offenders).toEqual([]);
  });
});
