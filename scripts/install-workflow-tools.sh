#!/usr/bin/env bash
set -euo pipefail

: "${WORKFLOW_TOOLS_DIR:?WORKFLOW_TOOLS_DIR must be set}"
actionlint_version='1.7.12'
actionlint_sha256='8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8'
zizmor_version='1.34.0'
zizmor_sha256='00033f081cb32597a3b65c1eb127d463fa2ea3a568ff3f0c0a0b7eeb4c0fed50'

mkdir -p "$WORKFLOW_TOOLS_DIR"
temp_dir="$(mktemp -d "$WORKFLOW_TOOLS_DIR/.download.XXXXXX")"
trap 'rm -rf "$temp_dir"' EXIT

actionlint_archive="$temp_dir/actionlint.tar.gz"
curl --proto '=https' --tlsv1.2 --fail --location --silent --show-error \
  "https://github.com/rhysd/actionlint/releases/download/v${actionlint_version}/actionlint_${actionlint_version}_linux_amd64.tar.gz" \
  --output "$actionlint_archive"
printf '%s  %s\n' "$actionlint_sha256" "$actionlint_archive" | sha256sum --check -
tar -xzf "$actionlint_archive" -C "$temp_dir" actionlint
install -m 0755 "$temp_dir/actionlint" "$WORKFLOW_TOOLS_DIR/actionlint"

zizmor_archive="$temp_dir/zizmor.tar.gz"
curl --proto '=https' --tlsv1.2 --fail --location --silent --show-error \
  "https://github.com/zizmorcore/zizmor/releases/download/v${zizmor_version}/zizmor-x86_64-unknown-linux-gnu.tar.gz" \
  --output "$zizmor_archive"
printf '%s  %s\n' "$zizmor_sha256" "$zizmor_archive" | sha256sum --check -
tar -xzf "$zizmor_archive" -C "$temp_dir" zizmor
install -m 0755 "$temp_dir/zizmor" "$WORKFLOW_TOOLS_DIR/zizmor"

actual_actionlint_version="$("$WORKFLOW_TOOLS_DIR/actionlint" -version | sed -n '1p')"
if [[ "$actual_actionlint_version" != "$actionlint_version" ]]; then
  echo "Expected actionlint $actionlint_version, got $actual_actionlint_version" >&2
  exit 1
fi
actual_zizmor_version="$("$WORKFLOW_TOOLS_DIR/zizmor" --version)"
if [[ "$actual_zizmor_version" != "zizmor $zizmor_version" ]]; then
  echo "Expected zizmor $zizmor_version, got $actual_zizmor_version" >&2
  exit 1
fi

echo "Installed actionlint $actual_actionlint_version and $actual_zizmor_version."
