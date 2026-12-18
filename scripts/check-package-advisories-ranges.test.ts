import {spawnSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

const script = join(process.cwd(), 'scripts', 'check-package-advisories.mjs');

type Case = {range: string | null; fixed: string | null; version: string};
type Verdict = 'covered' | 'clear' | 'unreadable';
type Judged = Case & {verdict: Verdict};

const ID = 'ghsa_id';
const PAGE = 'html_url';
const DAY = 'published_at';
const RANGE = 'vulnerable_version_range';
const FIX = 'patched_versions';

const HELD = [
  ['>= 5.0.0 < 5.2.9, >= 6.0.0 < 6.2.8, >= 7.0.0 < 7.5.15, >= 8.0.0 < 8.23.2', '8.23.1'],
  ['>= 5.0.0 < 5.2.9, >= 6.0.0 < 6.2.8, >= 7.0.0 < 7.5.15, >= 8.0.0 < 8.23.2', '6.1.0'],
  ['>= 6.16.0, < 6.16.2', '6.16.1'],
  ['>= 7.0.0 < 7.5.15 >= 8.0.0 < 8.23.2', '8.23.1'],
  ['<= 3.17.3, >= 3.18.0, <= 3.18.3 ', '3.18.2'],
  ['<= 3.17.3, >= 3.18.0, <= 3.18.3 ', '3.17.0'],
  ['>=2.9.18,<3.0.0,>=3.2.9,<4.0.0,>=4.5.3,<5.0.0', '4.5.5'],
  ['>= 6.7.0 < 6.28.1; 7.0.0 < 7.29.1; 8.0.0 < 8.10.2', '7.0.0'],
  ['>= 6.7.0 < 6.28.1; 7.0.0 < 7.29.1; 8.0.0 < 8.10.2', '7.10.0'],
  ['1 <=1.28.1 || 2 <=2.0.5 || 3 <=3.20.3 || 4 <=4.9.1', '3.20.3'],
  ['<5.7.3 || >=6.0.0 <6.3.2 || >=7.0.0 <7.8.6', '7.8.5'],
  [' <=3.2.2 || 4.0.0', '4.0.0'],
  ['7.0.0 - 7.29.14', '7.0.0'],
  ['7.0.0 - 7.29.14', '7.29.14'],
  ['<7.26.10, 8.0.0-alpha.0 - 8.0.0-alpha.16', '8.0.0-alpha.3'],
  ['8.0.0-alpha.0 - 8.0.0-alpha.12', '8.0.0-alpha.9'],
  ['2.0.0-2.16.10, 3.0.0-3.3.1', '3.0.0'],
  ['2.0.0-2.16.10, 3.0.0-3.3.1', '3.2.0'],
  ['2.0.0-2.16.10, 3.0.0-3.3.1', '3.3.1'],
  ['v0.26.0 - v0.34.1', '0.30.0'],
  ['<= v0.35.1', '0.35.1'],
  ['≤ 3.4.1 ', '3.4.1'],
  ['=< 5.8.1', '5.8.1'],
  ['==8.0.0', '8.0.0'],
  ['<=2.4.0; 3.0.0<= 3.1.0', '3.0.5'],
  ['<= 2.4.0; v3.0.0 <= 3.1.1', '3.1.1'],
  ['>3.0 and < 3.5.1', '3.4.0'],
  ['19.0.0, 19.0.1, 19.1.0, 19.1.1, 19.2.0', '19.1.1'],
  ['19.1.5 19.2.0', '19.2.0'],
  ['8.4.0-beta.1', '8.4.0-beta.1'],
  ['< 8.0.0', '8.0.0-alpha.3'],
  ['*', '0.2.2'],
  ['v0.33.1+', '0.33.1'],
  ['v0.33.1+', '0.35.2'],
  ['>= 9.0.0, 8.4.0', '8.4.0'],
  ['>=3.9.0, <=3.9.9; 3.9.9 tested', '3.9.9'],
  ['>=10.2.0 <10.5.0 || 11.0.x', '11.0.3'],
  ['10.x', '10.4.0'],
  ['1.2.*', '1.2.3'],
  ['1.2.0 through 1.8.7', '1.2.0'],
  ['1.2.0 through 1.8.7', '1.8.7'],
  ['0.10.1 until 0.19.2', '0.10.1'],
  ['0.10.1 until 0.19.2', '0.19.2'],
  ['v0.10.0–v1.3.1', '0.10.0'],
  ['v0.10.0–v1.3.1', '1.3.1'],
] as const;

const LEFT_ALONE = [
  ['>= 5.0.0 < 5.2.9, >= 6.0.0 < 6.2.8, >= 7.0.0 < 7.5.15, >= 8.0.0 < 8.23.2', '8.23.2'],
  ['>= 5.0.0 < 5.2.9, >= 6.0.0 < 6.2.8, >= 7.0.0 < 7.5.15, >= 8.0.0 < 8.23.2', '5.2.9'],
  ['>= 6.16.0, < 6.16.2', '6.15.0'],
  ['>= 7.0.0 < 7.5.15 >= 8.0.0 < 8.23.2', '7.6.0'],
  ['<= 3.17.3, >= 3.18.0, <= 3.18.3 ', '3.17.5'],
  ['>= 6.7.0 < 6.28.1; 7.0.0 < 7.29.1; 8.0.0 < 8.10.2', '8.10.2'],
  ['1 <=1.28.1 || 2 <=2.0.5 || 3 <=3.20.3 || 4 <=4.9.1', '1.28.2'],
  ['7.0.0 - 7.29.14', '6.29.0'],
  ['7.0.0 - 7.29.14', '7.29.15'],
  ['2.0.0-2.16.10, 3.0.0-3.3.1', '2.17.0'],
  ['2.0.0-2.16.10, 3.0.0-3.3.1', '3.3.2'],
  ['v0.33.1+', '0.33.0'],
  ['>= 8.0.0', '8.0.0-alpha.3'],
  ['≤ 3.4.1 ', '3.4.2'],
  ['=< 5.8.1', '5.8.2'],
  ['==8.0.0', '8.0.1'],
  ['>3.0 and < 3.5.1', '3.5.1'],
  ['8.0.0-alpha.0 - 8.0.0-alpha.12', '8.0.0-alpha.13'],
  ['<7.26.10, 8.0.0-alpha.0 - 8.0.0-alpha.16', '8.0.0'],
  ['8.4.0-beta.1', '8.4.0'],
  ['19.0.0, 19.0.1, 19.1.0, 19.1.1, 19.2.0', '19.0.2'],
  ['<= v0.35.1', '0.35.2'],
  ['10.2.6', '11.0.12'],
  ['>=10.2.0 <10.5.0 || 11.0.x', '11.1.0'],
  ['>=10.2.0 <10.5.0 || 11.0.x', '10.5.0'],
  ['10.x', '11.0.0'],
  ['1.2.*', '1.3.0'],
  ['1.2.0 through 1.8.7', '3.6.7'],
  ['0.10.1 until 0.19.2', '0.10.0'],
  ['v0.10.0–v1.3.1', '1.3.2'],
] as const;

const FIXES = [
  ['v0.35.2+', '0.35.2'],
  ['3.2.3 or 4.0.1', '4.0.1'],
  ['5.2.9, 6.2.8, 7.5.15, 8.23.2', '8.23.2'],
  ['^1.28.2 || ^2.0.6 || ^3.20.4 || >=4.9.2', '3.20.4'],
  ['2.4.1; 3.1.2', '3.1.2'],
  ['>= v0.33.1', '0.35.2'],
  ['8.0.0-alpha.13', '8.0.0-alpha.14'],
  ['> v0.33.1', '0.33.2'],
] as const;

const NEXT_OLDER_LINE = [
  ['13.5.3', 'covered'],
  ['13.5.7', 'clear'],
  ['14.1.0', 'clear'],
  ['16.4.6', 'clear'],
] as const;

const SINGLES: Case[] = [
  {range: '>=8.0.0', fixed: '8.4.0', version: '8.4.0'},
  {range: '>=8.0.0', fixed: '8.4.0', version: '8.3.0'},
  {range: '>= 1.0.0', fixed: '2.5.0', version: '1.9.0'},
  {range: '< 5.28.3; > 6.0.0 < 6.11.0', fixed: '>= 5.28.4 < 6.0.0; >= 6.11.1', version: '6.5.0'},
  {range: '>= 0.28.0', fixed: '> v0.33.1', version: '0.33.1'},
  {range: '<= 3.3.3', fixed: null, version: '3.3.3'},
  {range: 'all versions before 2.0', fixed: null, version: '1.0.0'},
  {range: '<= ', fixed: null, version: '1.0.0'},
  {range: '<= 11.0.x', fixed: null, version: '11.0.3'},
  {range: '', fixed: null, version: '1.0.0'},
  {range: null, fixed: null, version: '1.0.0'},
  {range: '>=3.9.0, <=3.9.9; 3.9.9 tested', fixed: '3.9.10', version: '3.9.10'},
  {range: '*', fixed: null, version: 'latest'},
];

const TABLE_CASES: Case[] = [
  ...HELD.map(([range, version]) => ({range, fixed: null, version})),
  ...LEFT_ALONE.map(([range, version]) => ({range, fixed: null, version})),
  ...FIXES.map(([fixed, version]) => ({range: '*', fixed, version})),
  ...NEXT_OLDER_LINE.map(([version]) => ({range: '>=13.5.1', fixed: '13.5.7', version})),
  ...SINGLES,
];

const judged = (range: string, fixed: string, verdictsByVersion: Record<string, Verdict>): Judged[] =>
  Object.entries(verdictsByVersion).map(([version, verdict]) => ({range, fixed, version, verdict}));

const LINES = {
  argoCd: judged('>= 3.0.0, < 3.4.19 || >= 3.5.0, < 3.5.13 || >= 3.6.0, < 3.6.7', '3.4.19, 3.5.13, 3.6.7', {
    '3.6.1': 'covered',
    '3.6.6': 'covered',
    '3.5.12': 'covered',
    '3.6.7': 'clear',
    '3.5.13': 'clear',
    '3.7.0': 'clear',
  }),
  certManager: judged('>= 1.18.0, <= 1.20.2', '1.19.6, 1.20.3', {
    '1.18.2': 'covered',
    '1.20.0': 'covered',
    '1.20.2': 'covered',
    '1.19.6': 'clear',
    '1.19.7': 'clear',
    '1.20.3': 'clear',
    '1.21.4': 'clear',
  }),
  belowOwnFix: judged('>= 1.2.0, <= 1.2.3', '1.2.5', {'1.2.3': 'covered', '1.2.4': 'clear'}),
  noFixOnMinorLine: judged('>= 1.2.0', '1.2.5, 1.4.2', {'1.3.0': 'covered', '1.5.0': 'clear'}),
  noFixInMajorLine: judged('>= 1.0.0', '1.2.5, 3.1.4', {'2.0.0': 'covered', '4.0.0': 'clear'}),
  ownMajorLine: [
    ...judged('>= 1.0.0', '1.2.5, 2.5.3', {'1.5.0': 'clear'}),
    ...judged('>= 1.0.0', '1.5.2, 2.6.0', {'2.5.0': 'covered'}),
  ],
};

const CASES: Case[] = [
  ...TABLE_CASES,
  ...Object.values(LINES)
    .flat()
    .map(({range, fixed, version}) => ({range, fixed, version})),
];

const keyOf = ({range, fixed, version}: Case): string => JSON.stringify([range, fixed, version]);

let root = '';
const verdicts = new Map<string, Verdict>();

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'package-advisory-ranges-'));
  const names = CASES.map((_, index) => `case-${index}`);
  const answers = Object.fromEntries(
    CASES.map(({range, fixed}, index) => [
      `cases/case-${index}`,
      [
        {
          [ID]: `GHSA-case-${index}`,
          severity: 'low',
          [DAY]: '2026-12-15T10:00:00Z',
          [PAGE]: `https://github.com/cases/case-${index}`,
          vulnerabilities: [{package: {ecosystem: 'npm', name: names[index]}, [RANGE]: range, [FIX]: fixed}],
        },
      ],
    ])
  );
  const packages = Object.fromEntries(CASES.map(({version}, index) => [`node_modules/${names[index]}`, {version}]));
  writeFileSync(join(root, 'package-lock.json'), JSON.stringify({lockfileVersion: 3, packages}));
  names.forEach((name, index) => {
    mkdirSync(join(root, 'node_modules', name), {recursive: true});
    writeFileSync(
      join(root, 'node_modules', name, 'package.json'),
      JSON.stringify({name, version: CASES[index].version, repository: `cases/${name}`})
    );
  });
  writeFileSync(join(root, 'answers.json'), JSON.stringify(answers));
  writeFileSync(
    join(root, 'github-stand-in.mjs'),
    [
      "import {readFileSync} from 'node:fs';",
      `const answers = JSON.parse(readFileSync(${JSON.stringify(join(root, 'answers.json'))}, 'utf8'));`,
      'globalThis.fetch = async url => new Response(JSON.stringify(answers[/repos\\/(.+)\\/security-advisories/.exec(url)[1]]), {status: 200});',
    ].join('\n')
  );
  const {stdout} = spawnSync(
    process.execPath,
    ['--import', pathToFileURL(join(root, 'github-stand-in.mjs')).href, script],
    {
      cwd: root,
      encoding: 'utf8',
    }
  );
  CASES.forEach(sample => verdicts.set(keyOf(sample), 'clear'));
  for (const line of stdout.split('\n')) {
    const index = /low: case-(\d+) /.exec(line)?.[1];
    if (index === undefined) continue;
    verdicts.set(
      keyOf(CASES[Number(index)]),
      line.includes('names a range this check cannot read') ? 'unreadable' : 'covered'
    );
  }
});

