import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const cli = path.join(root, 'src', 'cli.js');
const HASH = 'e'.repeat(64);

function runCli(args, options = {}) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd: options.cwd || root,
    encoding: 'utf8',
    timeout: 10000,
    env: { ...process.env, ...(options.env || {}) },
  });
}

function makeTemp() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'binpin-cli-pin-'));
  const dir = path.join(tempRoot, 'work');
  fs.mkdirSync(dir);
  const fixture = path.join(tempRoot, 'fixtures.json');
  const writeFixtures = (urls) => {
    fs.writeFileSync(fixture, JSON.stringify({ urls }));
    return { BINPIN_FETCH_FIXTURES: fixture };
  };
  return {
    dir,
    fixture,
    writeFixtures,
    cleanup: () => fs.rmSync(tempRoot, { recursive: true, force: true }),
  };
}

test('CLI pin: dry-run is default, --write modifies the file, --json has the result shape', () => {
  const temp = makeTemp();
  try {
    const url = 'https://example.com/tool.tgz';
    const env = temp.writeFixtures({ [`${url}.sha256`]: `${HASH}\n` });
    const original = [
      'FROM alpine:3.20',
      `RUN curl -fsSL ${url} -o /tmp/tool.tgz && tar xzf /tmp/tool.tgz`,
      '',
    ].join('\n');
    fs.writeFileSync(path.join(temp.dir, 'Dockerfile'), original);

    const dry = runCli(['pin'], { cwd: temp.dir, env });
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, /^--- a\/Dockerfile$/m);
    assert.match(dry.stdout, /^\+\+\+ b\/Dockerfile$/m);
    assert.ok(dry.stdout.includes(`+RUN curl -fsSL ${url} -o /tmp/tool.tgz && echo "${HASH}  /tmp/tool.tgz" | sha256sum -c - && tar xzf /tmp/tool.tgz`));
    assert.ok(dry.stdout.includes(`Dockerfile:2 ${url} source=sibling-checksum sha256=${HASH}`));
    assert.equal(fs.readFileSync(path.join(temp.dir, 'Dockerfile'), 'utf8'), original);

    const write = runCli(['pin', '--write'], { cwd: temp.dir, env });
    assert.equal(write.status, 0, write.stderr);
    assert.equal(write.stdout.trim(), `Dockerfile:2 ${url} source=sibling-checksum sha256=${HASH}`);
    const updated = fs.readFileSync(path.join(temp.dir, 'Dockerfile'), 'utf8');
    assert.ok(updated.includes(`echo "${HASH}  /tmp/tool.tgz" | sha256sum -c -`));

    fs.writeFileSync(path.join(temp.dir, 'Dockerfile'), original);
    const json = runCli(['pin', '--json'], { cwd: temp.dir, env });
    assert.equal(json.status, 0, json.stderr);
    const results = JSON.parse(json.stdout);
    assert.ok(Array.isArray(results));
    assert.equal(results.length, 1);
    assert.deepEqual(Object.keys(results[0]).sort(), [
      'diff',
      'file',
      'hash',
      'hashes',
      'kind',
      'line',
      'rawUrl',
      'reason',
      'source',
      'status',
      'url',
      'warning',
    ]);
    assert.equal(results[0].file, 'Dockerfile');
    assert.equal(results[0].line, 2);
    assert.equal(results[0].status, 'pinned');
    assert.equal(results[0].source, 'sibling-checksum');
    assert.equal(results[0].hash, HASH);
    assert.equal(results[0].warning, null);
    assert.match(results[0].diff, /^--- a\/Dockerfile$/m);
    assert.equal(fs.readFileSync(path.join(temp.dir, 'Dockerfile'), 'utf8'), original);
  } finally {
    temp.cleanup();
  }
});

test('CLI pin: pipe-to-shell reports a reason and leaves the file unchanged', () => {
  const temp = makeTemp();
  try {
    const env = temp.writeFixtures({});
    const original = '#!/bin/sh\ncurl -fsSL https://example.com/install.sh | bash\n';
    fs.writeFileSync(path.join(temp.dir, 'install.sh'), original);
    const result = runCli(['pin', '--write'], { cwd: temp.dir, env });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /not pinned: pipe-to-shell install scripts are not rewritten/);
    assert.equal(fs.readFileSync(path.join(temp.dir, 'install.sh'), 'utf8'), original);
  } finally {
    temp.cleanup();
  }
});

test('CLI pin: unresolved download reports not pinned instead of crashing', () => {
  const temp = makeTemp();
  try {
    const env = temp.writeFixtures({});
    const original = '#!/bin/sh\ncurl -fsSL https://example.com/missing.tgz -o /tmp/missing.tgz && tar xzf /tmp/missing.tgz\n';
    fs.writeFileSync(path.join(temp.dir, 'install.sh'), original);
    const result = runCli(['pin', '--write'], { cwd: temp.dir, env });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /not pinned: HTTP 404/);
    assert.equal(fs.readFileSync(path.join(temp.dir, 'install.sh'), 'utf8'), original);
  } finally {
    temp.cleanup();
  }
});

test('CLI pin: usage errors exit with code 2', () => {
  assert.equal(runCli(['pin', '--dry-run', '--write']).status, 2);
  assert.equal(runCli(['pin', '--bogus']).status, 2);
  assert.equal(runCli(['pin', 'does-not-exist']).status, 2);
});
