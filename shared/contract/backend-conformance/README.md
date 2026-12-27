# The backend conformance suite

`run.ts` checks a backend against the backend contract, `nemar-backend` 1.0.0:
it reads the descriptor at `/.well-known/nemar-backend` and then asks the routes the descriptor names whether they do what the contract says.
The contract is the module beside this directory, `backend.ts`, and the suite reads a backend only through that module's functions, as a client does.

The suite has the contract's version.
A backend passes the suite of the version its `contract_version` declares, and declares a capability only when that suite has cases for it.

**A pass of the `errors` cases needs the credentials of two accounts.**
They are the cases that ask whether someone who may not read a dataset can find out that it is there.
Without both, every one of them is `skipped`, and access control was not tested, whatever else passed.

**The suite does not check that the other account's key is a valid one.**
A backend that answers a key it does not know with a 404 treats it as it treats an account that may not read the dataset, so a mistyped key passes.
Check the key first: run the suite with it as `credential` and with a `dataset` that its account may read and not everyone may.
`catalog.item` passes then only for a key the backend knows.

## Running it

`runBackendConformance(target)` takes a `fetch`, so a backend's own tests can run the suite in process, against the application and not a network.
It answers one `{ id, capability, outcome, detail }` for each case.
In a backend's own tests, with a test runner that has `test` and `expect`:

```ts
import { type ConformanceCredential, runBackendConformance } from "./vendor/backend-conformance/run";

/** An account by its API key: as the API takes it, and as git sends it. */
const account = (key: string): ConformanceCredential => ({
  header: "Authorization",
  value: `Bearer ${key}`,
  git: { header: "Authorization", value: `Basic ${btoa(`nemar:${key}`)}` },
});

test("the backend passes the suite of the contract it declares", async () => {
  const results = await runBackendConformance({
    base: "https://api.example.org",
    fetch: async (request) => app.fetch(request, env),
    dataset: "ab000001",
    unknown: "ab099900",
    restricted: "ab000002",
    credential: account(readerKey),
    otherCredential: account(strangerKey),
  });
  // Not only "nothing failed": a skipped case is not a pass.
  expect(results.filter(({ outcome }) => outcome !== "pass")).toEqual([]);
});
```

In nemar-cli, one command runs it against a live origin:

```sh
bun run scripts/backend-conformance.ts --base https://api.example.org --dataset ab000001 --unknown ab099900 --restricted ab000002
```

with the API keys, both optional, in the environment variables `NEMAR_CONFORMANCE_KEY` and `NEMAR_CONFORMANCE_OTHER_KEY`.
Its last lines say how much of access control was tested, that the other key was not checked, and the counts.
`--request-timeout` and `--run-timeout` set the deadlines, in seconds.
The suite sends only `GET` and `HEAD`, so a run changes nothing.
A run of every case is more than two hundred requests, one after the other, because each address of the `errors` cases is asked several times.

What the caller gives:

| Field | What it is |
| --- | --- |
| `base` | The backend's bare origin. |
| `fetch` | Sends one `Request` and leaves a redirect alone when the request's `redirect` is `manual`. |
| `dataset` | A dataset the backend holds and `credential` may read, whose current state has a file that git tracks and one that git-annex does. |
| `unknown` | An id that matches the backend's `datasets.ids` and that it never holds. Only the backend knows one: a number it refuses is not an unknown one. |
| `restricted` | A second dataset, for the `errors` cases: one that `credential` may read and `otherCredential` may not. It is `dataset` when it is left out, so give one when everyone may read `dataset`. |
| `credential` | One request header that signs in a reader of both datasets. Without it, the cases that need one are `skipped`. |
| `otherCredential` | The same for an account that may not read `restricted`. |
| `git`, in either credential | The header git sends for the same account: `Basic`, with the API key as the password. Without it, the cases that ask the `git` route as that account are `skipped`, because a key in the form the API takes shows nothing of what git would meet. |
| `requestTimeoutMs` | The longest one request may take, its body included: 120,000 (two minutes) when it is left out, which lets the largest manifest the suite reads through at just over 1 MiB a second. |
| `runTimeoutMs` | The longest the whole run may take: 600,000 (ten minutes) when it is left out. |

A credential goes only to `base`, whatever address a manifest or a redirect names.
A `detail` holds statuses, header names, field names and counts, never a credential, a body or an address.
At most 200 characters of it are the backend's choice.

