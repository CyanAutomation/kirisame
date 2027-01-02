import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { buildPilotReport, parseArgs, runCandidateAudit, samePolicyAuditArgs, validateAuditOutput } from './fallow-shadow.mjs';
import { finalizePilotArtifact, machineResult } from './fallow-shadow-finalize.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const fallow430 = join(repoRoot, 'tools/fallow-shadow/node_modules/.bin/fallow');
const fallow401 = join(repoRoot, 'node_modules/.bin/fallow');

const base = 'a'.repeat(40);
const head = 'b'.repeat(40);

function complexityFinding({
  rule = 'high-cyclomatic-complexity',
  path = 'src/worker.ts',
  name = 'handleRequest',
  line = 12,
  cyclomatic = 16,
  cognitive = 3,
  maxCyclomatic = 15,
  maxCognitive = 12,
  attribution = 'introduced',
  coverageSource,
  gateExemption,
  worsenedMetrics = [],
} = {}) {
  return {
    rule,
    finding_id: `${path}:${name}:${rule}`,
    location: { path, line },
    severity: 'high',
    details: {
      path,
      name,
      line,
      cyclomatic,
      cognitive,
      exceeded: rule === 'high-crap-score' ? 'crap' : 'cyclomatic',
      severity: 'high',
      effective_severity: 'error',
      max_cyclomatic: maxCyclomatic,
      max_cognitive: maxCognitive,
      coverage_source: coverageSource,
      attribution,
      gate_exemption: gateExemption,
      worsened_metrics: worsenedMetrics,
    },
  };
}

function audit({ version = '4.3.0', findings = [], overrides = {} } = {}) {
  return {
    kind: 'audit',
    protocol_version: 1,
    schema_version: 1,
    version,
    command: 'audit',
    verdict: 'pass',
    changed_files_count: 1,
    base_ref: base,
    head_sha: head,
    exit_code: 0,
    health: { findings },
    gate_outcomes: { 'audit-verdict': { status: 'pass', enforced: true } },
    ...overrides,
  };
}

function run(output = audit(), status = 0, diagnostics = '') {
  return { output: JSON.stringify(output), status, diagnostics };
}

function runCommand(command, args, cwd) {
  const result = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, FALLOW_TELEMETRY: 'off' },
    maxBuffer: 12 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  return { status: result.status, output: result.stdout, diagnostics: result.stderr };
}

function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
}

