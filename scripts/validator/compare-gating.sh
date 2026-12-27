#!/usr/bin/env bash
# Compare two @bids/validator releases on reference datasets, with the gate that the central
# validation workflow (validate-dataset.yml) applies: the errors it classifies as skipped, because
# they come from a git-annex pointer whose content the validator could not read, do not count. The
# filter is the central workflow's own text, copied into collect_annex_pointers and
# classify_annex_errors below and guarded against drift by two tests (see the comment above them).
#
# Usage: compare-gating.sh --old <version> --new <version> --out <dir>
#          [--ids "<dataset ids>"] [--local <dir>]... [--canary] [--allow-partial]
#
# Each dataset is validated with the flags the central workflow passes (--json --ignoreWarnings --max-rows -1),
# once per release, from a scratch directory so that Deno never reads a configuration file from a
# dataset. A release's result counts only when the validator exits 0 (valid) or 16 (errors found)
# and its report is a JSON object with a list of issues. Anything else is a failed validation.
#
# Writes into <dir>:
#   summary.md          the section the bump pull request body carries
#   results.tsv         one row per dataset: status, gating error counts, changed, note
#   diff-<id>.txt       the gating errors that differ, for each changed dataset
#   run/                the raw reports, stderr and annex lists, kept as evidence
#
# The clones of the reference datasets, and the canary layouts the script generates, are working
# copies, not evidence. They are made in a temporary directory outside <dir> (under $TMPDIR, or
# /tmp) and removed when the script exits, so <dir>, which a job may upload whole, holds only the
# comparison.
#
# A dataset that cannot be cloned or validated is listed as not compared, and named with its reason
# on stderr. It is never reported as unchanged. The script then exits 1, so an incomplete comparison
# fails the job that runs it; --allow-partial accepts a partial comparison for a manual run.
set -uo pipefail

# Every default id must clone without credentials, because the monthly bump job has none. xx099904
# is not listed: its repository cannot be cloned anonymously. nm000189, the public dataset it was
# built from, stands in for it and keeps the HED-annotated EEG coverage.
REFERENCE_IDS="xx099900 xx099901 xx099902 xx099903 nm000189 xx099905 xx099906 nm000103 nm000104 nm000105 nm000106 nm000107"
VALIDATOR_ERRORS_FOUND=16
MAX_DIFF_LINES=40

OLD=""
NEW=""
OUT=""
IDS="$REFERENCE_IDS"
LOCALS=()
CANARY=0
ALLOW_PARTIAL=0

need_value() {
  if [ "$#" -lt 2 ]; then
    echo "compare-gating.sh: $1 needs a value" >&2
    exit 2
  fi
}

while [ $# -gt 0 ]; do
  case "$1" in
    --old) need_value "$@"; OLD="$2"; shift 2 ;;
    --new) need_value "$@"; NEW="$2"; shift 2 ;;
    --out) need_value "$@"; OUT="$2"; shift 2 ;;
    --ids) need_value "$@"; IDS="$2"; shift 2 ;;
    --local) need_value "$@"; LOCALS+=("$2"); shift 2 ;;
    --canary) CANARY=1; shift ;;
    --allow-partial) ALLOW_PARTIAL=1; shift ;;
    *) echo "compare-gating.sh: unknown argument: $1" >&2; exit 2 ;;
  esac
done

if [ -z "$OLD" ] || [ -z "$NEW" ] || [ -z "$OUT" ]; then
  echo "usage: compare-gating.sh --old <version> --new <version> --out <dir> [--ids \"...\"] [--local <dir>]... [--canary] [--allow-partial]" >&2
  exit 2
fi
for tool in deno jq git; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "compare-gating.sh: $tool is required" >&2
    exit 1
  fi
done

# The pointer step lists symlinks with find -printf, which the central workflow runs on GNU find
# (macOS has it as gfind). Without it the list would come out empty and every pointer would count.
FIND_PROBE=$(command -v gfind || echo find)
if ! "$FIND_PROBE" . -maxdepth 0 -printf '' >/dev/null 2>&1; then
  echo "compare-gating.sh: GNU find is required (gfind on macOS: brew install findutils)" >&2
  exit 1
