import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { verifyPaths, findPins } from '../src/verify.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const cli = path.join(root, 'src', 'cli.js');

function makeDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'binpin-verify-'));
}

function response({ json, text, status = 200, ok = true, delay = 0 }) {
  const make = () => {
    const result = { ok, status };
    if (json !== undefined) result.json = async () => json;
    if (text !== undefined) result.text = async () => text;
    return result;
  };
  if (!delay) return Promise.resolve(make());
  return new Promise((resolve) => setTimeout(() => resolve(make()), delay));
}

test('verify: ok and mismatch are reported with expected and actual hashes', async () => {
  const dir = makeDir();
  try {
    const good = 'good payload';
    const bad = 'bad payload';
    const goodHash = crypto.createHash('sha256').update(good).digest('hex');
    const badHash = crypto.createHash('sha256').update(bad).digest('hex');
    fs.writeFileSync(
      path.join(dir, 'install.sh'),
      [
        '#!/bin/sh',
        `curl -fsSL https://example.com/good.tgz -o /tmp/good.tgz && echo "${goodHash}  /tmp/good.tgz" | sha256sum -c - && tar xzf /tmp/good.tgz`,
        `curl -fsSL https://example.com/bad.tgz -o /tmp/bad.tgz && echo "${goodHash}  /tmp/bad.tgz" | sha256sum -c - && tar xzf /tmp/bad.tgz`,
        '',
      ].join('\n'),
    );
    const fetchImpl = async (url) => {
      if (url === 'https://example.com/good.tgz') return response({ text: good });
      if (url === 'https://example.com/bad.tgz') return response({ text: bad });
      return response({ status: 404, ok: false, text: '' });
    };
    const outcome = await verifyPaths([dir], { cwd: dir, fetch: fetchImpl });
    assert.equal(outcome.results.length, 2);
    assert.equal(outcome.results[0].status, 'ok');
    assert.equal(outcome.results[0].actual, goodHash);
    assert.equal(outcome.results[1].status, 'mismatch');
    assert.equal(outcome.results[1].expected, goodHash);
    assert.equal(outcome.results[1].actual, badHash);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('verify: network errors produce error status and concurrency stays at 4', async () => {
  const dir = makeDir();
  try {
    const lines = ['#!/bin/sh'];
    for (let i = 0; i < 8; i++) {
      lines.push(
        `curl -fsSL https://example.com/tool${i}.bin -o /tmp/tool${i}.bin && echo "${'a'.repeat(64)}  /tmp/tool${i}.bin" | sha256sum -c - && chmod +x /tmp/tool${i}.bin`,
      );
    }
    fs.writeFileSync(path.join(dir, 'install.sh'), `${lines.join('\n')}\n`);
    let active = 0;
    let maxActive = 0;
    const fetchImpl = async (url) => {
      active++;
      maxActive = Math.max(maxActive, active);
      try {
        if (url.endsWith('tool7.bin')) throw new Error('network down');
        return await response({ text: 'payload', delay: 10 });
      } finally {
        active--;
      }
    };
    const outcome = await verifyPaths([dir], { cwd: dir, fetch: fetchImpl });
    assert.equal(outcome.results.length, 8);
    assert.equal(outcome.results.filter((r) => r.status === 'mismatch').length, 7);
    const errorResult = outcome.results.find((r) => r.status === 'error');
    assert.ok(errorResult);
    assert.match(errorResult.error, /network down/);
    assert.ok(maxActive <= 4, `expected <= 4 concurrent fetches, got ${maxActive}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('verify: Dockerfile ADD --checksum pins are found and verified', async () => {
  const dir = makeDir();
  try {
    const payload = 'binary-content';
    const hash = crypto.createHash('sha256').update(payload).digest('hex');
    fs.writeFileSync(
      path.join(dir, 'Dockerfile'),
      [
        'FROM alpine:3.20',
        `ADD --checksum=sha256:${hash} https://example.com/bin/tool /usr/local/bin/tool`,
        '',
      ].join('\n'),
    );
    const pins = findPins('Dockerfile', fs.readFileSync(path.join(dir, 'Dockerfile'), 'utf8'));
    assert.equal(pins.length, 1);
    assert.equal(pins[0].expected, hash);
    const fetchImpl = async () => response({ text: payload });
    const outcome = await verifyPaths([dir], { cwd: dir, fetch: fetchImpl });
    assert.equal(outcome.results[0].status, 'ok');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('verify CLI: --json output and exit codes', () => {
  const dir = makeDir();
  const fixture = path.join(dir, 'fixtures.json');
  try {
    const payload = 'cli payload';
    const hash = crypto.createHash('sha256').update(payload).digest('hex');
    fs.writeFileSync(
      path.join(dir, 'install.sh'),
      [
        '#!/bin/sh',
        `curl -fsSL https://example.com/tool.tgz -o /tmp/tool.tgz && echo "${hash}  /tmp/tool.tgz" | sha256sum -c - && tar xzf /tmp/tool.tgz`,
        '',
      ].join('\n'),
    );
    fs.writeFileSync(fixture, JSON.stringify({
      urls: {
        'https://example.com/tool.tgz': { text: payload },
      },
    }));
    const good = spawnSync(process.execPath, [cli, 'verify', '--json', 'install.sh'], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, BINPIN_FETCH_FIXTURES: fixture },
    });
    assert.equal(good.status, 0, good.stderr);
    const results = JSON.parse(good.stdout);
    assert.equal(results.length, 1);
    assert.equal(results[0].status, 'ok');
    assert.equal(results[0].file, 'install.sh');
    assert.equal(results[0].line, 2);

    fs.writeFileSync(fixture, JSON.stringify({ urls: {} }));
    const missing = spawnSync(process.execPath, [cli, 'verify', 'install.sh'], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, BINPIN_FETCH_FIXTURES: fixture },
    });
    assert.equal(missing.status, 1);
    assert.match(missing.stdout, /install\.sh:2 error https:\/\/example\.com\/tool\.tgz HTTP 404/);

    const badFormat = spawnSync(process.execPath, [cli, 'verify', '--format', 'json', 'install.sh'], {
      cwd: dir,
      encoding: 'utf8',
    });
    assert.equal(badFormat.status, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
