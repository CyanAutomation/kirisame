#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
fixtures="$repo_root/tests/fixtures/workflow-quality"
temp_parent="${RUNNER_TEMP:-/tmp}"
temp_dir="$(mktemp -d "$temp_parent/kirisame-workflow-quality.XXXXXX")"
trap 'rm -rf "$temp_dir"' EXIT
if [[ "$temp_dir" == "$repo_root/"* ]]; then
  echo 'workflow-quality temporary fixtures must stay outside the repository' >&2
  exit 2
fi

actionlint_bin="${ACTIONLINT:-actionlint}"
zizmor_bin="${ZIZMOR:-zizmor}"
command -v "$actionlint_bin" >/dev/null || { echo 'actionlint is required' >&2; exit 2; }
command -v "$zizmor_bin" >/dev/null || { echo 'zizmor is required' >&2; exit 2; }
positive_cases=0
negative_cases=0
local_reference_cases=0
modern_syntax_cases=0

positive_fixture="$fixtures/positive.yml"
positive_local_root="$fixtures/positive-local-references"
modern_syntax_root="$fixtures/modern-syntax"
actionlint_negative="$fixtures/negative-actionlint.yml"
zizmor_negative="$fixtures/negative-zizmor.yml"
zizmor_local_action_negative="$fixtures/negative-local-action/action.yml"

if ! "$actionlint_bin" "$positive_fixture" >"$temp_dir/actionlint-positive.log" 2>&1; then
  cat "$temp_dir/actionlint-positive.log" >&2
  echo 'actionlint rejected the positive fixture' >&2
  exit 1
fi

if ! "$zizmor_bin" --offline --persona auditor --format plain --no-progress \
  "$positive_fixture" >"$temp_dir/zizmor-positive.log" 2>&1; then
  cat "$temp_dir/zizmor-positive.log" >&2
  echo 'zizmor rejected the positive fixture' >&2
  exit 1
fi
positive_cases=$((positive_cases + 1))

# Check a clean same-repository reusable workflow and local action from an isolated fixture root.
positive_local_fixture="$temp_dir/positive-local-references"
mkdir -p "$positive_local_fixture"
cp -R "$positive_local_root/." "$positive_local_fixture/"
git -C "$positive_local_fixture" init --quiet
if ! (cd "$positive_local_fixture" && "$actionlint_bin" \
  .github/workflows/caller.yml .github/workflows/reusable.yml) \
  >"$temp_dir/actionlint-local-references-positive.log" 2>&1; then
  cat "$temp_dir/actionlint-local-references-positive.log" >&2
  echo 'actionlint rejected the explicit-path local-reference fixture' >&2
  exit 1
fi
local_reference_cases=$((local_reference_cases + 1))

# actionlint 1.7.12 predates queue:max and $/ references. Pass both fixture paths explicitly
# and accept only these three known diagnostics; any other diagnostic fails this check.
modern_syntax_fixture="$temp_dir/modern-syntax"
mkdir -p "$modern_syntax_fixture"
cp -R "$modern_syntax_root/." "$modern_syntax_fixture/"
git -C "$modern_syntax_fixture" init --quiet
if ! (cd "$modern_syntax_fixture" && "$zizmor_bin" --offline --persona auditor \
  --format plain --no-progress .github/workflows .github/actions/read-only/action.yml) \
  >"$temp_dir/zizmor-modern-syntax.log" 2>&1; then
  cat "$temp_dir/zizmor-modern-syntax.log" >&2
  echo 'zizmor rejected the GitHub-supported modern-syntax fixture' >&2
  exit 1
fi
modern_syntax_cases=$((modern_syntax_cases + 1))

if (cd "$modern_syntax_fixture" && "$actionlint_bin" -oneline \
  .github/workflows/caller.yml .github/workflows/reusable.yml) \
  >"$temp_dir/actionlint-modern-syntax.log" 2>&1; then
  echo 'actionlint 1.7.12 unexpectedly accepted the modern-syntax compatibility fixture' >&2
  exit 1
fi
for expected_diagnostic in \
  'unexpected key "queue" for "concurrency" section' \
  'reusable workflow call "$/.github/workflows/reusable.yml"' \
  'specifying action "$/.github/actions/read-only" in invalid format because ref is missing'; do
  if ! grep -Fq "$expected_diagnostic" "$temp_dir/actionlint-modern-syntax.log"; then
    cat "$temp_dir/actionlint-modern-syntax.log" >&2
    echo "actionlint compatibility output did not contain the expected diagnostic: $expected_diagnostic" >&2
    exit 1
  fi
