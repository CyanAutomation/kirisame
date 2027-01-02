import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const SHADOW_SCHEMA_VERSION = 1;
export const CURRENT_FALLOW_VERSION = '4.0.1';
export const SHADOW_FALLOW_VERSION = '4.3.0';

const AUDIT_VERDICTS = new Set(['pass', 'warn', 'fail']);
const GATE_STATUSES = new Set(['pass', 'warn', 'fail']);
const ALL_GATE_STATUSES = new Set([...GATE_STATUSES, 'skipped']);
const SKIPPED_ANALYSES = new Set(['dead-code', 'architecture', 'duplication', 'health']);
const SKIP_REASONS = new Set(['not-requested', 'off-by-config']);
const REQUEST_STATUSES = new Set(['applied', 'not-applied']);
const REQUEST_EFFECTS = new Set(['scope', 'artifact']);
const REPORT_ARGUMENTS = new Set(['base', 'head', 'report', 'summary']);
const COMPLEXITY_RULES = new Set([
  'high-cyclomatic-complexity',
  'high-cognitive-complexity',
  'high-crap-score',
]);
const PRODUCTION_SOURCE = /^src\/.*\.(?:[cm]?[jt]sx?)$/i;
const TEST_PATH = /(?:^|\/)(?:__tests__|tests?|fixtures?)(?:\/|$)|\.(?:spec|test)\.[cm]?[jt]sx?$/i;
const HEX_SHA = /^[0-9a-f]{40}$/;

function short(value) {
  return typeof value === 'string' ? value.slice(0, 12) : null;
}

