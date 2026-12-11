import { afterEach, describe, expect, it, vi } from "vitest";
import type { PublicationRequest, PublicationResult, PublisherResponse } from "../../src/contracts/types.js";
import { sha256Hex, utf8 } from "../../src/contracts/integrity.js";
import { gitBlobSha } from "../../src/github/git-objects.js";
import { MockGitHubAdapter, type MockBaseSnapshot } from "../../src/github/MockGitHubAdapter.js";
import { PublisherEntrypoint } from "../../src/entrypoints/publisher.js";
import {
  TESTACODA_BASE_SHA,
  TESTACODA_README_APPROVED_LINE,
  TESTACODA_README_BASE,
  TESTACODA_README_BLOB_SHA,
  TESTACODA_README_OLD_LINE,
} from "../fixtures/testacoda-readme.js";
import { createHttpGitHubBackend } from "./support/http-github-backend.js";

declare const __SOYUZ_PUBLICATION_INTENT_07_REQUEST_JSON__: string;

const capturedRequestJson = typeof __SOYUZ_PUBLICATION_INTENT_07_REQUEST_JSON__ === "string"
  ? __SOYUZ_PUBLICATION_INTENT_07_REQUEST_JSON__
  : "";
const expectedRequestSha256 = "72535818d657f71f344fa0b772a6666ee6a6a54b107d1ae47d6a3a5b9bfabc5e";
const expectedArtifactDigest = "sha256:78f7e530420f59ce000dfca69f9d7219e5cc3f1ea4717105e10cd52933b19686";
const expectedContentSha256 = "434a5f64a2c2b8480108af0ed018f90bb93c976880cc539bb59a88d536121ab2";
const expectedPublicationId = "01a26663-d3a1-7396-b68c-a7fef0c3ca42";
const expectedRunId = "01a25c63-65f3-7322-b43f-eacd2d256517";
const expectedArtifactId = "01a25c63-65f3-7322-b43f-eacf1c808345";
const testCallerKey = "A".repeat(43);

afterEach(() => {
  vi.unstubAllGlobals();
});

