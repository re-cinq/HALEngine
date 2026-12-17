import {spawnSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {parse} from 'yaml';

const script = join(process.cwd(), 'scripts', 'check-package-advisories.mjs');

type Installed = {
  name: string;
  version: string;
  repository?: unknown;
  at?: string;
  dev?: boolean;
  optional?: boolean;
  absent?: boolean;
};
type Answer = {status?: number; body?: unknown; unreachable?: string};
type Request = {url: string; headers: Record<string, string>; timed: boolean};
type Outcome = {status: number | null; stdout: string[]; stderr: string[]; requests: Request[]};

const ID = 'ghsa_id';
const PAGE = 'html_url';
const DAY = 'published_at';
const RANGE = 'vulnerable_version_range';
const FIX = 'patched_versions';
const ANSWERS = 'answers.json';
const REQUESTS = 'requests.jsonl';
const created: string[] = [];

afterAll(() => {
  for (const dir of created) rmSync(dir, {recursive: true, force: true});
});

const advisory = (id: string, severity: string, vulnerabilities: unknown[]) => ({
  [ID]: id,
  severity,
  [DAY]: '2026-12-15T10:00:00Z',
  [PAGE]: `https://github.com/acme/widget/security/advisories/${id}`,
  vulnerabilities,
});

const affects = (ecosystem: string, name: string, range: string | null, fixed: string | null = null) => ({
  package: {ecosystem, name},
  [RANGE]: range,
  [FIX]: fixed,
});

const workspace = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'package-advisories-'));
  created.push(dir);
  return dir;
};

const install = (root: string, packages: Installed[]): void => {
  const entries = packages.map(({at, name, version, dev, optional}) => [
    at ?? `node_modules/${name}`,
    {version, ...(dev ? {dev} : {}), ...(optional ? {optional} : {})},
  ]);
  mkdirSync(root, {recursive: true});
  writeFileSync(
    join(root, 'package-lock.json'),
    JSON.stringify({lockfileVersion: 3, packages: {'': {name: 'root'}, ...Object.fromEntries(entries)}})
  );
  for (const {at, name, version, repository} of packages.filter(pkg => !pkg.absent)) {
    const folder = join(root, at ?? `node_modules/${name}`);
    mkdirSync(folder, {recursive: true});
    writeFileSync(join(folder, 'package.json'), JSON.stringify({name, version, repository}));
  }
};

const stub = (dir: string, answers: Record<string, Answer>): string => {
  writeFileSync(join(dir, ANSWERS), JSON.stringify(answers));
  const preload = join(dir, 'github-stand-in.mjs');
  writeFileSync(
    preload,
    [
      "import {appendFileSync, readFileSync} from 'node:fs';",
      `const answers = JSON.parse(readFileSync(${JSON.stringify(join(dir, ANSWERS))}, 'utf8'));`,
      'globalThis.fetch = async (url, init = {}) => {',
      '  const headers = Object.fromEntries(new Headers(init.headers));',
      `  appendFileSync(${JSON.stringify(join(dir, REQUESTS))}, JSON.stringify({url, headers, timed: init.signal instanceof AbortSignal}) + '\\n');`,
      "  const repository = /repos\\/(.+)\\/security-advisories/.exec(url)?.[1] ?? '';",
      '  const answer = answers[url] ?? answers[repository] ?? {status: 404, body: {message: "Not Found"}};',
      '  if (answer.unreachable) throw new TypeError("fetch failed", {cause: new Error(answer.unreachable)});',
      '  return new Response(JSON.stringify(answer.body ?? null), {status: answer.status ?? 200});',
      '};',
    ].join('\n')
  );
  return preload;
};

const run = (dir: string, answers: Record<string, Answer>, args: string[] = [], token = ''): Outcome => {
  const env = {...process.env};
  delete env.GITHUB_TOKEN;
  const result = spawnSync(process.execPath, ['--import', pathToFileURL(stub(dir, answers)).href, script, ...args], {
    cwd: dir,
    encoding: 'utf8',
    env: token === '' ? env : {...env, GITHUB_TOKEN: token},
  });
  const requests = readIfThere(join(dir, REQUESTS))
    .split('\n')
    .filter(line => line !== '')
    .map(line => JSON.parse(line) as Request);
  return {status: result.status, stdout: linesOf(result.stdout), stderr: linesOf(result.stderr), requests};
};

const readIfThere = (path: string): string => {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return '';
  }
};

const linesOf = (text: string): string[] => text.split('\n').filter(line => line !== '');