## Reading a result

- `pass`: the backend did what the case asks.
- `fail`: it did not, and `detail` says what came instead.
  An answer longer than the suite reads (128 MiB of a manifest, 16 MiB of any other but the descriptor) is a failure too, because part of an answer is never judged: give a smaller dataset.
  So is one that does not arrive in time.
  A 429 is a failure that says "rate-limited, so not judged": it is no verdict on what was asked, and the suite neither waits nor asks again.
  When the run's own deadline passes, the case it falls in fails and every later one is `skipped`.
- `skipped`: the case could not be asked, or what came would have come from a backend that does it wrong as well.
  `detail` says why: a credential was not given, the dataset has no file of a kind, an earlier case did not pass, or the reader of `restricted` is refused as everyone is.
  **It is not a pass**, so read the skipped cases of a run before calling a backend conforming.

A capability that the descriptor does not declare has no result at all.
Neither has `manifest.ref` when the manifest route takes no `?ref={ref}`, nor `errors.file` when no `files` route is named; `errors.git-tracked` asks for the same file by the address the manifest gives.
A capability that is declared and cannot be tested, because `manifest` is not declared, fails.

## The cases

They run in this order, because a later one uses what an earlier one read.

| Id | Capability | What must hold |
| --- | --- | --- |
| `descriptor.answers` | | With no credential, the descriptor's path is a 200 with a JSON body of at most the contract's length. |
| `descriptor.parses` | | A client's parser takes it. |
| `descriptor.version` | | `contract_version` is this suite's version. |
| `descriptor.words` | | The raw document has no key, in any object the contract describes, and no capability or credential that the contract does not name. A client ignores them, so nothing else reports a mistyped one. |
| `descriptor.capabilities` | | Every declared capability has cases in this suite: `catalog`, `git`, `objects` and `manifest`. |
| `descriptor.paths` | | No string in the document, keys included, starts with `http:` or `https:`. |
| `descriptor.headers` | | The answer has `Cache-Control`, and `X-Nemar-Api-Version` equal to `api_version`. |
| `descriptor.head` | | `HEAD` is a 200 with those two headers as `GET` has them. |
| `descriptor.open` | | With `credential`, the answer is the same bytes. |
| `descriptor.openapi` | | `openapi.path` is an OpenAPI document, in JSON or YAML, for anyone when `openapi.auth` is `none`; when it is `required`, only with `credential`, and a 401 or 403 without. |
| `catalog.ids` | `catalog` | `dataset`, `unknown` and `restricted` match `datasets.ids`. |
| `catalog.list` | `catalog` | The first page, asked with the largest page size, reads as `datasets.list` says, and every id in it matches `datasets.ids`. A list with no entry shows nothing, so it is `skipped`. |
| `catalog.paging` | `catalog` | A page asked to hold one entry holds no more, and the next page does not hold it again. A list of one page is `skipped`. |
| `catalog.item` | `catalog` | The item route of `dataset` is a 200. |
| `catalog.unknown` | `catalog` | The item route of `unknown` is a 404. |
| `manifest.entries` | `manifest` | The manifest of the current state of `dataset` is a bare array of valid entries, at least one. A 413 is a valid answer that this case cannot read, so it is `skipped`. |
| `manifest.ref` | `manifest` | Where the route takes `?ref={ref}`, the manifest at the current state's ref lists the same files, and one at a ref that does not exist is a 404. |
| `manifest.git-tracked` | `manifest` | `HEAD` of the `bytes_url` of the first file that git tracks, at the end of its redirects, is a 200 whose `Content-Length` is the entry's `size`. |
| `manifest.git-tracked-read` | `manifest` | `GET` of the same is a 200 of `size` bytes, counted. |
| `manifest.annexed` | `manifest` | The same as `manifest.git-tracked`, of the first annexed file. |
| `git.advertisement` | `git` | With `credential.git`, the advertisement of `git-upload-pack` is a 200 of git's media type. |
| `git.sign-in` | `git` | Without one, that of `restricted` is a 401 whose `WWW-Authenticate` offers `Basic`, which is what makes git ask its credential helper, and `unknown` gets the same answer. |
| `git.no-push` | `git` | With `credential.git`, `git-receive-pack` is a 403, by one answer for `dataset` and `unknown`. |
| `git.no-push-anonymous` | `git` | Without one it is a 403 or a 401, by one answer for both. |
| `objects.range` | `objects` | The first byte of the first annexed file that is not empty, by its key: a 206 of one byte with its `Content-Range`, or a 200 of `size` bytes. A redirect to where the bytes are is followed, without the credential when it leaves `base`. |
| `objects.unknown` | `objects` | A key of the same kind that nothing has is a 404. |
| `errors.list` | `catalog` | No page of the list names `restricted` to the other account or to a caller with no credential, in an entry or anywhere else in the answer. |
| `errors.item` | `catalog` | The item route refuses both of them, by the same answer for `restricted` and for `unknown`: "not yours" and "not here" are one answer. |
| `errors.manifest` | `manifest` | The same of the manifest route: at the current state, and where the route takes `?ref={ref}`, without a ref and at the ref of the current state. |
| `errors.git-tracked` | `manifest` | The `bytes_url` of the first file of `restricted` that git tracks refuses both of them, whatever routes the descriptor names. |
| `errors.annexed` | `manifest` | The same of its first annexed file. |
| `errors.object` | `objects` | The same as `errors.item`, of an object. |
| `errors.file` | `manifest` | The same of a file that git tracks, when the descriptor names a `files` route. |
| `errors.git` | `git` | The same of the advertisement of `git-upload-pack`, and of `info/refs` with no `service`, which git's older protocol asks. |