done
modern_diagnostic_count="$(wc -l <"$temp_dir/actionlint-modern-syntax.log" | tr -d '[:space:]')"
if [[ "$modern_diagnostic_count" != 3 ]]; then
  cat "$temp_dir/actionlint-modern-syntax.log" >&2
  echo "actionlint emitted $modern_diagnostic_count diagnostics for the modern-syntax fixture; expected exactly 3" >&2
  exit 1
fi

if "$actionlint_bin" "$actionlint_negative" >"$temp_dir/actionlint-negative.log" 2>&1; then
  echo 'actionlint missed the invalid runner fixture' >&2
  exit 1
fi
if ! grep -Fq 'label "ubuntu-lates" is unknown' "$temp_dir/actionlint-negative.log"; then
  cat "$temp_dir/actionlint-negative.log" >&2
  echo 'actionlint failed without reporting the expected runner error' >&2
  exit 1
fi
negative_cases=$((negative_cases + 1))

if "$zizmor_bin" --offline --persona auditor --format plain --no-progress \
  "$zizmor_negative" >"$temp_dir/zizmor-negative.log" 2>&1; then
  echo 'zizmor missed the broad-permissions fixture' >&2
  exit 1
fi
if ! grep -Fq 'error[excessive-permissions]' "$temp_dir/zizmor-negative.log"; then
  cat "$temp_dir/zizmor-negative.log" >&2
  echo 'zizmor failed without reporting the expected permissions error' >&2
  exit 1
fi
negative_cases=$((negative_cases + 1))

if "$zizmor_bin" --offline --persona auditor --format plain --no-progress \
  "$zizmor_local_action_negative" >"$temp_dir/zizmor-local-action-negative.log" 2>&1; then
  echo 'zizmor missed the unpinned local-action fixture' >&2
  exit 1
fi
if ! grep -Fq 'error[unpinned-uses]' "$temp_dir/zizmor-local-action-negative.log"; then
  cat "$temp_dir/zizmor-local-action-negative.log" >&2
  echo 'zizmor failed without reporting the expected local-action pinning error' >&2
  exit 1
fi
negative_cases=$((negative_cases + 1))

printf 'Fixture results: baseline %s/1 clean (actionlint + zizmor); local references %s/1 clean (actionlint); modern syntax %s/1 clean (zizmor); negative %s/3 detected (actionlint 1, zizmor 2).\n' \
  "$positive_cases" "$local_reference_cases" "$modern_syntax_cases" "$negative_cases"
printf 'Actionlint 1.7.12 compatibility: %s/3 expected diagnostics (queue:max 1, $/ references 2); no extras.\n' \
  "$modern_diagnostic_count"

validate_job="$(awk '
  /^  validate:$/ { in_validate = 1 }
  in_validate && /^  [[:alnum:]_-]+:$/ && $0 != "  validate:" { exit }
  in_validate { print }
' "$repo_root/.github/workflows/ci.yml")"
if [[ -z "$validate_job" ]]; then
  echo 'required CI job id validate was not found' >&2
  exit 1
fi
if ! printf '%s\n' "$validate_job" | grep -Fqx '  validate:'; then
  echo 'the required CI job id validate is not preserved' >&2
  exit 1
fi
if printf '%s\n' "$validate_job" | grep -Eq '^    name:'; then
  echo 'the required CI job validate must not override its check context with a display name' >&2
  exit 1
fi
echo 'Required check context guard: validate job id preserved with no custom display name.'

mapfile -t workflow_files < <(
  find "$repo_root/.github/workflows" -type f \( -name '*.yml' -o -name '*.yaml' \) -print | LC_ALL=C sort
)
if ((${#workflow_files[@]} == 0)); then
  echo 'no GitHub Actions workflows were found' >&2
  exit 2
fi

mapfile -t local_actions < <(
  find "$repo_root" \
    \( -type d \( -name .git -o -name node_modules \) -o -path "$fixtures" \) -prune -o \
    -type f \( -name action.yml -o -name action.yaml \) -print | LC_ALL=C sort
)
for local_action in "${local_actions[@]}"; do
  if [[ "$local_action" == "$temp_dir/"* ]]; then
    echo "temporary fixture copy entered the repository local-action inventory: $local_action" >&2
    exit 1
  fi
done
printf 'Local-action inventory: %s repository action file(s).\n' "${#local_actions[@]}"
if ((${#local_actions[@]} > 0)); then
  printf '  %s\n' "${local_actions[@]}"
fi

echo 'Checking workflow syntax and action usage with actionlint.'
"$actionlint_bin" "${workflow_files[@]}"

echo 'Running read-only, advisory zizmor analysis on workflows and local actions.'
"$zizmor_bin" --offline --strict-collection --no-exit-codes --persona auditor \
  --format plain --no-progress "${workflow_files[@]}" "${local_actions[@]}"