fi

if ! mkdir -p "$OUT" 2>/dev/null || ! OUT=$(cd "$OUT" && pwd); then
  echo "compare-gating.sh: cannot use the output directory $OUT" >&2
  exit 1
fi
RUN="$OUT/run"
if ! mkdir -p "$RUN" || ! printf 'dataset\tstatus\tgating_old\tgating_new\tchanged\tnote\n' > "$OUT/results.tsv"; then
  echo "compare-gating.sh: cannot write into $OUT" >&2
  exit 1
fi

# The clones and the generated layouts live in a temporary directory that every exit removes, so
# they never reach $OUT. The script stops if it cannot make one: an empty path would put them in /.
if ! DATA=$(mktemp -d "${TMPDIR:-/tmp}/compare-gating-data.XXXXXX"); then
  echo "compare-gating.sh: cannot create a temporary directory for the clones" >&2
  exit 1
fi
trap 'rm -rf "$DATA"' EXIT

# Diff files left by an earlier run in the same directory would describe a comparison that no
# longer holds, so they are removed before this run writes its own.
rm -f "$OUT"/diff-*.txt

ESC=$(printf '\033')

# One line that says why a validation or clone failed, chosen the way validatorFailureReason in
# src/lib/bids-validator.ts chooses it. Colour codes, carriage returns and tabs go first, so the
# prefixes match; blank and download progress lines are dropped; then the first "error:" line wins,
# or else the last line that is not a stack frame ("at ..."). Cut to 200 characters.
failure_note() {
  local lines text
  lines=$(sed "s/${ESC}\[[0-9;]*[A-Za-z]//g" "$1" 2>/dev/null | tr -d '\r' | tr '\t' ' ' | sed -e 's/^ *//' -e 's/ *$//' | grep -v -E '^(Download|$)')
  text=$(printf '%s\n' "$lines" | grep -m 1 '^error:')
  if [ -z "$text" ]; then
    text=$(printf '%s\n' "$lines" | grep -v '^at ' | tail -n 1)
  fi
  text=$(printf '%s' "$text" | cut -c1-200)
  printf '%s' "${text:-no message on stderr}"
}

# Three layouts, each with a sidecar beside the data file. The kind says what the data file is:
#   annex-link  a link to a git-annex key, which is what git-annex writes for content that is not
#               fetched, and the layout real datasets have. The validator reads it as present.
#   bare-link   a link to no annex key. A release may report it as broken and its sidecar as
#               orphaned, so this is the detector for that change, not a layout that exists.
#   pointer     a small file holding an annex pointer, which the central gate filters.
make_canary() {
  local d="$1" kind="$2"
  rm -rf "$d"
  mkdir -p "$d/sub-01/emg" || return 1
  printf '%s\n' '{"Name":"canary","BIDSVersion":"1.10.0","DatasetType":"raw"}' > "$d/dataset_description.json"
  printf 'participant_id\nsub-01\n' > "$d/participants.tsv"
  printf '%s\n' '{"TaskName":"x","SamplingFrequency":1000,"EMGChannelCount":1,"EMGPlacementScheme":"Other","EMGPlacementSchemeDescription":"canary","RecordingType":"continuous","RecordingDuration":1,"EMGReference":"Other","PowerLineFrequency":50,"SoftwareFilters":"n/a"}' > "$d/sub-01/emg/sub-01_task-x_emg.json"
  printf 'name\ttype\tunits\tsampling_frequency\nEMG1\tEMG\tuV\t1000\n' > "$d/sub-01/emg/sub-01_task-x_channels.tsv"
  local key="SHA256E-s1024--0000000000000000000000000000000000000000000000000000000000000000.bdf"
  case "$kind" in
    annex-link) ln -s "../../.git/annex/objects/00/00/$key/$key" "$d/sub-01/emg/sub-01_task-x_emg.bdf" ;;
    bare-link) ln -s ../../.git/annex/objects/missing.bdf "$d/sub-01/emg/sub-01_task-x_emg.bdf" ;;
    pointer) printf '%s\n' "/annex/objects/$key" > "$d/sub-01/emg/sub-01_task-x_emg.bdf" ;;
    *) return 1 ;;
  esac
}