function put(root, path, content) {
  const target = join(root, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
}

function initFixture(t, initialFiles, config = null) {
  const root = mkdtempSync(join(tmpdir(), 'kirisame-fallow-shadow-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-b', 'main', root], { stdio: 'ignore' });
  git(root, 'config', 'user.name', 'Fallow shadow fixture');
  git(root, 'config', 'user.email', 'fallow-shadow-fixture@example.invalid');
  put(root, 'package.json', JSON.stringify({ name: 'fallow-shadow-fixture', private: true, type: 'module', main: 'src/index.ts' }));
  put(root, '.fallowrc.jsonc', JSON.stringify(config ?? {
    minimumVersion: '4.3.0',
    entry: ['src/index.ts'],
    health: { maxCyclomatic: 20, maxCognitive: 15, maxCrap: 30 },
    audit: { worsened: 'error', gateTestFiles: false },
    rules: {
      'high-cyclomatic-complexity': 'error',
      'high-cognitive-complexity': 'error',
      'high-crap-score': 'error',
      'added-suppression': 'warn',
      'weakened-test': 'warn',
    },
  }));
  for (const [path, content] of Object.entries(initialFiles)) put(root, path, content);
  git(root, 'add', '.');
  git(root, 'commit', '-m', 'base fixture');
  return { root, base: git(root, 'rev-parse', 'HEAD') };
}

function commitHead(root, changedFiles, message = 'head fixture') {
  for (const [path, content] of Object.entries(changedFiles)) put(root, path, content);
  git(root, 'add', '.');
  git(root, 'commit', '-m', message);
  return git(root, 'rev-parse', 'HEAD');
}

function runAudit(root, base, extra = [], binary = fallow430) {
  return runCommand(binary, ['audit', '--base', base, '--gate', 'new-only', '--format', 'json', '--quiet', ...extra], root);
}

function switchCases(name, count) {
  const cases = Array.from({ length: count }, (_, i) => `    case ${i}: return ${i};`).join('\n');
  return `export function ${name}(value: number): number {\n  switch (value) {\n${cases}\n    default: return -1;\n  }\n}\n`;
}

test('accepts only an exact, complete Fallow audit envelope', () => {
  const checked = validateAuditOutput(run(), {
    expectedVersion: '4.3.0',
    expectedBase: base,
    expectedHead: head,
  });
  assert.equal(checked.state, 'verified');

  for (const [label, badOutput, options] of [
    ['wrong version', audit({ version: '4.2.0' }), {}],
    ['wrong schema', audit({ overrides: { schema_version: 2 } }), {}],
    ['wrong base', audit({ overrides: { base_ref: 'c'.repeat(40) } }), {}],
    ['wrong head', audit({ overrides: { head_sha: 'd'.repeat(40) } }), {}],
    ['unknown verdict', audit({ overrides: { verdict: 'unknown' } }), {}],
    ['missing verdict', audit({ overrides: { verdict: undefined } }), {}],
    ['missing verdict gate', audit({ overrides: { gate_outcomes: undefined } }), {}],
    ['unknown verdict gate status', audit({ overrides: { gate_outcomes: { 'audit-verdict': { status: 'unknown', enforced: true } } } }), {}],
    ['skipped verdict gate', audit({ overrides: { gate_outcomes: { 'audit-verdict': { status: 'skipped', enforced: false } } } }), {}],
    ['malformed verdict gate enforcement', audit({ overrides: { gate_outcomes: { 'audit-verdict': { status: 'pass', enforced: 'false' } } } }), {}],
    ['unknown unrelated gate', audit({ overrides: { gate_outcomes: {
      'audit-verdict': { status: 'pass', enforced: true }, 'unknown-gate': { status: 'mystery', enforced: false },
    } } }), {}],
    ['malformed unrelated gate', audit({ overrides: { gate_outcomes: {
      'audit-verdict': { status: 'pass', enforced: true }, 'extra-gate': { status: 'warn' },
    } } }), {}],
    ['no changed files', audit({ overrides: { changed_files_count: 0 } }), {}],
    ['health skipped', audit({ overrides: { skipped: [{ analysis: 'health', reason: 'fixture' }], health: undefined } }), {}],
    ['malformed skipped analysis', audit({ overrides: { skipped: [{ analysis: 'unknown', reason: 'off-by-config' }] } }), {}],
    ['malformed workspace diagnostics', audit({ overrides: { workspace_diagnostics: {} } }), {}],
    ['failed scope request', audit({ overrides: { request_outcomes: { 'diff-filter': { status: 'not-applied', affects: 'scope', requested: 'fixture' } } } }), {}],
    ['degraded source', audit({ overrides: { workspace_diagnostics: [{ kind: 'source-parse-degraded', path: 'src/worker.ts' }] } }), {}],
    ['unread source', audit({ overrides: { workspace_diagnostics: [{ kind: 'source-read-failure', path: 'src/worker.ts' }] } }), {}],
    ['skipped large source', audit({ overrides: { workspace_diagnostics: [{ kind: 'skipped-large-file', path: 'src/worker.ts' }] } }), {}],
    ['skipped coverage', audit({ overrides: { workspace_diagnostics: [{ kind: 'coverage-input-skipped', path: 'coverage-final.json' }] } }), {}],
    ['degraded coverage', audit({ overrides: { workspace_diagnostics: [{ kind: 'coverage-degraded', path: 'coverage-final.json' }] } }), {}],
    ['unmatched entry', audit({ overrides: { workspace_diagnostics: [{ kind: 'entry-pattern-unmatched', pattern: 'src/missing.ts' }] } }), {}],
  ]) {
    const result = validateAuditOutput(run(badOutput), {
      expectedVersion: '4.3.0',
      expectedBase: base,
      expectedHead: head,
      ...options,
    });
    assert.notEqual(result.state, 'verified', label);
  }

  assert.equal(validateAuditOutput(run(audit()), {
    expectedVersion: '4.3.0', expectedBase: base, expectedHead: head, requiredGates: ['guardrail-weakening'],
  }).state, 'unverified', 'a requested guardrail must be present in machine output');
  assert.equal(validateAuditOutput(run(audit({ overrides: { gate_outcomes: {
    'audit-verdict': { status: 'pass', enforced: true },
    'guardrail-weakening': { status: 'skipped', enforced: false },
  } } })), {
    expectedVersion: '4.3.0', expectedBase: base, expectedHead: head, requiredGates: ['guardrail-weakening'],
  }).state, 'unverified', 'a skipped guardrail is not an observed pass');
  const failedGate = validateAuditOutput(run(audit({ overrides: { gate_outcomes: {
    'audit-verdict': { status: 'pass', enforced: true },
    'guardrail-weakening': { status: 'failed', enforced: false },
  } } })), {
    expectedVersion: '4.3.0', expectedBase: base, expectedHead: head, requiredGates: ['guardrail-weakening'],
  });
  assert.equal(failedGate.state, 'unverified', 'an unknown failure label cannot count as an observed gate outcome');
  const failedGateReport = buildPilotReport({
    baseSha: base,
    headSha: head,
    changedPaths: ['src/worker.ts'],
    current401: { state: 'verified', report: audit({ version: '4.0.1' }) },
    samePolicy430: { state: 'verified', report: audit() },
    candidate430: { state: 'not-applicable', reason: 'no-production-typescript-change' },
    guardrails430: failedGate,
    baselineGrowthNotApplicable: true,
  });
  assert.equal(failedGateReport.overall_state, 'unverified');
  const invalidGateStatusReport = buildPilotReport({
    baseSha: base,
    headSha: head,
    changedPaths: ['package-lock.json'],
    current401: { state: 'verified', report: audit({ version: '4.0.1' }) },
    samePolicy430: { state: 'verified', report: audit() },
    candidate430: { state: 'not-applicable', reason: 'no-production-typescript-change' },
    guardrails430: { state: 'verified', report: audit({ overrides: { gate_outcomes: {
      'audit-verdict': { status: 'pass', enforced: true },
      'guardrail-weakening': { status: 'failed', enforced: false },
    } } }) },
    baselineGrowthNotApplicable: true,
  });
  assert.equal(invalidGateStatusReport.overall_state, 'unverified');
});

test('parseArgs rejects missing, flag-shaped, and duplicate argument values before execution', () => {
  assert.deepEqual(parseArgs(['--base', base, '--head', head, '--report', 'report.json']), {
    base, head, report: 'report.json',
  });
  for (const argv of [
    [],
    ['--base'],
    ['--base', '--head', head],
    ['--base', base, '--head'],
    ['--base', base, '--head', '--report', 'report.json'],
    ['--base', base, '--base', head, '--head', head],
    ['--base', base, '--head', head, '--report'],
    ['--base', base, '--head', head, '--report', 'one.json', '--report', 'two.json'],
    ['--base', base, '--head', head, '--summary', '--unknown'],
  ]) assert.throws(() => parseArgs(argv), Error, JSON.stringify(argv));
});

test('records malformed output and runtime errors as failures, never clean reports', () => {
  assert.equal(validateAuditOutput({ output: '{', status: 0, diagnostics: '' }, {
    expectedVersion: '4.3.0', expectedBase: base, expectedHead: head,
  }).state, 'failed');
  assert.equal(validateAuditOutput(run(audit(), 2, 'CLI execution error'), {
    expectedVersion: '4.3.0', expectedBase: base, expectedHead: head,
  }).state, 'failed');
  assert.equal(validateAuditOutput(run({ error: true, message: 'invalid rule pack', exit_code: 2 }, 2), {
    expectedVersion: '4.3.0', expectedBase: base, expectedHead: head,
  }).reason, 'cli-json-error');
});

test('reports stricter-policy new and worsened production complexity while inherited and advisory findings stay visible', () => {
  const current = audit({ version: '4.0.1' });
  const samePolicy = audit();
  const candidate = audit({ findings: [
    complexityFinding({ attribution: 'introduced' }),
    complexityFinding({ name: 'worsened', line: 30, cyclomatic: 22, attribution: 'worsened', worsenedMetrics: [{ metric: 'cyclomatic', before: 21, after: 22 }] }),
    complexityFinding({ name: 'legacy', line: 50, cyclomatic: 16, attribution: 'inherited' }),
    complexityFinding({ name: 'testCase', path: 'tests/worker.test.ts', line: 8, gateExemption: 'test-file' }),
    complexityFinding({ rule: 'high-crap-score', name: 'estimated-risk', path: 'src/worker.ts', line: 70, attribution: 'introduced', coverageSource: 'estimated' }),
    complexityFinding({ rule: 'high-crap-score', name: 'measured-risk', path: 'src/worker.ts', line: 90, attribution: 'introduced', coverageSource: 'istanbul' }),
    { rule: 'css-selector-complexity', location: { path: 'src/style.css', line: 2 }, severity: 'warn', details: { confidence: 'low' } },
  ] });

  const report = buildPilotReport({
    baseSha: base,
    headSha: head,
    changedPaths: ['src/worker.ts', 'tests/worker.test.ts', 'src/style.css'],
    current401: { state: 'verified', report: current },
    samePolicy430: { state: 'verified', report: samePolicy },
    candidate430: { state: 'verified', report: candidate },
    guardrails430: { state: 'verified', report: audit() },
  });

  assert.equal(report.candidate.would_block.length, 2);
  assert.deepEqual(report.candidate.findings.map((item) => item.attribution), [
    'introduced', 'worsened', 'inherited', 'introduced', 'introduced', 'introduced', 'unclassified',
  ]);
  assert.equal(report.candidate.findings.find((item) => item.name === 'testCase').disposition, 'advisory-test-only');
  assert.equal(report.candidate.findings.find((item) => item.name === 'estimated-risk').disposition, 'advisory-estimated-crap');
  assert.equal(report.candidate.findings.find((item) => item.name === 'measured-risk').disposition, 'advisory-no-comparable-coverage');
  assert.equal(report.candidate.findings.find((item) => item.rule === 'css-selector-complexity').disposition, 'advisory-low-confidence');
  const comparable = buildPilotReport({
    baseSha: base,
    headSha: head,
    changedPaths: ['src/worker.ts'],
    current401: { state: 'verified', report: current },
    samePolicy430: { state: 'verified', report: samePolicy },
    candidate430: { state: 'verified', report: audit({ findings: [complexityFinding({ rule: 'high-crap-score', coverageSource: 'istanbul' })] }) },
    guardrails430: { state: 'verified', report: audit() },
    measuredCrapComparable: true,
  });
  assert.equal(comparable.candidate.would_block.length, 1);
});

test('labels a lockfile-only change outside the production complexity scope', () => {
  const report = buildPilotReport({
    baseSha: base,
    headSha: head,
    changedPaths: ['package.json', 'package-lock.json'],
    current401: { state: 'verified', report: audit({ version: '4.0.1' }) },
    samePolicy430: { state: 'verified', report: audit() },
    candidate430: { state: 'verified', report: audit() },
    guardrails430: { state: 'verified', report: audit() },
  });
  assert.equal(report.scope.status, 'no-production-typescript-change');
  assert.equal(report.scope.productionTypeScriptFiles.length, 0);
});

test('keeps absent live baseline growth explicitly not applicable', () => {
  const report = buildPilotReport({
    baseSha: base,
    headSha: head,
    changedPaths: ['src/worker.ts'],
    current401: { state: 'verified', report: audit({ version: '4.0.1' }) },
    samePolicy430: { state: 'verified', report: audit() },
    candidate430: { state: 'verified', report: audit() },
    guardrails430: { state: 'verified', report: audit({ overrides: { gate_outcomes: { 'guardrail-weakening': { status: 'pass', enforced: true } } } }) },
    baselineGrowthNotApplicable: true,
  });
  assert.equal(report.guardrails.baselineGrowth.state, 'not-applicable');
  assert.equal(report.overall_state, 'observed');
  const removedOnHead = buildPilotReport({
    baseSha: base,
    headSha: head,
    changedPaths: ['.fallowrc.jsonc'],
    current401: { state: 'verified', report: audit({ version: '4.0.1' }) },
    samePolicy430: { state: 'verified', report: audit() },
    candidate430: { state: 'not-applicable', reason: 'no-production-typescript-change' },
    guardrails430: { state: 'verified', report: audit({ overrides: { gate_outcomes: { 'guardrail-weakening': { status: 'fail', enforced: true } } } }) },
    baselineConfigState: 'removed-or-disabled-at-head',
  });
  assert.equal(removedOnHead.guardrails.baselineGrowth.state, 'unverified');
  assert.equal(removedOnHead.overall_state, 'unverified');
});

test('fails closed when a partial observed artifact has any unsuccessful workflow prerequisite', () => {
  const observed = buildPilotReport({
    baseSha: base,
    headSha: head,
    changedPaths: ['src/worker.ts'],
    current401: { state: 'verified', report: audit({ version: '4.0.1' }) },
    samePolicy430: { state: 'verified', report: audit() },
    candidate430: { state: 'verified', report: audit() },
    guardrails430: { state: 'verified', report: audit({ overrides: { gate_outcomes: { 'guardrail-weakening': { status: 'pass', enforced: true } } } }) },
  });
  observed.regressionFixtures = { state: 'success' };
  const result = finalizePilotArtifact(observed, { install: 'success', regression: 'failure', report: 'success' });
  assert.equal(result.overall_state, 'unverified');
  assert.deepEqual(result.execution.outcomes, { install: 'success', regression: 'failure', report: 'success' });
  assert.equal(result.execution.reason, 'workflow-step-failed');
});

test('finalizer rewrites partial evidence and emits a bounded machine-readable result', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'fallow-finalizer-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const artifact = join(directory, 'report.json');
  const summary = join(directory, 'summary.md');
  writeFileSync(artifact, JSON.stringify({ kind: 'fallow-4.3-shadow-pilot', schema_version: 1, overall_state: 'observed' }));
  const result = spawnSync(process.execPath, [
    join(repoRoot, 'scripts/fallow-shadow-finalize.mjs'), artifact, 'success', 'failure', 'success', summary,
  ], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const line = result.stdout.trim();
  assert.match(line, /^FALLOW_SHADOW_RESULT=/);
  const machine = JSON.parse(line.slice('FALLOW_SHADOW_RESULT='.length));
  const finalized = JSON.parse(readFileSync(artifact, 'utf8'));
  assert.equal(machine.overall_state, 'unverified');
  assert.equal(machine.execution.outcomes.regression, 'failure');
  assert.equal(finalized.overall_state, 'unverified');
  assert.match(readFileSync(summary, 'utf8'), /UNVERIFIED/);
  assert.ok(!line.includes(directory), 'hosted machine output does not expose artifact paths');
});

test('finalizer explains skipped fixtures as not run when pinned install fails', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'fallow-install-failure-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const artifact = join(directory, 'report.json');
  const summary = join(directory, 'summary.md');
  const result = spawnSync(process.execPath, [
    join(repoRoot, 'scripts/fallow-shadow-finalize.mjs'), artifact, 'failure', 'skipped', 'skipped', summary,
  ], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const machine = JSON.parse(result.stdout.trim().slice('FALLOW_SHADOW_RESULT='.length));
  assert.equal(machine.overall_state, 'unverified');
  assert.deepEqual(machine.execution.outcomes, { install: 'failure', regression: 'skipped', report: 'skipped' });
  const text = readFileSync(summary, 'utf8');
  assert.match(text, /Regression fixtures: not run because pinned tool installation failed/);
  assert.doesNotMatch(text, /fixtures did not pass/);
});

test('machine result projects a complete report without changing verdicts or enforcement', () => {
  const report = finalizePilotArtifact({
    kind: 'fallow-4.3-shadow-pilot',
    schema_version: 1,
    overall_state: 'observed',
    base_sha: base,
    head_sha: head,
    runs: {
      current401: { state: 'verified', verdict: 'fail' },
      samePolicy430: { state: 'verified', verdict: 'fail' },
      candidate430: { state: 'not-applicable' },
      guardrails430: { state: 'verified', verdict: 'fail' },
    },
    candidate: { state: 'not-applicable', would_block: [] },
    guardrails: {
      weakening: { state: 'pass', enforced: true },
      baselineGrowth: { state: 'not-applicable' },
    },
    regressionFixtures: { state: 'success' },
  }, { install: 'success', regression: 'success', report: 'success' });

  assert.deepEqual(machineResult(report), {
    kind: 'fallow-4.3-shadow-pilot',
    schema_version: 1,
    overall_state: 'observed',
    base_sha: base,
    head_sha: head,
    audit: {
      current401: { state: 'verified', verdict: 'fail' },
      samePolicy430: { state: 'verified', verdict: 'fail' },
      candidate430: { state: 'not-applicable', verdict: null },
      guardrails430: { state: 'verified', verdict: 'fail' },
    },
    candidate_state: 'not-applicable',
    candidate_would_block: 0,
    guardrails: {
      weakening: 'pass', weakening_enforced: true,
      baseline_growth: 'not-applicable', baseline_growth_enforced: null,
    },
    execution: { state: 'complete', outcomes: { install: 'success', regression: 'success', report: 'success' } },
    regression_fixtures: 'success',
  });
});

test('same-policy runner keeps the advisory workflow audit flags', () => {
  const advisory = readFileSync(join(repoRoot, '.github/workflows/fallow-advisory.yml'), 'utf8');
  const command = advisory.match(/npm run --silent fallow:audit -- --base "\$base" --gate new-only --format json --quiet/);
  assert.ok(command, 'existing workflow command is present');
  assert.deepEqual(samePolicyAuditArgs('BASE'), ['audit', '--base', 'BASE', '--gate', 'new-only', '--format', 'json', '--quiet']);
});

test('reports test-only and low-confidence findings as advisory unless current policy already blocks them', () => {
  const existing = audit({ findings: [
    complexityFinding({ rule: 'high-cyclomatic-complexity', path: 'tests/worker.test.ts', name: 'testComplexity', gateExemption: 'test-file' }),
    { rule: 'css-selector-complexity', location: { path: 'src/styles.css', line: 4 }, severity: 'error', details: { name: '.risky', confidence: 'low', effective_severity: 'error', attribution: 'introduced' } },
  ] });
  const candidate = audit({ findings: existing.health.findings });
  const report = buildPilotReport({
    baseSha: base,
    headSha: head,
    changedPaths: ['tests/worker.test.ts', 'src/styles.css'],
    current401: { state: 'verified', report: audit({ version: '4.0.1' }) },
    samePolicy430: { state: 'verified', report: existing },
    candidate430: { state: 'verified', report: candidate },
    guardrails430: { state: 'verified', report: audit() },
  });
  assert.equal(report.candidate.already_blocking.length, 2);
  assert.equal(report.candidate.would_block.length, 0);
  assert.equal(report.candidate.state, 'existing-policy-blocker-present');
});

test('the current and shadow entry points are separate, exact, signed binaries', () => {
  for (const [binary, version] of [[fallow401, '4.0.1'], [fallow430, '4.3.0']]) {
    const result = runCommand(binary, ['--version'], repoRoot);
    assert.equal(result.status, 0);
    assert.match(result.output, new RegExp(`^fallow ${version}\\n`));
    assert.match(result.output, /verified: yes/);
  }
  assert.equal(JSON.parse(readFileSync(join(repoRoot, 'tools/fallow-shadow/package.json'), 'utf8')).dependencies.fallow, '4.3.0');
  assert.equal(JSON.parse(readFileSync(join(repoRoot, 'tools/fallow-shadow/package-lock.json'), 'utf8')).packages['node_modules/fallow'].version, '4.3.0');
  assert.equal(JSON.parse(readFileSync(join(repoRoot, 'package-lock.json'), 'utf8')).packages['node_modules/fallow'].version, '4.0.1');
});

test('real v4.3 audit separates clean, new, worsened, inherited, and test-only complexity', (t) => {
  const baseFiles = {
    'src/index.ts': 'export const ok = true;\n',
    'src/complexity.ts': `${switchCases('worsened', 21)}\n${switchCases('inherited', 16)}`,
    'tests/worker.test.ts': 'export const testValue = true;\n',
  };
  const { root, base } = initFixture(t, baseFiles);
  const head = commitHead(root, {
    'src/complexity.ts': `${switchCases('worsened', 22)}\n${switchCases('inherited', 16)}// documentation-only edit\n`,
    'src/new.ts': switchCases('introduced', 16),
    'tests/worker.test.ts': switchCases('testOnly', 17),
    'README.md': 'changed to make the clean fixture a real changeset\n',
  });

  const samePolicy = runAudit(root, base, ['--only-analyses', 'health']);
  const candidateConfig = join(root, 'candidate-fallow.json');
  const parsedConfig = JSON.parse(readFileSync(join(root, '.fallowrc.jsonc'), 'utf8'));
  parsedConfig.health.maxCyclomatic = 15;
  parsedConfig.health.maxCognitive = 12;
  writeFileSync(candidateConfig, JSON.stringify(parsedConfig));
  const candidate = runAudit(root, base, ['--only-analyses', 'health', '--config', candidateConfig, '--worsened', 'error', '--no-gate-test-files', '--report-only']);
  const checkedSame = validateAuditOutput(samePolicy, { expectedVersion: '4.3.0', expectedBase: base, expectedHead: head });
  const checkedCandidate = validateAuditOutput(candidate, { expectedVersion: '4.3.0', expectedBase: base, expectedHead: head });
  assert.equal(checkedSame.state, 'verified', checkedSame.reason);
  assert.equal(checkedCandidate.state, 'verified', checkedCandidate.reason);

  const findings = checkedCandidate.report.health.findings.map((finding) => ({
    rule: finding.rule,
    name: finding.details?.name,
    path: finding.location?.path ?? finding.details?.path,
    attribution: finding.details?.attribution ?? finding.attribution,
    exemption: finding.details?.gate_exemption,
  }));
  assert.ok(findings.some((finding) => finding.name === 'introduced' && finding.attribution === 'introduced'));
  assert.ok(findings.some((finding) => finding.name === 'worsened' && finding.attribution === 'worsened'));
  assert.ok(findings.some((finding) => finding.name === 'inherited' && finding.attribution === 'inherited'));
  assert.ok(findings.some((finding) => finding.name === 'testOnly' && (finding.exemption === 'test-file' || finding.path.startsWith('tests/'))));
  assert.equal(JSON.parse(readFileSync(candidateConfig, 'utf8')).rules['high-crap-score'], 'error', 'candidate preserves existing rule severity');
  assert.equal(checkedCandidate.report.exit_code, 0, 'report-only candidate remains non-blocking while preserving the policy verdict in JSON');
  assert.ok(!checkedSame.report.health.findings.some((finding) => finding.details?.name === 'introduced' && finding.rule === 'high-cyclomatic-complexity'));
});

test('candidate audit uses a separate root-local config and preserves rule packs, attribution, and live config on failure', (t) => {
  const config = {
    minimumVersion: '4.3.0',
    entry: ['src/index.ts'],
    rulePacks: ['fallow-worker-rules.json'],
    health: { maxCyclomatic: 20, maxCognitive: 15, maxCrap: 30 },
    audit: { worsened: 'error', gateTestFiles: false },
    rules: { 'high-cyclomatic-complexity': 'error', 'high-cognitive-complexity': 'error', 'high-crap-score': 'error' },
  };
  const { root, base } = initFixture(t, {
    'src/index.ts': 'export const ok = true;\n',
    'fallow-worker-rules.json': readFileSync(join(repoRoot, 'fallow-worker-rules.json'), 'utf8'),
  }, config);
  const headSha = commitHead(root, { 'src/added.ts': switchCases('introduced', 16) });
  const liveConfigPath = join(root, '.fallowrc.jsonc');
  const liveConfig = readFileSync(liveConfigPath, 'utf8');
  const candidate = {
    config: {
      ...config,
      health: { ...config.health, maxCyclomatic: 15, maxCognitive: 12 },
      audit: { ...config.audit, worsened: 'error' },
    },
  };
  let candidatePath;
  const checked = runCandidateAudit(root, (extra) => {
    candidatePath = extra[extra.indexOf('--config') + 1];
    assert.ok(candidatePath);
    assert.notEqual(candidatePath, liveConfigPath);
    assert.equal(dirname(candidatePath), root, 'relative rule-pack paths keep the project root');
    assert.equal(readFileSync(liveConfigPath, 'utf8'), liveConfig, 'live config stays untouched while candidate runs');
    assert.deepEqual(JSON.parse(readFileSync(candidatePath, 'utf8')).rulePacks, ['fallow-worker-rules.json']);
    return validateAuditOutput(runAudit(root, base, extra), {
      expectedVersion: '4.3.0', expectedBase: base, expectedHead: headSha,
    });
  }, candidate);
  assert.equal(checked.state, 'verified', checked.reason);
  assert.ok(checked.report.health.findings.some((finding) => finding.details?.name === 'introduced'
    && finding.details?.attribution === 'introduced'), 'base attribution still works with --config');
  assert.equal(readFileSync(liveConfigPath, 'utf8'), liveConfig);
  assert.equal(existsSync(candidatePath), false, 'candidate config is cleaned after a completed run');

  let failedCandidatePath;
  assert.throws(() => runCandidateAudit(root, (extra) => {
    failedCandidatePath = extra[extra.indexOf('--config') + 1];
    assert.equal(readFileSync(liveConfigPath, 'utf8'), liveConfig);
    throw new Error('fixture process failure');
  }, candidate), /fixture process failure/);
  assert.equal(readFileSync(liveConfigPath, 'utf8'), liveConfig, 'live config stays untouched on runner failure');
  assert.equal(existsSync(failedCandidatePath), false, 'candidate config is cleaned after a runner failure');
});

test('real 4.0.1 and 4.3.0 audits keep a lockfile-only dependency change out of source complexity scope', (t) => {
  const { root, base } = initFixture(t, {
    'src/index.ts': 'export const ok = true;\n',
    'package-lock.json': '{"name":"fallow-shadow-fixture","lockfileVersion":3,"packages":{"":{"name":"fallow-shadow-fixture"}}}\n',
  }, {
    minimumVersion: '4.0.1',
    entry: ['src/index.ts'],
    health: { maxCyclomatic: 20, maxCognitive: 15, maxCrap: 30 },
    rules: { 'high-cyclomatic-complexity': 'error', 'high-cognitive-complexity': 'error', 'high-crap-score': 'error' },
  });
  const head = commitHead(root, {
    'package-lock.json': '{"name":"fallow-shadow-fixture","lockfileVersion":3,"packages":{"":{"name":"fallow-shadow-fixture"},"node_modules/example":{"version":"1.0.0"}}}\n',
  });
  const changedPaths = ['package-lock.json'];
  const oldRun = validateAuditOutput(runAudit(root, base, [], fallow401), { expectedVersion: '4.0.1', expectedBase: base, expectedHead: head });
  const newRun = validateAuditOutput(runAudit(root, base), { expectedVersion: '4.3.0', expectedBase: base, expectedHead: head });
  const guardrails = validateAuditOutput(runAudit(root, base, ['--fail-on-weakening=all']), { expectedVersion: '4.3.0', expectedBase: base, expectedHead: head });
  assert.notEqual(oldRun.state, 'failed');
  assert.notEqual(newRun.state, 'failed');
  const pilot = buildPilotReport({
    baseSha: base,
    headSha: head,
    changedPaths,
    current401: oldRun,
    samePolicy430: newRun,
    candidate430: { state: 'not-applicable', reason: 'no-production-typescript-change' },
    guardrails430: guardrails,
    baselineGrowthNotApplicable: true,
  });
  assert.equal(pilot.scope.status, 'no-production-typescript-change');
  assert.equal(pilot.candidate.state, 'not-applicable');
  assert.equal(pilot.overall_state, 'observed', 'lockfile-only changes are verified as outside the production complexity scope');
});

test('measured and estimated CRAP stay distinguishable, and invalid coverage is unverified', (t) => {
  const source = `${Array.from({ length: 25 }, (_, i) => `  if (value === ${i}) total += ${i};`).join('\n')}\n`;
  const { root, base } = initFixture(t, { 'src/index.ts': 'export const ok = true;\n', 'src/crap.ts': 'export function crapRisk(value: number): number {\n  let total = 0;\n  return total + value;\n}\n' });
  const head = commitHead(root, {
    'src/crap.ts': `export function crapRisk(value: number): number {\n  let total = 0;\n${source}  return total;\n}\n`,
  });
  const estimateRun = runAudit(root, base, ['--only-analyses', 'health']);
  const estimate = validateAuditOutput(estimateRun, { expectedVersion: '4.3.0', expectedBase: base, expectedHead: head });
  assert.equal(estimate.state, 'verified', estimate.reason);
  const estimatedCrap = estimate.report.health.findings.find((finding) => finding.rule === 'high-crap-score');
  assert.ok(estimatedCrap, 'fixture should produce a CRAP score without coverage');
  assert.equal(estimatedCrap.details?.coverage_source, 'estimated');
  const estimatedCandidate = buildPilotReport({
    baseSha: base,
    headSha: head,
    changedPaths: ['src/crap.ts'],
    current401: estimate,
    samePolicy430: estimate,
    candidate430: estimate,
    guardrails430: estimate,
  });
  assert.equal(estimatedCandidate.candidate.findings.find((finding) => finding.rule === 'high-crap-score')?.disposition, 'advisory-estimated-crap');

  const coveragePath = join(root, 'coverage-final.json');
  const sourcePath = join(root, 'src/crap.ts');
  writeFileSync(coveragePath, JSON.stringify({
    [sourcePath]: {
      path: sourcePath,
      statementMap: { 0: { start: { line: 1, column: 0 }, end: { line: 30, column: 1 } } },
      fnMap: { 0: { name: 'crapRisk', decl: { start: { line: 1, column: 0 }, end: { line: 1, column: 10 } }, loc: { start: { line: 1, column: 0 }, end: { line: 30, column: 1 } }, line: 1 } },
      branchMap: {}, s: { 0: 0 }, f: { 0: 0 }, b: {},
    },
  }));
  const measuredRun = runAudit(root, base, ['--only-analyses', 'health', '--coverage', coveragePath]);
  const measured = validateAuditOutput(measuredRun, { expectedVersion: '4.3.0', expectedBase: base, expectedHead: head });
  assert.equal(measured.state, 'verified', measured.reason);
  const measuredCrap = measured.report.health.findings.find((finding) => finding.rule === 'high-crap-score');
  assert.ok(measuredCrap, 'fixture should match the explicit Istanbul coverage record');
  assert.equal(measuredCrap.details?.coverage_source, 'istanbul');

  const missingCoverage = runAudit(root, base, ['--only-analyses', 'health', '--coverage', join(root, 'missing-coverage.json')]);
  assert.equal(validateAuditOutput(missingCoverage, { expectedVersion: '4.3.0', expectedBase: base, expectedHead: head }).state, 'failed');
});

test('native v4.3 weakening guardrail catches suppression and threshold relaxation', (t) => {
  const { root, base } = initFixture(t, {
    'src/index.ts': 'export const ok = true;\n',
    'tests/worker.test.ts': "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('kept checks', () => { assert.equal(1, 1); assert.ok(true); });\n",
  });
  commitHead(root, {
    '.fallowrc.jsonc': JSON.stringify({
      minimumVersion: '4.3.0',
      entry: ['src/index.ts'],
      health: { maxCyclomatic: 22, maxCognitive: 15, maxCrap: 30 },
      audit: { worsened: 'error', gateTestFiles: false },
      rules: { 'high-cyclomatic-complexity': 'error', 'high-cognitive-complexity': 'error', 'high-crap-score': 'error' },
    }),
    'src/index.ts': '// fallow-ignore-next-line high-cyclomatic-complexity reason: fixture guardrail\nexport function ok() { return true; }\n',
    'tests/worker.test.ts': "import test from 'node:test';\ntest('weakened checks', () => {});\n",
  });
  const headConfig = JSON.parse(readFileSync(join(root, '.fallowrc.jsonc'), 'utf8'));
  headConfig.rules['high-cyclomatic-complexity'] = 'warn';
  writeFileSync(join(root, '.fallowrc.jsonc'), JSON.stringify(headConfig));
  git(root, 'add', '.fallowrc.jsonc');
  git(root, 'commit', '--amend', '--no-edit');
  const amendedHead = git(root, 'rev-parse', 'HEAD');
  const result = runAudit(root, base, ['--fail-on-weakening=all']);
  const checked = validateAuditOutput(result, { expectedVersion: '4.3.0', expectedBase: base, expectedHead: amendedHead });
  assert.equal(checked.state, 'verified', checked.reason);
  assert.equal(checked.report.gate_outcomes?.['guardrail-weakening']?.status, 'fail');
  const reportText = JSON.stringify(checked.report.guardrails);
  assert.match(reportText, /threshold-lowered/);
  assert.match(reportText, /policy-relaxed|threshold-lowered/);
  assert.match(reportText, /suppression-added/);
  assert.match(reportText, /test-weakened/);
});

test('native v4.3 reports removal of a CI security check as a separate guardrail', (t) => {
  const workflow = [
    'name: Security fixture',
    'on:',
    '  pull_request:',
    'jobs:',
    '  audit:',
    '    runs-on: ubuntu-latest',
    '    steps:',
    '      - uses: actions/checkout@0000000000000000000000000000000000000000',
    '      - name: Dependency audit',
    '        run: npm audit --audit-level=high',
    '',
  ].join('\n');
  const { root, base } = initFixture(t, { 'src/index.ts': 'export const ok = true;\n', '.github/workflows/security.yml': workflow });
  const head = commitHead(root, {
    '.github/workflows/security.yml': workflow.replace("      - name: Dependency audit\n        run: npm audit --audit-level=high\n", ''),
  });
  const result = runAudit(root, base, ['--fail-on-weakening=security-check-removed']);
  const checked = validateAuditOutput(result, { expectedVersion: '4.3.0', expectedBase: base, expectedHead: head });
  assert.equal(checked.state, 'verified', checked.reason);
  assert.equal(checked.report.gate_outcomes?.['guardrail-weakening']?.status, 'fail');
  assert.match(JSON.stringify(checked.report.guardrails), /security-check-removed/);
});

test('native v4.3 baseline-growth gate catches a newly added baseline entry', (t) => {
  const { root } = initFixture(t, { 'src/index.ts': 'export const ok = true;\n' });
  const baselinePath = 'fallow-health-baseline.json';
  const saved = runCommand(fallow430, ['health', '--report-only', '--save-baseline', baselinePath, '--format', 'json', '--quiet'], root);
  assert.equal(saved.status, 0, saved.diagnostics);
  git(root, 'add', baselinePath);
  git(root, 'commit', '--amend', '--no-edit');
  const amendedBase = git(root, 'rev-parse', 'HEAD');
  const noGrowthHead = commitHead(root, { 'src/index.ts': '// no threshold or baseline change\nexport const ok = true;\n' });
  const noGrowthResult = runAudit(root, amendedBase, ['--health-baseline', baselinePath, '--fail-on-baseline-growth']);
  const noGrowth = validateAuditOutput(noGrowthResult, { expectedVersion: '4.3.0', expectedBase: amendedBase, expectedHead: noGrowthHead });
  assert.equal(noGrowth.state, 'verified', noGrowth.reason);
  assert.equal(noGrowth.report.gate_outcomes?.['baseline-growth']?.status, 'pass');

  const head = commitHead(root, { 'src/new.ts': switchCases('newComplexity', 23) });
  const updated = runCommand(fallow430, ['health', '--report-only', '--save-baseline', baselinePath, '--format', 'json', '--quiet'], root);
  assert.equal(updated.status, 0, updated.diagnostics);
  git(root, 'add', baselinePath);
  git(root, 'commit', '--amend', '--no-edit');
  const result = runAudit(root, amendedBase, ['--health-baseline', baselinePath, '--fail-on-baseline-growth']);
  const checked = validateAuditOutput(result, { expectedVersion: '4.3.0', expectedBase: amendedBase, expectedHead: git(root, 'rev-parse', 'HEAD') });
  assert.equal(checked.state, 'verified', checked.reason);
  assert.equal(checked.report.gate_outcomes?.['baseline-growth']?.status, 'fail');
  assert.ok(JSON.stringify(checked.report.guardrails).includes('baseline'));
  assert.notEqual(head, amendedBase);
});

test('native weakening guardrail detects a configured baseline removed from the head config', (t) => {
  const { root } = initFixture(t, { 'src/index.ts': 'export const ok = true;\n' });
  const baselinePath = 'fallow-health-baseline.json';
  const saved = runCommand(fallow430, ['health', '--report-only', '--save-baseline', baselinePath, '--format', 'json', '--quiet'], root);
  assert.equal(saved.status, 0, saved.diagnostics);
  const configPath = join(root, '.fallowrc.jsonc');
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  config.baselines = { health: baselinePath };
  writeFileSync(configPath, JSON.stringify(config));
  git(root, 'add', '.fallowrc.jsonc', baselinePath);
  git(root, 'commit', '--amend', '--no-edit');
  const base = git(root, 'rev-parse', 'HEAD');
  const removed = { ...config };
  delete removed.baselines;
  const head = commitHead(root, { '.fallowrc.jsonc': JSON.stringify(removed) });
  const result = runAudit(root, base, ['--fail-on-weakening=all']);
  const checked = validateAuditOutput(result, {
    expectedVersion: '4.3.0', expectedBase: base, expectedHead: head, requiredGates: ['guardrail-weakening'],
  });
  assert.equal(checked.state, 'verified', checked.reason);
  assert.equal(checked.report.gate_outcomes['guardrail-weakening'].status, 'pass', 'native v4.3 does not detect this baseline removal');
  const pilot = buildPilotReport({
    baseSha: base,
    headSha: head,
    changedPaths: ['.fallowrc.jsonc'],
    current401: { state: 'verified', report: audit({ version: '4.0.1' }) },
    samePolicy430: { state: 'verified', report: audit() },
    candidate430: { state: 'not-applicable', reason: 'no-production-typescript-change' },
    guardrails430: checked,
    baselineConfigState: 'removed-or-disabled-at-head',
  });
  assert.equal(pilot.guardrails.baselineGrowth.state, 'unverified');
  assert.equal(pilot.overall_state, 'unverified');
});

test('native v4.3 weakening guardrail passes a non-weakening source edit', (t) => {
  const { root, base } = initFixture(t, { 'src/index.ts': 'export const ok = true;\n' });
  const head = commitHead(root, { 'src/index.ts': '// harmless comment\nexport const ok = true;\n' });
  const result = runAudit(root, base, ['--fail-on-weakening=all']);
  const checked = validateAuditOutput(result, { expectedVersion: '4.3.0', expectedBase: base, expectedHead: head });
  assert.equal(checked.state, 'verified', checked.reason);
  assert.equal(checked.report.gate_outcomes?.['guardrail-weakening']?.status, 'pass');
  assert.deepEqual(checked.report.health.findings, []);
});
