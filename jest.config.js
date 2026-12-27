/** @type {import('ts-jest').JestConfigWithTsJest} */
export default {
  testEnvironment: 'node',
  // Fetches the mongod binary and builds the package once, where no test or hook limit counts.
  globalSetup: '<rootDir>/scripts/jest-global-setup.mjs',
  roots: ['<rootDir>/src', '<rootDir>/scripts'],
  testMatch: ['**/*.test.ts'],
  // Fixture suites are inputs to the gate tests, not tests; one of them is deliberately skipped.
  testPathIgnorePatterns: ['/node_modules/', '/scripts/fixtures/'],
  extensionsToTreatAsEsm: ['.ts'],
  moduleFileExtensions: ['ts', 'js', 'json'],
  // NodeNext source writes `./x.js` for `./x.ts`; jest resolves the real file.
  moduleNameMapper: {
    '^(\\.{1,2}/.*)\\.js$': '$1',
  },
  transform: {
    '^.+\\.tsx?$': ['ts-jest', {useESM: true}],
  },
  // src/ only: the scripts/ suites drive their subjects through spawnSync, so an
  // instrumented .mjs would report zero regardless of how well it is tested.
  collectCoverageFrom: [
    'src/**/*.ts',
    '!src/**/*.test.ts',
    '!src/providers/providerTestSupport.ts',
    '!src/orchestration/scriptedProviderTestSupport.ts',
    '!src/infrastructure/writeSignalTestSupport.ts',
    '!src/infrastructure/stores/sessionStoreTestSupport.ts',
    '!src/shared/logCaptureTestSupport.ts',
    '!src/transport/wsTestSupport.ts',
    '!src/transport/ws/recordingSocketTestSupport.ts',
    '!src/transport/whoamiTestSupport.ts',
    '!src/providers/maskTestSupport.ts',
    '!src/testing/writeFrames.ts',
    '!src/infrastructure/stores/mongo/mongoTestSupport.ts',
    '!src/infrastructure/stores/mongo/mongoFakeCollection.ts',
  ],
  // A ratchet, not a target: these are exactly what the suite measured when the
  // gate landed, so any drop fails and any rise should move them up with it. A
  // red run is fixed by adding the missing test, never by lowering the number
  // (specs/hal-engine-npm-release/spec.md).
  // The one exception: deleting covered code shrinks the denominator and lowers
  // the percentage while the uncovered count is unchanged. Compare covered/total
  // absolutes before re-baselining, and say so in the commit.
  // Per-path floors set at measurement, exactly as the global row is. An earlier version set them at
  // 70 with a comment claiming all four sat well above it - vertex's branches were 69.23, below it, and
  // four groups gained an 18-to-30 point regression budget the single global floor had never allowed.
  // `src/orchestration/tools/` is named separately because a path floor is a prefix match: without it a
  // regression in the tools registry hides inside the orchestration figure, which is what these exist
  // to prevent. Naming a path REMOVES its files from the `global` group, so the global numbers below
  // cover the remainder - the provider adapters and ws helpers with no suite - and are lower for that
  // reason rather than because coverage fell. Raise any of these with the measurement; never lower one
  // to go green (specs/hal-engine-npm-release/spec.md).
  // Only `branches` was re-measured on jest 30, which instruments branch points jest 29 never saw.
  // Across src/ the branch count went 240/350 covered to 332/473 while statements (665/842), functions
  // (180/226) and lines (601/756) are identical to the unit - the same 385 tests, none added, none
  // removed. No branch that was covered became uncovered, so a group whose percentage fell did so
  // because its denominator grew: vertex, mock and global rose, orchestration and its tools fell.
  // That is a finer instrument reading the same suite, which is why these two moved down.
  coverageThreshold: {
    'src/orchestration/': {statements: 97.02, branches: 93.42, functions: 97.72, lines: 97.14},
    'src/orchestration/tools/': {statements: 93.02, branches: 92.59, functions: 92.59, lines: 94.36},
    'src/infrastructure/stores/': {statements: 100, branches: 100, functions: 100, lines: 100},
    'src/providers/vertex/': {statements: 94.23, branches: 84.7, functions: 100, lines: 97.72},
    'src/providers/mock/': {statements: 100, branches: 81.25, functions: 100, lines: 100},
    'src/transport/': {statements: 97.19, branches: 93.77, functions: 96.81, lines: 97.3},
    // Measured over the files no path floor above claims, which is what Jest holds `global` to.
    global: {statements: 92.33, branches: 85.71, functions: 90.9, lines: 93.77},
  },
};
