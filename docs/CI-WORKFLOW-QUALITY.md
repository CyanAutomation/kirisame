# CI workflow quality baseline

Use this baseline for GitHub Actions workflows and local action definitions:

- Grant only the permissions a job needs. For read-only analysis, say `contents: read` explicitly and avoid exposing a write token.
- Pin every external action to a full commit SHA and keep a readable release comment. Disable checkout credential persistence when later steps do not need authenticated Git.
- Give runner jobs bounded timeouts with room above their measured duration.
- Preserve required status-check contexts. A job-level display name can replace its default job-id context, so check repository rules before adding or changing one.
- Run actionlint for workflow syntax and action inputs. Run zizmor as read-only advisory analysis over every workflow and local `action.yml` or `action.yaml`; keep findings visible and review them without turning advisory results into an unrelated merge gate.
- Keep focused positive and negative fixtures for the analyzer versions so a clean example stays clean and a known defect is detected.

The installer pins actionlint 1.7.12 and zizmor 1.34.0 and checks both release archives against pinned SHA-256 digests. CI runs zizmor offline, so the scan makes no GitHub API requests and omits online-only audits; it does not upload SARIF. The fixtures exercise these exact versions: `queue: max` and `$/` references pass cleanly; zizmor's `self-repository` advisory recommends `$/` over the still-supported `./` form, so the fixture uses the recommended form without suppressions.

GitHub's supported syntax remains valid input to these tools: concurrency groups can use `queue: max`, and `uses: $/.github/workflows/name.yml` calls a same-repository reusable workflow at the running commit. GitHub still supports `./.github/workflows/name.yml` for that use. Recheck the current GitHub documentation before adding narrow analyzer configuration; don't suppress findings broadly to accommodate old analyzer behavior. See [workflow syntax](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax) and [reusable workflows](https://docs.github.com/en/actions/how-tos/reuse-automations/reuse-workflows).

At audited base `f612f85`, Kirisame had no checked-in CodeQL workflow or dependency-review action. The live CodeQL default-setup state could not be read during this review (GitHub API returned 403), so the absence of a workflow file does not establish that CodeQL is disabled. Verify CodeQL setup and decide on dependency review as separate security work before changing settings or required checks.
