import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import { artifactReport, classifyAudit, summarize } from './fallow-ci-report.mjs';

const base = 'a'.repeat(40);
const head = 'b'.repeat(40);
const expectedVersion = '4.0.1';

function sample(verdict = 'pass', baseRef = base, headRef = head) {
  return {
    kind: 'audit', protocol_version: 1, schema_version: 1, version: expectedVersion,
    command: 'audit', verdict, changed_files_count: 2, base_ref: baseRef,
    head_sha: headRef.slice(0, 7), elapsed_ms: 0, summary: {},
    type_aware: { enabled: false, version: null }, exit_code: verdict === 'fail' ? 1 : 0,
    attribution: {
      gate: 'new-only', dead_code_introduced: 0, dead_code_inherited: 0,
      complexity_introduced: 0, complexity_inherited: 3, complexity_worsened: 0,
      duplication_introduced: 0, duplication_inherited: 5, duplication_demoted: 0,
      styling_introduced: 0, styling_inherited: 0, diff_risk_introduced: 0,
    },
    gate_outcomes: { 'audit-verdict': { status: verdict, enforced: true } },
    dead_code: { findings: [] }, architecture: { findings: [] },
    duplication: { findings: [] },
    health: { findings: [], sections: ['complexity', 'vital-signs', 'css'] },
    workspace_diagnostics: [],
  };
}

function reporterArgs(script, input, status, baseRef, headRef, artifact, diagnostics, version = expectedVersion, stylingMode = 'enabled') {
  return [script, input, String(status), baseRef, headRef, artifact, diagnostics, version, stylingMode];
}

test('clean, warning and finding verdicts remain distinct advisory outcomes', () => {
  for (const [verdict, status, label] of [
    ['pass', 0, 'Clean'], ['warn', 0, 'Warnings'], ['fail', 1, 'Introduced findings'],
  ]) {
    const result = classifyAudit(sample(verdict), status, base, head, expectedVersion);
    assert.equal(result.label, label);
    assert.equal(result.exit, 0);
    assert.match(summarize(result), /Dead code \| 0 \| 0/);
    assert.match(summarize(result), /Architecture \| 0 \| 0/);
  }
});

test('wrong versions, malformed reports, missing sections and exit mismatches fail closed', () => {
  const invalid = [
    [undefined, 0, base, head, expectedVersion],
    [sample(), 0, base, head, '3.59.1'],
    [{ ...sample(), version: '4.0.0' }, 0, base, head, expectedVersion],
    [{ ...sample(), protocol_version: 2 }, 0, base, head, expectedVersion],
    [{ ...sample(), schema_version: 2 }, 0, base, head, expectedVersion],
    [{ ...sample(), kind: 'combined' }, 0, base, head, expectedVersion],
    [{ ...sample(), command: 'health' }, 0, base, head, expectedVersion],
    [{ ...sample(), summary: undefined }, 0, base, head, expectedVersion],
    [{ ...sample(), type_aware: undefined }, 0, base, head, expectedVersion],
    [{ ...sample(), changed_files_count: 0 }, 0, base, head, expectedVersion],
    [{ ...sample(), base_ref: 'c'.repeat(40) }, 0, base, head, expectedVersion],
    [{ ...sample(), dead_code: undefined }, 0, base, head, expectedVersion],
    [{ ...sample(), architecture: { findings: null } }, 0, base, head, expectedVersion],
    [{ ...sample(), duplication: { findings: 'missing' } }, 0, base, head, expectedVersion],
    [{ ...sample(), health: { findings: [] } }, 0, base, head, expectedVersion],
    [{ ...sample(), exit_code: undefined }, 0, base, head, expectedVersion],
    [{ ...sample(), exit_code: 1 }, 0, base, head, expectedVersion],
    [{ ...sample(), base_snapshot_skipped: true }, 0, base, head, expectedVersion],
    [{ ...sample(), attribution: { gate: 'all' } }, 0, base, head, expectedVersion],
    [{ ...sample(), gate_outcomes: undefined }, 0, base, head, expectedVersion],
    [{ ...sample(), gate_outcomes: { 'audit-verdict': { status: 'warn', enforced: true } } }, 0, base, head, expectedVersion],
    [{ ...sample(), gate_outcomes: { 'audit-verdict': { status: 'pass', enforced: true }, parse: { status: 'fail', enforced: true } } }, 0, base, head, expectedVersion],
    [sample('pass'), 1, base, head, expectedVersion],
    [sample('fail'), 0, base, head, expectedVersion],
    [sample(), 0, 'short-sha', head, expectedVersion],
    [sample(), 0, base, 'bad-head', expectedVersion],
    [{ ...sample(), workspace_diagnostics: {} }, 0, base, head, expectedVersion],
    [{ ...sample(), workspace_diagnostics: [{ kind: 'degraded', degrades_analysis: true }] }, 0, base, head, expectedVersion],
  ];
  for (const [report, status, actualBase, actualHead, version] of invalid) {
    assert.equal(classifyAudit(report, status, actualBase, actualHead, version).exit, 2);
  }
});

