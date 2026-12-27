import {execFileSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {MongoBinary} from 'mongodb-memory-server';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

// The slow one-time work of a run, done before any test's clock starts: no hook has to raise its limit for it.
export default async function prepareRun() {
  await MongoBinary.getPath();
  if (existsSync(join(repoRoot, 'dist', 'index.js'))) return;
  execFileSync('npm', ['run', 'build'], {cwd: repoRoot, stdio: ['ignore', 'pipe', 'inherit']});
}