# Each target is "id|absolute path".
TARGETS=()
for id in $IDS; do
  dir="$DATA/$id"
  # DATA is new for this run, so a directory exists here only when --ids names the id twice.
  rm -rf "$dir"
  # A connection below 1 KB/s for two minutes is abandoned, so a stalled clone fails its own row
  # rather than holding the job until the job's timeout.
  if ! GIT_TERMINAL_PROMPT=0 GIT_HTTP_LOW_SPEED_LIMIT=1000 GIT_HTTP_LOW_SPEED_TIME=120 git clone --depth 1 --quiet "https://github.com/nemarDatasets/$id.git" "$dir" 2>"$RUN/$id.clone.err"; then
    rm -rf "$dir"
    printf '%s\tnot_compared\t-\t-\t-\tclone failed: %s\n' "$id" "$(failure_note "$RUN/$id.clone.err")" >> "$OUT/results.tsv"
    continue
  fi
  # The central workflow fetches the git-annex branch too, because the pointer step reads from it
  # which annexed symlinks have content the validator can read. Best-effort there and here: a
  # dataset without the branch has every symlink listed as unreadable, for both releases alike.
  GIT_TERMINAL_PROMPT=0 GIT_HTTP_LOW_SPEED_LIMIT=1000 GIT_HTTP_LOW_SPEED_TIME=120 git -C "$dir" fetch --quiet --depth 1 "https://github.com/nemarDatasets/$id.git" git-annex:git-annex 2>"$RUN/$id.annex-fetch.err" || true
  TARGETS+=("$id|$dir")
done
for loc in ${LOCALS[@]+"${LOCALS[@]}"}; do
  if ! dir=$(cd "$loc" 2>/dev/null && pwd); then
    echo "compare-gating.sh: no such directory: $loc" >&2
    exit 1
  fi
  TARGETS+=("$(basename "$dir")|$dir")
done
if [ "$CANARY" = 1 ]; then
  for spec in canary-annex-link:annex-link canary-annex-pointer:pointer detector-bare-link:bare-link; do
    name="${spec%%:*}"
    kind="${spec#*:}"
    dir="$DATA/$name"
    make_canary "$dir" "$kind" || { echo "compare-gating.sh: cannot create $dir" >&2; exit 1; }
    TARGETS+=("$name|$dir")
  done
fi

