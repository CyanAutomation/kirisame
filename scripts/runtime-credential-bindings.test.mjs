import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("Cloudflare config retains the named runtime credential bindings", async () => {
  let config;
  try {
    config = await readFile(new URL("../cloudflare.config.ts", import.meta.url), "utf8");
  } catch (error) {
    assert.fail(`Failed to read cloudflare.config.ts: ${error instanceof Error ? error.message : String(error)}`);
  }

  const secretBindingNames = [...config.matchAll(/^\s+([A-Z][A-Z0-9_]*): bindings\.secret\(\),$/gm)]
    .map(([, name]) => name)
    .sort();

  assert.deepEqual(secretBindingNames, [
    "GITHUB_APP_PRIVATE_KEY",
    "KIRISAME_API_KEY",
    "KIRISAME_API_KEY",
    "KIRISAME_CALLER_KEYS",
  ]);
  assert.match(config, /GITHUB_APP_ID: bindings\.text\(/);
  assert.match(config, /GITHUB_APP_CLIENT_ID: bindings\.text\(/);
});
