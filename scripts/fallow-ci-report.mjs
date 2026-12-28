import { execFileSync } from 'node:child_process';
import console from 'node:console';
import { randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

const expectedFallowVersion = '4.0.1';
const count = value => Number.isSafeInteger(value) && value >= 0;
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const fullSha = /^[0-9a-f]{40}$/;
const complexityRules = new Set([
  'high-cyclomatic-complexity', 'high-cognitive-complexity', 'high-crap-score', 'long-file',
]);
const attributionCounts = [
  'dead_code_introduced', 'dead_code_inherited',
  'complexity_introduced', 'complexity_inherited', 'complexity_worsened',
  'duplication_introduced', 'duplication_inherited', 'duplication_demoted',
  'styling_introduced', 'styling_inherited', 'diff_risk_introduced',
];

function matchesHead(value, head) {
  return typeof value === 'string' && /^[0-9a-f]{7,40}$/.test(value) && head.startsWith(value);
}

function isValidFinding(finding) {
  return record(finding) && typeof finding.rule === 'string'
    && typeof finding.severity === 'string' && record(finding.location)
    && typeof finding.location.path === 'string' && record(finding.details);
}

function hasValidFindingSection(section) {
  return record(section) && Array.isArray(section.findings) && section.findings.every(isValidFinding);
}

function hasRequiredHealthSections(health, stylingMode) {
  return hasValidFindingSection(health) && Array.isArray(health.sections)
    && health.sections.includes('complexity') && health.sections.includes('vital-signs')
    && (stylingMode === 'disabled' || health.sections.includes('css'));
}

function hasRequiredSections(report, stylingMode) {
  return (stylingMode === 'enabled' || stylingMode === 'disabled')
    && hasValidFindingSection(report.dead_code)
    && hasValidFindingSection(report.architecture)
    && hasValidFindingSection(report.duplication)
    && hasRequiredHealthSections(report.health, stylingMode);
}

function hasValidAttribution(attribution) {
  return record(attribution) && attribution.gate === 'new-only'
    && attributionCounts.every(key => count(attribution[key]));
}

function isExpectedFallowAudit(report, expectedVersion) {
  return record(report) && expectedVersion === expectedFallowVersion && report.version === expectedVersion
    && report.kind === 'audit' && report.command === 'audit'
    && report.protocol_version === 1 && report.schema_version === 1;
}

function hasValidAuditScope(report, base, head) {
  const validBaseSnapshot = report.base_snapshot_skipped === undefined || report.base_snapshot_skipped === false;
  return report.base_ref === base && matchesHead(report.head_sha, head) && validBaseSnapshot;
}

function hasValidAuditOutcome(report) {
  return ['pass', 'warn', 'fail'].includes(report.verdict)
    && Number.isSafeInteger(report.changed_files_count) && report.changed_files_count > 0
    && Number.isSafeInteger(report.exit_code) && [0, 1].includes(report.exit_code);
}

function hasValidReportMetadata(report) {
  return record(report.summary) && Number.isFinite(report.elapsed_ms) && report.elapsed_ms >= 0
    && record(report.type_aware) && typeof report.type_aware.enabled === 'boolean';
}

function hasNoSkippedAnalyses(report) {
  return report.skipped === undefined || (Array.isArray(report.skipped) && report.skipped.length === 0);
}

function hasValidAuditEnvelope(report, base, head, expectedVersion, stylingMode) {
  if (!isExpectedFallowAudit(report, expectedVersion)) return false;
  return hasValidAuditScope(report, base, head)
    && hasValidAuditOutcome(report)
    && hasValidReportMetadata(report)
    && hasNoSkippedAnalyses(report)
    && hasValidAttribution(report.attribution)
    && hasRequiredSections(report, stylingMode);
}

function isGateOutcome(outcome) {
  return record(outcome) && ['pass', 'warn', 'fail', 'skipped'].includes(outcome.status)
    && typeof outcome.enforced === 'boolean';
}

function hasValidGateMap(gates) {
  return record(gates) && Object.keys(gates).length > 0 && Object.values(gates).every(isGateOutcome);
}

function hasAdditionalEnforcedFailure(gates) {
  return Object.entries(gates).some(([key, outcome]) => key !== 'audit-verdict'
    && outcome.enforced && (outcome.status === 'fail' || outcome.status === 'skipped'));
}

function hasConsistentGates(report, status) {
  const gates = report.gate_outcomes;
  if (!hasValidGateMap(gates)) return false;
  const verdictGate = gates['audit-verdict'];
  return status === report.exit_code && status === (report.verdict === 'fail' ? 1 : 0)
    && verdictGate?.status === report.verdict && verdictGate?.enforced === true
    && !hasAdditionalEnforcedFailure(gates);
}

function diagnosticsState(diagnostics) {
  if (diagnostics === undefined) return 'valid';
  if (!Array.isArray(diagnostics)) return 'invalid';
  for (const diagnostic of diagnostics) {
    if (!record(diagnostic)
      || (diagnostic.degrades_analysis !== undefined && typeof diagnostic.degrades_analysis !== 'boolean')) return 'invalid';
    if (diagnostic.degrades_analysis === true) return 'degraded';
  }
  return 'valid';
}

export function classifyAudit(report, status, base, head, expectedVersion, stylingMode = 'enabled') {
  const error = reason => ({ label: 'Audit execution error', reason, exit: 2 });
  if (status !== 0 && status !== 1) return error('Fallow exited with status ' + (Number.isSafeInteger(status) ? status : 'unknown') + '.');
  if (!fullSha.test(base) || !fullSha.test(head)) return error('Invalid comparison SHA.');
  if (!hasValidAuditEnvelope(report, base, head, expectedVersion, stylingMode)) {
    return error('Invalid or incomplete Fallow 4.0.1 audit JSON.');
  }
  const diagnosticState = diagnosticsState(report.workspace_diagnostics);
  if (diagnosticState === 'invalid') return error('Missing or invalid analysis diagnostics.');
  if (diagnosticState === 'degraded') return error('Fallow reported degraded analysis; the audit is unverified.');
  if (!hasConsistentGates(report, status)) return error('Fallow exit status or analysis gates disagree with the audit verdict.');
  return {
    label: { pass: 'Clean', warn: 'Warnings', fail: 'Introduced findings' }[report.verdict],
    reason: {
      pass: 'No counted findings in the audited scope.',
      warn: 'Advisory warnings require review.',
      fail: 'Introduced findings require review (advisory, not a merge gate).',
    }[report.verdict],
    exit: 0,
    rawReport: report,
    report: normalizeAudit(report, stylingMode),
  };
}

const list = value => Array.isArray(value) ? value : [];
const maxExamples = 10;
const maxArtifactFindings = 200;

// Encode punctuation and control characters so PR-controlled text cannot inject
// Markdown structure or GitHub workflow commands into summaries or artifacts.
function displayIdentifier(value) {
  if (typeof value !== 'string' || !value) return 'unknown';
  return value.slice(0, 160).replace(/[^A-Za-z0-9_./ -]/gu,
    character => '\\u{' + character.codePointAt(0).toString(16) + '}');
}

function location(file, line) {
  return { path: displayIdentifier(file), line: count(line) ? line : null };
}

function formatLocation(value) {
  return '`' + value.path + (value.line === null ? '' : ':' + value.line) + '`';
}

function findingSeverity(finding, details) {
  if (typeof finding?.severity === 'string') return displayIdentifier(finding.severity);
  if (typeof details?.effective_severity === 'string') return displayIdentifier(details.effective_severity);
  return null;
}

function v4ComplexityIdentity(finding) {
  const details = record(finding.details) ? finding.details : {};
  const worsened = details.attribution === 'worsened';
  if (!complexityRules.has(finding.rule) || (details.introduced !== true && !worsened)) return null;
  return {
    kind: 'complexity', attribution: worsened ? 'worsened' : 'introduced',
    rule: displayIdentifier(finding.rule), name: displayIdentifier(details.name ?? finding.rule),
    ...location(finding.location.path ?? details.path, finding.location.line ?? details.line),
    severity: findingSeverity(finding, details),
  };
}

function v4DuplicationIdentity(finding) {
  const details = finding.details;
  if (finding.rule !== 'code-duplication' || details?.introduced !== true) return null;
  const instances = list(details.instances).filter(instance => typeof instance?.file === 'string').slice(0, 2);
  if (!instances.length) return null;
  return {
    kind: 'duplication', attribution: 'introduced',
    locations: instances.map(instance => location(instance.file, instance.start_line)),
    severity: findingSeverity(finding, details),
  };
}

function v4CodeIdentity(finding, kind) {
  const details = record(finding.details) ? finding.details : {};
  const introduced = kind === 'architecture'
    ? finding.introduced === true || details.introduced === true
    : details.introduced === true;
  if (!introduced) return null;
  const file = finding.location.path ?? details.path;
  if (typeof file !== 'string') return null;
  return {
    kind, attribution: 'introduced', rule: displayIdentifier(finding.rule),
    ...location(file, finding.location.line ?? details.line),
    severity: findingSeverity(finding, details),
  };
}

function architectureCounts(report) {
  const findings = list(report.architecture?.findings);
  const introduced = findings.filter(finding => finding.introduced === true || finding.details?.introduced === true).length;
  const inherited = findings.filter(finding => finding.introduced === false || finding.details?.introduced === false).length;
  return { introduced, inherited };
}

function findingIdentities(report) {
  const findings = [];
  for (const finding of report.health.findings) {
    const identity = v4ComplexityIdentity(finding);
    if (identity) findings.push(identity);
  }
  for (const finding of report.duplication.findings) {
    const identity = v4DuplicationIdentity(finding);
    if (identity) findings.push(identity);
  }
  for (const finding of report.dead_code.findings) {
    const identity = v4CodeIdentity(finding, 'dead_code');
    if (identity) findings.push(identity);
  }
  for (const finding of report.architecture.findings) {
    const identity = v4CodeIdentity(finding, 'architecture');
    if (identity) findings.push(identity);
  }
  return findings;
}

function normalizeAudit(report, stylingMode) {
  const architecture = architectureCounts(report);
  return {
    version: report.version,
    adapter: 'fallow-4.0.1-protocol-1-schema-1',
    source_protocol_version: report.protocol_version,
    source_schema_version: report.schema_version,
    styling_mode: stylingMode,
    verdict: report.verdict,
    changed_files_count: report.changed_files_count,
    base_ref: report.base_ref,
    head_sha: report.head_sha,
    attribution: {
      ...report.attribution,
      architecture_introduced: architecture.introduced,
      architecture_inherited: architecture.inherited,
    },
    findings: findingIdentities(report),
  };
}

function formatFinding(finding) {
  switch (finding.kind) {
    case 'complexity':
      return (finding.attribution === 'worsened' ? 'Worsened' : 'Introduced')
        + ' complexity (`' + finding.rule + '`): ' + formatLocation(finding) + ' — `' + finding.name + '`';
    case 'duplication':
      return 'Introduced duplication: ' + finding.locations.map(formatLocation).join(' and ');
    case 'dead_code':
      return 'Introduced dead code (`' + finding.rule + '`): ' + formatLocation(finding);
    case 'architecture':
      return 'Introduced architecture (`' + finding.rule + '`): ' + formatLocation(finding);
  }
}

export function artifactReport(result, base, head) {
  const { report } = result;
  if (!report) throw new Error('Cannot retain an invalid audit.');
  const findings = report.findings.slice(0, maxArtifactFindings);
  return {
    kind: 'fallow-ci-audit-summary', schema_version: 2,
    adapter: report.adapter,
    source_protocol_version: report.source_protocol_version,
    source_schema_version: report.source_schema_version,
    styling_mode: report.styling_mode,
    fallow_version: report.version,
    verdict: report.verdict,
    base_ref: base,
    head_sha: head,
    changed_files_count: report.changed_files_count,
    attribution: Object.fromEntries([...attributionCounts, 'architecture_introduced', 'architecture_inherited']
      .map(key => [key, report.attribution[key]])),
    findings,
    findings_truncated: report.findings.length > maxArtifactFindings,
  };
}

export function summarize(result) {
  const lines = ['## Fallow: ' + result.label, '', result.reason];
  if (result.report) {
    const { attribution, changed_files_count } = result.report;
    lines.push('', 'Changed files: ' + changed_files_count, '',
      '| Analysis | Introduced | Inherited |', '| --- | ---: | ---: |');
    for (const [key, label] of [
      ['dead_code', 'Dead code'], ['architecture', 'Architecture'],
      ['complexity', 'Complexity'], ['duplication', 'Duplication'], ['styling', 'Styling'],
    ]) {
      lines.push('| ' + label + ' | ' + attribution[key + '_introduced'] + ' | ' + attribution[key + '_inherited'] + ' |');
    }
    if (count(attribution.complexity_worsened)) lines.push('', 'Worsened complexity: ' + attribution.complexity_worsened);
    if (count(attribution.diff_risk_introduced)) lines.push('', 'Introduced diff risks: ' + attribution.diff_risk_introduced);
    const examples = result.report.findings.slice(0, maxExamples).map(finding => '- ' + formatFinding(finding));
    if (examples.length) lines.push('', 'Examples of introduced or worsened findings (up to 10):', '', ...examples);
    lines.push('', 'See the audit log for the complete raw Fallow report and the CI artifact for bounded structured finding identities.');
  }
  return lines.join('\n') + '\n';
}

function hasUniqueHead(prefix, expected) {
  if (prefix === expected) return true;
  try {
    const matches = execFileSync('git', ['rev-parse', '--disambiguate=' + prefix],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return matches === expected;
  } catch {
    return false;
  }
}

function logSummary(summary) {
  console.log(summary);
  if (!process.env.GITHUB_STEP_SUMMARY) return;
  try {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  } catch {
    console.log('::warning::Could not write Fallow job summary; verdict preserved in the audit log.');
  }
}

function logProtected(value) {
  const token = randomUUID();
  console.log('::stop-commands::' + token);
  try {
    console.log(value);
  } finally {
    console.log('::' + token + '::');
  }
}

function validatedResult(file, status, base, head, expectedVersion, stylingMode) {
  let report;
  try { report = JSON.parse(readFileSync(file, 'utf8')); } catch { /* classify incomplete output */ }
  const result = classifyAudit(report, /^\d+$/.test(status ?? '') ? Number(status) : 2, base, head, expectedVersion, stylingMode);
  if (result.report && !hasUniqueHead(result.report.head_sha, head)) {
    return { label: 'Audit execution error', reason: 'Reported head SHA does not uniquely resolve to the expected commit.', exit: 2 };
  }
  return result;
}

function retainArtifact(result, artifact, base, head) {
  if (!result.report || !artifact) return result;
  try {
    writeFileSync(artifact, JSON.stringify(artifactReport(result, base, head), null, 2) + '\n', {
      mode: 0o600, flag: 'wx',
    });
    return result;
  } catch {
    return { label: 'Audit execution error', reason: 'Cannot retain validated audit report.', exit: 2 };
  }
}

function logDiagnostics(file) {
  if (!file) return true;
  try {
    const diagnostics = readFileSync(file, 'utf8');
    if (diagnostics) logProtected(diagnostics);
    return true;
  } catch {
    return false;
  }
}

function main() {
  const [file, status, base, head, artifact, diagnostics, expectedVersion, stylingMode = 'enabled'] = process.argv.slice(2);
  const result = logDiagnostics(diagnostics)
    ? retainArtifact(validatedResult(file, status, base, head, expectedVersion, stylingMode), artifact, base, head)
    : { label: 'Audit execution error', reason: 'Cannot read audit diagnostics.', exit: 2 };
  logSummary(summarize(result));
  if (result.rawReport) logProtected(JSON.stringify(result.rawReport, null, 2));
  if (result.exit) console.log('::error::' + result.reason);
  else if (result.label !== 'Clean') console.log('::warning::Fallow ' + result.label + '. Review the audit report.');
  process.exitCode = result.exit;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
