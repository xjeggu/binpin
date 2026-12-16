import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pinPaths } from '../src/pin.js';
import { scanPaths } from '../src/scan.js';
import { analyzeDockerfile } from '../src/detect.js';

const H1 = 'a'.repeat(64);
const H2 = 'b'.repeat(64);
const H3 = 'c'.repeat(64);
const H4 = 'd'.repeat(64);

function response({ json, text, status = 200, ok = true }) {
  const result = { ok, status };
  if (json !== undefined) result.json = async () => json;
  if (text !== undefined) result.text = async () => text;
  return result;
}

function makeDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'binpin-pin-'));
}

test('pin: rewrites curl -o, wget -O, curl -O and Dockerfile ADD forms', async () => {
  const dir = makeDir();
  try {
    const dockerfile = [
      'FROM alpine:3.20',
      'RUN curl -fsSL https://example.com/tool.tar.gz -o /tmp/tool.tar.gz && tar -xzf /tmp/tool.tar.gz -C /usr/local/bin',
      'RUN wget -O /tmp/wget.tar.gz https://example.com/wget.tar.gz && tar xzf /tmp/wget.tar.gz',
      'RUN curl -LO https://example.com/app.zip && unzip app.zip -d /opt',
      'ADD https://example.com/bin/tool /usr/local/bin/tool',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(dir, 'Dockerfile'), dockerfile);

    const responses = new Map([
      ['https://example.com/tool.tar.gz.sha256', `${H1}\n`],
      ['https://example.com/wget.tar.gz.sha256', `${H2}  wget.tar.gz\n`],
      ['https://example.com/app.zip.sha256', `${H3}\n`],
      ['https://example.com/bin/tool.sha256', `${H4}  tool\n`],
    ]);
    const fetchImpl = async (url) => {
      if (responses.has(url)) return response({ text: responses.get(url) });
      return response({ status: 404, ok: false, text: '' });
    };

    const outcome = await pinPaths([dir], { cwd: dir, write: true, fetch: fetchImpl });
    assert.equal(outcome.results.length, 4);
    assert.ok(outcome.results.every((result) => result.status === 'pinned'));
    assert.ok(outcome.results.every((result) => result.source === 'sibling-checksum'));

    const updated = fs.readFileSync(path.join(dir, 'Dockerfile'), 'utf8');
    assert.equal(
      updated,
      [
        'FROM alpine:3.20',
        `RUN curl -fsSL https://example.com/tool.tar.gz -o /tmp/tool.tar.gz && echo "${H1}  /tmp/tool.tar.gz" | sha256sum -c - && tar -xzf /tmp/tool.tar.gz -C /usr/local/bin`,
        `RUN wget -O /tmp/wget.tar.gz https://example.com/wget.tar.gz && echo "${H2}  /tmp/wget.tar.gz" | sha256sum -c - && tar xzf /tmp/wget.tar.gz`,
        `RUN curl -LO https://example.com/app.zip && echo "${H3}  app.zip" | sha256sum -c - && unzip app.zip -d /opt`,
        `ADD --checksum=sha256:${H4} https://example.com/bin/tool /usr/local/bin/tool`,
        '',
      ].join('\n'),
    );
    assert.deepEqual(scanPaths([dir], { cwd: dir }), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pin: rewrites piped downloads to tar and to stream commands', async () => {
  const dir = makeDir();
  try {
    fs.writeFileSync(
      path.join(dir, 'install.sh'),
      [
        '#!/bin/sh',
        'curl -fsSL https://example.com/app.tar.gz | tar -xz -C /opt',
        'wget -qO- https://example.com/data.tar.gz | gunzip',
        '',
      ].join('\n'),
    );
    const responses = new Map([
      ['https://example.com/app.tar.gz.sha256', `${H1}\n`],
      ['https://example.com/data.tar.gz.sha256', `${H2}\n`],
    ]);
    const fetchImpl = async (url) => {
      if (responses.has(url)) return response({ text: responses.get(url) });
      return response({ status: 404, ok: false, text: '' });
    };

    const outcome = await pinPaths(['install.sh'], { cwd: dir, write: true, fetch: fetchImpl });
    assert.equal(outcome.results.length, 2);
    assert.ok(outcome.results.every((result) => result.status === 'pinned'));

    const updated = fs.readFileSync(path.join(dir, 'install.sh'), 'utf8');
    assert.equal(
      updated,
      [
        '#!/bin/sh',
        `curl -fsSL https://example.com/app.tar.gz -o /tmp/binpin.app.tar.gz && echo "${H1}  /tmp/binpin.app.tar.gz" | sha256sum -c - && tar -xz -C /opt -f /tmp/binpin.app.tar.gz && rm -f /tmp/binpin.app.tar.gz`,
        `wget -q -O /tmp/binpin.data.tar.gz https://example.com/data.tar.gz && echo "${H2}  /tmp/binpin.data.tar.gz" | sha256sum -c - && gunzip < /tmp/binpin.data.tar.gz && rm -f /tmp/binpin.data.tar.gz`,
        '',
      ].join('\n'),
    );
    assert.deepEqual(scanPaths([dir], { cwd: dir }), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pin: dry-run returns a unified diff and leaves files unchanged', async () => {
  const dir = makeDir();
  try {
    const original = [
      'FROM alpine:3.20',
      'RUN curl -fsSL https://example.com/tool.tgz -o /tmp/tool.tgz && tar xzf /tmp/tool.tgz',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(dir, 'Dockerfile'), original);
    const fetchImpl = async (url) => {
      if (url === 'https://example.com/tool.tgz.sha256') return response({ text: `${H1}\n` });
      return response({ status: 404, ok: false, text: '' });
    };

    const outcome = await pinPaths([dir], { cwd: dir, fetch: fetchImpl });
    assert.equal(fs.readFileSync(path.join(dir, 'Dockerfile'), 'utf8'), original);
    assert.equal(outcome.diffs.length, 1);
    assert.match(outcome.diffs[0].diff, /^--- a\/Dockerfile$/m);
    assert.match(outcome.diffs[0].diff, /^\+\+\+ b\/Dockerfile$/m);
    assert.match(outcome.diffs[0].diff, /^@@ /m);
    assert.ok(outcome.diffs[0].diff.includes(`+RUN curl -fsSL https://example.com/tool.tgz -o /tmp/tool.tgz && echo "${H1}  /tmp/tool.tgz" | sha256sum -c - && tar xzf /tmp/tool.tgz`));
    assert.ok(outcome.diffs[0].diff.includes('-RUN curl -fsSL https://example.com/tool.tgz'));
    assert.equal(outcome.results[0].diff, outcome.diffs[0].diff);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pin: variable URLs get a pin comment and check reports stale-pin after a change', async () => {
  const dir = makeDir();
  try {
    fs.writeFileSync(
      path.join(dir, 'Dockerfile'),
      [
        'FROM alpine:3.20',
        'ARG VERSION=1.2.3',
        'RUN curl -fsSL https://example.com/tool_${VERSION}.tgz -o /tmp/tool.tgz && tar xzf /tmp/tool.tgz',
        'ADD https://example.com/bin/tool_${VERSION} /usr/local/bin/tool',
        '',
      ].join('\n'),
    );
    const fetchImpl = async (url) => {
      if (url === 'https://example.com/tool_1.2.3.tgz.sha256') return response({ text: `${H1}\n` });
      if (url === 'https://example.com/bin/tool_1.2.3.sha256') return response({ text: `${H2}\n` });
      return response({ status: 404, ok: false, text: '' });
    };

    await pinPaths([dir], { cwd: dir, write: true, fetch: fetchImpl });
    const updated = fs.readFileSync(path.join(dir, 'Dockerfile'), 'utf8');
    assert.equal(
      updated,
      [
        'FROM alpine:3.20',
        'ARG VERSION=1.2.3',
        '# binpin: sha256 pinned for VERSION=1.2.3',
        `RUN curl -fsSL https://example.com/tool_\${VERSION}.tgz -o /tmp/tool.tgz && echo "${H1}  /tmp/tool.tgz" | sha256sum -c - && tar xzf /tmp/tool.tgz`,
        '# binpin: sha256 pinned for VERSION=1.2.3',
        `ADD --checksum=sha256:${H2} https://example.com/bin/tool_\${VERSION} /usr/local/bin/tool`,
        '',
      ].join('\n'),
    );
    assert.deepEqual(scanPaths([dir], { cwd: dir }), []);

    const stale = updated.replace('ARG VERSION=1.2.3', 'ARG VERSION=1.2.4');
    fs.writeFileSync(path.join(dir, 'Dockerfile'), stale);
    const findings = scanPaths([dir], { cwd: dir });
    assert.equal(findings.length, 2);
    assert.ok(findings.every((finding) => finding.kind === 'stale-pin'));
    assert.ok(findings.every((finding) => finding.fixable === false));
    assert.equal(findings[0].url, 'https://example.com/tool_1.2.4.tgz');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pin: shell variable pin comment also becomes stale after a change', async () => {
  const dir = makeDir();
  try {
    fs.writeFileSync(
      path.join(dir, 'install.sh'),
      [
        '#!/bin/sh',
        'APP_VERSION="1.4.0"',
        'curl -fsSL "https://example.com/app_${APP_VERSION}.tgz" -o /tmp/app.tgz && tar xzf /tmp/app.tgz',
        '',
      ].join('\n'),
    );
    const fetchImpl = async (url) => {
      if (url === 'https://example.com/app_1.4.0.tgz.sha256') return response({ text: `${H1}\n` });
      return response({ status: 404, ok: false, text: '' });
    };

    await pinPaths([dir], { cwd: dir, write: true, fetch: fetchImpl });
    const updated = fs.readFileSync(path.join(dir, 'install.sh'), 'utf8');
    assert.match(updated, /# binpin: sha256 pinned for APP_VERSION=1\.4\.0/);
    assert.deepEqual(scanPaths([dir], { cwd: dir }), []);

    fs.writeFileSync(path.join(dir, 'install.sh'), updated.replace('APP_VERSION="1.4.0"', 'APP_VERSION="1.5.0"'));
    const findings = scanPaths([dir], { cwd: dir });
    assert.equal(findings.length, 1);
    assert.equal(findings[0].kind, 'stale-pin');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pin: workflow block download is pinned with a comment and verified', async () => {
  const dir = makeDir();
  try {
    fs.mkdirSync(path.join(dir, '.github', 'workflows'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.github', 'workflows', 'build.yml'),
      [
        'name: build',
        'on: push',
        'env:',
        '  TOOL_VERSION: 3.1.0',
        'jobs:',
        '  build:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - name: install',
        '        run: |',
        '          curl -fsSL "https://example.com/tool-${TOOL_VERSION}.tgz" -o /tmp/tool.tgz',
        '          tar xzf /tmp/tool.tgz',
        '',
      ].join('\n'),
    );
    const fetchImpl = async (url) => {
      if (url === 'https://example.com/tool-3.1.0.tgz.sha256') return response({ text: `${H1}\n` });
      return response({ status: 404, ok: false, text: '' });
    };

    const outcome = await pinPaths([dir], { cwd: dir, write: true, fetch: fetchImpl });
    assert.equal(outcome.results.length, 1);
    assert.equal(outcome.results[0].status, 'pinned');
    const updated = fs.readFileSync(path.join(dir, '.github', 'workflows', 'build.yml'), 'utf8');
    assert.ok(updated.includes('          # binpin: sha256 pinned for TOOL_VERSION=3.1.0'));
    assert.ok(updated.includes(`&& echo "${H1}  /tmp/tool.tgz" | sha256sum -c -`));
    assert.deepEqual(scanPaths([dir], { cwd: dir }), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pin: multi-arch URL emits a case statement selecting the hash', async () => {
  const dir = makeDir();
  try {
    fs.writeFileSync(
      path.join(dir, 'Dockerfile'),
      [
        'FROM alpine:3.20',
        'ARG TARGETARCH',
        'ARG VERSION=1.0.0',
        'RUN curl -fsSL "https://github.com/acme/app/releases/download/v${VERSION}/app_${VERSION}_linux_${TARGETARCH}.tar.gz" | tar xz -C /usr/local/bin',
        '',
      ].join('\n'),
    );
    const apiUrl = 'https://api.github.com/repos/acme/app/releases/tags/v1.0.0';
    const checksumUrl = 'https://github.com/acme/app/releases/download/v1.0.0/checksums.txt';
    const fetchImpl = async (url) => {
      if (url === apiUrl) {
        return response({
          json: { assets: [{ name: 'checksums.txt', browser_download_url: checksumUrl }] },
        });
      }
      if (url === checksumUrl) {
        return response({
          text: `${H1}  app_1.0.0_linux_amd64.tar.gz\n${H2}  app_1.0.0_linux_arm64.tar.gz\n`,
        });
      }
      return response({ status: 404, ok: false, text: '' });
    };

    const outcome = await pinPaths([dir], { cwd: dir, write: true, fetch: fetchImpl });
    assert.equal(outcome.results.length, 1);
    assert.equal(outcome.results[0].status, 'pinned');
    assert.equal(outcome.results[0].source, 'release-checksums');
    assert.deepEqual(outcome.results[0].hashes, { amd64: H1, arm64: H2 });

    const updated = fs.readFileSync(path.join(dir, 'Dockerfile'), 'utf8');
    assert.ok(updated.includes('# binpin: sha256 pinned for VERSION=1.0.0'));
    assert.ok(updated.includes(`case "\${TARGETARCH}" in amd64) _binpin_sha=${H1} ;; arm64) _binpin_sha=${H2} ;;`));
    assert.ok(updated.includes('sha256sum -c -'));
    assert.ok(updated.includes('rm -f /tmp/binpin.app_1.0.0_linux_${TARGETARCH}.tar.gz'));
    assert.deepEqual(scanPaths([dir], { cwd: dir }), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pin: unresolved architecture leaves the file unchanged', async () => {
  const dir = makeDir();
  try {
    const original = [
      'FROM alpine:3.20',
      'ARG TARGETARCH',
      'RUN curl -fsSL "https://github.com/acme/app/releases/download/v1.0.0/app_${TARGETARCH}.tgz" -o /tmp/app.tgz && tar xzf /tmp/app.tgz',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(dir, 'Dockerfile'), original);
    const apiUrl = 'https://api.github.com/repos/acme/app/releases/tags/v1.0.0';
    const checksumUrl = 'https://github.com/acme/app/releases/download/v1.0.0/checksums.txt';
    const fetchImpl = async (url) => {
      if (url === apiUrl) {
        return response({
          json: { assets: [{ name: 'checksums.txt', browser_download_url: checksumUrl }] },
        });
      }
      if (url === checksumUrl) return response({ text: `${H1}  app_amd64.tgz\n` });
      return response({ status: 404, ok: false, text: '' });
    };

    const outcome = await pinPaths([dir], { cwd: dir, write: true, fetch: fetchImpl });
    assert.equal(outcome.results[0].status, 'not-pinned');
    assert.equal(outcome.results[0].reason, 'not fixable: unresolved architecture');
    assert.equal(fs.readFileSync(path.join(dir, 'Dockerfile'), 'utf8'), original);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pin: computed hash is used as fallback and always reports a warning', async () => {
  const dir = makeDir();
  try {
    const payload = 'raw binary content';
    const expected = crypto.createHash('sha256').update(payload).digest('hex');
    fs.writeFileSync(
      path.join(dir, 'install.sh'),
      '#!/bin/sh\ncurl -fsSL https://example.com/raw.bin -o /tmp/raw.bin && chmod +x /tmp/raw.bin\n',
    );
    const fetchImpl = async (url) => {
      if (url === 'https://example.com/raw.bin') return response({ text: payload });
      return response({ status: 404, ok: false, text: '' });
    };

    const outcome = await pinPaths([dir], { cwd: dir, write: true, fetch: fetchImpl });
    const result = outcome.results[0];
    assert.equal(result.status, 'pinned');
    assert.equal(result.source, 'computed');
    assert.equal(result.hash, expected);
    assert.match(result.warning, /computed sha256/);
    assert.match(result.warning, /trust on first use/);
    assert.ok(fs.readFileSync(path.join(dir, 'install.sh'), 'utf8').includes(expected));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pin: network errors report not pinned and never crash', async () => {
  const dir = makeDir();
  try {
    const original = '#!/bin/sh\ncurl -fsSL https://example.com/tool.tgz -o /tmp/tool.tgz && tar xzf /tmp/tool.tgz\n';
    fs.writeFileSync(path.join(dir, 'install.sh'), original);
    const fetchImpl = async () => {
      throw new Error('network down');
    };
    const outcome = await pinPaths([dir], { cwd: dir, write: true, fetch: fetchImpl });
    assert.equal(outcome.results[0].status, 'not-pinned');
    assert.match(outcome.results[0].reason, /network down/);
    assert.equal(fs.readFileSync(path.join(dir, 'install.sh'), 'utf8'), original);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pin: pipe-to-shell install scripts are never rewritten', async () => {
  const dir = makeDir();
  try {
    const original = '#!/bin/sh\ncurl -fsSL https://example.com/install.sh | bash\n';
    fs.writeFileSync(path.join(dir, 'install.sh'), original);
    let fetched = 0;
    const fetchImpl = async () => {
      fetched++;
      return response({ status: 404, ok: false, text: '' });
    };
    const outcome = await pinPaths([dir], { cwd: dir, write: true, fetch: fetchImpl });
    assert.equal(outcome.results[0].status, 'not-pinned');
    assert.match(outcome.results[0].reason, /pipe-to-shell/);
    assert.equal(fetched, 0);
    assert.equal(fs.readFileSync(path.join(dir, 'install.sh'), 'utf8'), original);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pin: wget --span-hosts is treated as a boolean flag and the download is pinned', async () => {
  const original = 'FROM alpine\nRUN wget --span-hosts https://example.com/f -O f && tar xf f\n';
  const findings = analyzeDockerfile(original);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].url, 'https://example.com/f');

  const dir = makeDir();
  try {
    fs.writeFileSync(path.join(dir, 'Dockerfile'), original);
    const fetchImpl = async (url) => {
      if (url === 'https://example.com/f.sha256') return response({ text: `${H1}\n` });
      return response({ status: 404, ok: false, text: '' });
    };
    const outcome = await pinPaths([dir], { cwd: dir, write: true, fetch: fetchImpl });
    assert.equal(outcome.results.length, 1);
    assert.equal(outcome.results[0].status, 'pinned');
    const updated = fs.readFileSync(path.join(dir, 'Dockerfile'), 'utf8');
    assert.ok(updated.includes(`RUN wget --span-hosts https://example.com/f -O f && echo "${H1}  f" | sha256sum -c - && tar xf f`));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
