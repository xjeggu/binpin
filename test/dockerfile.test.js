import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeDockerfile } from '../src/detect.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = (name) => fs.readFileSync(path.join(here, 'fixtures', name), 'utf8');

test('Dockerfile: reports all unverified downloads', () => {
  const findings = analyzeDockerfile(fixture('docker/Dockerfile'));

  assert.deepEqual(findings, [
    {
      line: 8,
      url: 'https://example.com/tool_1.2.3_amd64.tar.gz',
      rawUrl: 'https://example.com/tool_${VERSION}_${ARCH}.tar.gz',
      kind: 'archive',
      fixable: true,
    },
    {
      line: 12,
      url: 'https://github.com/acme/app/releases/download/v1.2.3/app_1.2.3_linux_amd64.tar.gz',
      rawUrl: 'https://github.com/acme/app/releases/download/v${VERSION}/app_${VERSION}_linux_${ARCH}.tar.gz',
      kind: 'archive',
      fixable: true,
    },
    {
      line: 16,
      url: 'https://example.com/tool.tgz',
      rawUrl: 'https://example.com/tool.tgz',
      kind: 'archive',
      fixable: true,
    },
    {
      line: 19,
      url: 'https://example.com/bin/tool-linux',
      rawUrl: 'https://example.com/bin/tool-linux',
      kind: 'binary',
      fixable: true,
    },
    {
      line: 39,
      url: 'https://example.com/tool-2.0.0.tar.gz',
      rawUrl: 'https://example.com/tool-${TOOL_VERSION}.tar.gz',
      kind: 'archive',
      fixable: true,
    },
    {
      line: 43,
      url: 'https://example.com/releases/${UNKNOWN_VERSION}/app.tar.gz',
      rawUrl: 'https://example.com/releases/${UNKNOWN_VERSION}/app.tar.gz',
      kind: 'archive',
      fixable: true,
    },
  ]);
});

test('Dockerfile: already verified downloads produce no findings', () => {
  assert.deepEqual(analyzeDockerfile(fixture('docker/verified.Dockerfile')), []);
});

test('Dockerfile: multi-line RUN with backslash and && chains resolve line numbers', () => {
  const content = [
    'FROM alpine:3.20',
    'RUN curl -fsSL https://example.com/tool.tar.gz \\',
    '    -o /tmp/tool.tar.gz && \\',
    '    tar -xzf /tmp/tool.tar.gz',
  ].join('\n');

  const findings = analyzeDockerfile(content);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].line, 2);
  assert.equal(findings[0].kind, 'archive');
});

test('Dockerfile: curl piped into tar on a continuation line', () => {
  const content = [
    'FROM alpine:3.20',
    'RUN curl -fsSL https://example.com/a.tar.gz \\',
    '    | tar xz',
  ].join('\n');

  const findings = analyzeDockerfile(content);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].kind, 'archive');
  assert.equal(findings[0].url, 'https://example.com/a.tar.gz');
});
