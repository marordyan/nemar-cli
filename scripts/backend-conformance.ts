#!/usr/bin/env bun
/**
 * Runs the backend conformance suite (`shared/contract/backend-conformance/`, ADR 0197) against a live
 * origin. It sends only `GET` and `HEAD`.
 *
 *   bun run scripts/backend-conformance.ts --base <origin> --dataset <id> --unknown <id>
 *
 *   --base             the backend's bare origin, https (http only for this machine)
 *   --dataset          a dataset the backend holds, with a git-tracked and an annexed file
 *   --unknown          an id of the backend's form that it never holds
 *   --restricted       a dataset that the reader below may read and the other account may not, for the
 *                      errors cases; the dataset itself when it is left out
 *   --request-timeout  the most seconds one request may take, its body included
 *   --run-timeout      the most seconds the whole run may take
 *
 * NEMAR_CONFORMANCE_KEY is the API key of a reader of the datasets, and NEMAR_CONFORMANCE_OTHER_KEY that
 * of an account that may not read the restricted one. Both are optional: the cases that need one are
 * skipped, and access control is tested only with both. They are read from the environment so that no key
 * is on a command line, and sent to the backend's own origin alone, as `Authorization: Bearer`, and to
 * its git route as git sends it, `Basic` with the key as the password (ADR 0114). Neither is printed.
 *
 * Prints one line per case (the outcome, the id, the detail), the counts, and how much of access control
 * was tested. Exits 1 when a case fails, 2 for bad arguments, and 0 otherwise: a skipped case is not a
 * failure, and not a pass either.
 */

import { parseArgs } from "node:util";
import {
  type CaseResult,
  type ConformanceCredential,
  type ConformanceTarget,
  runBackendConformance,
} from "../shared/contract/backend-conformance/run.js";

const USAGE =
  "usage: bun run scripts/backend-conformance.ts --base <origin> --dataset <id> --unknown <id> [--restricted <id>] [--request-timeout <seconds>] [--run-timeout <seconds>]";

const LOOPBACK_HOSTS: readonly string[] = ["localhost", "127.0.0.1", "[::1]"];

/** The user name the CLI's credential helper gives git with the key (`src/lib/git-credential.ts`). */
const GIT_USER = "nemar";

/** Why the arguments are refused. The message never repeats a value: it could be a key. */
class UsageError extends Error {}

type Arguments = Omit<ConformanceTarget, "fetch" | "credential" | "otherCredential">;

/** An option's seconds as milliseconds, or undefined when it is not given. */
function readSeconds(name: string, value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const seconds = /^\d+(?:\.\d+)?$/.test(value) ? Number(value) : 0;
  // A day is longer than any run, and well within what a timer takes.
  if (seconds > 0 && seconds <= 86_400) return seconds * 1000;
  throw new UsageError(`${name} must be a number of seconds, more than 0 and at most 86400`);
}

function readArguments(argv: readonly string[]): Arguments {
  const text = { type: "string" } as const;
  const options = {
    base: text,
    dataset: text,
    unknown: text,
    restricted: text,
    "request-timeout": text,
    "run-timeout": text,
  };
  let values: Partial<Record<keyof typeof options, string>>;
  try {
    ({ values } = parseArgs({ args: [...argv], options }));
  } catch {
    throw new UsageError("an option is not known, or has no value");
  }
  const { base, dataset, unknown, restricted } = values;
  if (!base || !dataset || !unknown) {
    throw new UsageError("--base, --dataset and --unknown are all required");
  }
  const url = URL.canParse(base) ? new URL(base) : null;
  if (url === null || url.origin !== base.replace(/\/$/, "")) {
    throw new UsageError("--base must be a bare origin, as https://api.example.org");
  }
  const local = url.protocol === "http:" && LOOPBACK_HOSTS.includes(url.hostname);
  if (url.protocol !== "https:" && !local) {
    throw new UsageError("--base must be https, or http on this machine");
  }
  const requestTimeoutMs = readSeconds("--request-timeout", values["request-timeout"]);
  const runTimeoutMs = readSeconds("--run-timeout", values["run-timeout"]);
  return {
    base: url.origin,
    dataset,
    unknown,
    ...(restricted === undefined ? {} : { restricted }),
    ...(requestTimeoutMs === undefined ? {} : { requestTimeoutMs }),
    ...(runTimeoutMs === undefined ? {} : { runTimeoutMs }),
  };
}

/** The account whose key a variable holds, or undefined when it is not set or empty. */
function readKey(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
): ConformanceCredential | undefined {
  const key = env[name];
  if (key === undefined || key === "") return undefined;
  // A key with a stray newline would fail every case that sends it, and say nothing of why.
  if (!/^[!-~]+$/.test(key))
    throw new UsageError(`${name} is not one word of printable characters`);
  const header = "Authorization";
  return {
    header,
    value: `Bearer ${key}`,
    git: { header, value: `Basic ${btoa(`${GIT_USER}:${key}`)}` },
  };
}

const errorsCases = (results: readonly CaseResult[]) =>
  results.filter(({ id }) => id.startsWith("errors."));

const isTested = (results: readonly CaseResult[]): boolean =>
  errorsCases(results).some(({ outcome }) => outcome !== "skipped");

/** How far the run tested who may read what, which only the `errors` cases do. */
function accessControl(results: readonly CaseResult[]): string {
  if (!isTested(results)) {
    return "access control was NOT tested: no errors case was asked, which takes both NEMAR_CONFORMANCE_KEY and NEMAR_CONFORMANCE_OTHER_KEY, and a dataset that the first may read and the second may not";
  }
  const cases = errorsCases(results);
  const skipped = cases.filter(({ outcome }) => outcome === "skipped").length;
  return skipped === 0
    ? `access control was tested by all ${cases.length} errors cases`
    : `access control was tested in part: ${skipped} of ${cases.length} errors cases were skipped`;
}

function report(results: readonly CaseResult[], print: (line: string) => void): void {
  const width = Math.max(...results.map(({ id }) => id.length));
  for (const { outcome, id, detail } of results) {
    print(`${outcome.padEnd("skipped".length)}  ${id.padEnd(width)}  ${detail}`);
  }
  const count = (outcome: CaseResult["outcome"]) =>
    results.filter((result) => result.outcome === outcome).length;
  print(accessControl(results));
  // A backend may answer a key it does not know as it answers an account that may not read.
  if (isTested(results)) {
    print(
      "the other key was not checked, and a mistyped one can pass: run this with it as NEMAR_CONFORMANCE_KEY first, and a dataset that its account may read and not everyone may",
    );
  }
  print(`${count("pass")} passed, ${count("fail")} failed, ${count("skipped")} skipped`);
}

/**
 * The command, with what it reads and writes passed in; a backend's own tests pass a `send` that asks
 * the application in process. Answers the exit status.
 */
export async function main(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  print: (line: string) => void,
  send: (request: Request) => Promise<Response> = (request) => fetch(request),
): Promise<number> {
  try {
    const target = readArguments(argv);
    const credential = readKey(env, "NEMAR_CONFORMANCE_KEY");
    const otherCredential = readKey(env, "NEMAR_CONFORMANCE_OTHER_KEY");
    const results = await runBackendConformance({
      ...target,
      fetch: send,
      ...(credential === undefined ? {} : { credential }),
      ...(otherCredential === undefined ? {} : { otherCredential }),
    });
    report(results, print);
    return results.some(({ outcome }) => outcome === "fail") ? 1 : 0;
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    print(error.message);
    print(USAGE);
    return 2;
  }
}

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2), process.env, console.log));
}
