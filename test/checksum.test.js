import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  parseChecksumFile,
  lookupChecksum,
  parseGithubReleaseUrl,
  createHashResolver,
  detectArchPlaceholder,
} from '../src/checksum.js';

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

test('parseChecksumFile: sha256sum, binary marker and BSD formats', () => {
  const text = [
    '# checksums',
    `${H1}  foo.tar.gz`,
    `${H2} *bar.zip`,
    `SHA256 (baz.deb) = ${H3}`,
    '',
  ].join('\n');
  const parsed = parseChecksumFile(text);
  assert.deepEqual(parsed.entries, [
    { name: 'foo.tar.gz', hash: H1 },
    { name: 'bar.zip', hash: H2 },
    { name: 'baz.deb', hash: H3 },
  ]);
  assert.equal(parsed.singleHash, null);
  assert.equal(lookupChecksum(parsed, 'foo.tar.gz'), H1);
  assert.equal(lookupChecksum(parsed, 'bar.zip'), H2);
  assert.equal(lookupChecksum(parsed, 'baz.deb'), H3);
  assert.equal(lookupChecksum(parsed, 'missing.bin'), null);
});

test('parseChecksumFile: single-hash files and path-like names', () => {
  const single = parseChecksumFile(`${H4}\n`);
  assert.equal(single.singleHash, H4);
  assert.deepEqual(single.entries, []);
  assert.equal(lookupChecksum(single, 'anything.tgz'), H4);

  const named = parseChecksumFile(`./dist/tool.tgz  ${H1}\n${H2}  tool.tgz\n`);
  assert.equal(lookupChecksum(named, 'tool.tgz'), H2);
  assert.equal(lookupChecksum(named, 'dist/tool.tgz'), H2);
});

test('parseGithubReleaseUrl parses release download URLs only', () => {
  assert.deepEqual(
    parseGithubReleaseUrl('https://github.com/acme/app/releases/download/v1.2.3/app_1.2.3.tar.gz'),
    { owner: 'acme', repo: 'app', tag: 'v1.2.3', asset: 'app_1.2.3.tar.gz' },
  );
  assert.equal(parseGithubReleaseUrl('https://example.com/app/releases/download/v1/app.tgz'), null);
  assert.equal(parseGithubReleaseUrl('https://github.com/acme/app/archive/refs/tags/v1.tar.gz'), null);
});

test('detectArchPlaceholder finds every supported architecture expression', () => {
  assert.deepEqual(
    detectArchPlaceholder('https://example.com/tool_${TARGETARCH}.tgz'),
    { placeholder: '${TARGETARCH}', amd64: 'amd64', arm64: 'arm64', expr: '${TARGETARCH}' },
  );
  assert.equal(
    detectArchPlaceholder('https://example.com/tool_$(uname -m).tgz').placeholder,
    '$(uname -m)',
  );
  assert.equal(detectArchPlaceholder('https://example.com/tool.tgz'), null);
});

test('resolver: GitHub release checksum file is preferred and cached', async () => {
  const calls = [];
  const apiUrl = 'https://api.github.com/repos/acme/app/releases/tags/v1.0.0';
  const checksumUrl = 'https://github.com/acme/app/releases/download/v1.0.0/checksums.txt';
  const assetUrl = 'https://github.com/acme/app/releases/download/v1.0.0/tool.tar.gz';
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (url === apiUrl) {
      return response({
        json: {
          assets: [
            { name: 'tool.tar.gz.sha256', browser_download_url: 'https://example.com/tool.tar.gz.sha256' },
            { name: 'checksums.txt', browser_download_url: checksumUrl },
          ],
        },
      });
    }
    if (url === checksumUrl) {
      return response({ text: `SHA256 (tool.tar.gz) = ${H1}\n` });
    }
    return response({ status: 404, ok: false, text: '' });
  };

  const resolver = createHashResolver({ fetch: fetchImpl, token: 'secret-token' });
  const first = await resolver.resolve(assetUrl);
  assert.deepEqual(first, { ok: true, hash: H1, source: 'release-checksums' });

  const second = await resolver.resolve(assetUrl);
  assert.deepEqual(second, first);
  assert.equal(calls.filter((call) => call.url === apiUrl).length, 1);
  assert.equal(calls.filter((call) => call.url === checksumUrl).length, 1);
  assert.equal(calls.some((call) => call.url === 'https://example.com/tool.tar.gz.sha256'), false);
  assert.equal(calls[0].init.headers.Authorization, 'Bearer secret-token');
  assert.equal(calls[0].init.headers['User-Agent'], 'binpin');
});