const lockfileNamedIn = (line: string): string => / in ([^,]+),/.exec(line)?.[1] ?? '';

const checked = (packages: Installed[], answers: Record<string, Answer>): Outcome => {
  const dir = workspace();
  install(dir, packages);
  return run(dir, answers);
};

const published = (name: string): unknown =>
  JSON.parse(readFileSync(join(process.cwd(), 'scripts', 'fixtures', 'package-advisories', `${name}.json`), 'utf8'));

const WS_HIGHS = [
  'check-package-advisories: high: ws 8.23.1 in package-lock.json, shipped - GHSA-w7p6-25gg-jppr, published 2026-12-09 in websockets/ws, fixed in 5.2.9, 6.2.8, 7.5.15, 8.23.2: https://github.com/websockets/ws/security/advisories/GHSA-w7p6-25gg-jppr',
  'check-package-advisories: high: ws 8.23.1 in package-lock.json, shipped - GHSA-rx28-c24h-x234, published 2026-12-09 in websockets/ws, fixed in 5.2.9, 6.2.8, 7.5.15, 8.23.2: https://github.com/websockets/ws/security/advisories/GHSA-rx28-c24h-x234',
];
const WS = {name: 'ws', version: '8.23.1', repository: 'git+https://github.com/websockets/ws.git'};
const WS_ADVISORIES = {'websockets/ws': {body: published('published-websockets-ws')}};