### How the `errors` cases judge

The reader of `restricted` is asked first and the others after, so that a cache on the way that takes no notice of the credential is found out.
Each address is asked with `GET` and, but for git, with `HEAD`; a file's is also asked for its first byte alone.

A refusal is a 404 or a 403, and a 401 only for a caller with no credential: for one that has a credential, a 401 says that it was refused itself.
A `HEAD` may also be a 405.
The body of a refusal may not be what the reader gets.

"Not yours" and "not here" are one answer: the same status, the same body and the same headers with their values.
`restricted` and `unknown` are asked in turn, twice each, and what differs between two identical requests is not held against the backend:
the value of a header, as `Date`, or whether it is there at all, as `Age`.
A header whose value changes every time, and that only one of the two ever has, does tell them apart.
Before a header fails a case, both are asked twice more.
No answer for `unknown` may name `restricted`.

What this cannot see, or sees as a failure on purpose:

- **A bare total cannot be judged.**
  A list that leaves a dataset out and still counts it, in a field such as `total`, tells a stranger that something is hidden, and the suite does not know which numbers are counts: look at that by eye.
- **A random id inside the body of a refusal fails.**
  Two bodies are one or they are not: to excuse the part that changes, the suite would have to guess which part that is, and what is hidden there would pass.
  Put a request's id in a header.
- **A refusal that repeats the id it was asked for fails** for the same reason.
- A detail names only headers that are well known; any other is "a header not named here", because a header's name could repeat a credential.

## Copying it

A backend that is not built from nemar-cli copies this directory and `backend.ts` byte for byte, with `backend.ts` one directory above `run.ts`, and never edits the copy.
`run.ts` imports `../backend` and nothing else, and compiles under `strict`, `noUncheckedIndexedAccess` and `exactOptionalPropertyTypes`.
It needs the types of the web platform's `fetch`, streams and timers, from any one of TypeScript's `DOM` library, `@cloudflare/workers-types` and `bun-types`.

`manifest.json` holds the contract's version and the SHA-256 digest of each file, its path relative to this directory.
A test in the other repository compares the copy with it:

```ts
const directory = new URL("./vendor/backend-conformance/", import.meta.url);
const { files } = JSON.parse(readFileSync(new URL("manifest.json", directory), "utf8"));
for (const [path, digest] of Object.entries<string>(files)) {
  const bytes = readFileSync(new URL(path, directory));
  expect(createHash("sha256").update(bytes).digest("hex"), path).toBe(digest);
}
```

That shows the copy was not edited, not that it is current: compare `manifest.json` itself with nemar-cli's for that.

A change is made in nemar-cli, to the contract, the suite and the digests together.
From this directory, `shasum -a 256 README.md run.ts ../backend.ts` prints the digests, and `test/backend-conformance.unit.test.ts` fails until `manifest.json` has them.
A case keeps its id for as long as it asks the same question.
