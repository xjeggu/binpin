/**
 * Checksum file parsing and SHA-256 resolution.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

/**
 * @param {string} name
 * @returns {string}
 */
function baseName(name) {
  return path.posix.basename(name.replace(/\\/g, '/'));
}

/**
 * Parse a checksum file in sha256sum, GoReleaser or BSD format.
 * Single-hash files are exposed through singleHash.
 * @param {string} text
 * @returns {{entries: {name: string, hash: string}[], singleHash: string | null}}
 */
export function parseChecksumFile(text) {
  const entries = [];
  let singleHash = null;
  const lines = String(text).split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    const single = /^([0-9a-fA-F]{64})$/.exec(line);
    if (single) {
      if (!singleHash) singleHash = single[1].toLowerCase();
      continue;
    }

    const bsd = /^SHA256\s*\((.+)\)\s*=\s*([0-9a-fA-F]{64})\s*$/i.exec(line);
    if (bsd) {
      entries.push({ name: bsd[1].trim(), hash: bsd[2].toLowerCase() });
      continue;
    }

    const plain = /^([0-9a-fA-F]{64})\s+\*?(.+?)\s*$/.exec(line);
    if (plain) {
      entries.push({
        name: plain[2].replace(/^\.\//, '').trim(),
        hash: plain[1].toLowerCase(),
      });
    }
  }

  return { entries, singleHash };
}

/**
 * Find the hash for an asset in a parsed checksum file.
 * @param {{entries: {name: string, hash: string}[], singleHash: string | null}} parsed
 * @param {string} assetName
 * @returns {string | null}
 */
/**
 * Parse a multi-column checksum file (for example yq releases) where columns
 * follow the algorithm order listed in a companion file.
 * @param {string} text
 * @param {string[]} order
 * @returns {{entries: {name: string, hash: string}[], singleHash: string | null}}
 */
export function parseChecksumFileWithOrder(text, order) {
  const entries = [];
  const algorithms = (order || []).map((name) => name.toUpperCase().replace(/[^A-Z0-9]/g, ''));
  const shaIndex = algorithms.indexOf('SHA256');
  if (shaIndex < 0) return { entries, singleHash: null };
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const tokens = line.split(/\s+/);
    if (tokens.length < shaIndex + 2) continue;
    const name = tokens[0].replace(/^\.\//, '');
    const hash = tokens[shaIndex + 1];
    if (/^[0-9a-fA-F]{64}$/.test(hash)) {
      entries.push({ name, hash: hash.toLowerCase() });
    }
  }
  return { entries, singleHash: null };
}

/**
 * Find the hash for an asset in a parsed checksum file.
 * @param {{entries: {name: string, hash: string}[], singleHash: string | null}} parsed
 * @param {string} assetName
 * @returns {string | null}
 */
export function lookupChecksum(parsed, assetName) {
  if (!parsed) return null;
  const target = assetName.replace(/^\.\//, '');
  const targetBase = baseName(target);

  for (const entry of parsed.entries) {
    const name = entry.name.replace(/^\.\//, '');
    if (name === target || name === targetBase || baseName(name) === targetBase) {
      return entry.hash;
    }
  }
  if (parsed.singleHash && parsed.entries.length === 0) return parsed.singleHash;
  return null;
}

/**
 * Parse a GitHub release download URL.
 * @param {string} url
 * @returns {{owner: string, repo: string, tag: string, asset: string} | null}
 */
export function parseGithubReleaseUrl(url) {
  const clean = url.split('#')[0].split('?')[0];
  const match = /^https?:\/\/(?:www\.)?github\.com\/([^/]+)\/([^/]+)\/releases\/download\/([^/]+)\/([^/]+)$/.exec(
    clean,
  );
  if (!match) return null;
  return {
    owner: match[1],
    repo: match[2],
    tag: decodeURIComponent(match[3]),
    asset: decodeURIComponent(match[4]),
  };
}

/**
 * @param {string} url
 * @returns {string}
 */
function urlBasename(url) {
  const clean = url.split('#')[0].split('?')[0];
  return baseName(clean.slice(clean.lastIndexOf('/') + 1));
}

/**
 * @param {string} url
 * @returns {string}
 */
function dirnameUrl(url) {
  const clean = url.split('#')[0].split('?')[0];
  return clean.slice(0, clean.lastIndexOf('/') + 1);
}

/**
 * Rank checksum assets for a release.
 * @param {{name?: string, browser_download_url?: string}[]} assets
 * @param {string} assetName
 */
function rankChecksumAssets(assets, assetName) {
  const ranked = [];
  for (const asset of assets || []) {
    const name = asset.name || '';
    if (!name) continue;
    const lower = name.toLowerCase();
    let rank = null;
    if (name === 'checksums.txt') rank = 0;
    else if (name === 'SHA256SUMS') rank = 1;
    else if (/checksums.*\.txt$/i.test(name)) rank = 2;
    else if (/sha256sums/i.test(name)) rank = 3;
    else if (lower === 'checksums') rank = 4;
    else if (lower === `${assetName.toLowerCase()}.sha256`) rank = 5;
    else if (lower === `${assetName.toLowerCase()}.sha256sum`) rank = 6;
    if (rank !== null) ranked.push({ asset, rank });
  }
  ranked.sort((a, b) => a.rank - b.rank);
  return ranked.map((entry) => entry.asset);
}

/**
 * Build a minimal fetch Response-like object for fixture data.
 * @param {number} status
 * @param {Buffer} buffer
 * @param {any} jsonValue
 */
function makeFixtureResponse(status, buffer, jsonValue) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => buffer.toString('utf8'),
    json: async () => (jsonValue !== undefined ? jsonValue : JSON.parse(buffer.toString('utf8'))),
    arrayBuffer: async () => buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength),
  };
}