describe('check-package-advisories on what a repository has published', () => {
  it('fails on an advisory rated high that covers a shipped version, naming the lockfile, the package, its version, the advisory, its rating, the day, the repository and the fixed release', () => {
    const {status, stderr} = checked([WS], WS_ADVISORIES);

    expect({status, stderr}).toEqual({
      status: 1,
      stderr: [
        ...WS_HIGHS,
        'check-package-advisories: advisories rated high or critical that cover an installed version: 2. Move each package to its fixed release; run again by hand when GitHub could not answer.',
      ],
    });
  });

  it('fails on a critical advisory that covers a package only the build uses, labelling it build only', () => {
    const vite = {name: 'vite', version: '8.3.5', repository: 'vitejs/vite', dev: true};

    const {status, stderr} = checked([vite], {'vitejs/vite': {body: published('published-vitejs-vite')}});

    expect({status, first: stderr[0]}).toEqual({
      status: 1,
      first:
        'check-package-advisories: critical: vite 8.3.5 in package-lock.json, build only - GHSA-p4f5-76q4-ffq7, published 2026-11-10 in vitejs/vite, fixed in 8.3.7: https://github.com/vitejs/vite/security/advisories/GHSA-p4f5-76q4-ffq7',
    });
  });

  it('lists an advisory rated low on standard output without failing, and counts what it listed', () => {
    const qs = {name: 'qs', version: '6.16.1', repository: 'https://github.com/ljharb/qs.git'};
    const {status, stdout} = checked([qs], {'ljharb/qs': {body: published('published-ljharb-qs')}});

    expect({status, stdout}).toEqual({
      status: 0,
      stdout: [
        'check-package-advisories: low: qs 6.16.1 in package-lock.json, shipped - GHSA-w4cr-vjpx-p82q, published 2026-10-27 in ljharb/qs, fixed in 6.16.2: https://github.com/ljharb/qs/security/advisories/GHSA-w4cr-vjpx-p82q',
        'check-package-advisories: no advisory rated high or critical covers an installed version. Packages read: 1, from GitHub repositories: 1, in lockfiles: 1. Lower ratings listed above: 1.',
      ],
    });
  });

  it('passes when no published advisory covers an installed version, naming how many packages it read from how many repositories in how many lockfiles', () => {
    const {status, stdout} = checked([{...WS, version: '8.23.2'}], WS_ADVISORIES);

    expect({status, stdout}).toEqual({
      status: 0,
      stdout: [
        'check-package-advisories: no advisory rated high or critical covers an installed version. Packages read: 1, from GitHub repositories: 1, in lockfiles: 1.',
      ],
    });
  });

  it("reads a vulnerability whose name npm could not publish, as jws's advisory names a URL, as one of its repository's packages", () => {
    const jws = {name: 'jws', version: '4.0.0', repository: 'brianloveswords/node-jws'};

    expect(
      checked([jws], {'brianloveswords/node-jws': {body: published('published-brianloveswords-node-jws')}}).stderr[0]
    ).toBe(
      'check-package-advisories: high: jws 4.0.0 in package-lock.json, shipped - GHSA-869p-cjfg-cm3x, published 2025-12-04 in brianloveswords/node-jws, fixed in 3.2.3 or 4.0.1: https://github.com/auth0/node-jws/security/advisories/GHSA-869p-cjfg-cm3x'
    );
  });

  it("reads a vulnerability filed under no ecosystem, naming no package or only a file path, as one of its repository's packages", () => {
    const answers = {
      'acme/widget': {
        body: [
          advisory('GHSA-aaaa-aaaa-aaaa', 'low', [affects('', '', '10.2.6', '11.0.1')]),
          advisory('GHSA-bbbb-bbbb-bbbb', 'low', [affects('', 'lib/widget/index.js', '<10.3.0', '10.3.0')]),
        ],
      },
    };

    expect(
      checked([{name: 'widget', version: '10.2.6', repository: 'acme/widget'}], answers).stdout.slice(0, 2)
    ).toEqual([
      'check-package-advisories: low: widget 10.2.6 in package-lock.json, shipped - GHSA-aaaa-aaaa-aaaa, published 2026-12-15 in acme/widget, fixed in 11.0.1: https://github.com/acme/widget/security/advisories/GHSA-aaaa-aaaa-aaaa',
      'check-package-advisories: low: widget 10.2.6 in package-lock.json, shipped - GHSA-bbbb-bbbb-bbbb, published 2026-12-15 in acme/widget, fixed in 10.3.0: https://github.com/acme/widget/security/advisories/GHSA-bbbb-bbbb-bbbb',
    ]);
  });

  it('passes over a vulnerability naming another npm package of the same repository, and one filed under another ecosystem', () => {
    const answers = {
      'acme/widget': {
        body: [
          advisory('GHSA-aaaa-aaaa-aaaa', 'high', [
            affects('npm', 'widget-plus', '<= 2.0.0'),
            affects('other', 'widget (Rust)', '<= 2.0.0'),
          ]),
        ],
      },
    };

    expect(checked([{name: 'widget', version: '1.0.0', repository: 'acme/widget'}], answers).status).toBe(0);
  });

  it('fails on an advisory rated high or critical whose range it cannot read, quoting the range', () => {
    const outcomes = ['high', 'critical'].map(severity => {
      const answers = {
        'acme/widget': {body: [advisory('GHSA-aaaa-aaaa-aaaa', severity, [affects('npm', 'widget', 'all versions')])]},
      };
      const {status, stderr} = checked([{name: 'widget', version: '1.0.0', repository: 'acme/widget'}], answers);
      return {status, first: stderr[0]};
    });

    expect(outcomes).toEqual(
      ['high', 'critical'].map(severity => ({
        status: 1,
        first: `check-package-advisories: ${severity}: widget 1.0.0 in package-lock.json, shipped - GHSA-aaaa-aaaa-aaaa, published 2026-12-15 in acme/widget, names a range this check cannot read, "all versions": https://github.com/acme/widget/security/advisories/GHSA-aaaa-aaaa-aaaa`,
      }))
    );
  });

  it('lists an advisory rated medium whose range it cannot read without failing', () => {
    const answers = {
      'acme/widget': {body: [advisory('GHSA-aaaa-aaaa-aaaa', 'medium', [affects('npm', 'widget', null)])]},
    };

    expect(checked([{name: 'widget', version: '1.0.0', repository: 'acme/widget'}], answers)).toMatchObject({
      status: 0,
      stdout: [
        'check-package-advisories: medium: widget 1.0.0 in package-lock.json, shipped - GHSA-aaaa-aaaa-aaaa, published 2026-12-15 in acme/widget, names a range this check cannot read, "": https://github.com/acme/widget/security/advisories/GHSA-aaaa-aaaa-aaaa',
        expect.any(String),
      ],
    });
  });

  it('reads a version as covered when one vulnerability of the advisory holds it and another cannot be read, and says when no fixed version is named', () => {
    const answers = {
      'acme/widget': {
        body: [
          advisory('GHSA-aaaa-aaaa-aaaa', 'low', [
            affects('npm', 'widget', 'some'),
            affects('npm', 'widget', '<= 1.0.0', ' '),
          ]),
        ],
      },
    };

    expect(checked([{name: 'widget', version: '1.0.0', repository: 'acme/widget'}], answers).stdout[0]).toBe(
      'check-package-advisories: low: widget 1.0.0 in package-lock.json, shipped - GHSA-aaaa-aaaa-aaaa, published 2026-12-15 in acme/widget, with no fixed version named: https://github.com/acme/widget/security/advisories/GHSA-aaaa-aaaa-aaaa'
    );
  });
});