describe.skipIf(!capturedRequestJson)("Soyuz contract-v1 captured publication request", () => {
  it("publishes the unchanged capture through PublisherEntrypoint to the pinned Testacoda base", async () => {
    const request = await validatedCapturedRequest();
    const backend = await createBackend(request);
    const publisher = await testPublisher(backend.keys.credentials.privateKey);
    vi.stubGlobal("fetch", backend.fetch);

    const result = await publisher.publish(capturedRequestJson, "soyuz", testCallerKey);

    expect("outcome" in result && result.outcome).toBe("pr_published");
    expect("publicationId" in result && result.publicationId).toBe(expectedPublicationId);
    expect("runId" in result && result.runId).toBe(expectedRunId);
    expect("repository" in result && result.repository).toEqual({ owner: "cyanautomation", name: "testacoda" });
    expect("branch" in result && result.branch).toMatchObject({ ref: request.headRef });
    expect("pullRequest" in result && result.pullRequest?.state).toBe("open");
    await expectPublishedReadme(request, backend.state);
    expect(backend.calls.filter((call) => call.method === "POST" && call.path.endsWith("/git/refs"))).toHaveLength(1);
    expect(backend.calls.filter((call) => call.method === "POST" && call.path.endsWith("/pulls"))).toHaveLength(1);
    expect(backend.calls.every((call) => !call.path.startsWith("/repos/")
      || call.path === "/repos/cyanautomation/testacoda"
      || call.path.startsWith("/repos/cyanautomation/testacoda/"))).toBe(true);
  });

  it("replays the identical capture after rate limiting and publishes once", async () => {
    const request = await validatedCapturedRequest();
    const backend = await createBackend(request, [{
      method: "POST",
      pathSuffix: "/pulls",
      phase: "before",
      times: 1,
      effect: { kind: "response", status: 429, body: "rate limited", headers: { "retry-after": "45" } },
    }]);
    const publisher = await testPublisher(backend.keys.credentials.privateKey);
    vi.stubGlobal("fetch", backend.fetch);

    const deferred = requirePublicationResult(await publisher.publish(capturedRequestJson, "soyuz", testCallerKey));
    expect(deferred.error).toMatchObject({
      code: "RECONCILIATION_REQUIRED",
      retryAfterSeconds: 45,
    });
    expect(deferred).toMatchObject({
      outcome: "retryable_failure",
      reconciliation: "branch_confirmed",
      branch: { ref: request.headRef },
    });
    expect(backend.calls.filter((call) => call.method === "POST" && call.path.endsWith("/pulls"))).toHaveLength(0);

    const replay = requirePublicationResult(await publisher.publish(capturedRequestJson, "soyuz", testCallerKey));
    expect(replay.outcome).toBe("pr_published");
    expect(replay.branch?.ref).toBe(deferred.branch?.ref);
    expect(replay.branch?.commitSha).toBe(deferred.branch?.commitSha);
    expect("branch" in replay && replay.branch).toMatchObject({ ref: request.headRef, reused: true });
    expect(backend.calls.filter((call) => call.method === "POST" && call.path.endsWith("/git/refs"))).toHaveLength(1);
    expect(backend.calls.filter((call) => call.method === "POST" && call.path.endsWith("/pulls"))).toHaveLength(1);
    await expectPublishedReadme(request, backend.state);
  });

  it("replays after GitHub creates a PR but both responses are lost", async () => {
    const request = await validatedCapturedRequest();
    const backend = await createBackend(request, [
      {
        method: "POST",
        pathSuffix: "/pulls",
        phase: "after",
        times: 1,
        effect: { kind: "reject", message: "Synthetic GitHub connection closed after PR creation." },
      },
      {
        method: "GET",
        pathSuffix: "/pulls",
        phase: "before",
        skip: 1,
        times: 1,
        effect: { kind: "reject", message: "Synthetic GitHub reconciliation read was unavailable." },
      },
    ]);
    const publisher = await testPublisher(backend.keys.credentials.privateKey);
    vi.stubGlobal("fetch", backend.fetch);

    const first = await publisher.publish(capturedRequestJson, "soyuz", testCallerKey);
    expect(first).toMatchObject({
      outcome: "retryable_failure",
      retryable: true,
      reconciliation: "branch_confirmed",
      branch: { ref: request.headRef },
    });
    const createdPulls = await backend.state.listPullRequests(request.repository, request.headRef, request.baseRef);
    expect(createdPulls).toHaveLength(1);
    const replay = await publisher.publish(capturedRequestJson, "soyuz", testCallerKey);

    if (!("outcome" in first) || !("outcome" in replay)) throw new Error("Publication replay returned an error instead of a result.");
    expect(replay.outcome).toBe("pr_published");
    expect(replay.branch?.ref).toBe(first.branch?.ref);
    expect(replay.branch?.commitSha).toBe(first.branch?.commitSha);
    expect(replay.pullRequest?.number).toBe(createdPulls[0]?.number);
    expect(backend.calls.filter((call) => call.method === "POST" && call.path.endsWith("/git/refs"))).toHaveLength(1);
    expect(backend.calls.filter((call) => call.method === "POST" && call.path.endsWith("/pulls"))).toHaveLength(1);
    const pulls = await backend.state.listPullRequests(request.repository, request.headRef, request.baseRef);
    expect(pulls).toHaveLength(1);
    await expectPublishedReadme(request, backend.state);
  });

  it("rejects an invalid caller without making GitHub requests or writes", async () => {
    const request = await validatedCapturedRequest();
    const backend = await createBackend(request);
    const publisher = await testPublisher(backend.keys.credentials.privateKey);
    vi.stubGlobal("fetch", backend.fetch);

    const response = await publisher.publish(capturedRequestJson, "soyuz", "B".repeat(43));

    expect("code" in response && response.code).toBe("UNAUTHORIZED_CALLER");
    expect(backend.calls).toEqual([]);
    expect(backend.state.operations).toEqual([]);
  });

  it("rejects a mismatched artifact digest without making GitHub requests or writes", async () => {
    const request = await validatedCapturedRequest();
    const backend = await createBackend(request);
    const publisher = await testPublisher(backend.keys.credentials.privateKey);
    vi.stubGlobal("fetch", backend.fetch);
    const mismatchedRequest = { ...request, artifactDigest: `sha256:${"0".repeat(64)}` };

    const response = await publisher.publish(JSON.stringify(mismatchedRequest), "soyuz", testCallerKey);

    expect("code" in response && response.code).toBe("ARTIFACT_DIGEST_MISMATCH");
    expect(backend.calls).toEqual([]);
    expect(backend.state.operations).toEqual([]);
  });
});