test('resolver: sibling checksum files and SHA256SUMS are used for other hosts', async () => {
  const responses = new Map([
    [`https://example.com/a/tool.tgz.sha256`, response({ text: `${H1}\n` })],
    [`https://example.com/b/tool.tgz.sha256sum`, response({ text: `${H2} *tool.tgz\n` })],
    [`https://example.com/c/SHA256SUMS`, response({ text: `${H3}  tool.tgz\n` })],
  ]);
  const fetchImpl = async (url) => responses.get(url) || response({ status: 404, ok: false, text: '' });
  const resolver = createHashResolver({ fetch: fetchImpl });

  assert.deepEqual(await resolver.resolve('https://example.com/a/tool.tgz'), {
    ok: true,
    hash: H1,
    source: 'sibling-checksum',
  });
  assert.deepEqual(await resolver.resolve('https://example.com/b/tool.tgz'), {
    ok: true,
    hash: H2,
    source: 'sibling-checksum',
  });
  assert.deepEqual(await resolver.resolve('https://example.com/c/tool.tgz'), {
    ok: true,
    hash: H3,
    source: 'sibling-checksum',
  });
});

test('resolver: computed fallback hashes the download and returns a warning', async () => {
  const payload = 'small binary payload';
  const expected = crypto.createHash('sha256').update(payload).digest('hex');
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url === 'https://example.com/raw.bin') {
      return response({ text: payload });
    }
    return response({ status: 404, ok: false, text: '' });
  };
  const resolver = createHashResolver({ fetch: fetchImpl });

  const first = await resolver.resolve('https://example.com/raw.bin');
  assert.equal(first.ok, true);
  assert.equal(first.hash, expected);
  assert.equal(first.source, 'computed');
  assert.match(first.warning, /trust on first use/);

  const count = calls.length;
  await resolver.resolve('https://example.com/raw.bin');
  assert.equal(calls.length, count);
});

test('resolver: network errors return a failure instead of throwing', async () => {
  const fetchImpl = async () => {
    throw new Error('network down');
  };
  const resolver = createHashResolver({ fetch: fetchImpl });
  const result = await resolver.resolve('https://example.com/tool.tgz');
  assert.equal(result.ok, false);
  assert.match(result.error, /network down/);
});

test('resolver: architecture lookup resolves amd64 and arm64 from release checksums', async () => {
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
        text: `${H1}  app_amd64.tgz\n${H2}  app_arm64.tgz\n`,
      });
    }
    return response({ status: 404, ok: false, text: '' });
  };
  const resolver = createHashResolver({ fetch: fetchImpl });
  const arch = detectArchPlaceholder('https://github.com/acme/app/releases/download/v1.0.0/app_${TARGETARCH}.tgz');
  const result = await resolver.resolveArch(
    'https://github.com/acme/app/releases/download/v1.0.0/app_${TARGETARCH}.tgz',
    arch,
  );
  assert.deepEqual(result, {
    ok: true,
    source: 'release-checksums',
    hashes: { amd64: H1, arm64: H2 },
  });
});

test('resolver: architecture lookup fails cleanly when an asset is missing', async () => {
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
  const resolver = createHashResolver({ fetch: fetchImpl });
  const url = 'https://github.com/acme/app/releases/download/v1.0.0/app_${TARGETARCH}.tgz';
  const result = await resolver.resolveArch(url, detectArchPlaceholder(url));
  assert.equal(result.ok, false);
  assert.equal(result.error, 'not fixable: unresolved architecture');
});