describe('check-package-advisories on what GitHub answers', () => {
  it('lists a repository GitHub answers 404 for as one that does not exist, without failing', () => {
    const commondir = {name: 'commondir', version: '1.0.1', repository: 'substack/node-commondir', dev: true};

    expect(checked([commondir], {})).toMatchObject({
      status: 0,
      stdout: [
        'check-package-advisories: substack/node-commondir: GitHub has no such public repository, so it publishes no advisory for commondir 1.0.1.',
        expect.any(String),
      ],
    });
  });

  const FULL_PAGE = Array.from({length: 100}, (_, index) => advisory(`GHSA-page-${index}`, 'low', []));
  const FIRST = 'https://api.github.com/repos/websockets/ws/security-advisories?state=published&per_page=100&page=1';
  const SECOND = 'https://api.github.com/repos/websockets/ws/security-advisories?state=published&per_page=100&page=2';

  it('fails, naming the repository and the reason, when GitHub refuses, answers a later page with 404, answers with something other than a list, or cannot be reached', () => {
    const answers = [
      {'websockets/ws': {status: 403, body: {}}},
      {[FIRST]: {body: FULL_PAGE}, [SECOND]: {status: 404, body: {}}},
      {'websockets/ws': {body: {message: 'Moved'}}},
      {'websockets/ws': {unreachable: 'getaddrinfo ENOTFOUND api.github.com'}},
    ];

    const outcomes = answers.map(answer => {
      const {status, stderr} = checked([WS], answer);
      return {status, first: stderr[0]};
    });

    expect(outcomes).toEqual(
      [
        'api.github.com answered 403 for the advisories of websockets/ws',
        'api.github.com answered 404 for the advisories of websockets/ws',
        'the advisories of websockets/ws are not a list',
        'fetch failed: getaddrinfo ENOTFOUND api.github.com',
      ].map(reason => ({
        status: 1,
        first: `check-package-advisories: websockets/ws: GitHub could not answer for its advisories: ${reason}.`,
      }))
    );
  });

  it("asks api.github.com for a repository's published advisories a hundred at a time, following each full page, with a timeout, a generic client name and the run's token", () => {
    const dir = workspace();
    install(dir, [WS]);
    const {requests} = run(dir, {[FIRST]: {body: FULL_PAGE}, [SECOND]: {body: []}}, [], 'token-of-the-run');
    const headers = {
      accept: 'application/vnd.github+json',
      authorization: 'Bearer token-of-the-run',
      'user-agent': 'package-advisories-check',
      'x-github-api-version': '2022-11-28',
    };

    expect(requests).toEqual([
      {url: FIRST, headers, timed: true},
      {url: SECOND, headers, timed: true},
    ]);
  });

  it('sends no credential when its run has no token', () => {
    const [first] = checked([WS], WS_ADVISORIES).requests;

    expect(first.headers).toEqual({
      accept: 'application/vnd.github+json',
      'user-agent': 'package-advisories-check',
      'x-github-api-version': '2022-11-28',
    });
  });
});