function safeText(value, limit = 1000) {
  return String(value ?? '')
    .replace(/\u001b\[[0-9;]*m/g, '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .replace(/::(?:error|warning|notice|debug)::/gi, '[workflow-command] ')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '[redacted]')
    .slice(0, limit);
}

function failure(state, reason, diagnostics = '', context = {}) {
  return {
    state,
    reason,
    diagnostics: safeText(diagnostics),
    ...context,
  };
}

function parseAuditJson(run) {
  let report;
  try {
    report = typeof run.output === 'string' ? JSON.parse(run.output) : run.output;
  } catch {
    return failure('failed', 'invalid-json', run.diagnostics);
  }
  if (!report || typeof report !== 'object' || Array.isArray(report)) {
    return failure('failed', 'invalid-json-envelope', run.diagnostics);
  }
  return { report };
}

function validateAuditEnvelope(report, run) {
  if (report.error === true) {
    return failure('failed', 'cli-json-error', report.message ?? run.diagnostics, {
      processStatus: run.status,
      cliExitCode: report.exit_code ?? null,
    });
  }
  if (report.kind !== 'audit' || report.command !== 'audit') {
    return failure('failed', 'wrong-report-kind', run.diagnostics);
  }
  if (report.protocol_version !== 1 || report.schema_version !== 1) {
    return failure('failed', 'unsupported-report-schema', run.diagnostics);
  }
  return null;
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isGateOutcome(value, statuses) {
  return isRecord(value) && statuses.has(value.status) && typeof value.enforced === 'boolean';
}

function validateGateOutcomes(gates, requiredGates, run) {
  if (!isRecord(gates)) return failure('unverified', 'missing-or-malformed-gate-outcomes', run.diagnostics);
  const allOutcomesValid = Object.entries(gates).every(([name, value]) => name.length > 0 && isGateOutcome(value, ALL_GATE_STATUSES));
  if (!allOutcomesValid) return failure('unverified', 'unknown-or-malformed-gate-outcome', run.diagnostics);
  const requiredOutcomesValid = requiredGates.every((name) => isGateOutcome(gates[name], GATE_STATUSES));
  return requiredOutcomesValid ? null : failure('unverified', 'missing-or-malformed-required-gate-outcome', run.diagnostics);
}

function isSkippedAnalysis(value) {
  return isRecord(value) && SKIPPED_ANALYSES.has(value.analysis) && SKIP_REASONS.has(value.reason);
}

function validateSkippedAnalyses(skipped, run) {
  if (skipped === undefined) return null;
  if (!Array.isArray(skipped)) return failure('unverified', 'malformed-skipped-analyses', run.diagnostics);
  if (!skipped.every(isSkippedAnalysis)) return failure('unverified', 'unknown-or-malformed-skipped-analysis', run.diagnostics);
  return skipped.some((item) => item.analysis === 'health')
    ? failure('unverified', 'health-analysis-skipped', run.diagnostics)
    : null;
}

function isRequestOutcome(value) {
  return isRecord(value) && REQUEST_STATUSES.has(value.status) && REQUEST_EFFECTS.has(value.affects);
}

function validateRequestOutcomes(outcomes, run) {
  if (outcomes === undefined) return null;
  if (!isRecord(outcomes)) return failure('unverified', 'malformed-request-outcomes', run.diagnostics);
  const values = Object.values(outcomes);
  if (!values.every(isRequestOutcome)) return failure('unverified', 'unknown-or-malformed-request-outcome', run.diagnostics);
  return values.some((item) => item.status === 'not-applied' && item.affects === 'scope')
    ? failure('unverified', 'requested-analysis-scope-not-applied', run.diagnostics)
    : null;
}

function validateAuditContract(report, run, requiredGates = []) {
  if (!AUDIT_VERDICTS.has(report.verdict)) return failure('unverified', 'unknown-or-missing-audit-verdict', run.diagnostics);
  return validateGateOutcomes(report.gate_outcomes, ['audit-verdict', ...requiredGates], run)
    ?? validateSkippedAnalyses(report.skipped, run)
    ?? validateRequestOutcomes(report.request_outcomes, run);
}

function parseAuditResult(run) {
  if (!run || typeof run !== 'object') return failure('failed', 'missing-cli-result');
  if (!Number.isInteger(run.status)) return failure('failed', 'missing-process-status', run.diagnostics);
  const parsed = parseAuditJson(run);
  if (parsed.state) return parsed;
  const issue = validateAuditEnvelope(parsed.report, run);
  return issue ?? parsed;
}

function validateReportIdentity(report, run, expected) {
  if (report.version !== expected.expectedVersion) {
    return failure('failed', 'fallow-version-mismatch', run.diagnostics, {
      expectedVersion: expected.expectedVersion,
      actualVersion: report.version ?? null,
    });
  }
  if (report.base_ref !== expected.expectedBase) {
    return failure('unverified', 'base-mismatch', run.diagnostics, {
      expectedBase: expected.expectedBase,
      actualBase: report.base_ref ?? null,
    });
  }
  if (typeof report.head_sha !== 'string'
    || !/^[0-9a-f]{7,40}$/.test(report.head_sha)
    || !expected.expectedHead.startsWith(report.head_sha)) {
    return failure('unverified', 'head-mismatch', run.diagnostics, {
      expectedHead: expected.expectedHead,
      reportHeadPrefix: report.head_sha ?? null,
    });
  }
  return null;
}

function validateChangedFileScope(report, run) {
  if (!Number.isInteger(report.changed_files_count) || report.changed_files_count < 1) {
    return failure('unverified', 'no-changed-files-audited', run.diagnostics);
  }
  if (!Array.isArray(report.health?.findings)) {
    const healthSkipped = Array.isArray(report.skipped)
      && report.skipped.some((item) => item?.analysis === 'health');
    return failure('unverified', healthSkipped ? 'health-analysis-skipped' : 'health-report-missing', run.diagnostics);
  }
  if (report.base_snapshot_skipped === true) {
    return failure('unverified', 'base-snapshot-skipped', run.diagnostics);
  }
  return null;
}

function validateWorkspaceDiagnostics(report, run) {
  const degradedKinds = new Set([
    'source-parse-degraded',
    'source-nesting-too-deep',
    'source-read-failure',
    'skipped-large-file',
    'skipped-minified-file',
    'skipped-source-dotdir',
    'entry-pattern-unmatched',
    'support-entry-pattern-unmatched',
    'dynamically-loaded-pattern-unmatched',
    'coverage-degraded',
    'coverage-input-invalid',
    'coverage-input-skipped',
    'coverage-path-mismatch',
  ]);
  if (report.workspace_diagnostics !== undefined && !Array.isArray(report.workspace_diagnostics)) {
    return failure('unverified', 'malformed-workspace-diagnostics', run.diagnostics);
  }
  if ((report.workspace_diagnostics ?? []).some((item) => !item || typeof item.kind !== 'string')) {
    return failure('unverified', 'unknown-or-malformed-workspace-diagnostic', run.diagnostics);
  }
  const degraded = (report.workspace_diagnostics ?? []).find((item) => degradedKinds.has(item.kind));
  if (degraded) return failure('unverified', `degraded-${degraded.kind}`, run.diagnostics);
  return null;
}

function validateReportScope(report, run) {
  return validateChangedFileScope(report, run) ?? validateWorkspaceDiagnostics(report, run);
}

function validateProcessStatus(report, run) {
  if (run.status > 1 || run.status < 0) {
    return failure('failed', `cli-exit-${run.status}`, run.diagnostics);
  }
  if (report.exit_code !== run.status) {
    return failure('failed', 'process-report-exit-mismatch', run.diagnostics);
  }
  return null;
}

export function validateAuditOutput(run, expected) {
  const parsed = parseAuditResult(run);
  if (parsed.state) return parsed;
  const { report } = parsed;
  const identityError = validateReportIdentity(report, run, expected);
  if (identityError) return identityError;
  const contractError = validateAuditContract(report, run, expected.requiredGates ?? []);
  if (contractError) return contractError;
  const scopeError = validateReportScope(report, run);
  if (scopeError) return scopeError;
  const processError = validateProcessStatus(report, run);
  if (processError) return processError;
  return {
    state: 'verified',
    report,
    expectedBase: expected.expectedBase,
    expectedHead: expected.expectedHead,
    processStatus: run.status,
    diagnostics: safeText(run.diagnostics),
  };
}

function locationPath(finding) {
  return finding?.location?.path ?? finding?.details?.path ?? finding?.path ?? null;
}

function functionName(finding) {
  const details = finding?.details ?? {};
  return firstText(details.name, details.function, finding?.function, finding?.name);
}

function firstText(...values) {
  return values.find((value) => typeof value === 'string' && value.length > 0) ?? null;
}

function attributionValue(value) {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') return firstText(value.kind, value.status, value.attribution) ?? 'unclassified';
  return null;
}

function findingAttribution(finding) {
  const details = finding?.details ?? {};
  const explicit = attributionValue(details.attribution ?? finding?.attribution);
  if (explicit) return explicit;
  if (details.introduced === true || finding?.introduced === true) return 'introduced';
  return 'unclassified';
}

function reportFindings(report) {
  return report.health.findings;
}

function isTestFinding(path, details) {
  return details.gate_exemption === 'test-file' || (typeof path === 'string' && TEST_PATH.test(path));
}

function isLowConfidence(details) {
  return details.confidence === 'low' || details.styling_confidence === 'low' || details.agent_disposition === 'verify-first';
}

function crapDisposition(rule, coverageSource, measuredCrapComparable) {
  if (rule !== 'high-crap-score') return null;
  if (coverageSource === 'estimated' || coverageSource === 'estimated_component_inherited' || coverageSource == null) return 'advisory-estimated-crap';
  return measuredCrapComparable ? null : 'advisory-no-comparable-coverage';
}

function complexityDisposition(rule, attribution) {
  if (!COMPLEXITY_RULES.has(rule)) return 'advisory-non-trial-rule';
  if (attribution === 'introduced' || attribution === 'worsened') return 'would-block-under-trial';
  if (attribution === 'inherited') return 'inherited-visible';
  return 'advisory-unattributed';
}

function findingDisposition(finding, path, details, coverageSource, attribution, measuredCrapComparable) {
  if (isTestFinding(path, details)) return 'advisory-test-only';
  if (isLowConfidence(details)) return 'advisory-low-confidence';
  const crap = crapDisposition(finding.rule, coverageSource, measuredCrapComparable);
  if (crap) return crap;
  return complexityDisposition(finding.rule, attribution);
}

function metricThresholds(details) {
  const thresholds = details.effective_thresholds ?? {};
  return {
    cyclomatic: thresholds.max_cyclomatic ?? details.max_cyclomatic ?? null,
    cognitive: thresholds.max_cognitive ?? details.max_cognitive ?? null,
    crap: thresholds.max_crap ?? details.max_crap ?? null,
  };
}

function metricChanges(details) {
  if (!Array.isArray(details.worsened_metrics)) return [];
  return details.worsened_metrics.map((metric) => ({
    metric: metric.metric,
    before: metric.base ?? metric.before ?? null,
    after: metric.head ?? metric.after ?? null,
  }));
}

function currentMetrics(details) {
  return {
    cyclomatic: details.cyclomatic ?? null,
    cognitive: details.cognitive ?? null,
    crap: details.crap ?? null,
  };
}

function nextAction(disposition, name) {
  switch (disposition) {
    case 'would-block-under-trial': return `Reduce ${name || 'this function'} complexity with a focused extraction or flatter control flow.`;
    case 'inherited-visible': return 'Leave the inherited finding visible; this pilot does not fail on unchanged debt.';
    case 'advisory-test-only': return 'Keep test-only complexity advisory in the pilot.';
    case 'advisory-estimated-crap': return 'Do not use an estimated CRAP score as coverage evidence; reproduce comparable coverage first.';
    default: return 'Review under the existing policy; this finding is outside the proposed complexity gate.';
  }
}

function firstDefined(...values) {
  return values.find((value) => value !== undefined && value !== null) ?? null;
}

function findingLine(finding, details) {
  return firstDefined(finding.location?.line, details.line);
}

function findingSeverity(finding, details) {
  return firstDefined(details.effective_severity, finding.severity, details.severity);
}

function findingCoverageSource(finding, details) {
  return firstDefined(details.coverage_source, finding.coverage_source);
}

function findingConfidence(details) {
  return firstDefined(details.confidence, details.styling_confidence);
}

function normalizeFinding(finding, { measuredCrapComparable = false } = {}) {
  const details = finding.details ?? {};
  const path = locationPath(finding);
  const name = functionName(finding);
  const attribution = findingAttribution(finding);
  const coverageSource = findingCoverageSource(finding, details);
  const disposition = findingDisposition(finding, path, details, coverageSource, attribution, measuredCrapComparable);

  return {
    rule: finding.rule,
    path,
    name,
    line: findingLine(finding, details),
    severity: findingSeverity(finding, details),
    band: firstDefined(details.severity),
    attribution,
    disposition,
    currentMetric: currentMetrics(details),
    thresholds: metricThresholds(details),
    worsenedMetrics: metricChanges(details),
    coverageSource,
    gateExemption: firstDefined(details.gate_exemption),
    confidence: findingConfidence(details),
    nextAction: nextAction(disposition, name),
  };
}

function normalizedFindings(result, options = {}) {
  return result?.state === 'verified' ? reportFindings(result.report).map((finding) => normalizeFinding(finding, options)) : [];
}

function versionDiff(current, newer) {
  const left = normalizedFindings(current);
  const right = normalizedFindings(newer);
  const count = (items) => {
    const counts = new Map();
    for (const item of items) {
      const key = `${item.rule}|${item.path}|${item.name}|${item.line ?? ''}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  };
  const l = count(left);
  const r = count(right);
  let added = 0;
  let removed = 0;
  let matched = 0;
  for (const [key, value] of r) added += Math.max(0, value - (l.get(key) ?? 0));
  for (const [key, value] of l) removed += Math.max(0, value - (r.get(key) ?? 0));
  for (const [key, value] of r) matched += Math.min(value, l.get(key) ?? 0);
  return { findings401: left.length, findings430: right.length, matched, addedIn430: added, removedIn430: removed };
}

function unavailableRunSummary(result) {
  return { state: result?.state ?? 'failed', reason: result?.reason ?? 'missing-run', diagnostics: safeText(result?.diagnostics) };
}

function verifiedRunSummary(result) {
  const report = result.report;
  const findings = reportFindings(report);
  return {
    state: 'verified',
    version: report.version,
    schemaVersion: report.schema_version,
    protocolVersion: report.protocol_version,
    baseSha: report.base_ref,
    headSha: result.expectedHead ?? report.head_sha,
    reportHeadPrefix: report.head_sha,
    changedFiles: report.changed_files_count,
    verdict: report.verdict,
    exitCode: report.exit_code,
    findingCount: findings.length,
    healthFindingCount: report.health.findings.length,
    gates: Object.fromEntries(Object.entries(report.gate_outcomes).map(([name, outcome]) => [name, {
      status: outcome.status,
      enforced: outcome.enforced,
    }])),
    skipped: report.skipped ?? [],
    workspaceDiagnosticKinds: (report.workspace_diagnostics ?? []).map((item) => item.kind).filter(Boolean),
  };
}

function runSummary(result) {
  return result?.state === 'verified' ? verifiedRunSummary(result) : unavailableRunSummary(result);
}

function gateStatus(result, key) {
  if (result?.state !== 'verified') return { state: result?.state ?? 'failed', reason: result?.reason ?? 'guardrail-report-missing' };
  return verifiedGateStatus(result, key);
}

function hasObservedGateResult(state) {
  return GATE_STATUSES.has(state);
}

function verifiedGateStatus(result, key) {
  const outcome = result.report.gate_outcomes?.[key];
  if (!outcome || !GATE_STATUSES.has(outcome.status) || typeof outcome.enforced !== 'boolean') {
    return { state: 'unverified', reason: `missing-or-malformed-${key}-outcome` };
  }
  return {
    state: outcome.status ?? 'unverified',
    enforced: outcome.enforced ?? false,
    outcome,
    guardrails: result.report.guardrails ?? null,
  };
}

function candidatePolicyMatch(candidate, policyFindings) {
  return policyFindings.find((item) => item.rule === candidate.rule && item.path === candidate.path && item.name === candidate.name);
}

function alreadyBlockingUnderPolicy(candidate, prior) {
  return prior?.severity === 'error' && ['advisory-test-only', 'advisory-low-confidence'].includes(candidate.disposition);
}

function applyCandidatePolicyContext(candidateFindings, policyFindings, oldPolicyVerdict, samePolicyVerdict) {
  candidateFindings.forEach((finding) => {
    const prior = candidatePolicyMatch(finding, policyFindings);
    if (alreadyBlockingUnderPolicy(finding, prior)) finding.disposition = 'already-blocking-under-existing-policy';
    finding.currentPolicyAssessment = prior ? `reported (${prior.attribution}, ${prior.severity ?? 'unknown'})` : 'not reported by same-policy 4.3.0';
    finding.oldPolicyVerdict = oldPolicyVerdict ?? 'unverified';
    finding.samePolicyVerdict = samePolicyVerdict ?? 'unverified';
    finding.newPolicyVerdict = finding.disposition === 'would-block-under-trial'
      ? 'would-block'
      : finding.disposition === 'already-blocking-under-existing-policy' ? 'already-blocking' : 'advisory';
  });
}

function candidateState(candidate430, candidateBlocking, alreadyBlocking) {
  if (candidate430?.state === 'not-applicable') return 'not-applicable';
  if (candidate430?.state !== 'verified') return 'unverified';
  if (candidateBlocking.length) return 'would-block';
  return alreadyBlocking.length ? 'existing-policy-blocker-present' : 'no-new-trial-blockers';
}

function productionScope(changedPaths) {
  const productionTypeScriptFiles = changedPaths.filter((path) => PRODUCTION_SOURCE.test(path) && !TEST_PATH.test(path)).sort();
  return {
    changedPathCount: changedPaths.length,
    productionTypeScriptFiles,
    status: productionTypeScriptFiles.length > 0 ? 'production-typescript-changed' : 'no-production-typescript-change',
  };
}

function reportResultApplicable(result, scope) {
  if (result?.state === 'verified') return true;
  return result?.state === 'not-applicable' && scope.status === 'no-production-typescript-change';
}

export function buildPilotReport({
  baseSha,
  headSha,
  changedPaths = [],
  current401,
  samePolicy430,
  candidate430,
  guardrails430,
  thresholds = { maxCyclomatic: 15, maxCognitive: 12, maxCrap: 30, worsened: 'error' },
  measuredCrapComparable = false,
  baselineGrowthNotApplicable = false,
  baselineConfigState,
}) {
  const scope = productionScope(changedPaths);
  const policyFindings = normalizedFindings(samePolicy430);
  const candidateFindings = normalizedFindings(candidate430, { measuredCrapComparable });
  const sameVerdict = samePolicy430?.report?.verdict ?? null;
  const currentVerdict = current401?.report?.verdict ?? null;
  applyCandidatePolicyContext(candidateFindings, policyFindings, currentVerdict, sameVerdict);
  const candidateBlocking = candidateFindings.filter((item) => item.disposition === 'would-block-under-trial');
  const alreadyBlocking = candidateFindings.filter((item) => item.disposition === 'already-blocking-under-existing-policy');
  const state = candidateState(candidate430, candidateBlocking, alreadyBlocking);
  const guardrailWeakening = gateStatus(guardrails430, 'guardrail-weakening');
  const baselineState = baselineConfigState
    ?? (baselineGrowthNotApplicable ? 'absent-at-base-and-head' : 'configured-at-head');
  const baselineGrowth = baselineState === 'absent-at-base-and-head'
    ? { state: 'not-applicable', reason: 'no-baseline-configured-at-base-or-head' }
    : baselineState === 'removed-or-disabled-at-head'
      ? { state: 'unverified', reason: 'baseline-removed-or-disabled-at-head' }
      : gateStatus(guardrails430, 'baseline-growth');
  const auditRunsVerified = [current401, samePolicy430, guardrails430].every((result) => result?.state === 'verified')
    && reportResultApplicable(candidate430, scope);
  const overallVerified = auditRunsVerified
    && hasObservedGateResult(guardrailWeakening.state)
    && (baselineGrowth.state === 'not-applicable' || hasObservedGateResult(baselineGrowth.state));

  return {
    kind: 'fallow-4.3-shadow-pilot',
    schema_version: SHADOW_SCHEMA_VERSION,
    generated_at: new Date().toISOString(),
    base_sha: baseSha,
    head_sha: headSha,
    overall_state: overallVerified ? 'observed' : 'unverified',
    scope,
    runs: {
      current401: runSummary(current401),
      samePolicy430: runSummary(samePolicy430),
      candidate430: runSummary(candidate430),
      guardrails430: runSummary(guardrails430),
    },
    samePolicyComparison: {
      oldVerdict: currentVerdict,
      newVerdict: sameVerdict,
      versionDiff: versionDiff(current401, samePolicy430),
      identityNote: 'Finding identities are matched by rule, file, function, and line; differences are advisory and are not assumed to be exact semantic parity.',
    },
    candidate: {
      state,
      thresholds,
      oldPolicyVerdict: sameVerdict,
      newPolicyVerdict: state,
      findings: candidateFindings,
      would_block: candidateBlocking,
      already_blocking: alreadyBlocking,
      advisoryCount: candidateFindings.length - candidateBlocking.length - alreadyBlocking.length,
      coverage: {
        measuredCoverageProvided: measuredCrapComparable,
        crapDisposition: measuredCrapComparable
          ? 'measured CRAP is eligible only for matched base/head coverage inputs'
          : 'estimated or one-sided measured CRAP is advisory; no base/head comparable coverage pair was supplied',
      },
    },
    guardrails: {
      weakening: guardrailWeakening,
      baselineGrowth,
      baselineConfigState: baselineState,
      note: 'Native Fallow guardrail outcomes are separate from findings and audit verdicts. The v4.3 native weakening guardrail did not flag removal of a baseline config entry in the regression fixture; base/head config comparison marks that case unverified.',
    },
  };
}

function markdownEscape(value) {
  return safeText(value, 180).replace(/[|`]/g, '\\$&').replace(/\n/g, ' ');
}

function formatRun(label, run) {
  if (run.state !== 'verified') return `- **${label}: ${run.state.toUpperCase()}** (${markdownEscape(run.reason || 'unverified')}).`;
  return `- **${label}: ${run.version}**; verdict \`${run.verdict}\`; ${run.findingCount} reported findings; base \`${short(run.baseSha)}\`, head \`${short(run.headSha)}\`.`;
}

export function renderPilotMarkdown(report) {
  return [pilotHeader(report), candidateMarkdown(report), guardrailMarkdown(report), artifactNote()].join('\n');
}

function pilotHeader(report) {
  const status = report.overall_state === 'observed' ? 'OBSERVED' : 'UNVERIFIED';
  return [
    `## Fallow 4.3.0 shadow pilot — ${status}`,
    '',
    `Exact base \`${report.base_sha}\` · exact head \`${report.head_sha}\`. Shadow results do not change the existing Fallow 4.0.1 verdict.`,
    '',
    '### Execution and existing policy',
    '',
    formatRun('Current policy', report.runs.current401),
    formatRun('4.3.0 same policy', report.runs.samePolicy430),
    formatRun('4.3.0 stricter candidate', report.runs.candidate430),
    formatRun('4.3.0 native guardrails', report.runs.guardrails430),
    '',
    `Changed production TypeScript/Worker files in scope: **${report.scope.productionTypeScriptFiles.length}**.`,
    `Pinned regression fixtures: **${String(report.regressionFixtures?.state ?? 'not-run').toUpperCase()}**.`,
    `Same-policy comparison: 4.0.1 ${report.samePolicyComparison.oldVerdict ?? 'unverified'} → 4.3.0 ${report.samePolicyComparison.newVerdict ?? 'unverified'}; ${report.samePolicyComparison.versionDiff.addedIn430} added and ${report.samePolicyComparison.versionDiff.removedIn430} removed findings under the normalized identity comparison.`,
  ].join('\n');
}

function findingMetricDelta(finding, candidate) {
  if (finding.worsenedMetrics.length) return finding.worsenedMetrics.map((item) => {
    const limit = finding.thresholds[item.metric] ?? candidate.thresholds[`max${item.metric[0]?.toUpperCase()}${item.metric.slice(1)}`] ?? '?';
    return `${item.metric} ${item.before}→${item.after} (limit ${limit})`;
  }).join(', ');
  const origin = finding.attribution === 'introduced' ? 'base not reported' : 'base value unavailable';
  const cyclomatic = finding.thresholds.cyclomatic ?? candidate.thresholds.maxCyclomatic;
  const cognitive = finding.thresholds.cognitive ?? candidate.thresholds.maxCognitive;
  return `${origin} → cyclomatic ${finding.currentMetric.cyclomatic ?? '?'} (limit ${cyclomatic}), cognitive ${finding.currentMetric.cognitive ?? '?'} (limit ${cognitive})`;
}

function wouldBlockLine(finding, candidate) {
  return `- **Would block** ${markdownEscape(finding.attribution)} · ${markdownEscape(finding.rule)} · ${markdownEscape(finding.path)}:${finding.line ?? '?'} · ${markdownEscape(finding.name || 'function')} · ${markdownEscape(findingMetricDelta(finding, candidate))} · severity ${markdownEscape(finding.severity || 'unknown')} · coverage ${markdownEscape(finding.coverageSource || 'not applicable')} · 4.0.1 ${markdownEscape(finding.oldPolicyVerdict)} → trial ${markdownEscape(finding.newPolicyVerdict)} (4.3 same-policy ${markdownEscape(finding.samePolicyVerdict)}; ${markdownEscape(finding.currentPolicyAssessment)}) · ${markdownEscape(finding.nextAction)}`;
}

function alreadyBlockingLine(finding) {
  return `- **Already blocking** ${markdownEscape(finding.rule)} · ${markdownEscape(finding.path)}:${finding.line ?? '?'} · ${markdownEscape(finding.name || 'finding')} · severity ${markdownEscape(finding.severity || 'unknown')} · coverage ${markdownEscape(finding.coverageSource || 'not applicable')} · 4.0.1 ${markdownEscape(finding.oldPolicyVerdict)} → trial ${markdownEscape(finding.newPolicyVerdict)}.`;
}

function advisoryLine(finding) {
  return `- ${markdownEscape(finding.disposition)} · ${markdownEscape(finding.attribution)} · ${markdownEscape(finding.rule)} · ${markdownEscape(finding.path || 'unknown file')}:${finding.line ?? '?'} · ${markdownEscape(finding.name || 'finding')} · severity ${markdownEscape(finding.severity || 'unknown')} · coverage ${markdownEscape(finding.coverageSource || 'not applicable')} · 4.0.1 ${markdownEscape(finding.oldPolicyVerdict)} → trial ${markdownEscape(finding.newPolicyVerdict)} · ${markdownEscape(finding.nextAction)}`;
}

function appendFindingLines(lines, findings, formatter, limit) {
  findings.slice(0, limit).forEach((finding) => lines.push(formatter(finding)));
  return findings.length > limit ? findings.length - limit : 0;
}

function candidateMarkdown(report) {
  const candidate = report.candidate;
  const lines = [
    '',
    '### Stricter candidate',
    '',
    `Cyclomatic ≤ ${candidate.thresholds.maxCyclomatic}; cognitive ≤ ${candidate.thresholds.maxCognitive}; worsened over-limit production complexity is an error; test-only complexity stays advisory unless already blocking under current policy. Candidate status: **${candidate.state}** (${candidate.would_block.length} would-block under trial, ${candidate.already_blocking.length} already blocking under current policy, ${candidate.advisoryCount} advisory).`,
    `CRAP: ${candidate.coverage.crapDisposition}.`,
  ];
  const extraBlockers = appendFindingLines(lines, candidate.would_block, (finding) => wouldBlockLine(finding, candidate), 20);
  if (extraBlockers) lines.push(`- ${extraBlockers} more would-block findings are in the artifact.`);
  appendFindingLines(lines, candidate.already_blocking, alreadyBlockingLine, 10);
  const advisory = candidate.findings.filter((finding) => !['would-block-under-trial', 'already-blocking-under-existing-policy'].includes(finding.disposition));
  if (advisory.length) {
    lines.push('', `Advisory examples (${Math.min(advisory.length, 10)} of ${advisory.length}):`);
    appendFindingLines(lines, advisory, advisoryLine, 10);
  }
  return lines.join('\n');
}

function gateLine(label, outcome) {
  const enforced = outcome.enforced === undefined ? '' : ` (enforced: ${outcome.enforced})`;
  return `- ${label}: **${String(outcome.state).toUpperCase()}**${enforced}.`;
}

function guardrailMarkdown(report) {
  const lines = [
    '',
    '### Native guardrails',
    '',
    gateLine('Weakening', report.guardrails.weakening),
    gateLine('Baseline growth', report.guardrails.baselineGrowth),
    `- Baseline config at base/head: **${report.guardrails.baselineConfigState}**. Removing or disabling a baseline from the head is unverified; Fallow 4.3.0 did not flag that removal in the regression fixture.`,
    '- Native guardrail outcomes remain separate from the existing required check.',
  ];
  return lines.join('\n');
}

function artifactNote() {
  return '\nThe complete bounded machine report is retained as the workflow artifact. Any missing, skipped, degraded, schema-mismatched, base-mismatched, or head-mismatched run is marked unverified above and in that artifact.';
}

function runProcess(command, args, cwd, env = process.env) {
  const childEnv = { ...env, FALLOW_TELEMETRY: 'off' };
  delete childEnv.FALLOW_COVERAGE;
  delete childEnv.FALLOW_COVERAGE_ROOT;
  const result = spawnSync(command, args, {
    cwd,
    env: childEnv,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) {
    return { status: 2, output: '', diagnostics: result.error.message };
  }
  return {
    status: result.status ?? 2,
    output: result.stdout ?? '',
    diagnostics: result.stderr ?? '',
  };
}

function versionInfo(binary, expected, cwd) {
  const result = runProcess(binary, ['--version'], cwd);
  const firstLine = result.output.split(/\r?\n/, 1)[0] ?? '';
  const verified = result.status === 0
    && firstLine.trim() === `fallow ${expected}`
    && /verified:\s*yes\b/.test(result.output);
  return { verified, expected, actual: firstLine.trim(), details: safeText(result.output, 300), status: result.status };
}

function parseProjectConfig(root) {
  const path = join(root, '.fallowrc.jsonc');
  const raw = readFileSync(path, 'utf8');
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error(`Cannot build the shadow config because ${path} is not valid JSON without comments.`);
  }
}

function candidateConfig(config) {
  const health = { ...(config.health ?? {}) };
  const oldCyclomatic = Number.isFinite(health.maxCyclomatic) ? health.maxCyclomatic : 20;
  const oldCognitive = Number.isFinite(health.maxCognitive) ? health.maxCognitive : 15;
  const oldCrap = Number.isFinite(health.maxCrap) ? health.maxCrap : 30;
  const thresholds = {
    maxCyclomatic: Math.min(oldCyclomatic, 15),
    maxCognitive: Math.min(oldCognitive, 12),
    maxCrap: Math.min(oldCrap, 30),
    worsened: 'error',
  };
  health.maxCyclomatic = thresholds.maxCyclomatic;
  health.maxCognitive = thresholds.maxCognitive;
  health.maxCrap = thresholds.maxCrap;
  return {
    thresholds,
    config: {
      ...config,
      minimumVersion: SHADOW_FALLOW_VERSION,
      health,
      audit: { ...(config.audit ?? {}), worsened: 'error', gateTestFiles: config.audit?.gateTestFiles === true },
      rules: { ...(config.rules ?? {}) },
    },
  };
}

function readChangedPaths(root, base, head) {
  const result = runProcess('git', ['diff', '--name-only', '--diff-filter=ACMR', `${base}...${head}`], root);
  if (result.status !== 0) throw new Error(`Cannot resolve changed paths: ${safeText(result.diagnostics || result.output)}`);
  return result.output.split(/\r?\n/).filter(Boolean);
}

export function parseArgs(argv) {
  const values = {};
  for (let i = 0; i < argv.length; i += 1) {
    const item = argv[i];
    if (!item.startsWith('--') || !REPORT_ARGUMENTS.has(item.slice(2))) throw new Error(`Unknown argument: ${item}`);
    const key = item.slice(2);
    if (Object.hasOwn(values, key)) throw new Error(`Duplicate argument: ${item}`);
    const value = argv[i + 1];
    if (typeof value !== 'string' || value.trim() === '' || value.startsWith('--')) {
      throw new Error(`Missing value for argument: ${item}`);
    }
    values[key] = value;
    i += 1;
  }
  if (!values.base) throw new Error('Missing required argument: --base');
  if (!values.head) throw new Error('Missing required argument: --head');
  return values;
}

function preflightFailure(base, head, reason, diagnostics) {
  const failed = { state: 'failed', reason, diagnostics: safeText(diagnostics) };
  return buildPilotReport({
    baseSha: base,
    headSha: head,
    changedPaths: [],
    current401: failed,
    samePolicy430: failed,
    candidate430: failed,
    guardrails430: failed,
  });
}

function requireExactHead(root, base, head) {
  if (!HEX_SHA.test(base ?? '') || !HEX_SHA.test(head ?? '')) throw new Error('Both --base and --head must be full lowercase commit SHAs.');
  const actual = runProcess('git', ['rev-parse', '--verify', 'HEAD^{commit}'], root);
  if (actual.status !== 0 || actual.output.trim() !== head) {
    throw new Error(`Head mismatch: expected ${head}, checkout has ${actual.output.trim() || safeText(actual.diagnostics)}`);
  }
}

function pinnedToolchain(root) {
  const current = resolve(root, 'node_modules/.bin/fallow');
  const shadow = resolve(root, 'tools/fallow-shadow/node_modules/.bin/fallow');
  const versions = {
    current: versionInfo(current, CURRENT_FALLOW_VERSION, root),
    shadow: versionInfo(shadow, SHADOW_FALLOW_VERSION, root),
  };
  if (!versions.current.verified || !versions.shadow.verified) throw new Error(`Pinned CLI verification failed: ${JSON.stringify(versions)}`);
  return { current, shadow, versions };
}

function auditRunner(root, base, head, currentBinary) {
  const standardArgs = samePolicyAuditArgs(base);
  return (binary, extra = [], requiredGates = []) => validateAuditOutput(
    runProcess(binary, [...standardArgs, ...extra], root),
    { expectedVersion: binary === currentBinary ? CURRENT_FALLOW_VERSION : SHADOW_FALLOW_VERSION, expectedBase: base, expectedHead: head, requiredGates },
  );
}

export function samePolicyAuditArgs(base) {
  return ['audit', '--base', base, '--gate', 'new-only', '--format', 'json', '--quiet'];
}

function hasConfiguredBaseline(config) {
  const baselines = config.baselines;
  return Boolean(baselines && typeof baselines === 'object' && !Array.isArray(baselines)
    && Object.values(baselines).some((value) => typeof value === 'string' && value.trim().length > 0));
}

function readBaseProjectConfig(root, base) {
  const result = runProcess('git', ['show', `${base}:.fallowrc.jsonc`], root);
  if (result.status !== 0) throw new Error('Cannot read the base Fallow config for baseline comparison.');
  try {
    return JSON.parse(result.output);
  } catch {
    throw new Error('The base Fallow config is not valid JSON for baseline comparison.');
  }
}

function baselineConfigState(baseConfig, headConfig) {
  const inBase = hasConfiguredBaseline(baseConfig);
  const inHead = hasConfiguredBaseline(headConfig);
  if (inBase && !inHead) return 'removed-or-disabled-at-head';
  if (inBase || inHead) return 'configured';
  return 'absent-at-base-and-head';
}

export function runCandidateAudit(root, run, candidate) {
  const configPath = join(root, `.fallow-shadow-candidate-${process.pid}-${randomUUID()}.jsonc`);
  try {
    writeFileSync(configPath, `${JSON.stringify(candidate.config, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    const testGate = candidate.config.audit.gateTestFiles ? '--gate-test-files' : '--no-gate-test-files';
    return run(['src', '--production-health', '--only-analyses', 'health', '--worsened', 'error', testGate, '--report-only', '--config', configPath]);
  } finally {
    rmSync(configPath, { force: true });
  }
}

function runAuditSet(root, args, changedPaths, baseConfig, config, candidate, toolchain) {
  const run = auditRunner(root, args.base, args.head, toolchain.current);
  const current401 = run(toolchain.current);
  const samePolicy430 = run(toolchain.shadow);
  const sourceScope = productionScope(changedPaths);
  const candidate430 = sourceScope.productionTypeScriptFiles.length > 0
    ? runCandidateAudit(root, (extra) => run(toolchain.shadow, extra), candidate)
    : { state: 'not-applicable', reason: 'no-production-typescript-change' };
  const baselineState = baselineConfigState(baseConfig, config);
  const guardrailFlags = baselineState === 'configured' ? ['--fail-on-baseline-growth'] : [];
  const guardrails430 = run(toolchain.shadow, ['--root', root, '--fail-on-weakening=all', ...guardrailFlags], [
    'guardrail-weakening', ...(guardrailFlags.length ? ['baseline-growth'] : []),
  ]);
  return { current401, samePolicy430, candidate430, guardrails430, baselineState };
}

function regressionStatus() {
  const state = process.env.FALLOW_SHADOW_TEST_STATE ?? 'not-run';
  return {
    state,
    runtime: process.version,
    note: state === 'success'
      ? 'Pinned CLI regression fixtures passed.'
      : 'Pinned CLI regression fixtures did not pass or did not run; the pilot result is unverified.',
  };
}

function runPilot(args, root) {
  requireExactHead(root, args.base, args.head);
  const changedPaths = readChangedPaths(root, args.base, args.head);
  const toolchain = pinnedToolchain(root);
  const config = parseProjectConfig(root);
  const baseConfig = readBaseProjectConfig(root, args.base);
  const candidate = candidateConfig(config);
  const results = runAuditSet(root, args, changedPaths, baseConfig, config, candidate, toolchain);
  const report = buildPilotReport({
    baseSha: args.base,
    headSha: args.head,
    changedPaths,
    ...results,
    thresholds: candidate.thresholds,
    baselineConfigState: results.baselineState,
  });
  report.toolchain = { current: toolchain.versions.current, shadow: toolchain.versions.shadow };
  report.replay = { exactHeadVerified: true, diffMethod: 'git diff base...head' };
  report.regressionFixtures = regressionStatus();
  if (report.regressionFixtures.state !== 'success') report.overall_state = 'unverified';
  return report;
}

function writeOutputs(report, args) {
  const outputPath = args.report ? resolve(args.report) : null;
  const summaryPath = args.summary ? resolve(args.summary) : process.env.GITHUB_STEP_SUMMARY;
  const markdown = renderPilotMarkdown(report);
  if (outputPath) writeFileSync(outputPath, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  if (summaryPath) writeFileSync(summaryPath, `${markdown}\n`, { flag: 'a', mode: 0o600 });
  if (!outputPath) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (!summaryPath) process.stdout.write(`${markdown}\n`);
}

export function main(argv = process.argv.slice(2), root = process.cwd()) {
  let args = {};
  let report;
  try {
    args = parseArgs(argv);
    report = runPilot(args, root);
  } catch (error) {
    report = preflightFailure(args.base ?? null, args.head ?? null, 'preflight-or-runner-failure', error?.message ?? String(error));
  }
  writeOutputs(report, args);
  return report;
}

if (import.meta.url === `file://${process.argv[1]}`) main();