# The central workflow's two filter steps, copied from it LINE FOR LINE: "Collect git-annex pointer
# files" and the classification in "Check validation result" (from the loop that turns the pointer
# lists into JSON, to the jq that writes errors-classified.json). The comments are the central
# workflow's own and say what is filtered and why. test/validation-filter-copy.integration.test.ts
# fails when this text differs from the vendored copy of the workflow (test/fixtures/validation-filter),
# and test/validation-filter-drift.integration.test.ts fails when that copy differs from the deployed
# workflow, so a change to the central filter cannot leave this comparison measuring another gate.
# Change these two functions only to follow the central workflow, never to change what they do.
#
# Run in a dataset directory, with ANNEX_DIR naming where the lists go (the step keeps its own
# default, /tmp, which is why the caller always sets it).
collect_annex_pointers() {
  set -euo pipefail
  # ANNEX_DIR is overridable only so scripts/test_bids_annex_filter.py can
  # drive this step and the next against fixtures.
  ANNEX_DIR="${ANNEX_DIR:-/tmp}"
  FIND=$(command -v gfind || echo find)
  # All annex pointers: symlinks (path<TAB>target), plus small files
  # holding an annex path.
  "$FIND" . -type l -not -path './.git/*' -printf '/%P\t%l\n' > "$ANNEX_DIR/annex-links.tsv" 2>/dev/null || true
  "$FIND" . -type f -not -path './.git/*' -size -1024c -exec grep -l '^/annex/objects/' {} + 2>/dev/null | sed 's|^\./|/|' > "$ANNEX_DIR/annex-pointer-files.txt" || true
  { cut -f1 "$ANNEX_DIR/annex-links.tsv"; cat "$ANNEX_DIR/annex-pointer-files.txt"; } | sort -u > "$ANNEX_DIR/annex-files.txt"
  # Pointers whose content the validator could NOT read: every pointer
  # FILE (3.0.2 only resolves symlinks), and every symlink whose key has no
  # `<hashdir>/<key>.log.rmet` on the fetched git-annex branch (the
  # validator then falls back to an empty file without any error).
  : > "$ANNEX_DIR/annex-rmet-keys.txt"
  if git rev-parse --verify -q refs/heads/git-annex > /dev/null; then
    git ls-tree -r --name-only git-annex | awk -F/ '/\.log\.rmet$/ { sub(/\.log\.rmet$/, "", $NF); print $NF }' | sort -u > "$ANNEX_DIR/annex-rmet-keys.txt"
  fi
  {
    cat "$ANNEX_DIR/annex-pointer-files.txt"
    awk -F'\t' 'FILENAME == ARGV[1] { have[$0] = 1; next } { n = split($2, a, "/"); if (!(a[n] in have)) print $1 }' \
      "$ANNEX_DIR/annex-rmet-keys.txt" "$ANNEX_DIR/annex-links.tsv"
  } | sort -u > "$ANNEX_DIR/annex-unresolved.txt"
  ANNEX_COUNT=$(wc -l < "$ANNEX_DIR/annex-files.txt" | tr -d ' ')
  UNRESOLVED_COUNT=$(wc -l < "$ANNEX_DIR/annex-unresolved.txt" | tr -d ' ')
  if [ "$ANNEX_COUNT" -gt 0 ]; then
    echo "Found $ANNEX_COUNT git-annex pointer file(s), $UNRESOLVED_COUNT without readable content (filtered by rule below)"
  fi
}

