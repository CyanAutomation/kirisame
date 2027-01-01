# CI workflow quality baseline

Use this baseline for GitHub Actions workflows and local action definitions:

- Grant only the permissions a job needs. For read-only analysis, say `contents: read` explicitly and avoid exposing a write token.
- Pin every external action to a full commit SHA and keep a readable release comment. Disable checkout credential persistence when later steps do not need authenticated Git.
- Give runner jobs bounded timeouts with room above their measured duration.
- Preserve required status-check contexts. A job-level display name can replace its default job-id context, so check repository rules before adding or changing one.
- Run actionlint for workflow syntax and action inputs. Run zizmor as read-only advisory analysis over every workflow and local `action.yml` or `action.yaml`; keep findings visible and review them without turning advisory results into an unrelated merge gate.
- Keep focused positive and negative fixtures for the analyzer versions so a clean example stays clean and a known defect is detected.

The installer pins actionlint 1.7.12 and zizmor 1.34.0 and checks both release archives against pinned SHA-256 digests. CI runs zizmor offline, so the scan makes no GitHub API requests and omits online-only audits; it does not upload SARIF. The fixtures exercise these exact versions. actionlint checks a clean same-repository `./` workflow and local action from an isolated fixture root. zizmor checks the modern `queue: max` and `$/` fixture cleanly; its `self-repository` advisory recommends `$/` over the still-supported `./` form, so the modern fixture uses the recommended form without suppressions.

GitHub supports `queue: max` and `uses: $/.github/workflows/name.yml` for same-repository workflows at the running commit. actionlint 1.7.12 does not recognize `queue: max` or the `$/` reference forms: the isolated modern fixture returns one `queue` diagnostic and two reference-format diagnostics when both workflow paths are passed explicitly. The test accepts exactly those three known compatibility diagnostics; missing or additional diagnostics fail it. Fixture copies stay under the runner's temporary directory outside the checkout, so the logged local-action inventory contains repository files rather than copied fixtures. No ignore patterns mask other actionlint findings. GitHub also supports `./.github/workflows/name.yml` for same-repository reusable workflows. See [workflow syntax](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax) and [reusable workflows](https://docs.github.com/en/actions/how-tos/reuse-automations/reuse-workflows).

At audited base `f612f85`, Kirisame had no checked-in CodeQL workflow or dependency-review action. The live CodeQL default-setup state could not be read during this review (GitHub API returned 403), so the absence of a workflow file does not establish that CodeQL is disabled. Verify CodeQL setup and decide on dependency review as separate security work before changing settings or required checks.
