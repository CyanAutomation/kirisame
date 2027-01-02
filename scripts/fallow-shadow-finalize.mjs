import { readFileSync, writeFileSync } from 'node:fs';
import { renderPilotMarkdown } from './fallow-shadow.mjs';

const STATES = new Set(['success', 'failure', 'skipped', 'cancelled']);
const RUN_KEYS = ['current401', 'samePolicy430', 'candidate430', 'guardrails430'];

function outcome(value) {
  return STATES.has(value) ? value : 'unknown';
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isRun(value) {
  return isRecord(value) && typeof value.state === 'string';
}

function hasRuns(value) {
  return isRecord(value) && RUN_KEYS.every((key) => isRun(value[key]));
}

function isCandidate(value) {
  return isRecord(value) && typeof value.state === 'string' && Array.isArray(value.would_block);
}

function isGate(value) {
  return isRecord(value) && typeof value.state === 'string';
}

function hasPilotIdentity(report) {
  return isRecord(report)
    && report.kind === 'fallow-4.3-shadow-pilot'
    && report.schema_version === 1
    && ['observed', 'unverified'].includes(report.overall_state);
}

function hasPilotContent(report) {
  return hasRuns(report.runs)
    && isCandidate(report.candidate)
    && hasGuardrails(report.guardrails)
    && isRecord(report.regressionFixtures);
}

function hasGuardrails(value) {
  return isRecord(value) && isGate(value.weakening) && isGate(value.baselineGrowth);
}

function isPilotShape(report) {
  return hasPilotIdentity(report) && hasPilotContent(report);
}

function fallbackReport(input) {
  const exactSha = (key) => (isRecord(input) && typeof input[key] === 'string' ? input[key] : null);
  const run = () => ({ state: 'unverified', verdict: null });
  return {
    kind: 'fallow-4.3-shadow-pilot',
    schema_version: 1,
    overall_state: 'unverified',
    failure: 'report-artifact-missing-or-malformed',
    base_sha: exactSha('base_sha'),
    head_sha: exactSha('head_sha'),
    runs: { current401: run(), samePolicy430: run(), candidate430: run(), guardrails430: run() },
    candidate: { state: 'unverified', would_block: [] },
    guardrails: {
      weakening: { state: 'unverified', enforced: null },
      baselineGrowth: { state: 'unverified', enforced: null },
    },
    regressionFixtures: { state: 'unknown' },
  };
}

export function finalizePilotArtifact(input, outcomes) {
  const report = isPilotShape(input) ? structuredClone(input) : fallbackReport(input);
  const execution = {
    install: outcome(outcomes?.install),
    regression: outcome(outcomes?.regression),
    report: outcome(outcomes?.report),
  };
  const failed = execution.install !== 'success' || execution.regression !== 'success' || execution.report !== 'success';
  if (failed) report.overall_state = 'unverified';
  report.guardrails.weakening.enforced ??= null;
  report.guardrails.baselineGrowth.enforced ??= null;
  report.execution = {
    state: failed || report.overall_state !== 'observed' ? 'unverified' : 'complete',
    ...(failed ? { reason: 'workflow-step-failed' } : {}),
    outcomes: execution,
  };
  return report;
}

function machineRun(run) {
  return { state: run.state, verdict: run.verdict ?? null };
}

export function machineResult(report) {
  return {
    kind: report.kind,
    schema_version: report.schema_version,
    overall_state: report.overall_state,
    base_sha: report.base_sha ?? null,
    head_sha: report.head_sha ?? null,
    audit: {
      current401: machineRun(report.runs.current401),
      samePolicy430: machineRun(report.runs.samePolicy430),
      candidate430: machineRun(report.runs.candidate430),
      guardrails430: machineRun(report.runs.guardrails430),
    },
    candidate_state: report.candidate.state,
    candidate_would_block: report.candidate.would_block.length,
    guardrails: {
      weakening: report.guardrails.weakening.state,
      weakening_enforced: report.guardrails.weakening.enforced,
      baseline_growth: report.guardrails.baselineGrowth.state,
      baseline_growth_enforced: report.guardrails.baselineGrowth.enforced,
    },
    execution: report.execution,
    regression_fixtures: report.regressionFixtures.state,
  };
}

function summaryText(report) {
  if (report.failure) {
    const { install, regression, report: reportStep } = report.execution.outcomes;
    const fixtures = install === 'success'
      ? `Regression fixture step: **${regression}**.`
      : 'Regression fixtures: not run because pinned tool installation failed.';
    return `## Fallow 4.3.0 shadow pilot — UNVERIFIED\n\nThe structured report is missing or malformed. Pinned tool installation: **${install}**. ${fixtures} Report step: **${reportStep}**.\n`;
  }
  return `${renderPilotMarkdown(report)}\n`;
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
      writeFileSync(summaryPath, summaryText(report), { mode: 0o600 });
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
