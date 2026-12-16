import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeWorkflow } from '../src/detect.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = (name) => fs.readFileSync(path.join(here, 'fixtures', name), 'utf8');

test('workflow: reports unverified downloads in run blocks and single-line runs', () => {
  const findings = analyzeWorkflow(fixture('workflow/.github/workflows/build.yml'));

  assert.deepEqual(findings, [
    {
      line: 12,
      url: 'https://example.com/tool-3.1.0.tar.gz',
      rawUrl: 'https://example.com/tool-${TOOL_VERSION}.tar.gz',
      kind: 'archive',
      fixable: true,
    },
    {
      line: 16,
      url: 'https://example.com/3.1.0/app.tgz',
      rawUrl: 'https://example.com/${{ env.TOOL_VERSION }}/app.tgz',
      kind: 'archive',
      fixable: true,
    },
    {
      line: 19,
      url: 'https://example.com/install.sh',
      rawUrl: 'https://example.com/install.sh',
      kind: 'pipe-to-shell',
      fixable: false,
    },
  ]);
});

test('workflow: verified, ignored and plain API steps produce no findings', () => {
  const content = [
    'name: clean',
    'on: push',
    'jobs:',
    '  test:',
    '    runs-on: ubuntu-latest',
    '    steps:',
    '      - name: verified',
    '        run: |',
    '          wget -O tool.tgz https://example.com/tool.tgz',
    '          echo "hash  tool.tgz" | sha256sum -c -',
    '          tar xzf tool.tgz',
    '      - name: ignored',
    '        # binpin: ignore',
    '        run: curl -fsSL https://example.com/ignored.sh | sh',
    '      - name: api',
    '        run: curl -fsSL https://api.example.com/health',
  ].join('\n');
  assert.deepEqual(analyzeWorkflow(content), []);
});

test('workflow: single-line run with && chain is detected', () => {
  const content = [
    'name: chain',
    'on: push',
    'jobs:',
    '  test:',
    '    runs-on: ubuntu-latest',
    '    steps:',
    '      - run: curl -fsSL https://example.com/a.tgz -o /tmp/a.tgz && tar xzf /tmp/a.tgz',
  ].join('\n');
  const findings = analyzeWorkflow(content);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].line, 7);
  assert.equal(findings[0].kind, 'archive');
});
