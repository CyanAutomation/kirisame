#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
fixtures="$repo_root/tests/fixtures/workflow-quality"
temp_dir="$(mktemp -d "$repo_root/.tmp-workflow-quality.XXXXXX")"
trap 'rm -rf "$temp_dir"' EXIT

actionlint_bin="${ACTIONLINT:-actionlint}"
zizmor_bin="${ZIZMOR:-zizmor}"
command -v "$actionlint_bin" >/dev/null || { echo 'actionlint is required' >&2; exit 2; }
command -v "$zizmor_bin" >/dev/null || { echo 'zizmor is required' >&2; exit 2; }
positive_cases=0
negative_cases=0

positive_fixture="$fixtures/positive.yml"
positive_reusable_root="$fixtures/positive-reusable"
positive_local_action="$positive_reusable_root/.github/actions/read-only/action.yml"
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

if ! (cd "$positive_reusable_root" && "$actionlint_bin") \
  >"$temp_dir/actionlint-reusable-positive.log" 2>&1; then
  cat "$temp_dir/actionlint-reusable-positive.log" >&2
  echo 'actionlint rejected queue:max or a same-commit reusable workflow fixture' >&2
  exit 1
fi
if ! "$zizmor_bin" --offline --persona auditor --format plain --no-progress \
  "$positive_reusable_root/.github/workflows" "$positive_local_action" \
  >"$temp_dir/zizmor-reusable-positive.log" 2>&1; then
  cat "$temp_dir/zizmor-reusable-positive.log" >&2
  echo 'zizmor rejected the reusable-workflow/local-action positive fixture' >&2
  exit 1
fi
positive_cases=$((positive_cases + 1))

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

printf 'Fixture results: positive %s/2 clean; negative %s/3 detected (actionlint 1, zizmor 2).\n' \
  "$positive_cases" "$negative_cases"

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

echo 'Checking workflow syntax and action usage with actionlint.'
"$actionlint_bin" "${workflow_files[@]}"

echo 'Running read-only, advisory zizmor analysis on workflows and local actions.'
"$zizmor_bin" --offline --strict-collection --no-exit-codes --persona auditor \
  --format plain --no-progress "${workflow_files[@]}" "${local_actions[@]}"
