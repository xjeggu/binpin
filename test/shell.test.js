import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeShellFile } from '../src/detect.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = (name) => fs.readFileSync(path.join(here, 'fixtures', name), 'utf8');

test('shell: reports unverified downloads with the right kinds', () => {
  const findings = analyzeShellFile(fixture('shell/install.sh'));

  assert.deepEqual(findings, [
    {
      line: 5,
      url: 'https://example.com/install.sh',
      rawUrl: 'https://example.com/install.sh',
      kind: 'pipe-to-shell',
      fixable: false,
    },
    {
      line: 9,
      url: 'https://github.com/acme/app/releases/download/v1.4.0/app_1.4.0_linux_amd64.tar.gz',
      rawUrl: 'https://github.com/acme/app/releases/download/v${APP_VERSION}/app_${APP_VERSION}_linux_amd64.tar.gz',
      kind: 'archive',
      fixable: true,
    },
    {
      line: 12,
      url: 'https://nodejs.org/dist/v20.0.0/node-v20.0.0-linux-x64.tar.xz',
      rawUrl: 'https://nodejs.org/dist/v20.0.0/node-v20.0.0-linux-x64.tar.xz',
      kind: 'archive',
      fixable: true,
    },
    {
      line: 16,
      url: 'https://example.com/bin/tool',
      rawUrl: 'https://example.com/bin/tool',
      kind: 'binary',
      fixable: true,
    },
    {
      line: 20,
      url: 'https://example.com/app.zip',
      rawUrl: 'https://example.com/app.zip',
      kind: 'archive',
      fixable: true,
    },
  ]);
});

test('shell: verified download produces no finding', () => {
  assert.deepEqual(analyzeShellFile(fixture('shell/verified.sh')), []);
});

test('shell: detects shebang scripts without .sh extension', () => {
  const findings = analyzeShellFile(fixture('shell/downloader'));
  assert.equal(findings.length, 1);
  assert.equal(findings[0].line, 2);
  assert.equal(findings[0].kind, 'archive');
});

test('shell: ignores plain API calls and package managers', () => {
  const content = [
    '#!/bin/sh',
    'curl -fsSL https://api.example.com/status',
    'apt-get update && apt-get install -y curl wget',
    'pip install requests',
    'npm install -g foo',
  ].join('\n');
  assert.deepEqual(analyzeShellFile(content), []);
});