/**
 * Convert one fixture entry into a Response-like object.
 * @param {any} entry
 * @param {string} baseDir
 */
function fixtureResponse(entry, baseDir) {
  if (typeof entry === 'string') entry = { text: entry };
  if (!entry || typeof entry !== 'object') {
    return makeFixtureResponse(404, Buffer.from('not found'), undefined);
  }
  const status = typeof entry.status === 'number' ? entry.status : 200;
  if (status < 200 || status >= 300) {
    const body = Buffer.from(typeof entry.text === 'string' ? entry.text : '');
    return makeFixtureResponse(status, body, undefined);
  }
  let buffer;
  if (typeof entry.file === 'string') {
    buffer = fs.readFileSync(path.resolve(baseDir, entry.file));
  } else if (entry.json !== undefined) {
    buffer = Buffer.from(JSON.stringify(entry.json));
  } else if (typeof entry.text === 'string') {
    buffer = Buffer.from(entry.text);
  } else {
    buffer = Buffer.alloc(0);
  }
  return makeFixtureResponse(status, buffer, entry.json);
}

/**
 * Create a fetch implementation backed by a JSON fixture file when
 * BINPIN_FETCH_FIXTURES is set. Unknown URLs return 404 so tests never
 * touch the network.
 * @param {Record<string, string | undefined>} env
 * @returns {((url: string, init?: any) => Promise<any>) | null}
 */
function loadFixtureFetch(env) {
  const rawPath = env.BINPIN_FETCH_FIXTURES;
  if (!rawPath) return null;
  const fixtureFile = path.resolve(rawPath);
  const baseDir = path.dirname(fixtureFile);
  let loaded = false;
  let urls = null;
  let loadError = null;

  const load = () => {
    if (loaded) return;
    loaded = true;
    try {
      const data = JSON.parse(fs.readFileSync(fixtureFile, 'utf8'));
      const map = data && typeof data === 'object' && !Array.isArray(data) &&
        data.urls && typeof data.urls === 'object' && !Array.isArray(data.urls)
        ? data.urls : data;
      if (!map || typeof map !== 'object' || Array.isArray(map)) {
        loadError = new Error(`invalid fixture file: ${fixtureFile}`);
        return;
      }
      urls = map;
    } catch (error) {
      loadError = new Error(`cannot load BINPIN_FETCH_FIXTURES: ${error.message}`);
    }
  };

  return async function fixtureFetch(url) {
    load();
    if (loadError) throw loadError;
    if (!Object.prototype.hasOwnProperty.call(urls, url)) {
      return makeFixtureResponse(404, Buffer.from('not found'), undefined);
    }
    try {
      return fixtureResponse(urls[url], baseDir);
    } catch (error) {
      throw new Error(`cannot read fixture for ${url}: ${error.message}`);
    }
  };
}

/**
 * Stream a fetch response body into a SHA-256 hash.
 * @param {any} body
 * @returns {Promise<string>}
 */