test('styling mode is explicit and core health sections remain required', () => {
  const report = sample();
  report.health.sections = ['complexity', 'vital-signs'];
  assert.equal(classifyAudit(report, 0, base, head, expectedVersion, 'enabled').exit, 2);
  assert.equal(classifyAudit(report, 0, base, head, expectedVersion, 'disabled').label, 'Clean');
  report.health.sections = ['vital-signs'];
  assert.equal(classifyAudit(report, 0, base, head, expectedVersion, 'disabled').exit, 2);
});

test('validated artifacts are bounded, attributed and safe for PR-controlled text', () => {
  const report = sample('warn');
  report.health.findings = [
    { rule: 'high-cognitive-complexity', severity: 'error', location: { path: 'src/a.js', line: 4 },
      details: { introduced: false, attribution: 'worsened', name: 'f\n::error::bad`', raw: 'SECRET_FRAGMENT' } },
    ...Array.from({ length: 205 }, (_, index) => ({
      rule: 'high-cyclomatic-complexity', severity: 'error', location: { path: 'src/b.js', line: index + 1 },
      details: { introduced: true, name: 'newFn' + index },
    })),
  ];
  report.duplication.findings = [{ rule: 'code-duplication', severity: 'warn', location: { path: 'src/c.js', line: 3 },
    details: { introduced: true, instances: [{ file: 'src/c.js', start_line: 3, fragment: 'SECRET_FRAGMENT' }] } }];
  report.dead_code.findings = [{ rule: 'unused-file', severity: 'error', location: { path: 'src/unused.js' },
    details: { introduced: true, path: 'src/unused.js', actions: ['SECRET_FRAGMENT'] } }];
  report.architecture.findings = [{ rule: 'boundary-violation', severity: 'error', introduced: true,
    location: { path: 'src/boundary.js', line: 2 }, details: { introduced: true } }];
  const result = classifyAudit(report, 0, base, head, expectedVersion);
  const artifact = artifactReport(result, base, head);
  assert.equal(artifact.fallow_version, expectedVersion);
  assert.equal(artifact.source_protocol_version, 1);
  assert.equal(artifact.source_schema_version, 1);
  assert.equal(artifact.findings.length, 200);
  assert.equal(artifact.findings_truncated, true);
  assert.equal(artifact.attribution.architecture_introduced, 1);
  assert.equal(artifact.findings[0].attribution, 'worsened');
  assert.doesNotMatch(JSON.stringify(artifact), /SECRET_FRAGMENT|::error::|src\/inherited/);
  const summary = summarize(result);
  assert.equal(summary.match(/^- (?:Worsened|Introduced) complexity/gm)?.length, 10);
  assert.doesNotMatch(summary, /SECRET_FRAGMENT|::error::|src\/inherited/);
});

