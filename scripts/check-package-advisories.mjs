#!/usr/bin/env node
// Fails on any advisory rated high or critical that a package's own GitHub repository has
// published against the version a lockfile installs. `npm audit` reads only the advisories
// GitHub has reviewed for its database, and that review can trail a maintainer's own advisory
// by weeks, so this asks each repository directly.
//
// Usage:
//   node scripts/check-package-advisories.mjs [directory ...]
//
// Each directory holds a package-lock.json and the node_modules `npm ci` installed from it;
// with none given it reads the current one. Every repository is asked once, one at a time,
// however many lockfiles name it. GITHUB_TOKEN, when set, goes to api.github.com alone.
//
// An advisory covers a package when one of its vulnerabilities is filed under npm or under no
// ecosystem, names that package or nothing npm could publish (a URL, a file path), and holds the
// installed version. A version at or above a fixed release of its own minor line is never
// covered, and one below it is left to the range, whatever fix another line names. With no fix in
// that minor line, a version is past the advisory once it has reached every fix of its major line,
// or every fix named when the major line has none.
// High and critical fail and lower ratings are listed; so does a range this cannot read, quoted.
// A question GitHub cannot answer fails, as does a package the lockfile names but npm ci did not
// install. The rules are kept in step with re-cinq/Otto's packages/ci-checks/src/advisoryRanges.ts.
import {existsSync, readFileSync} from 'node:fs';
import {join, relative, resolve} from 'node:path';