async function hashStream(body) {
  const hash = crypto.createHash('sha256');
  if (!body) return hash.digest('hex');
  if (typeof body.getReader === 'function') {
    const reader = body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      hash.update(Buffer.from(value));
    }
    return hash.digest('hex');
  }
  if (typeof body[Symbol.asyncIterator] === 'function') {
    for await (const chunk of body) {
      hash.update(typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk));
    }
    return hash.digest('hex');
  }
  return hash.update(Buffer.from(body)).digest('hex');
}

/**
 * Create a hash resolver with per-run caches.
 * @param {{fetch?: typeof fetch, token?: string, env?: Record<string, string | undefined>}} [options]
 */
/**
 * Pick a fetch implementation: explicit option, test fixtures, or global fetch.
 * @param {typeof fetch | undefined} fetchImpl
 * @param {Record<string, string | undefined>} [env]
 * @returns {typeof fetch}
 */
export function resolveFetch(fetchImpl, env = process.env) {
  return fetchImpl || loadFixtureFetch(env) || ((...args) => globalThis.fetch(...args));
}

/**
 * Describe the missing proxy hint when a fetch failed and HTTPS_PROXY is set.
 * @param {Record<string, string | undefined>} [env]
 * @returns {string | null}
 */
export function proxyHint(env = process.env) {
  const proxy = env.HTTPS_PROXY || env.https_proxy;
  if (!proxy) return null;
  const flag = env.NODE_USE_ENV_PROXY;
  if (flag && flag !== '0' && flag !== 'false') return null;
  return 'hint: HTTPS_PROXY is set, but Node.js fetch ignores it on Node 20/22 unless NODE_USE_ENV_PROXY=1 is set (Node >= 22.21/24). Re-run with NODE_USE_ENV_PROXY=1 to use the proxy.';
}

/**
 * Download a URL with a timeout and compute its SHA-256 hash.
 * @param {string} url
 * @param {typeof fetch} fetchImpl
 * @param {number} [timeoutMs]
 * @returns {Promise<string>}
 */
