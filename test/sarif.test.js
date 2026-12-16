import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { buildSarif, toSarifUri } from '../src/sarif.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const cli = path.join(root, 'src', 'cli.js');

test('SARIF: required fields, rule ids, levels and relative paths', () => {
  const findings = [
    { file: path.join('/work/repo', 'Dockerfile'), line: 3, url: 'https://example.com/tool.tgz', kind: 'archive' },
    { file: './scripts/install.sh', line: 7, url: 'https://example.com/tool', kind: 'binary' },
    { file: 'install.sh', line: 9, url: 'https://example.com/install.sh', kind: 'pipe-to-shell' },
    { file: 'Dockerfile', line: 12, url: 'https://example.com/tool_1.2.3.tgz', kind: 'stale-pin' },
  ];
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const sarif = buildSarif(findings, { version: pkg.version, cwd: '/work/repo' });

  assert.equal(sarif.version, '2.1.0');
  assert.ok(sarif.$schema);
  const run = sarif.runs[0];
  assert.equal(run.tool.driver.name, 'binpin');
  assert.equal(run.tool.driver.version, pkg.version);
  assert.equal(run.tool.driver.informationUri, 'https://github.com/xjeggu/binpin');

  const ruleIds = run.tool.driver.rules.map((rule) => rule.id);
  for (const id of ['unverified-binary', 'unverified-archive', 'pipe-to-shell', 'stale-pin']) {
    assert.ok(ruleIds.includes(id), `missing rule ${id}`);
  }
  for (const rule of run.tool.driver.rules) {
    assert.ok(rule.shortDescription.text);
    assert.ok(rule.fullDescription.text);
    assert.ok(rule.help.text);
  }

  assert.equal(run.results.length, 4);
  assert.equal(run.results[0].ruleId, 'unverified-archive');
  assert.equal(run.results[0].level, 'warning');
  assert.equal(run.results[0].locations[0].physicalLocation.artifactLocation.uri, 'Dockerfile');
  assert.equal(run.results[0].locations[0].physicalLocation.region.startLine, 3);
  assert.equal(run.results[1].ruleId, 'unverified-binary');
  assert.equal(run.results[1].locations[0].physicalLocation.artifactLocation.uri, 'scripts/install.sh');
  assert.equal(run.results[2].ruleId, 'pipe-to-shell');
  assert.equal(run.results[2].level, 'error');
  assert.equal(run.results[3].ruleId, 'stale-pin');
});

test('SARIF: toSarifUri keeps paths relative', () => {
  assert.equal(toSarifUri('/work/repo/Dockerfile', '/work/repo'), 'Dockerfile');
  assert.equal(toSarifUri('/other/file.sh', '/work/repo'), 'other/file.sh');
  assert.equal(toSarifUri('./a\\b.sh', '/work/repo'), 'a/b.sh');
});

test('CLI check --format sarif and --json alias', () => {
  const sarifResult = spawnSync(
    process.execPath,
    [cli, 'check', '--format', 'sarif', 'test/fixtures/shell/install.sh'],
    { cwd: root, encoding: 'utf8' },
  );
  assert.equal(sarifResult.status, 1, sarifResult.stderr);
  const sarif = JSON.parse(sarifResult.stdout);
  assert.equal(sarif.runs[0].tool.driver.name, 'binpin');
  assert.equal(sarif.runs[0].results.length, 5);
  for (const result of sarif.runs[0].results) {
    const uri = result.locations[0].physicalLocation.artifactLocation.uri;
    assert.equal(path.isAbsolute(uri), false);
    assert.equal(uri, 'test/fixtures/shell/install.sh');
  }

  const jsonResult = spawnSync(
    process.execPath,
    [cli, 'check', '--json', 'test/fixtures/shell/install.sh'],
    { cwd: root, encoding: 'utf8' },
  );
  assert.equal(jsonResult.status, 1);
  assert.ok(Array.isArray(JSON.parse(jsonResult.stdout)));

  const badFormat = spawnSync(process.execPath, [cli, 'check', '--format', 'xml', '.'], {
    cwd: root,
    encoding: 'utf8',
  });
  assert.equal(badFormat.status, 2);

  const missingValue = spawnSync(process.execPath, [cli, 'check', '--format'], {
    cwd: root,
    encoding: 'utf8',
  });
  assert.equal(missingValue.status, 2);
});
