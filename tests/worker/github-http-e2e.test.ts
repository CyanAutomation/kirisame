import { describe, expect, it } from "vitest";
import branchFixture from "../contracts/valid/branch-publication-request.json";
import prFixture from "../contracts/valid/pr-publication-request.json";
import { canonicalizeJson } from "../../src/contracts/canonicalize.js";
import { sha256Hex, utf8 } from "../../src/contracts/integrity.js";
import type { PublicationRequest } from "../../src/contracts/types.js";
import { RealGitHubAdapter } from "../../src/github/RealGitHubAdapter.js";
import { PublicationService } from "../../src/publication/service.js";
import { createHttpGitHubBackend } from "./support/http-github-backend.js";

const fixedNow = 1_800_000_000_000;

describe("HTTP-backed GitHub publication", () => {
  it("publishes add, modify and delete changes and reconciles the same PR on replay", async () => {
    const request = await makeRequest("pr");
    const backend = await createHttpGitHubBackend(request);
    const adapter = new RealGitHubAdapter(backend.keys.credentials, { fetch: backend.fetch, now: () => fixedNow });
    const service = new PublicationService(adapter);

    const first = await service.publish(request);
    const replay = await service.publish(request);

    expect(first.outcome).toBe("pr_published");
    expect(first.pullRequest?.state).toBe("open");
    expect(replay.outcome).toBe("pr_published");
    expect(replay.branch?.reused).toBe(true);
    expect(backend.calls.filter((call) => call.method === "POST" && call.path.endsWith("/git/refs"))).toHaveLength(1);
    expect(backend.calls.filter((call) => call.method === "POST" && call.path.endsWith("/pulls"))).toHaveLength(1);
    expect(backend.calls.some((call) => call.path.endsWith("/git/trees") && call.method === "POST")).toBe(true);
  });

  it("reconciles a lost branch-create response without repeating the ref mutation", async () => {
    const request = await makeRequest("branch");
    const backend = await createHttpGitHubBackend(request, [{
      method: "POST", pathSuffix: "/git/refs", phase: "after", times: 1,
      effect: { kind: "reject", message: "Synthetic GitHub connection closed after ref creation." },
    }]);
    const adapter = new RealGitHubAdapter(backend.keys.credentials, { fetch: backend.fetch, now: () => fixedNow });
    const service = new PublicationService(adapter);

    const result = await service.publish(request);

    expect(result.outcome).toBe("branch_published");
    expect(backend.calls.filter((call) => call.method === "POST" && call.path.endsWith("/git/refs"))).toHaveLength(1);
  });

  it("reconciles a timeout after PR creation without issuing a duplicate PR", async () => {
    const request = await makeRequest("pr");
    const backend = await createHttpGitHubBackend(request, [{
      method: "POST", pathSuffix: "/pulls", phase: "after", times: 1,
      effect: { kind: "reject", message: "Synthetic GitHub connection closed after pull request creation." },
    }]);
    const adapter = new RealGitHubAdapter(backend.keys.credentials, { fetch: backend.fetch, now: () => fixedNow });
    const service = new PublicationService(adapter);

    const result = await service.publish(request);

    expect(result.outcome).toBe("pr_published");
    expect(result.pullRequest?.state).toBe("open");
    expect(backend.calls.filter((call) => call.method === "POST" && call.path.endsWith("/pulls"))).toHaveLength(1);
  });

  it("preserves GitHub Retry-After across a pre-mutation rate limit and succeeds on replay", async () => {
    const request = await makeRequest("pr");
    const backend = await createHttpGitHubBackend(request, [{
      method: "POST", pathSuffix: "/pulls", phase: "before", times: 1,
      effect: { kind: "response", status: 429, body: "rate limited", headers: { "retry-after": "45" } },
    }]);
    const adapter = new RealGitHubAdapter(backend.keys.credentials, { fetch: backend.fetch, now: () => fixedNow });
    const service = new PublicationService(adapter);

    const deferred = await service.publish(request);
    expect(deferred.error).toMatchObject({ code: "RECONCILIATION_REQUIRED", retryAfterSeconds: 45 });
    expect(backend.calls.filter((call) => call.method === "POST" && call.path.endsWith("/pulls"))).toHaveLength(0);

    const replay = await service.publish(request);
    expect(replay.outcome).toBe("pr_published");
    expect(backend.calls.filter((call) => call.method === "POST" && call.path.endsWith("/pulls"))).toHaveLength(1);
  });

  it("delegates repository eligibility to the GitHub App installation", async () => {
    const request = await makeRequest("branch");
    const backend = await createHttpGitHubBackend(request);
    const adapter = new RealGitHubAdapter(backend.keys.credentials, { fetch: backend.fetch, now: () => fixedNow });
    const service = new PublicationService(adapter);

    const result = await service.publish(request);

    expect(result.outcome).toBe("branch_published");
    expect(backend.calls.some((call) => call.path === `/repos/${request.repository.owner}/${request.repository.name}/installation`)).toBe(true);
  });
});

async function makeRequest(mode: "branch" | "pr"): Promise<PublicationRequest> {
  const request = structuredClone(mode === "pr" ? prFixture.value : branchFixture.value) as unknown as PublicationRequest;
  request.publicationId = mode === "pr"
    ? "019a6000-0000-7000-8000-000000000098"
    : "019a6000-0000-7000-8000-000000000099";
  request.headRef = `kirisame/p/${request.publicationId}`;
  const canonical = canonicalizeJson(request.artifact);
  if (canonical === undefined) throw new Error("artifact did not canonicalize");
  request.artifactDigest = `sha256:${await sha256Hex(utf8(canonical))}`;
  return request;
}