export async function fetchUrlSha256(url, fetchImpl, timeoutMs = 60000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, { signal: controller.signal });
    if (!response) throw new Error(`no response for ${url}`);
    if (response.ok === false) {
      throw new Error(`HTTP ${response.status || 'error'} for ${url}`);
    }
    if (response.body !== undefined && response.body !== null) {
      return await hashStream(response.body);
    }
    if (typeof response.arrayBuffer === 'function') {
      return crypto.createHash('sha256')
        .update(Buffer.from(await response.arrayBuffer()))
        .digest('hex');
    }
    if (typeof response.text === 'function') {
      return crypto.createHash('sha256').update(Buffer.from(await response.text())).digest('hex');
    }
    throw new Error(`cannot read response body for ${url}`);
  } catch (error) {
    if (error && error.name === 'AbortError') {
      throw new Error(`timeout after ${timeoutMs} ms for ${url}`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Create a hash resolver with per-run caches.
 * @param {{fetch?: typeof fetch, token?: string, env?: Record<string, string | undefined>}} [options]
 */
export function createHashResolver(options = {}) {
  const env = options.env || process.env;
  const fetchImpl = resolveFetch(options.fetch, env);
  const token = options.token !== undefined ? options.token : env.GITHUB_TOKEN || '';
  const resultCache = new Map();
  const textCache = new Map();
  const jsonCache = new Map();
  const hashCache = new Map();

  /**
   * @param {string} url
   * @returns {Promise<any>}
   */
  async function fetchOk(url, headers) {
    const init = headers ? { headers } : undefined;
    const response = await fetchImpl(url, init);
    if (!response) throw new Error(`no response for ${url}`);
    if (response.ok === false) {
      throw new Error(`HTTP ${response.status || 'error'} for ${url}`);
    }
    return response;
  }

  /**
   * @param {string} url
   * @param {Record<string, string>} [headers]
   * @returns {Promise<string>}
   */
  async function fetchText(url, headers) {
    if (textCache.has(url)) return textCache.get(url);
    const response = await fetchOk(url, headers);
    const text = typeof response.text === 'function' ? await response.text() : String(response.body ?? '');
    textCache.set(url, text);
    return text;
  }

  /**
   * @param {string} url
   * @returns {Promise<any>}
   */
  async function fetchJson(url) {
    if (jsonCache.has(url)) return jsonCache.get(url);
    const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'binpin' };
    if (token) headers.Authorization = `Bearer ${token}`;
    const response = await fetchOk(url, headers);
    const data = typeof response.json === 'function' ? await response.json() : JSON.parse(await response.text());
    jsonCache.set(url, data);
    return data;
  }

  /**
   * @param {string} url
   * @returns {Promise<string>}
   */
  async function computeHash(url) {
    if (hashCache.has(url)) return hashCache.get(url);
    const response = await fetchOk(url);
    let hash;
    if (response.body !== undefined && response.body !== null) {
      hash = await hashStream(response.body);
    } else if (typeof response.arrayBuffer === 'function') {
      hash = crypto.createHash('sha256').update(Buffer.from(await response.arrayBuffer())).digest('hex');
    } else if (typeof response.text === 'function') {
      hash = crypto.createHash('sha256').update(Buffer.from(await response.text())).digest('hex');
    } else {
      throw new Error(`cannot read response body for ${url}`);
    }
    hashCache.set(url, hash);
    return hash;
  }

  /**
   * @param {{owner: string, repo: string, tag: string, asset: string}} gh
   * @returns {Promise<{assets: any[]}>}
   */
  async function fetchRelease(gh) {
    const apiUrl = `https://api.github.com/repos/${encodeURIComponent(gh.owner)}/${encodeURIComponent(gh.repo)}/releases/tags/${encodeURIComponent(gh.tag)}`;
    const release = await fetchJson(apiUrl);
    if (!release || !Array.isArray(release.assets)) {
      throw new Error(`release has no assets for ${gh.owner}/${gh.repo}@${gh.tag}`);
    }
    return release;
  }

  /**
   * List ranked checksum asset URLs of a release.
   * @param {{owner: string, repo: string, tag: string, asset: string}} gh
   * @returns {Promise<string[]>}
   */
  async function releaseChecksumUrls(gh) {
    const release = await fetchRelease(gh);
    const candidates = rankChecksumAssets(release.assets, gh.asset);
    return candidates.map((asset) => asset.browser_download_url ||
      `https://github.com/${gh.owner}/${gh.repo}/releases/download/${encodeURIComponent(gh.tag)}/${encodeURIComponent(asset.name)}`);
  }

  /**
   * @param {string} url
   * @returns {Promise<{ok: true, hash: string, source: string} | {ok: false, error: string}>}
   */
  async function tryReleaseChecksums(url) {
    const gh = parseGithubReleaseUrl(url);
    if (!gh) return { ok: false, error: 'not a GitHub release URL' };
    try {
      const release = await fetchRelease(gh);
      const assets = rankChecksumAssets(release.assets, gh.asset);
      const errors = [];
      let order = null;
      const orderAsset = (release.assets || []).find((asset) =>
        String(asset.name || '').toLowerCase() === 'checksums_hashes_order');
      const assetUrl = (asset) => asset.browser_download_url ||
        `https://github.com/${gh.owner}/${gh.repo}/releases/download/${encodeURIComponent(gh.tag)}/${encodeURIComponent(asset.name)}`;
      for (const asset of assets) {
        const checksumUrl = assetUrl(asset);
        let parsed;
        try {
          const text = await fetchText(checksumUrl);
          if (String(asset.name || '').toLowerCase() === 'checksums' && orderAsset) {
            if (order === null) {
              try {
                order = (await fetchText(assetUrl(orderAsset)))
                  .split(/\r?\n/)
                  .map((line) => line.trim())
                  .filter(Boolean);
              } catch {
                order = [];
              }
            }
            parsed = order.length ? parseChecksumFileWithOrder(text, order) : parseChecksumFile(text);
          } else {
            parsed = parseChecksumFile(text);
          }
        } catch (error) {
          errors.push(error.message);
          continue;
        }
        const hash = lookupChecksum(parsed, gh.asset);
        if (hash) return { ok: true, hash, source: 'release-checksums' };
      }
      return {
        ok: false,
        error: errors.length ? errors[errors.length - 1] : `no checksum entry for ${gh.asset}`,
      };
    } catch (error) {
      return { ok: false, error: error.message };
    }
  }

  /**
   * @param {string} url
   * @returns {Promise<{ok: true, hash: string, source: string} | {ok: false, error: string}>}
   */
  async function trySiblingChecksums(url) {
    const clean = url.split('#')[0].split('?')[0];
    const asset = urlBasename(clean);
    const candidates = [
      `${clean}.sha256`,
      `${clean}.sha256sum`,
      `${dirnameUrl(clean)}SHA256SUMS`,
    ];
    for (const candidate of candidates) {
      let text;
      try {
        text = await fetchText(candidate);
      } catch {
        continue;
      }
      const parsed = parseChecksumFile(text);
      let hash = null;
      if (candidate.endsWith('.sha256') || candidate.endsWith('.sha256sum')) {
        hash = parsed.singleHash || lookupChecksum(parsed, asset);
      } else {
        hash = lookupChecksum(parsed, asset);
      }
      if (hash) return { ok: true, hash, source: 'sibling-checksum' };
    }
    return { ok: false, error: 'no sibling checksum found' };
  }

  /**
   * @param {string} url
   * @returns {Promise<{ok: true, hash: string, source: string, warning?: string} | {ok: false, error: string}>}
   */
  async function tryComputed(url) {
    try {
      const hash = await computeHash(url);
      return {
        ok: true,
        hash,
        source: 'computed',
        warning: 'computed sha256 from the downloaded file (trust on first use)',
      };
    } catch (error) {
      return { ok: false, error: error.message };
    }
  }

  /**
   * Resolve a single hash for a URL.
   * @param {string} url
   * @returns {Promise<{ok: true, hash: string, source: string, warning?: string} | {ok: false, error: string}>}
   */
  async function resolve(url) {
    if (resultCache.has(url)) return resultCache.get(url);
    let result = null;
    if (parseGithubReleaseUrl(url)) {
      const releaseResult = await tryReleaseChecksums(url);
      if (releaseResult.ok) result = releaseResult;
    }
    if (!result) {
      const siblingResult = await trySiblingChecksums(url);
      if (siblingResult.ok) result = siblingResult;
    }
    if (!result) result = await tryComputed(url);
    resultCache.set(url, result);
    return result;
  }

  /**
   * Resolve hashes for a URL with an unresolved architecture placeholder.
   * @param {string} url
   * @param {{placeholder: string, amd64: string, arm64: string, expr: string}} arch
   * @returns {Promise<{ok: true, source: string, hashes: {amd64: string, arm64: string}} | {ok: false, error: string}>}
   */
  async function resolveArch(url, arch) {
    const cacheKey = `arch:${url}`;
    if (resultCache.has(cacheKey)) return resultCache.get(cacheKey);

    const fail = { ok: false, error: 'not fixable: unresolved architecture' };
    const gh = parseGithubReleaseUrl(url);
    if (!gh) {
      resultCache.set(cacheKey, fail);
      return fail;
    }
    try {
      const urls = await releaseChecksumUrls(gh);
      if (!urls.length) {
        resultCache.set(cacheKey, fail);
        return fail;
      }
      const assets = {};
      let remaining = 2;
      for (const checksumUrl of urls) {
        let parsed;
        try {
          parsed = parseChecksumFile(await fetchText(checksumUrl));
        } catch {
          continue;
        }
        for (const key of ['amd64', 'arm64']) {
          if (assets[key]) continue;
          const substituted = url.split(arch.placeholder).join(arch[key]);
          const assetName = urlBasename(substituted);
          const hash = lookupChecksum(parsed, assetName);
          if (hash) {
            assets[key] = hash;
            remaining--;
          }
        }
        if (remaining === 0) break;
      }
      if (remaining !== 0) {
        resultCache.set(cacheKey, fail);
        return fail;
      }
      const result = { ok: true, source: 'release-checksums', hashes: assets };
      resultCache.set(cacheKey, result);
      return result;
    } catch {
      resultCache.set(cacheKey, fail);
      return fail;
    }
  }

  return { resolve, resolveArch };
}

/**
 * Detect an unresolved architecture placeholder in a URL.
 * @param {string} rawUrl
 * @returns {{placeholder: string, amd64: string, arm64: string, expr: string} | null}
 */
export function detectArchPlaceholder(rawUrl) {
  if (/\$\{TARGETARCH\}|\$TARGETARCH\b/.test(rawUrl)) {
    const placeholder = rawUrl.includes('${TARGETARCH}') ? '${TARGETARCH}' : '$TARGETARCH';
    return { placeholder, amd64: 'amd64', arm64: 'arm64', expr: placeholder };
  }
  if (rawUrl.includes('$(uname -m)')) {
    return { placeholder: '$(uname -m)', amd64: 'x86_64', arm64: 'aarch64', expr: '$(uname -m)' };
  }
  if (rawUrl.includes('$(dpkg --print-architecture)')) {
    return {
      placeholder: '$(dpkg --print-architecture)',
      amd64: 'amd64',
      arm64: 'arm64',
      expr: '$(dpkg --print-architecture)',
    };
  }
  return null;
}
