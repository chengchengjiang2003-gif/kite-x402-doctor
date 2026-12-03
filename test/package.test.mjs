import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const project = fileURLToPath(new URL('../', import.meta.url));

test('the packaged CLI and library work after an offline install', (t) => {
  const npmCli = process.env.npm_execpath;
  assert.ok(npmCli, 'Run the package smoke test with npm test.');
  const consumer = mkdtempSync(join(tmpdir(), 'kite-x402-doctor-package-'));
  t.after(() => rmSync(consumer, { recursive: true, force: true }));

  const node = (cwd, args) =>
    execFileSync(process.execPath, args, { cwd, encoding: 'utf8', timeout: 30_000 });
  const npm = (cwd, ...args) => node(cwd, [npmCli, ...args]);

  // The npm test script has already built dist.
  const [packed] = JSON.parse(npm(project, 'pack', '--json', '--offline',
    '--ignore-scripts', '--pack-destination', consumer));
  writeFileSync(join(consumer, 'package.json'), JSON.stringify({
    name: 'doctor-package-smoke-test',
    private: true,
    scripts: { smoke: 'kite-x402-doctor --help' },
  }));
  npm(consumer, 'install', '--offline', '--no-audit', '--no-fund',
    '--ignore-scripts', join(consumer, packed.filename));

  assert.match(npm(consumer, 'run', '--silent', 'smoke'), /Usage: kite-x402-doctor check/);
  node(consumer, ['--input-type=module', '--eval', `
    import assert from 'node:assert/strict';
    import { diagnose } from 'kite-x402-doctor';
    assert.equal(typeof diagnose, 'function');
  `]);
  assert.ok(existsSync(join(consumer, 'node_modules', 'kite-x402-doctor', 'dist', 'doctor.d.ts')));
});
