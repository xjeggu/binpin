import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  analyzeGitlabCi,
  analyzeCircleCi,
  analyzeAzurePipelines,
  analyzeMakefile,
  analyzeTaskfile,
  analyzeJustfile,
} from '../src/detect.js';
import { scanPaths } from '../src/scan.js';
import { pinPaths } from '../src/pin.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = (name) => fs.readFileSync(path.join(here, 'fixtures', name), 'utf8');
const H1 = 'a'.repeat(64);

function response(text) {
  return { ok: true, status: 200, text: async () => text };
}

test('GitLab CI: script lists, block scalars and job variables', () => {
  const findings = analyzeGitlabCi(fixture('ci/.gitlab-ci.yml'));
  assert.equal(findings.length, 2);
  assert.deepEqual(findings[0], {
    line: 9,
    url: 'https://example.com/tool-1.2.3.tar.gz',
    rawUrl: 'https://example.com/tool-${TOOL_VERSION}.tar.gz',
    kind: 'archive',
    fixable: true,
  });
  assert.equal(findings[1].line, 12);
  assert.equal(findings[1].kind, 'pipe-to-shell');
});

test('CircleCI: run block, run string and run flow mapping', () => {
  const findings = analyzeCircleCi(fixture('ci/.circleci/config.yml'));
  assert.equal(findings.length, 2);
  assert.equal(findings[0].line, 11);
  assert.equal(findings[0].kind, 'archive');
  assert.equal(findings[1].line, 13);
  assert.equal(findings[1].kind, 'pipe-to-shell');
});

test('Azure Pipelines: inline script and bash block', () => {
  const findings = analyzeAzurePipelines(fixture('ci/azure-pipelines.yml'));
  assert.equal(findings.length, 2);
  assert.equal(findings[0].line, 6);
  assert.equal(findings[0].url, 'https://example.com/azure-1.4.0.tar.gz');
  assert.equal(findings[0].rawUrl, 'https://example.com/azure-$(version).tar.gz');
  assert.equal(findings[0].kind, 'archive');
  assert.equal(findings[1].line, 9);
  assert.equal(findings[1].kind, 'pipe-to-shell');
});

test('Makefile: recipe lines with =, := and ?= variables', () => {
  const findings = analyzeMakefile(fixture('ci/Makefile'));
  assert.equal(findings.length, 2);
  assert.equal(findings[0].line, 7);
  assert.equal(findings[0].url, 'https://example.com/tool-2.0.0.tar.gz');
  assert.equal(findings[0].rawUrl, '$(URL)');
  assert.equal(findings[0].kind, 'archive');
  assert.equal(findings[1].line, 10);
  assert.equal(findings[1].kind, 'pipe-to-shell');
});

test('Taskfile: cmds list, cmd mapping and block scalars', () => {
  const findings = analyzeTaskfile(fixture('ci/Taskfile.yml'));
  assert.equal(findings.length, 3);
  assert.equal(findings[0].line, 7);
  assert.equal(findings[0].url, 'https://example.com/task-3.2.1.tgz');
  assert.equal(findings[0].kind, 'archive');
  assert.equal(findings[1].line, 9);
  assert.equal(findings[1].kind, 'pipe-to-shell');
  assert.equal(findings[2].line, 11);
  assert.equal(findings[2].kind, 'binary');
});

test('justfile: recipes with {{var}} templates', () => {
  const findings = analyzeJustfile(fixture('ci/justfile'));
  assert.equal(findings.length, 2);
  assert.equal(findings[0].line, 5);
  assert.equal(findings[0].url, 'https://example.com/just-4.0.0.tar.gz');
  assert.equal(findings[0].kind, 'archive');
  assert.equal(findings[1].line, 7);
  assert.equal(findings[1].kind, 'pipe-to-shell');
});

test('CI files are discovered and pinned when the download is on one line', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'binpin-ci-'));
  try {
    fs.mkdirSync(path.join(dir, '.circleci'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.gitlab-ci.yml'),
      [
        'build:',
        '  script:',
        '    - curl -fsSL https://example.com/tool.tgz -o /tmp/tool.tgz && tar xzf /tmp/tool.tgz',
        '',
      ].join('\n'),
    );
    fs.writeFileSync(
      path.join(dir, '.circleci', 'config.yml'),
      [
        'version: 2.1',
        'jobs:',
        '  build:',
        '    steps:',
        '      - run: curl -fsSL https://example.com/circle.tgz -o /tmp/circle.tgz && tar xzf /tmp/circle.tgz',
        '',
      ].join('\n'),
    );
    fs.writeFileSync(
      path.join(dir, 'Makefile'),
      [
        'VERSION = 1.0.0',
        'install:',
        '\tcurl -fsSL https://example.com/make-$(VERSION).tgz -o /tmp/make.tgz && tar xzf /tmp/make.tgz',
        '',
      ].join('\n'),
    );
    fs.writeFileSync(
      path.join(dir, 'Taskfile.yml'),
      [
        'version: "3"',
        'tasks:',
        '  install:',
        '    cmds:',
        '      - curl -fsSL "https://example.com/task.tgz" -o /tmp/task.tgz && tar xzf /tmp/task.tgz',
        '',
      ].join('\n'),
    );
    fs.writeFileSync(
      path.join(dir, 'justfile'),
      [
        'install:',
        '    curl -fsSL https://example.com/just.tgz -o /tmp/just.tgz && tar xzf /tmp/just.tgz',
        '',
      ].join('\n'),
    );
    const fetchImpl = async (url) => {
      if (url.endsWith('.tgz.sha256')) return response(`${H1}\n`);
      return { ok: false, status: 404, text: async () => '' };
    };
    const outcome = await pinPaths([dir], { cwd: dir, write: true, fetch: fetchImpl });
    assert.equal(outcome.results.length, 5);
    assert.ok(outcome.results.every((result) => result.status === 'pinned'));
    assert.deepEqual(scanPaths([dir], { cwd: dir }), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
