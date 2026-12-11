import { chmodSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const capturePath = process.env.SOYUZ_KIRISAME_CAPTURE_PATH;
if (!capturePath || !isAbsolute(capturePath)) {
  throw new Error("Set SOYUZ_KIRISAME_CAPTURE_PATH to the private absolute request.json path.");
}

let captureInfo: ReturnType<typeof lstatSync>;
try {
  captureInfo = lstatSync(capturePath);
} catch {
  throw new Error("The private captured request file is unavailable.");
}
if (!captureInfo.isFile() || captureInfo.isSymbolicLink() || (captureInfo.mode & 0o077) !== 0) {
  throw new Error("The captured request must be a regular owner-only private file.");
}

let requestPath: string;
try {
  requestPath = realpathSync(capturePath);
} catch {
  throw new Error("The private captured request file is unavailable.");
}
const repositoryPath = realpathSync(process.cwd());
const relativePath = relative(repositoryPath, requestPath);
if (relativePath === "" || (relativePath !== ".." && !relativePath.startsWith(`..${sep}`) && !isAbsolute(relativePath))) {
  throw new Error("The captured request must remain outside the Kirisame checkout.");
}

const captureDirectory = dirname(requestPath);
let directoryInfo: ReturnType<typeof lstatSync>;
try {
  directoryInfo = lstatSync(captureDirectory);
} catch {
  throw new Error("The captured request directory is unavailable.");
}
if (!directoryInfo.isDirectory() || (directoryInfo.mode & 0o077) !== 0) {
  throw new Error("The captured request directory must be owner-only private.");
}

let capturedRequestJson: string;
try {
  capturedRequestJson = readFileSync(requestPath, "utf8");
} catch {
  throw new Error("The private captured request file is unavailable.");
}
const privateCache = mkdtempSync(join(tmpdir(), "kirisame-captured-publication-"));
chmodSync(privateCache, 0o700);
process.once("exit", () => rmSync(privateCache, { recursive: true, force: true }));

export default defineConfig({
  cacheDir: privateCache,
  define: {
    __SOYUZ_PUBLICATION_INTENT_07_REQUEST_JSON__: JSON.stringify(capturedRequestJson),
  },
  plugins: [cloudflareTest({
    config: false,
    main: "tests/worker/test-entrypoint.ts",
    miniflare: { compatibilityDate: "2026-11-21" },
  })],
  test: {
    include: ["tests/worker/soyuz-captured-publication.test.ts"],
    clearMocks: true,
    coverage: false,
  },
});