describe('check-package-advisories on the lockfiles it reads', () => {
  it('reads several lockfiles, asks each repository once across them, and names the lockfile in each line', () => {
    const dir = workspace();
    install(dir, [WS]);
    install(join(dir, 'examples', 'demo'), [WS]);
    const {stderr, requests} = run(dir, WS_ADVISORIES, ['.', 'examples/demo']);

    expect({
      asked: requests.length,
      lockfiles: stderr.filter(line => line.includes('GHSA-w7p6')).map(lockfileNamedIn),
    }).toEqual({
      asked: 1,
      lockfiles: ['package-lock.json', 'examples/demo/package-lock.json'],
    });
  });

  it('reads a package installed at several paths once, as shipped when any one copy is outside the dev tree', () => {
    const copies = [
      {...WS, at: 'node_modules/ws', dev: true},
      {...WS, at: 'node_modules/tool/node_modules/ws'},
    ];

    expect(checked(copies, WS_ADVISORIES).stderr.filter(line => line.includes(' - GHSA-'))).toEqual(WS_HIGHS);
  });

  it('fails on a package the lockfile names that npm ci did not install', () => {
    const {status, stderr} = checked([{...WS, absent: true}], {});

    expect({status, first: stderr[0]}).toEqual({
      status: 1,
      first:
        'check-package-advisories: package-lock.json: node_modules/ws is in the lockfile but not installed; run npm ci first.',
    });
  });

  it('counts an optional package that is not installed, and passes over workspace links, without failing', () => {
    const dir = workspace();
    install(dir, [{name: 'binding-linux', version: '1.0.0', optional: true, absent: true}]);
    const lockfile = JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf8'));
    lockfile.packages['node_modules/@acme/local'] = {resolved: 'packages/local', link: true};
    writeFileSync(join(dir, 'package-lock.json'), JSON.stringify(lockfile));

    expect(run(dir, {})).toMatchObject({
      status: 0,
      stdout: [
        'check-package-advisories: optional packages not installed on this machine, whose advisories are not read: 1.',
        expect.any(String),
      ],
    });
  });

  it('lists the packages that name no GitHub repository', () => {
    expect(
      checked([{name: 'commondir-fork', version: '1.0.0', repository: 'https://gitlab.com/acme/fork'}], {}).stdout[0]
    ).toBe(
      'check-package-advisories: packages that name no GitHub repository, whose advisories are not read: commondir-fork 1.0.0.'
    );
  });

  it('stops, naming the file, when a directory it is given holds no package-lock.json', () => {
    const dir = workspace();
    install(dir, [WS]);

    expect(run(dir, {}, ['missing'])).toMatchObject({
      status: 1,
      stderr: ['check-package-advisories: missing/package-lock.json does not exist; run this where npm ci installed'],
    });
  });
});

const READ_AS_GITHUB = [
  ['git+https://github.com/websockets/ws.git', 'websockets/ws'],
  ['git+ssh://git@github.com/WebReflection/flatted.git', 'WebReflection/flatted'],
  ['git@github.com:remusao/tldts.git', 'remusao/tldts'],
  ['git://github.com/substack/node-commondir.git', 'substack/node-commondir'],
  ['https://github.com/babel/babel/tree/main/packages/babel-core', 'babel/babel'],
  ['https://github.com/panva/jose#readme', 'panva/jose'],
  ['github:isaacs/minimatch', 'isaacs/minimatch'],
  ['ljharb/qs', 'ljharb/qs'],
  [{type: 'git', url: 'https://github.com/nodejs/undici.git', directory: 'packages/undici'}, 'nodejs/undici'],
] as const;

const NAMING_NONE = [
  ['https://gitlab.com/acme/one'],
  ['gitlab:acme/two'],
  ['not a repository'],
  [{url: 42}],
  [7],
] as const;

describe('check-package-advisories on the repository field', () => {
  let asked: (string | undefined)[] = [];

  beforeAll(() => {
    const forms = [...READ_AS_GITHUB.map(([field]) => field), ...NAMING_NONE.map(([field]) => field)];
    const outcome = checked(
      forms.map((repository, index) => ({name: `form-${index}`, version: '1.0.0', repository})),
      {}
    );
    asked = outcome.requests.map(({url}) => /repos\/(.+)\/security-advisories/.exec(url)?.[1]);
  });

  it('reads each repository form npm reads as its GitHub repository', () => {
    expect(
      READ_AS_GITHUB.map(([, repository]) => repository).filter(repository => !asked.includes(repository))
    ).toEqual([]);
  });

  it('asks for no repository when the field names none on GitHub', () => {
    expect(asked).toHaveLength(READ_AS_GITHUB.length);
  });
});

describe('check-package-advisories in the build-chain job', () => {
  it("runs npm run check:package-advisories in build-chain on the Monday schedule and on runs by hand only, with the workflow's token and nothing else", () => {
    const ci = parse(readFileSync(join(process.cwd(), '.github', 'workflows', 'ci.yml'), 'utf8')) as {
      on: {schedule: {cron: string}[]};
      jobs: Record<string, {steps: {if?: string; env?: Record<string, string>; run?: string}[]}>;
    };
    const {scripts} = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    };
    const {steps} = ci.jobs['build-chain'];
    const step = steps.find(({run: command}) => command === 'npm run check:package-advisories');

    expect({
      script: scripts['check:package-advisories'],
      schedule: ci.on.schedule,
      condition: step?.if,
      env: step?.env,
    }).toEqual({
      script: 'node scripts/check-package-advisories.mjs',
      schedule: [{cron: '0 7 * * 1'}],
      condition: "github.event_name == 'schedule' || github.event_name == 'workflow_dispatch'",
      env: {GITHUB_TOKEN: '${{ github.token }}'},
    });
  });
});
