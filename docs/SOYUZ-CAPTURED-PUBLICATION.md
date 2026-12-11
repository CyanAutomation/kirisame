# Soyuz captured publication request test

This test-only gate passes the contract-v1 request captured at Soyuz's isolated publisher boundary into Kirisame's real `PublisherEntrypoint`. The capture is an output of the verified #170 Testacoda intent; it is not reconstructed from a fixture.

## Source revisions

| Source | Revision |
| --- | --- |
| Kirisame base after #26 | `08766543082ff03bff9f42fa65304c75e2e7f2dc` |
| Soyuz #170 head | `ee7915905241c7da6749577e2e547813f0bcacc2` |
| Soyuz #170 merge commit | `bab213b9ae1df89026a8c7d82e14c75feea4c661` |
| Rusty Fossil producer used by #170 | `38ad8d87b459f355ccb3572fe306b3a4df776391` |
| Soyuz #171 head | `0f8eb7d614a4c0f895875aa6981e76c37d197100` |
| Soyuz #171 merge commit | `cbf3691b21f876e933b59647a85cfa8170fb4881` |

## Redacted capture evidence

The raw request and its local path remain private. Its byte-for-byte SHA-256 is `72535818d657f71f344fa0b772a6666ee6a6a54b107d1ae47d6a3a5b9bfabc5e`, matching the redacted digest reported by Soyuz #171.

The captured intent pins publication `01a26663-d3a1-7396-b68c-a7fef0c3ca42`, run `01a25c63-65f3-7322-b43f-eacd2d256517`, and artifact `01a25c63-65f3-7322-b43f-eacf1c808345`. Its destination is `cyanautomation/testacoda`, mode `pr`, base `main` at `4b744aa54afb1d5acfc9436b8b9865febcb48127`, and deterministic head `kirisame/p/01a26663-d3a1-7396-b68c-a7fef0c3ca42`.

The artifact digest is `sha256:78f7e530420f59ce000dfca69f9d7219e5cc3f1ea4717105e10cd52933b19686`. It contains one `README.md` modification based on blob `98b66347ab5b709095e62e5d827e3ae9b901f7ac`; the file content digest is `434a5f64a2c2b8480108af0ed018f90bb93c976880cc539bb59a88d536121ab2`. The single changed line links `docs/metrics.md` in the README.

## Reproduction commands

Run the Soyuz capture from the merged #171 source with the private #170 export and a fresh owner-only capture directory:

```sh
capture_dir=$(mktemp -d /tmp/soyuz-kirisame.XXXXXX)
chmod 700 "$capture_dir"
SOYUZ_AGENTLAB_EXPORT_DIR=/path/to/private/testacoda-producer-bundle \
SOYUZ_KIRISAME_CAPTURE_PATH="$capture_dir/request.json" \
  npm exec --yes --package=node@26 -- npm run test:publication-intent-07-kirisame
```

Run Kirisame's focused test against that same file:

```sh
SOYUZ_KIRISAME_CAPTURE_PATH="$capture_dir/request.json" npm run test:captured-publication
```

The Kirisame capture config requires an absolute path to a regular owner-only file in an owner-only directory outside the checkout. Its temporary Vite cache is created in a private directory and removed when the test process exits. The request string is passed directly to `PublisherEntrypoint.publish`; it is not rewritten or printed.

## Covered behavior

- Successful publication through the real entrypoint and GitHub adapter, with the test-only GitHub HTTP fake backed by the existing `MockGitHubAdapter`.
- A pre-mutation GitHub rate limit followed by a replay of the identical captured request.
- GitHub creates the PR but the response and immediate reconciliation read are lost; replay confirms the same branch commit and PR.
- Invalid caller authentication and an artifact-digest mismatch each produce zero GitHub requests and writes.
- Exact destination, base ref and SHA, intent identity, artifact digest, one-file count, base blob, content digest, and one-line README change.

All GitHub traffic is intercepted by the local test fake. The captured request, credentials, and private producer export are not stored in this repository.