# Run in a directory that holds .nemar/validation.json, with ANNEX_DIR holding the lists that
# collect_annex_pointers wrote. Writes $ANNEX_DIR/errors-classified.json.
classify_annex_errors() {
  for f in annex-files annex-unresolved; do
    if [ -s "$ANNEX_DIR/$f.txt" ]; then
      jq -R -s 'split("\n") | map(select(length > 0))' "$ANNEX_DIR/$f.txt" > "$ANNEX_DIR/$f.json"
    else
      echo '[]' > "$ANNEX_DIR/$f.json"
    fi
  done

  # WHAT IS FILTERED, AND WHY.
  # The checkout has no annexed content. Where the validator cannot read an
  # annexed file (see annex-unresolved.txt, built by the collect step) it
  # sees an EMPTY file (bids-validator 3.0.2 NullFileOpener), so rules that
  # look inside it fire on nothing, and rules that INHERIT from an empty
  # .json sidecar report its keys missing on the data files too.
  # Every error is classified, in this order:
  #   skipped     (d) a SIDECAR_KEY_* error, at ANY location, when an
  #                   unreadable annexed .json could be the sidecar (same or
  #                   ancestor directory, same suffix): the keys it would
  #                   supply are unknown. Evaluated first because the data
  #                   file itself may be git-tracked or readable.
  #   real        not located on an annex file (and not rule d): kept.
  #   skipped     (a) FILE_READ on an annex file: the content could not be
  #                   read. The location is then also treated as unreadable
  #                   below (the validator carries on with empty content).
  #   annex_real  located on an annex file whose content WAS readable: kept.
  #   skipped     (b) unreadable, and the code is in ANNEX_CONTENT_READ_CODES;
  #               (c) unreadable .json/.tsv/.tsv.gz/.bval/.bvec (they are rule
  #                   INPUTS, so empty means every column or key looks
  #                   missing) and the code is not in ANNEX_PATH_ONLY_CODES.
  #   annex_real  everything else on an annex file: kept, and counted
  #               separately ("located on annex files").
  #
  # ANNEX_CONTENT_READ_CODES: codes bids-validator raises only from reading
  # a file's bytes or header (jsr:@bids/validator@3.0.2, src/):
  #   NIFTI_HEADER_UNREADABLE   files/nifti.ts loadHeader (readBytes 1024)
  #   AMBIGUOUS_AFFINE          schema/context.ts loadNiftiHeader (parsed header)
  #   INVALID_GZIP              files/tsv.ts loadHeaderlessTSV (gunzip of .tsv.gz)
  #   INVALID_FILE_ENCODING     files/streams.ts (UTF-8 decode of content)
  #   INVALID_JSON_ENCODING     files/json.ts loadJSON (UTF-8 decode)
  #   JSON_INVALID              files/json.ts loadJSON (JSON.parse of content)
  #   JSON_NOT_AN_OBJECT        files/json.ts loadJSON (parsed content)
  #   TSV_EMPTY_LINE            files/tsv.ts loadColumns (row scan of content)
  #   TSV_EQUAL_ROWS            files/tsv.ts loadColumns (row scan of content)
  #   TSV_COLUMN_HEADER_DUPLICATE  files/tsv.ts (header row of content)
  # (FILE_READ, files/access.ts, is rule (a).) EMPTY_FILE is path-only: the
  # validator takes an annexed file's size from the annex key, not bytes.
  # Do not add a code here unless it needs the file's content.
  ANNEX_CONTENT_READ_CODES='["NIFTI_HEADER_UNREADABLE","AMBIGUOUS_AFFINE","INVALID_GZIP","INVALID_FILE_ENCODING","INVALID_JSON_ENCODING","JSON_INVALID","JSON_NOT_AN_OBJECT","TSV_EMPTY_LINE","TSV_EQUAL_ROWS","TSV_COLUMN_HEADER_DUPLICATE"]'
  # ANNEX_PATH_ONLY_CODES: judged from the file path alone, so a missing
  # content cannot cause them; they stay real even on unreadable files.
  ANNEX_PATH_ONLY_CODES='["NOT_INCLUDED","INVALID_LOCATION","FILENAME_MISMATCH","ENTITY_NOT_IN_RULE","ENTITY_WITH_NO_LABEL","MISSING_REQUIRED_ENTITY","DATATYPE_MISMATCH","EXTENSION_MISMATCH","ALL_FILENAME_RULES_HAVE_ISSUES","INVALID_ENTITY_LABEL","CASE_COLLISION","SIDECAR_WITHOUT_DATAFILE","SYMLINK_BROKEN","SYMLINK_CYCLE","SYMLINK_OUT_OF_TREE","SYMLINK_IN_SUBMODULE","EMPTY_FILE"]'

  # shellcheck disable=SC2016
  jq --slurpfile annexed "$ANNEX_DIR/annex-files.json" \
     --slurpfile unresolved "$ANNEX_DIR/annex-unresolved.json" \
     --argjson codes "$ANNEX_CONTENT_READ_CODES" \
     --argjson pathonly "$ANNEX_PATH_ONLY_CODES" '
    def idx: map({key: ., value: true}) | from_entries;
    def dirname: sub("/[^/]*$"; "");
    def suffix: split("/") | last | split(".")[0] | split("_") | last;
    def input_file: test("\\.(json|tsv|tsv\\.gz|bval|bvec)$");
    ($annexed[0] | idx) as $A
    # FILE_READ on an annex file: the validator went on with empty content.
    | ([.issues.issues[] | select(.severity == "error" and .code == "FILE_READ") | .location // empty | select($A[.] // false)]) as $failed
    | (($unresolved[0] + $failed) | unique) as $unreadable
    | ($unreadable | idx) as $U
    | ($unreadable | map(select(input_file))) as $AT
    | ($AT | idx) as $ATI
    | ($AT | map(select(endswith(".json")))) as $ATJ
    | def has_sidecar($l):
        ($l | suffix) as $s | (($l | dirname) + "/") as $d
        | any($ATJ[]; . as $j | endswith("_" + $s + ".json") and ($d | startswith(($j | dirname) + "/")));
      def classify:
        (.location // "") as $l | .code as $c
        | if ($c | startswith("SIDECAR_KEY_")) and has_sidecar($l) then "skipped"
          elif ($A[$l] // false) | not then "real"
          elif $c == "FILE_READ" then "skipped"
          elif ($U[$l] // false) | not then "annex_real"
          elif ($codes | index($c)) != null then "skipped"
          elif ($ATI[$l] // false) and (($pathonly | index($c)) == null) then "skipped"
          else "annex_real" end;
      [.issues.issues[] | select(.severity == "error") | . + {annexClass: classify}]
  ' .nemar/validation.json > "$ANNEX_DIR/errors-classified.json"
}

# A release's report is usable only when it is a JSON object whose issues are a list.
report_ok() {
  jq -e '(.issues.issues | type) == "array"' "$1" >/dev/null 2>&1
}

# Gating errors of one release's report: the errors the central workflow counts (every class but
# "skipped"), as sorted lines. The report goes through classify_annex_errors in a directory of its
# own, with a copy of the lists collect_annex_pointers wrote, so each release keeps its evidence.
gate() {
  local ver="$1" work="$RUN/$ID.$1.work"
  rm -rf "$work"
  mkdir -p "$work/.nemar" || return 1
  cp "$RUN/$ID.$ver.json" "$work/.nemar/validation.json" || return 1
  cp -R "$ANNEX_DIR/." "$work/lists" || return 1
  # The subshell is a plain command, never the operand of if, ! or ||: bash switches errexit off
  # inside it there, and a failed step would go unnoticed. The caller must not call gate in such a
  # context either, and the report is checked below because an unnoticed failure leaves it empty.
  ( cd "$work" || exit 1
    set -euo pipefail
    export ANNEX_DIR="$work/lists"
    classify_annex_errors )
  local rc=$?
  [ "$rc" = 0 ] || return 1
  jq -e 'type == "array"' "$work/lists/errors-classified.json" >/dev/null 2>&1 || return 1
  jq -r '.[] | select(.annexClass != "skipped") | "\(.code)\t\(.subCode // "-")\t\(.location // "-")"' "$work/lists/errors-classified.json" | sort > "$2"
}

for target in ${TARGETS[@]+"${TARGETS[@]}"}; do
  ID="${target%%|*}"
  dir="${target#*|}"
  ANNEX_DIR="$RUN/$ID.annex"

  # The annex pointer lists, built by the central workflow's own step (collect_annex_pointers).
  status="compared"
  note="-"
  # The step runs as a plain command in a subshell and its status is read afterwards: as the
  # operand of ! or if, errexit would be off inside it and a failed git ls-tree would leave the
  # unreadable-content list empty, with the row still reading "compared".
  rc=0
  mkdir -p "$ANNEX_DIR" || rc=1
  if [ "$rc" = 0 ]; then
    ( cd "$dir" || exit 1
      export ANNEX_DIR
      collect_annex_pointers ) > "$RUN/$ID.annex.log" 2>&1
    rc=$?
  fi
  if [ "$rc" != 0 ]; then
    status="not_compared"
    note="could not list the annex pointers: $(failure_note "$RUN/$ID.annex.log")"
  fi
  for ver in "$OLD" "$NEW"; do
    [ "$status" = "compared" ] || break
    # Run from the scratch directory, never from inside a dataset. NO_COLOR asks Deno for plain
    # output, but Deno lets FORCE_COLOR override it, so failure_note strips colour codes itself.
    ( cd "$RUN" && NO_COLOR=1 deno run --node-modules-dir=none -A "jsr:@bids/validator@$ver" "$dir" --json --ignoreWarnings --max-rows -1 > "$RUN/$ID.$ver.json" 2> "$RUN/$ID.$ver.err" )
    rc=$?
    echo "$rc" > "$RUN/$ID.$ver.rc"
    if [ "$rc" != 0 ] && [ "$rc" != "$VALIDATOR_ERRORS_FOUND" ]; then
      status="not_compared"
      note="validator $ver exited $rc: $(failure_note "$RUN/$ID.$ver.err")"
    elif ! report_ok "$RUN/$ID.$ver.json"; then
      status="not_compared"
      note="the $ver report is not a JSON object with a list of issues"
    fi
  done

  g_old="-"
  g_new="-"
  changed="-"
  if [ "$status" = "compared" ]; then
    # Each gate call is a plain command, for the reason given at gate.
    gate "$OLD" "$RUN/$ID.$OLD.gating"
    gate_old_rc=$?
    gate "$NEW" "$RUN/$ID.$NEW.gating"
    gate_new_rc=$?
    if [ "$gate_old_rc" = 0 ] && [ "$gate_new_rc" = 0 ]; then
      g_old=$(wc -l < "$RUN/$ID.$OLD.gating" | tr -d ' ')
      g_new=$(wc -l < "$RUN/$ID.$NEW.gating" | tr -d ' ')
      if diff -q "$RUN/$ID.$OLD.gating" "$RUN/$ID.$NEW.gating" >/dev/null 2>&1; then
        changed="no"
      else
        changed="yes"
        {
          echo "Gating errors that differ: '<' is $OLD, '>' is $NEW."
          diff "$RUN/$ID.$OLD.gating" "$RUN/$ID.$NEW.gating"
        } > "$OUT/diff-$ID.txt"
      fi
    else
      status="not_compared"
      note="could not read the gating errors"
    fi
  fi
  printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$ID" "$status" "$g_old" "$g_new" "$changed" "$note" >> "$OUT/results.tsv"
done

# The pull request section. Counts come only from rows that were compared.
compared=$(awk -F'\t' 'NR > 1 && $2 == "compared"' "$OUT/results.tsv" | wc -l | tr -d ' ')
changed_count=$(awk -F'\t' 'NR > 1 && $5 == "yes"' "$OUT/results.tsv" | wc -l | tr -d ' ')
total=$(awk 'NR > 1' "$OUT/results.tsv" | wc -l | tr -d ' ')
not_compared_count=$((total - compared))
{
  echo "## Reference datasets"
  echo
  echo "Gating errors are the errors that survive the annex-pointer filter of \`validate-dataset.yml\`, counted for the current pin ($OLD) and the candidate ($NEW). Both releases ran with the same flags. \"Changed\" means the set of gating errors differs."
  echo
  echo "| Dataset | Gating errors, $OLD | Gating errors, $NEW | Changed |"
  echo "|---|---|---|---|"
  awk -F'\t' 'NR > 1 && $2 == "compared" { printf "| %s | %s | %s | %s |\n", $1, $3, $4, $5 }' "$OUT/results.tsv"
  echo
  echo "Compared $compared of $total datasets; $changed_count changed."
  not_compared=$(awk -F'\t' 'NR > 1 && $2 != "compared" { printf "%s (%s); ", $1, $6 }' "$OUT/results.tsv")
  if [ -n "$not_compared" ]; then
    echo
    echo "Not compared, so not counted as unchanged: ${not_compared%; }."
  fi
  for f in "$OUT"/diff-*.txt; do
    [ -e "$f" ] || continue
    lines=$(wc -l < "$f" | tr -d ' ')
    echo
    echo "### $(basename "$f" .txt | sed 's/^diff-//')"
    echo
    echo '```diff'
    head -n "$MAX_DIFF_LINES" "$f"
    echo '```'
    if [ "$lines" -gt "$MAX_DIFF_LINES" ]; then
      echo
      echo "$((lines - MAX_DIFF_LINES)) more lines are not shown. The complete comparison is in the validator-compare artifact of this run."
    fi
  done
} > "$OUT/summary.md"

echo "compared $compared of $total datasets; $changed_count changed; summary in $OUT/summary.md"
if [ "$total" -eq 0 ]; then
  echo "compare-gating.sh: nothing to compare" >&2
  exit 1
fi
if [ "$not_compared_count" -gt 0 ]; then
  # Name each dataset and why, so the job log says which one failed without opening the artifact.
  awk -F'\t' 'NR > 1 && $2 != "compared" { printf "compare-gating.sh: %s not compared: %s\n", $1, $6 }' "$OUT/results.tsv" >&2
  if [ "$ALLOW_PARTIAL" = 0 ]; then
    echo "compare-gating.sh: $not_compared_count dataset(s) not compared; see $OUT/summary.md. Pass --allow-partial to accept a partial comparison." >&2
    exit 1
  fi
fi
exit 0