const FAIL_AT = ['high', 'critical'];
const API = 'https://api.github.com';
const PAGE_SIZE = 100;
const TIMEOUT_MS = 15_000;
const MODULES = 'node_modules/';
const HEADERS = {
  accept: 'application/vnd.github+json',
  'user-agent': 'package-advisories-check',
  'x-github-api-version': '2022-11-28',
  ...(process.env.GITHUB_TOKEN ? {authorization: `Bearer ${process.env.GITHUB_TOKEN}`} : {}),
};
const NPM_ECOSYSTEMS = ['npm', ''];
const NPM_NAME = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;
const GITHUB_ADDRESS = /github\.com[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:[/#?]|$)/;
const GITHUB_SHORTHAND = /^(?:github:)?([\w.-]+)\/([\w.-]+?)(?:#.*)?$/;

const directories = process.argv.length > 2 ? process.argv.slice(2) : ['.'];
const trees = directories.map(readTree);
const groups = byRepository(trees);
const verdicts = [];
for (const group of groups) verdicts.push(judge(group, await publishedAdvisories(group.repository)));
report(trees, groups, verdicts);

// One entry per name and version in each lockfile; a copy outside the dev tree makes it shipped.
function readTree(directory) {
  const path = resolve(directory, 'package-lock.json');
  if (!existsSync(path)) abort(`${relative(process.cwd(), path)} does not exist; run this where npm ci installed`);
  const lockfile = relative(process.cwd(), path);
  const installed = new Map();
  const absentRequired = [];
  let absentOptional = 0;

  for (const [at, entry] of Object.entries(JSON.parse(readFileSync(path, 'utf8')).packages ?? {})) {
    if (!at.includes(MODULES) || entry.link === true) continue;
    const manifest = join(resolve(directory), at, 'package.json');
    if (!existsSync(manifest)) {
      if (entry.optional === true) absentOptional += 1;
      else absentRequired.push(at);
      continue;
    }
    const name = entry.name ?? at.slice(at.lastIndexOf(MODULES) + MODULES.length);
    const key = `${name}@${entry.version}`;
    installed.set(key, {
      name,
      version: entry.version,
      shipped: entry.dev !== true || installed.get(key)?.shipped === true,
      repository: gitHubRepositoryOf(JSON.parse(readFileSync(manifest, 'utf8')).repository),
    });
  }

  return {lockfile, packages: [...installed.values()], absentRequired, absentOptional};
}

// npm reads "owner/name" and "github:owner/name" as GitHub repositories, beside any github.com address.
function gitHubRepositoryOf(field) {
  const written = typeof field === 'string' ? field : typeof field?.url === 'string' ? field.url : '';
  const match = GITHUB_ADDRESS.exec(written) ?? GITHUB_SHORTHAND.exec(written);
  return match === null ? null : `${match[1]}/${match[2]}`;
}

function byRepository(trees) {
  const groups = new Map();
  for (const tree of trees) {
    for (const installed of tree.packages) {
      if (installed.repository === null) continue;
      const key = installed.repository.toLowerCase();
      const group = groups.get(key) ?? {repository: installed.repository, members: []};
      group.members.push({lockfile: tree.lockfile, installed});
      groups.set(key, group);
    }
  }
  return [...groups.values()];
}

async function publishedAdvisories(repository) {
  const entries = [];
  try {
    for (let page = 1; ; page += 1) {
      const response = await fetch(
        `${API}/repos/${repository}/security-advisories?state=published&per_page=${PAGE_SIZE}&page=${page}`,
        {headers: HEADERS, signal: AbortSignal.timeout(TIMEOUT_MS)}
      );
      // Only a first page can say the repository is missing; a later 404 is a failed read.
      if (page === 1 && response.status === 404) return {missing: true};
      if (!response.ok) return {failure: `api.github.com answered ${response.status} for the advisories of ${repository}`};
      const body = await response.json();
      if (!Array.isArray(body)) return {failure: `the advisories of ${repository} are not a list`};
      entries.push(...body);
      if (body.length < PAGE_SIZE) break;
    }
  } catch (error) {
    return {failure: messageOf(error)};
  }
  return {advisories: entries.filter(isRecord).map(advisoryOf)};
}

function messageOf(error) {
  if (!(error instanceof Error)) return String(error);
  return error.cause instanceof Error ? `${error.message}: ${error.cause.message}` : error.message;
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function advisoryOf(entry) {
  return {
    id: textOr(entry.ghsa_id, 'unnamed'),
    severity: textOr(entry.severity, 'unrated'),
    published: typeof entry.published_at === 'string' ? entry.published_at.slice(0, 10) : 'on no recorded day',
    address: textOr(entry.html_url, 'unnamed'),
    affected: (Array.isArray(entry.vulnerabilities) ? entry.vulnerabilities : []).filter(isRecord).map(affectedOf),
  };
}

function textOr(value, fallback) {
  return typeof value === 'string' ? value : fallback;
}

function affectedOf(vulnerability) {
  const named = isRecord(vulnerability.package) ? vulnerability.package : {};
  return {
    ecosystem: textOr(named.ecosystem, ''),
    name: textOr(named.name, ''),
    range: typeof vulnerability.vulnerable_version_range === 'string' ? vulnerability.vulnerable_version_range : null,
    patched: typeof vulnerability.patched_versions === 'string' ? vulnerability.patched_versions : null,
  };
}

function judge(group, answer) {
  if (answer.failure !== undefined) {
    return {lines: [`${group.repository}: GitHub could not answer for its advisories: ${answer.failure}.`], findings: [], unanswered: true};
  }
  if (answer.missing) {
    const named = [...new Set(group.members.map(({installed}) => `${installed.name} ${installed.version}`))].join(', ');
    return {lines: [`${group.repository}: GitHub has no such public repository, so it publishes no advisory for ${named}.`], findings: [], unanswered: false};
  }
  const findings = answer.advisories.flatMap(advisory => group.members.flatMap(member => findingsOf(advisory, member, group.repository)));
  return {lines: [], findings, unanswered: false};
}

// Covered beats unreadable: one readable vulnerability that holds the version is enough.
function findingsOf(advisory, {lockfile, installed}, repository) {
  const judged = advisory.affected
    .filter(affected => names(affected, installed))
    .map(affected => ({affected, verdict: verdictOn(affected, installed.version)}));
  const decisive = judged.find(({verdict}) => verdict === 'covered') ?? judged.find(({verdict}) => verdict === 'unreadable');
  return decisive === undefined ? [] : [{lockfile, installed, advisory, repository, ...decisive}];
}

// A name npm could not publish, such as a file path or the repository's address, may be any of the repository's packages.
function names(affected, installed) {
  if (!NPM_ECOSYSTEMS.includes(affected.ecosystem.toLowerCase())) return false;
  return affected.name === installed.name || !NPM_NAME.test(affected.name);
}

function report(trees, groups, verdicts) {
  const findings = verdicts.flatMap(verdict => verdict.findings);
  const failing = findings.filter(({advisory}) => FAIL_AT.includes(advisory.severity));
  const unanswered = verdicts.filter(verdict => verdict.unanswered).length;
  const absent = trees.flatMap(tree => tree.absentRequired.map(at => `${tree.lockfile}: ${at} is in the lockfile but not installed; run npm ci first.`));

  for (const line of absent) fail(line);
  for (const verdict of verdicts) for (const line of verdict.lines) (verdict.unanswered ? fail : say)(line);
  for (const finding of findings) (FAIL_AT.includes(finding.advisory.severity) ? fail : say)(findingLine(finding));
  const unnamed = [...new Set(trees.flatMap(tree => tree.packages.filter(({repository}) => repository === null).map(({name, version}) => `${name} ${version}`)))];
  if (unnamed.length > 0) say(`packages that name no GitHub repository, whose advisories are not read: ${unnamed.join(', ')}.`);
  const optional = trees.reduce((sum, tree) => sum + tree.absentOptional, 0);
  if (optional > 0) say(`optional packages not installed on this machine, whose advisories are not read: ${optional}.`);

  if (failing.length + unanswered + absent.length > 0) {
    const covered = failing.filter(({verdict}) => verdict === 'covered').length;
    const parts = [
      covered > 0 ? `advisories rated high or critical that cover an installed version: ${covered}` : '',
      failing.length > covered ? `advisories rated high or critical whose range this check cannot read: ${failing.length - covered}` : '',
      unanswered > 0 ? `repositories GitHub could not answer for: ${unanswered}` : '',
      absent.length > 0 ? `packages in a lockfile but not installed: ${absent.length}` : '',
    ].filter(part => part !== '');
    fail(`${parts.join('; ')}. Move each package to its fixed release; run again by hand when GitHub could not answer.`);
    process.exitCode = 1;
    return;
  }
  const read = trees.reduce((sum, tree) => sum + tree.packages.filter(({repository}) => repository !== null).length, 0);
  const listed = findings.length > 0 ? ` Lower ratings listed above: ${findings.length}.` : '';
  say(`no advisory rated high or critical covers an installed version. Packages read: ${read}, from GitHub repositories: ${groups.length}, in lockfiles: ${trees.length}.${listed}`);
}

function findingLine({lockfile, installed, advisory, affected, verdict, repository}) {
  const opening = `${advisory.severity}: ${installed.name} ${installed.version} in ${lockfile}, ${installed.shipped ? 'shipped' : 'build only'} - ${advisory.id}, published ${advisory.published} in ${repository}`;
  const outcome = verdict === 'covered' ? fixOf(affected) : `names a range this check cannot read, "${affected.range ?? ''}"`;
  return `${opening}, ${outcome}: ${advisory.address}`;
}

function fixOf({patched}) {
  return patched === null || patched.trim() === '' ? 'with no fixed version named' : `fixed in ${patched}`;
}

function say(message) {
  process.stdout.write(`check-package-advisories: ${message}\n`);
}

function fail(message) {
  process.stderr.write(`check-package-advisories: ${message}\n`);
}

function abort(message) {
  fail(message);
  process.exit(1);
}

// The range reader. Unreadable means no part it could read holds the version and some part could not be read.
function verdictOn(affected, installed) {
  const version = installedVersionOf(installed);
  if (version === null) return 'unreadable';
  if (fixedReleaseReached(spelled(affected.patched ?? ''), version)) return 'clear';
  return rangeVerdict(alternativesOf(spelled(affected.range ?? '')), version);
}

function installedVersionOf(installed) {
  const match = /^v?(\d+\.\d+\.\d+)(?:-([0-9A-Za-z][0-9A-Za-z.-]*))?(?:\+[0-9A-Za-z.-]*)?$/.exec(installed);
  return match === null ? null : versionOf(match[1], match[2] ?? '');
}

function versionOf(release, prerelease) {
  return {release: release.split('.').map(Number), prerelease};
}

function spelled(text) {
  return text
    .replace(/≤|=</g, '<=')
    .replace(/≥|=>/g, '>=')
    .replace(/==/g, '=')
    // "1.2.0 through 1.8.7", "0.10.1 until 0.19.2" and "v0.10.0–v1.3.1" with an en dash are spans, as "1.2.0 - 1.8.7" is.
    .replace(/\s(?:through|until)\s|–/gi, ' - ');
}

// The fix on the version's own minor line settles it; with none there, every fix of its major line must be behind it, or every fix named when that line has none.
function fixedReleaseReached(patched, version) {
  const fixes = [...patched.matchAll(/(<=|>=|<|>|=|\^|~)?\s*v?(\d+(?:\.\d+){0,2})(?:-([0-9A-Za-z][0-9A-Za-z.-]*))?/g)]
    .filter(([, written]) => written !== '<' && written !== '<=')
    .map(([, written, release, prerelease]) => ({operator: written === '>' ? '>' : '>=', version: versionOf(release, prerelease ?? '')}));
  const majorLine = fixes.filter(fixed => fixed.version.release[0] === version.release[0]);
  const minorLine = majorLine.filter(fixed => fixed.version.release[1] === version.release[1]);
  if (minorLine.length > 0) return minorLine.some(fixed => satisfies(version, fixed));
  const behind = majorLine.length > 0 ? majorLine : fixes;
  return behind.length > 0 && behind.every(fixed => satisfies(version, fixed));
}

function satisfies(version, {operator, version: bound}) {
  const order = compareVersions(version, bound);
  if (operator === '<') return order < 0;
  if (operator === '<=') return order <= 0;
  if (operator === '>') return order > 0;
  if (operator === '>=') return order >= 0;
  // A partial version is a line: "1" holds every 1.x.y.
  const sameRelease = bound.release.every((part, index) => version.release[index] === part);
  return sameRelease && (bound.release.length < 3 || version.prerelease === bound.prerelease);
}

function compareVersions(left, right) {
  for (const index of [0, 1, 2]) {
    const difference = left.release[index] - (right.release[index] ?? 0);
    if (difference !== 0) return difference;
  }
  if (left.prerelease === '' || right.prerelease === '') return right.prerelease.length - left.prerelease.length;
  return new Intl.Collator('en', {numeric: true}).compare(left.prerelease, right.prerelease);
}

// "||" and ";" separate alternatives outright; within one, spans are read from the order of their bounds.
function alternativesOf(range) {
  return range
    .split(/\|\||;/)
    .filter(alternative => alternative.trim() !== '')
    .map(spansOf);
}

function spansOf(alternative) {
  const comparators = alternative
    .replace(/([^\s,]+)\s+-\s+([^\s,]+)/g, '>=$1 <=$2')
    .replace(/(^|[\s,])(v?\d+\.\d+\.\d+)-(v?\d+\.\d+\.\d+)(?=$|[\s,])/g, '$1>=$2 <=$3')
    .replace(/(<=|>=|<|>|=)\s*/g, ' $1')
    .split(/[\s,]+/)
    .filter(token => token !== '' && token.toLowerCase() !== 'and')
    .map(comparatorOf);
  return comparators.includes(null) ? null : groupedIntoSpans(comparators);
}

function comparatorOf(token) {
  if (token === '*') return {operator: '>=', version: {release: [0, 0, 0], prerelease: '0'}};
  // "11.0.x", "10.x" and "1.2.*" name a whole line; with an operator in front they stay unreadable.
  const line = /^v?(\d+(?:\.\d+)?)(?:\.[xX*])+$/.exec(token);
  if (line !== null) return {operator: '=', version: versionOf(line[1], '')};
  const match = /^(<=|>=|<|>|=)?v?(\d+(?:\.\d+){0,2})(?:-([0-9A-Za-z][0-9A-Za-z.-]*))?(\+)?$/.exec(token);
  if (match === null) return null;
  const [, written, release, prerelease, plus] = match;
  // "v0.35.2+" is a lower bound; a bare version is that version alone.
  return {operator: written ?? (plus === undefined ? '=' : '>='), version: versionOf(release, prerelease ?? '')};
}

// "7.0.0 < 7.29.1" and "1 <=1.28.1" start their span with the bare version; ">= 7.0.0 < 7.5.15, >= 8.0.0 < 8.23.2" is two spans.
function groupedIntoSpans(comparators) {
  const spans = [];
  let open = [];
  comparators.forEach((comparator, index) => {
    const next = comparators[index + 1];
    const current = comparator.operator === '=' && next !== undefined && isUpper(next) ? {...comparator, operator: '>='} : comparator;
    if (isUpper(current)) {
      spans.push([...open, current]);
      open = [];
      return;
    }
    if (open.length > 0) spans.push(open);
    if (current.operator === '>' || current.operator === '>=') {
      open = [current];
      return;
    }
    spans.push([current]);
    open = [];
  });
  return open.length > 0 ? [...spans, open] : spans;
}

function isUpper({operator}) {
  return operator === '<' || operator === '<=';
}

function rangeVerdict(alternatives, version) {
  const held = alternatives.some(spans => (spans ?? []).some(span => span.every(comparator => satisfies(version, comparator))));
  if (held) return 'covered';
  return alternatives.length === 0 || alternatives.includes(null) ? 'unreadable' : 'clear';
}
