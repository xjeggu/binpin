import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeShellFile } from '../src/detect.js';
import { unifiedDiff } from '../src/diff.js';
import { parseChecksumFileWithOrder, createHashResolver, proxyHint } from '../src/checksum.js';

const H1 = 'a'.repeat(64);
const H2 = 'b'.repeat(64);

function response({ json, text, status = 200, ok = true }) {
  const result = { ok, status };
  if (json !== undefined) result.json = async () => json;
  if (text !== undefined) result.text = async () => text;
  return result;
}

test('precision: verification later in the script with openssl sha1 -sha256 counts', () => {
  const content = [
    '#!/bin/sh',
    'downloadFile() {',
    '  HELM_TMP_FILE="/tmp/helm.tar.gz"',
    '  curl -SsL "https://get.helm.sh/helm.tar.gz" -o "$HELM_TMP_FILE"',
    '}',
    'verifyChecksum() {',
    '  local sum=$(openssl sha1 -sha256 ${HELM_TMP_FILE} | awk \'{print $2}\')',
    '  local expected_sum=$(cat ${HELM_SUM_FILE})',
    '  if [ "$sum" != "$expected_sum" ]; then exit 1; fi',
    '}',
    '',
  ].join('\n');
  assert.deepEqual(analyzeShellFile(content), []);
});

test('precision: shasum and minisign with the downloaded file count as verification', () => {
  const shasum = [
    '#!/bin/sh',
    'curl -fsSL https://example.com/tool.tgz -o tool.tgz',
    'shasum -a 256 tool.tgz',
  ].join('\n');
  assert.deepEqual(analyzeShellFile(shasum), []);

  const minisign = [
    '#!/bin/sh',
    'curl -fsSL https://example.com/tool -o /tmp/tool',
    'minisign -V -p key.pub -m /tmp/tool',
  ].join('\n');
  assert.deepEqual(analyzeShellFile(minisign), []);
});

test('precision: data and metadata downloads are not findings', () => {
  const content = [
    '#!/bin/sh',
    'curl -fsSO https://example.com/rancher.openvex.json.gz',
    'gzip -d rancher.openvex.json.gz',
    'github_url="https://example.com/k3s-rootless.service"',
    'curl -LJO "$github_url"',
    'mv k3s-rootless.service /opt/config/',
    'curl -fsSL "https://example.com/Packages.bz2" | bunzip2',
  ].join('\n');
  assert.deepEqual(analyzeShellFile(content), []);
});

test('precision: unresolved URL variables are reported as not fixable', () => {
  const content = [
    '#!/bin/sh',
    'bin_path=/tmp',
    'curl -o "$bin_path/direnv$exe" -fL "$download_url"',
    'chmod a+x "$bin_path/direnv$exe"',
  ].join('\n');
  const findings = analyzeShellFile(content);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].line, 3);
  assert.equal(findings[0].url, '$download_url');
  assert.equal(findings[0].rawUrl, '$download_url');
  assert.equal(findings[0].kind, 'binary');
  assert.equal(findings[0].fixable, false);
});

test('precision: helper function positional downloads are reported once inside the function', () => {
  const content = [
    '#!/bin/sh',
    'try_curl() {',
    '  if [[ $1 =~ tar.gz$ ]]; then',
    '    curl -fL $1 | tar -xzf -',
    '  else',
    '    local temp',
    '    temp=$(mktemp)',
    '    curl -fLo "$temp" $1 && unzip -o "$temp"',
    '  fi',
    '}',
    'url=https://github.com/acme/app/releases/download/v1/app.tar.gz',
    'try_curl "$url"',
  ].join('\n');
  const findings = analyzeShellFile(content);
  assert.equal(findings.length, 2);
  assert.equal(findings[0].line, 4);
  assert.equal(findings[0].url, '$1');
  assert.equal(findings[0].fixable, false);
  assert.equal(findings[1].line, 8);
  assert.equal(findings[1].url, '$1');
});

test('precision: positional patch targets only match usage in the same function', () => {
  const content = [
    '#!/bin/sh',
    'download() {',
    '  curl -o $1 -sfL $2',
    '}',
    'unrelated() {',
    '  unzip -o $1',
    '}',
  ].join('\n');
  assert.deepEqual(analyzeShellFile(content), []);
});

test('precision: gawk -f and source run the downloaded file', () => {
  const content = [
    '#!/bin/sh',
    'wget -qO "$jqt" "https://example.com/scripts/jq-template.awk"',
    'gawk -f "$jqt" "$template"',
    'curl -fsSL https://example.com/helper.sh -o /tmp/helper.sh',
    'source /tmp/helper.sh',
  ].join('\n');
  const findings = analyzeShellFile(content);
  assert.equal(findings.length, 2);
  assert.equal(findings[0].kind, 'binary');
  assert.equal(findings[1].kind, 'binary');
});

test('precision: unified diff strips the leading slash for absolute paths', () => {
  const diff = unifiedDiff('/tmp/work/Dockerfile', 'a\n', 'b\n');
  assert.match(diff, /^--- a\/tmp\/work\/Dockerfile$/m);
  assert.match(diff, /^\+\+\+ b\/tmp\/work\/Dockerfile$/m);
  assert.equal(diff.includes('a//'), false);
});

test('precision: multi-column checksums use checksums_hashes_order', () => {
  const order = ['CRC32', 'MD5', 'SHA1', 'SHA-256'];
  const text = [
    `yq_linux_amd64  12345678  6ca06e975b23a456d13b83bc882af06b  5b3109f6ffa4650b6e07d5329aab646dd46908a0  ${H1}`,
    '',
  ].join('\n');
  const parsed = parseChecksumFileWithOrder(text, order);
  assert.deepEqual(parsed.entries, [{ name: 'yq_linux_amd64', hash: H1 }]);
});

test('precision: yq release checksums resolve with source release-checksums', async () => {
  const apiUrl = 'https://api.github.com/repos/mikefarah/yq/releases/tags/v4.44.3';
  const checksumsUrl = 'https://github.com/mikefarah/yq/releases/download/v4.44.3/checksums';
  const orderUrl = 'https://github.com/mikefarah/yq/releases/download/v4.44.3/checksums_hashes_order';
  const fetchImpl = async (url) => {
    if (url === apiUrl) {
      return response({
        json: {
          assets: [
            { name: 'checksums', browser_download_url: checksumsUrl },
            { name: 'checksums_hashes_order', browser_download_url: orderUrl },
          ],
        },
      });
    }
    if (url === orderUrl) return response({ text: 'CRC32\nMD5\nSHA1\nSHA-256\n' });
    if (url === checksumsUrl) {
      return response({ text: `yq_linux_amd64  12345678  6ca06e975b23a456d13b83bc882af06b  5b3109f6ffa4650b6e07d5329aab646dd46908a0  ${H1}\n` });
    }
    return response({ status: 404, ok: false, text: '' });
  };
  const resolver = createHashResolver({ fetch: fetchImpl });
  const result = await resolver.resolve(
    'https://github.com/mikefarah/yq/releases/download/v4.44.3/yq_linux_amd64',
  );
  assert.deepEqual(result, { ok: true, hash: H1, source: 'release-checksums' });
});

test('precision: proxyHint suggests NODE_USE_ENV_PROXY=1 only when needed', () => {
  const hint = proxyHint({ HTTPS_PROXY: 'http://proxy:8080' });
  assert.match(hint, /NODE_USE_ENV_PROXY=1/);
  assert.equal(proxyHint({ https_proxy: 'http://proxy:8080', NODE_USE_ENV_PROXY: '1' }), null);
  assert.equal(proxyHint({}), null);
});