afterAll(() => {
  rmSync(root, {recursive: true, force: true});
});

const verdictOf = (range: string | null, fixed: string | null, version: string): Verdict | undefined =>
  verdicts.get(keyOf({range, fixed, version}));

const misread = (cases: Judged[]): Judged[] =>
  cases.filter(({range, fixed, version, verdict}) => verdictOf(range, fixed, version) !== verdict);

describe('check-package-advisories on the ranges maintainers write', () => {
  it('reads each range the held table lists as holding its version', () => {
    expect(HELD.filter(([range, version]) => verdictOf(range, null, version) !== 'covered')).toEqual([]);
  });

  it('reads each range the left-alone table lists as leaving its version alone', () => {
    expect(LEFT_ALONE.filter(([range, version]) => verdictOf(range, null, version) !== 'clear')).toEqual([]);
  });

  it('counts an open-ended range as over once the version reaches the fix of its own major line, as path-to-regexp ">=8.0.0" fixed in 8.4.0 is at 8.4.0', () => {
    expect(verdictOf('>=8.0.0', '8.4.0', '8.4.0')).toBe('clear');
  });

  it('holds an open-ended range below its fix', () => {
    expect(verdictOf('>=8.0.0', '8.4.0', '8.3.0')).toBe('covered');
  });

  it('reads Next.js ">=13.5.1" fixed in 13.5.7 as covering 13.5.3 and, with no fix in their own major line, leaving 13.5.7, 14.1.0 and 16.4.6 past it', () => {
    expect(
      NEXT_OLDER_LINE.filter(([version, verdict]) => verdictOf('>=13.5.1', '13.5.7', version) !== verdict)
    ).toEqual([]);
  });

  it('reads the Argo CD fixes 3.4.19, 3.5.13 and 3.6.7 line by line, leaving 3.6.1, 3.6.6 and 3.5.12 to the range and 3.6.7, 3.5.13 and 3.7.0 past it', () => {
    expect(misread(LINES.argoCd)).toEqual([]);
  });

  it('settles cert-manager ">= 1.18.0, <= 1.20.2" fixed in 1.19.6 and 1.20.3 by the fix on the same minor line, so 1.19.6 and 1.19.7 are past a range that still holds them', () => {
    expect(misread(LINES.certManager)).toEqual([]);
  });

  it('counts a version with no fix on its minor line as past them only once it has reached every fix of its major line, as 1.5.0 has and 1.3.0 has not for 1.2.5 and 1.4.2', () => {
    expect(misread(LINES.noFixOnMinorLine)).toEqual([]);
  });

  it('lets the range decide below the fix of the same minor line, so ">= 1.2.0, <= 1.2.3" fixed in 1.2.5 holds 1.2.3 and leaves 1.2.4 alone', () => {
    expect(misread(LINES.belowOwnFix)).toEqual([]);
  });

  it('counts a version with no fix in its major line as past them only once it has reached every fix named, as 4.0.0 has and 2.0.0 has not for 1.2.5 and 3.1.4', () => {
    expect(misread(LINES.noFixInMajorLine)).toEqual([]);
  });

  it('judges a version by its own major line alone, so 1.5.0 is past 1.2.5 whatever 2.5.3 fixes and 2.5.0 is short of 2.6.0 whatever 1.5.2 fixes', () => {
    expect(misread(LINES.ownMajorLine)).toEqual([]);
  });

  it('takes a fix in a newer major line as no fix for an older one', () => {
    expect(verdictOf('>= 1.0.0', '2.5.0', '1.9.0')).toBe('covered');
  });

  it('reads each fixed-versions form the table lists as fixing its version', () => {
    expect(FIXES.filter(([fixed, version]) => verdictOf('*', fixed, version) !== 'clear')).toEqual([]);
  });

  it('takes no fix from an upper bound in the fixed versions, as ">= 5.28.4 < 6.0.0; >= 6.11.1" fixes nothing at 6.5.0', () => {
    expect(verdictOf('< 5.28.3; > 6.0.0 < 6.11.0', '>= 5.28.4 < 6.0.0; >= 6.11.1', '6.5.0')).toBe('covered');
  });

  it('reads a fix written with ">" as fixing only the versions after it', () => {
    expect(verdictOf('>= 0.28.0', '> v0.33.1', '0.33.1')).toBe('covered');
  });

  it('holds a range with no fixed version named at every version it covers', () => {
    expect(verdictOf('<= 3.3.3', null, '3.3.3')).toBe('covered');
  });

  it('answers unreadable when a word it does not know stands where a version should, and no readable part holds the version', () => {
    expect(verdictOf('all versions before 2.0', null, '1.0.0')).toBe('unreadable');
  });

  it('answers unreadable for an operator with no version after it', () => {
    expect(verdictOf('<= ', null, '1.0.0')).toBe('unreadable');
  });

  it('answers unreadable for a whole line written with an operator in front, as in "<= 11.0.x"', () => {
    expect(verdictOf('<= 11.0.x', null, '11.0.3')).toBe('unreadable');
  });

  it('answers unreadable for an empty range and for a missing one', () => {
    expect([verdictOf('', null, '1.0.0'), verdictOf(null, null, '1.0.0')]).toEqual(['unreadable', 'unreadable']);
  });

  it('settles a range it cannot read wholly once the version reaches its fix, as prettier "3.9.9 tested" is at 3.9.10', () => {
    expect(verdictOf('>=3.9.0, <=3.9.9; 3.9.9 tested', '3.9.10', '3.9.10')).toBe('clear');
  });

  it('answers unreadable for an installed version that is not a semantic version', () => {
    expect(verdictOf('*', null, 'latest')).toBe('unreadable');
  });
});