async function validatedCapturedRequest(): Promise<PublicationRequest> {
  expect(await sha256Hex(utf8(capturedRequestJson))).toBe(expectedRequestSha256);
  const request = JSON.parse(capturedRequestJson) as PublicationRequest;
  expect(request.contractVersion).toBe("1");
  expect(request.publicationId).toBe(expectedPublicationId);
  expect(request.runId).toBe(expectedRunId);
  expect(request.artifact.artifactId).toBe(expectedArtifactId);
  expect(request.artifact.runId).toBe(expectedRunId);
  expect(request.repository.owner).toBe("cyanautomation");
  expect(request.repository.name).toBe("testacoda");
  expect(request.mode).toBe("pr");
  expect(request.baseRef).toBe("main");
  expect(request.baseSha).toBe(TESTACODA_BASE_SHA);
  expect(request.headRef).toBe(`kirisame/p/${expectedPublicationId}`);
  expect(request.artifactDigest).toBe(expectedArtifactDigest);
  expect(request.artifact.repository.owner).toBe(request.repository.owner);
  expect(request.artifact.repository.name).toBe(request.repository.name);
  expect(request.artifact.baseRef).toBe("main");
  expect(request.artifact.baseSha).toBe(TESTACODA_BASE_SHA);
  expect(request.artifact.fileCount).toBe(1);
  expect(request.artifact.files).toHaveLength(1);
  const [file] = request.artifact.files;
  expect(file?.operation).toBe("modify");
  expect(file?.path).toBe("README.md");
  if (!file || file.operation !== "modify") throw new Error("Captured request does not contain its pinned README edit.");
  expect(file.baseBlobSha).toBe(TESTACODA_README_BLOB_SHA);
  expect(file.content.sha256).toBe(expectedContentSha256);
  expect(await gitBlobSha(utf8(TESTACODA_README_BASE))).toBe(TESTACODA_README_BLOB_SHA);
  const updatedReadme = decodePublicationContent(file.content.data);
  const expectedReadme = TESTACODA_README_BASE.replace(TESTACODA_README_OLD_LINE, TESTACODA_README_APPROVED_LINE);
  const changedLines = TESTACODA_README_BASE.split("\n").flatMap((line, index) => {
    const nextLine = updatedReadme.split("\n")[index];
    return line === nextLine ? [] : [{ before: line, after: nextLine }];
  });
  expect(changedLines).toEqual([{ before: TESTACODA_README_OLD_LINE, after: TESTACODA_README_APPROVED_LINE }]);
  expect(updatedReadme).toBe(expectedReadme);
  expect(await sha256Hex(utf8(updatedReadme))).toBe(file.content.sha256);
  return request;
}

async function createBackend(request: PublicationRequest, faults: Parameters<typeof createHttpGitHubBackend>[1] = []) {
  const snapshot: MockBaseSnapshot = {
    baseSha: TESTACODA_BASE_SHA,
    files: [{ path: "README.md", content: TESTACODA_README_BASE }],
  };
  return createHttpGitHubBackend(request, faults, snapshot);
}

async function testPublisher(privateKey: string): Promise<PublisherEntrypoint> {
  const publisher = Object.create(PublisherEntrypoint.prototype) as PublisherEntrypoint;
  Object.defineProperty(publisher, "env", {
    value: {
      PUBLISHING_ENABLED: "true",
      GITHUB_APP_ID: "3345400",
      GITHUB_APP_PRIVATE_KEY: privateKey,
      KIRISAME_CALLER_KEYS: JSON.stringify({ soyuz: [testCallerKey] }),
    },
  });
  return publisher;
}

async function expectPublishedReadme(request: PublicationRequest, state: MockGitHubAdapter): Promise<void> {
  const branchSha = await state.readRef(request.repository, request.headRef);
  expect(branchSha).toBeDefined();
  const branchCommit = branchSha ? await state.readCommit(request.repository, branchSha) : undefined;
  expect(branchCommit).toBeDefined();
  expect(branchCommit?.parentSha).toBe(TESTACODA_BASE_SHA);
  const tree = branchCommit ? await state.readTree(request.repository, branchCommit.treeSha) : [];
  expect(tree.map((entry) => entry.path)).toEqual(["README.md"]);
  const readmeEntry = tree.find((entry) => entry.path === "README.md");
  const readmeBytes = readmeEntry ? await state.readBlob(request.repository, readmeEntry.sha) : undefined;
  expect(readmeBytes).toBeDefined();
  const readme = readmeBytes ? new TextDecoder().decode(readmeBytes) : "";
  expect(readme).toBe(TESTACODA_README_BASE.replace(TESTACODA_README_OLD_LINE, TESTACODA_README_APPROVED_LINE));
}

function decodePublicationContent(base64: string): string {
  const binary = atob(base64);
  return new TextDecoder().decode(Uint8Array.from(binary, (character) => character.charCodeAt(0)));
}

function requirePublicationResult(response: PublisherResponse): PublicationResult {
  if (!("outcome" in response)) throw new Error("Publication call returned an error instead of a result.");
  return response;
}
