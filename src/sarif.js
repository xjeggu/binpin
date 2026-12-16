/**
 * SARIF 2.1.0 output for GitHub code scanning.
 */
import path from 'node:path';

const RULES = [
  {
    id: 'unverified-binary',
    kind: 'binary',
    short: 'Unverified binary download',
    full: 'A binary was downloaded without a checksum or signature check.',
  },
  {
    id: 'unverified-archive',
    kind: 'archive',
    short: 'Unverified archive download',
    full: 'An archive was downloaded and used without a checksum or signature check.',
  },
  {
    id: 'unverified-package',
    kind: 'package',
    short: 'Unverified package download',
    full: 'A package was downloaded and installed without a checksum or signature check.',
  },
  {
    id: 'pipe-to-shell',
    kind: 'pipe-to-shell',
    short: 'Download piped to a shell',
    full: 'A script was downloaded and piped directly to a shell.',
  },
  {
    id: 'stale-pin',
    kind: 'stale-pin',
    short: 'Stale checksum pin',
    full: 'A pinned variable value changed after the checksum was recorded.',
  },
];

const RULE_BY_KIND = new Map(RULES.map((rule) => [rule.kind, rule]));

/**
 * Convert a file path to a relative POSIX URI for SARIF.
 * @param {string} file
 * @param {string} [cwd]
 * @returns {string}
 */
export function toSarifUri(file, cwd) {
  let value = String(file || '').replace(/\\/g, '/');
  if (value.startsWith('./')) value = value.slice(2);
  if (path.isAbsolute(value)) {
    const base = cwd || process.cwd();
    const rel = path.relative(base, value).split(path.sep).join('/');
    value = rel && !rel.startsWith('..') ? rel : value.replace(/^\/+/, '');
  }
  return value.replace(/^\/+/, '');
}

/**
 * Build a SARIF 2.1.0 log from binpin findings.
 * @param {{file: string, line: number, url: string, kind: string}[]} findings
 * @param {{version: string, cwd?: string}} options
 * @returns {object}
 */
export function buildSarif(findings, options = {}) {
  const version = options.version || '0.0.0';
  const cwd = options.cwd || process.cwd();
  const rules = RULES.map((rule) => ({
    id: rule.id,
    name: rule.id,
    shortDescription: { text: rule.short },
    fullDescription: { text: rule.full },
    help: {
      text: `Run "binpin pin --write" to add a sha256 check, or add the checksum manually.`,
    },
  }));

  const results = [];
  for (const finding of findings || []) {
    const rule = RULE_BY_KIND.get(finding.kind) || RULE_BY_KIND.get('binary');
    results.push({
      ruleId: rule.id,
      level: finding.kind === 'pipe-to-shell' ? 'error' : 'warning',
      message: { text: `${finding.kind}: ${finding.url}` },
      locations: [
        {
          physicalLocation: {
            artifactLocation: { uri: toSarifUri(finding.file, cwd) },
            region: { startLine: Number(finding.line) || 1 },
          },
        },
      ],
    });
  }

  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'binpin',
            version,
            informationUri: 'https://github.com/xjeggu/binpin',
            rules,
          },
        },
        results,
      },
    ],
  };
}
