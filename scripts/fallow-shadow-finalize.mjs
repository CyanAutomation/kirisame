import { readFileSync, writeFileSync } from 'node:fs';
import { renderPilotMarkdown } from './fallow-shadow.mjs';

const STATES = new Set(['success', 'failure', 'skipped', 'cancelled']);

function outcome(value) {
  return STATES.has(value) ? value : 'unknown';
}

export function finalizePilotArtifact(input, outcomes) {
  const report = input && typeof input === 'object' && !Array.isArray(input)
    ? structuredClone(input)
    : { kind: 'fallow-4.3-shadow-pilot', schema_version: 1, overall_state: 'unverified', failure: 'report-artifact-missing-or-malformed' };
  const execution = Object.fromEntries(['install', 'regression', 'report'].map((key) => [key, outcome(outcomes?.[key])]));
  const failed = Object.values(execution).some((value) => value !== 'success');
  const validShape = report.kind === 'fallow-4.3-shadow-pilot'
    && report.schema_version === 1
    && ['observed', 'unverified'].includes(report.overall_state)
    && report.runs && report.candidate && report.guardrails;
  if (!validShape) {
    report.kind = 'fallow-4.3-shadow-pilot';
    report.schema_version = 1;
    report.overall_state = 'unverified';
    report.failure = 'report-artifact-missing-or-malformed';
  }
  if (failed) report.overall_state = 'unverified';
  report.execution = {
    state: failed || report.overall_state !== 'observed' ? 'unverified' : 'complete',
    ...(failed ? { reason: 'workflow-step-failed' } : {}),
    outcomes: execution,
  };
  return report;
}

function machineResult(report) {
  return {
    kind: report.kind,
    schema_version: report.schema_version,
    overall_state: report.overall_state,
    base_sha: report.base_sha ?? null,
    head_sha: report.head_sha ?? null,
    audit: Object.fromEntries(['current401', 'samePolicy430', 'candidate430', 'guardrails430'].map((key) => [
      key,
      { state: report.runs?.[key]?.state ?? 'unverified', verdict: report.runs?.[key]?.verdict ?? null },
    ])),
    candidate_state: report.candidate?.state ?? 'unverified',
    candidate_would_block: report.candidate?.would_block?.length ?? null,
    guardrails: {
      weakening: report.guardrails?.weakening?.state ?? 'unverified',
      weakening_enforced: report.guardrails?.weakening?.enforced ?? null,
      baseline_growth: report.guardrails?.baselineGrowth?.state ?? 'unverified',
      baseline_growth_enforced: report.guardrails?.baselineGrowth?.enforced ?? null,
    },
    execution: report.execution,
    regression_fixtures: report.regressionFixtures?.state ?? 'unknown',
  };
}

export function finalizeFile(path, outcomes, summaryPath) {
  let input;
  try {
    input = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    input = null;
  }
  const report = finalizePilotArtifact(input, outcomes);
  writeFileSync(path, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  if (summaryPath) {
    try {
      const markdown = report.runs && report.candidate && report.guardrails
        ? renderPilotMarkdown(report)
        : '## Fallow 4.3.0 shadow pilot — UNVERIFIED\n\nThe structured report is missing or malformed.\n';
      writeFileSync(summaryPath, `${markdown}\n`, { mode: 0o600 });
    } catch {
      report.overall_state = 'unverified';
      report.execution.state = 'unverified';
      report.execution.reason = 'final-summary-write-failed';
      writeFileSync(path, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
    }
  }
  return report;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [path, install, regression, report, summaryPath] = process.argv.slice(2);
  const result = finalizeFile(path, { install, regression, report }, summaryPath);
  process.stdout.write(`FALLOW_SHADOW_RESULT=${JSON.stringify(machineResult(result))}\n`);
}