test('CLI retains only valid reports and isolates raw output and diagnostics from workflow commands', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fallow-ci-reporter-'));
  const script = fileURLToPath(new URL('./fallow-ci-report.mjs', import.meta.url));
  const currentHead = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const input = join(dir, 'audit.json');
  const artifact = join(dir, 'artifact.json');
  const diagnostics = join(dir, 'diagnostics.txt');
  const env = { ...process.env, GITHUB_STEP_SUMMARY: dir };
  try {
    const report = { ...sample('pass', currentHead, currentHead), head_sha: currentHead.slice(0, 7), user_text: '::error::injected' };
    writeFileSync(input, JSON.stringify(report));
    writeFileSync(diagnostics, '::warning::captured diagnostic\n');
    const run = spawnSync(process.execPath, reporterArgs(script, input, 0, currentHead, currentHead, artifact, diagnostics), { encoding: 'utf8', env });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /## Fallow: Clean/);
    assert.match(run.stdout, /Could not write Fallow job summary/);
    const stops = [...run.stdout.matchAll(/::stop-commands::([0-9a-f-]+)\n/g)];
    assert.equal(stops.length, 2);
    const protectedBlocks = stops.map(stop => {
      const start = stop.index + stop[0].length;
      const end = run.stdout.indexOf('\n::' + stop[1] + '::', start);
      assert.ok(end > start);
      return run.stdout.slice(start, end);
    });
    assert.match(protectedBlocks[0], /::warning::captured diagnostic/);
    assert.match(protectedBlocks[1], /::error::injected/);
    assert.equal(JSON.parse(readFileSync(artifact, 'utf8')).fallow_version, expectedVersion);

    const invalid = { ...report, version: '3.59.1' };
    const invalidInput = join(dir, 'wrong-version.json');
    const invalidArtifact = join(dir, 'wrong-version-artifact.json');
    writeFileSync(invalidInput, JSON.stringify(invalid));
    const rejected = spawnSync(process.execPath, reporterArgs(script, invalidInput, 0, currentHead, currentHead, invalidArtifact, diagnostics), { encoding: 'utf8', env });
    assert.equal(rejected.status, 2);
    assert.equal(existsSync(invalidArtifact), false);

    const malformed = join(dir, 'malformed.json');
    writeFileSync(malformed, '{broken');
    const malformedArtifact = join(dir, 'malformed-artifact.json');
    assert.equal(spawnSync(process.execPath, reporterArgs(script, malformed, 0, currentHead, currentHead, malformedArtifact, diagnostics), { encoding: 'utf8', env }).status, 2);
    assert.equal(existsSync(malformedArtifact), false);

    const missingDiagnostics = spawnSync(process.execPath, reporterArgs(script, input, 0, currentHead, currentHead,
      join(dir, 'missing-diagnostics-artifact.json'), join(dir, 'absent-diagnostics.txt')), { encoding: 'utf8', env });
    assert.equal(missingDiagnostics.status, 2);
    assert.equal(existsSync(join(dir, 'missing-diagnostics-artifact.json')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('real locked Fallow 4.0.1 reports pass, warn and fail outcomes in a disposable Git fixture', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fallow-ci-v4-'));
  const script = fileURLToPath(new URL('./fallow-ci-report.mjs', import.meta.url));
  const fallow = fileURLToPath(new URL('../node_modules/fallow/bin/fallow', import.meta.url));
  const installedVersion = JSON.parse(readFileSync(new URL('../node_modules/fallow/package.json', import.meta.url), 'utf8')).version;
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const path = name => join(dir, name);
  const env = { ...process.env, GITHUB_STEP_SUMMARY: path('summary.md') };
  const existing = [
    'function choose(x) {',
    ...Array.from({ length: 4 }, (_, index) => '  if (x === ' + index + ') return ' + index + ';'),
    '  return -1;',
    '}',
    'console.log(choose(Number(process.argv[2])));',
    '',
  ].join('\n');
  const commit = name => {
    git('add', 'package.json', '.fallowrc.jsonc', 'src');
    git('commit', '-m', name);
    return git('rev-parse', 'HEAD');
  };
  const audit = ref => spawnSync(process.execPath,
    [fallow, 'audit', '--base', ref, '--gate', 'new-only', '--format', 'json', '--quiet'], { cwd: dir, encoding: 'utf8', env });
  const runReporter = (input, status, baseRef, headRef, artifact, diagnostics) => spawnSync(process.execPath,
    reporterArgs(script, input, status, baseRef, headRef, artifact, diagnostics), { cwd: dir, encoding: 'utf8', env });
  try {
    assert.equal(installedVersion, expectedVersion);
    git('init', '-q');
    git('config', 'user.email', 'test@example.test');
    git('config', 'user.name', 'Fallow v4 fixture');
    mkdirSync(path('src'));
    mkdirSync(path('node_modules'));
    writeFileSync(path('package.json'), JSON.stringify({ name: 'fallow-v4-fixture', private: true, type: 'module', main: 'src/index.js' }));
    writeFileSync(path('.fallowrc.jsonc'), JSON.stringify({ health: { maxCognitive: 3, maxCyclomatic: 3 } }));
    writeFileSync(path('src/index.js'), existing);
    const baseRef = commit('base');

    const cases = [
      { label: 'clean', verdict: 'pass', status: 0, source: existing.replace('console.log', 'console.info') },
      { label: 'warn', verdict: 'warn', status: 0, source: existing.replace('  return -1;', '  if (x === 4) return 4;\n  return -1;') },
      { label: 'fail', verdict: 'fail', status: 1, source: existing, orphan: true },
    ];
    for (const fixture of cases) {
      git('checkout', '--force', '--detach', baseRef);
      git('clean', '-fd');
      mkdirSync(path('node_modules'));
      if (fixture.orphan) writeFileSync(path('src/unused.js'), 'export const unused = 1;\n');
      writeFileSync(path('src/index.js'), fixture.source);
      const headRef = commit(fixture.label);
      const run = audit(baseRef);
      assert.equal(run.status, fixture.status, fixture.label + ': ' + run.stderr + run.stdout.slice(0, 1200));
      const report = JSON.parse(run.stdout);
      assert.equal(report.verdict, fixture.verdict);
      assert.equal(report.version, expectedVersion);
      assert.equal(report.protocol_version, 1);
      assert.equal(report.schema_version, 1);
      assert.ok(report.health.sections.includes('css'));
      const input = path(fixture.label + '.json');
      const output = path(fixture.label + '-artifact.json');
      const diagnostics = path(fixture.label + '-diagnostics.txt');
      writeFileSync(input, run.stdout);
      writeFileSync(diagnostics, run.stderr);
      const classified = runReporter(input, run.status, baseRef, headRef, output, diagnostics);
      assert.equal(classified.status, 0, fixture.label + ': ' + classified.stdout + classified.stderr);
      const retained = JSON.parse(readFileSync(output, 'utf8'));
      assert.equal(retained.verdict, fixture.verdict);
      assert.equal(retained.base_ref, baseRef);
      assert.equal(retained.head_sha, headRef);
      if (fixture.label === 'warn') assert.ok(retained.findings.some(finding => finding.kind === 'complexity'));
      if (fixture.orphan) assert.ok(retained.findings.some(finding => finding.kind === 'dead_code' && finding.path === 'src/unused.js'));
      assert.equal(runReporter(input, run.status, baseRef, headRef, output, diagnostics).status, 2);
    }

    const currentHead = git('rev-parse', 'HEAD');
    const badVersion = path('bad-version.json');
    const badArtifact = path('bad-version-artifact.json');
    const raw = JSON.parse(readFileSync(path('fail.json'), 'utf8'));
    raw.version = '4.0.0';
    writeFileSync(badVersion, JSON.stringify(raw));
    assert.equal(runReporter(badVersion, 1, baseRef, currentHead, badArtifact, path('fail-diagnostics.txt')).status, 2);
    assert.equal(existsSync(badArtifact), false);

    const malformed = path('malformed.json');
    writeFileSync(malformed, '{broken');
    const invalidArtifact = path('invalid-artifact.json');
    assert.equal(runReporter(malformed, 0, baseRef, currentHead, invalidArtifact, path('fail-diagnostics.txt')).status, 2);
    assert.equal(existsSync(invalidArtifact), false);
    assert.equal(audit('not-a-valid-ref').status, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
