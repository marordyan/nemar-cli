/**
 * `<base>/<org>/<repo>/<ref>/<encoded path>` -- the one raw-content URL
 * builder (moved from the Worker's `services/github/shared.ts` by ADR 0198
 * decision 1; the Worker keeps `ORG_NAME` and passes it).
 * `ref` is a tag, branch or commit SHA (or `HEAD`, the default ref). A dataset's
 * repo is named after its own id, so `repo` is the dataset id; the upstream
 * staleness report passes the OpenNeuro org and an OpenNeuro `ds######`
 * instead.
 *
 * Per-segment `encodeURIComponent` rather than `encodeURI`: a BIDS path
 * segment can contain characters that are legal in a filename and meaningful
 * in a URL.
 */
export function rawContentUrl(
  base: string,
  repo: string,
  ref: string,
  path: string,
  org: string,
): string {
  const encoded = path
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
  return `${base}/${org}/${repo}/${ref}/${encoded}`;
}
