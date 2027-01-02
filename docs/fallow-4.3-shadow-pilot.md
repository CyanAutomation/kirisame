# Fallow 4.3.0 shadow pilot

## Scope and policy

This is a Kirisame-only, informational pull-request pilot. The production lockfile keeps Fallow `4.0.1`; `tools/fallow-shadow/package.json` and its lockfile install an independent, exact Fallow `4.3.0`. The runner verifies both binaries with their signed-version output before it audits. It runs the existing policy first with each version, then runs the candidate thresholds using Fallow 4.3.0. The candidate is report-only; neither its verdict nor its findings feed the existing 4.0.1 check or mergeability.

The candidate uses new-only attribution and sets `worsened=error`. Its effective cyclomatic and cognitive ceilings are the lower of the configured ceiling and 15 / 12. Test-file complexity stays advisory unless the existing policy already blocks it. Estimated CRAP and measured CRAP without a reproducible base/head coverage pair are advisory. The current `high-crap-score` rule and every other rule severity remain as configured; the wrapper does not treat estimated CRAP as coverage evidence. Unchanged findings remain in the report as inherited, without becoming candidate blockers.

The runner verifies the full checkout head SHA, full merge-base SHA, Fallow versions, JSON schema and protocol, report base, report head prefix, health analysis, and degraded diagnostics. It marks execution, missing or invalid output, skipped analysis, version or SHA mismatch, unmatched entry patterns, and degraded or missing coverage/source information unverified. An unavailable baseline-growth check is explicitly `not-applicable`, not a pass. Reports and summaries are bounded; artifacts expire after seven days.

## Release and CLI review

- [Fallow 4.3.0 release notes](https://github.com/fallow-rs/fallow/releases/tag/v4.3.0) add `--fail-on-baseline-growth`, a `guardrails` JSON object, unmatched `entry` / `supportEntry` / `dynamicallyLoaded` diagnostics, and new unused-code rules. The v4.3 audit report remains protocol 1 / schema 1; the runner records the new guardrail and policy-change fields when present. New unused-code checks are opt-in.
- [Fallow 4.2.0 release notes](https://github.com/fallow-rs/fallow/releases/tag/v4.2.0) add default-warning ORM and low-signal-test rules and the unique-constraint weakening signal. These can change reports without changing the rule pack; same-policy version comparison records any normalized finding delta.
- [Fallow 4.1.0 release notes](https://github.com/fallow-rs/fallow/releases/tag/v4.1.0) change the default `unused-file` severity to warn and add opt-in rules that default off. Kirisame explicitly configures `unused-file` as error. The release also changed `--base` comparison behavior; the pilot resolves one merge-base through Kirisame’s existing helper and supplies that exact full SHA to both versions.
- The exact v4.3 CLI accepts `--fail-on-weakening=all`, including test weakening, suppression additions, threshold/rule relaxation, security-check removal, trusted-file edits, policy relaxation, and unique-constraint removal. `--fail-on-baseline-growth` requires a loaded baseline. Kirisame has no configured baseline, so the live baseline outcome is not applicable. Native positive and negative baseline controls are exercised by the regression suite.
- No agent setup/install command, global install, hook, telemetry, cloud upload, new credential, production workflow, required check, branch rule, or rule pack is changed.

## Exact historical replay

These are historical replays at the exact PR base and head, not live post-pilot observations. Each replay used the historical checkout's project config, both locked binaries, and the same runner. The regression fixtures passed separately under Node 22.23.0.

| PR and scope | Exact base | Exact head | 4.0.1 → 4.3.0 same-policy | v4.3 candidate | Guardrails |
| --- | --- | --- | --- | --- | --- |
| #55 Cloudflare Dependabot lockfile change | `d6e19db0a81f1f3ddc81c87c06cea1d396b3290e` | `8e7d40d0ef403367cc1e71523826f7d4aef5aa9d` | pass → pass; 0 added / 0 removed | N/A: 0 production source files | weakening pass; baseline N/A |
| #56 npm dev dependency update | `45837f32bda75724a1699e63c23b03a18eb3f66d` | `8afe6dad4570120e9777bb89285fdde28e8d9643` | pass → pass; 0 added / 0 removed | N/A: 0 production source files | weakening pass; baseline N/A |
| #57 ordinary CI workflow change | `f612f85d472ca873e6250efb9a2c608f2a15aba5` | `1930fa24f699799abd96893cfc2341217d433f22` | pass → pass; 0 added / 0 removed | N/A: 0 production source files | weakening pass; baseline N/A |
| #46 API docs production change | `c0aa7a891ca22830aa2cee3728be918310534dc2` | `514a7ce7db64ea3347c1dc3e06a367cd1722b7a8` | pass → pass; 0 added / 0 removed | 0 trial blockers, 0 advisory | weakening pass; baseline N/A |

The first three replays changed no production TypeScript/Worker files, so the candidate was marked not applicable; #46 changed two and had no candidate complexity findings. This is one eligible historical production replay, so it does not estimate a future false-positive rate. The reports are labeled with their exact base/head; they must not be read as observations from the future live window.

## Regression fixture evidence

`npm run fallow:shadow:test` uses the exact local Fallow 4.0.1 and 4.3.0 CLIs. It covers clean changes, newly over-limit complexity, worsened over-limit production complexity, unchanged inherited complexity, test-only complexity, estimated versus measured CRAP, malformed/error/skipped/degraded/mismatched reports, and lockfile-only changes. It exercises native suppression, threshold and severity relaxation, test weakening, security-check removal, and baseline-growth guardrails with both weakening and non-weakening controls.

Examples from the real pinned-CLI fixture (illustrative fixture output, not production findings):

| Finding | Existing policy | Candidate report |
| --- | --- | --- |
| New production function at cyclomatic 16, candidate limit 15 | Not reported at default limit 20 | Would block under trial; extract a focused helper or flatten the branch structure |
| Existing over-limit production function worsens 21 → 22 | Existing finding retained | Would block under trial as a worsening |
| Unchanged inherited function at 16 | Inherited | Visible, no candidate failure |
| Test-only function at 17 | Test exemption | Advisory unless current policy already blocks it |
| Estimated CRAP score or one-sided measured CRAP | Reported under configured rule semantics | Advisory; request comparable base/head coverage before treating it as coverage-backed evidence |

## Live observation and rollback

Proposed observation window: 14 calendar days or 10 eligible ordinary PRs that change production TypeScript/Worker source, whichever comes first. Keep the report informational throughout. At the end, review candidate-blocker count, inherited-finding volume, actual warnings, coverage availability, and any Fallow default or schema drift. Any enforcement proposal needs a separate review after that evidence is available.

Rollback is a revert of the pilot-only workflow, runner, tests, and shadow lockfile. The production Fallow 4.0.1 lock, advisory workflow, health/rule controls, required contexts, and deployment path do not need rollback because this pilot does not modify them.
