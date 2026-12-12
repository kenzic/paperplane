import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

test('the npm package ships the MIT license, CLI, README, and agent skill', async () => {
  const root = new URL('../', import.meta.url);
  const manifest = JSON.parse(await readFile(new URL('package.json', root), 'utf8'));
  assert.equal(manifest.name, 'paperplane.sh');
  assert.equal(manifest.license, 'MIT');
  assert.equal(manifest.bin.paperplane, 'src/cli.js');

  const output = execFileSync('npm', ['pack', '--dry-run', '--ignore-scripts', '--json'], {
    cwd: root,
    encoding: 'utf8',
  });
  const [pkg] = JSON.parse(output);
  const files = new Set(pkg.files.map((file) => file.path));
  for (const path of ['LICENSE', 'README.md', manifest.bin.paperplane, 'skill/SKILL.md']) {
    assert.ok(files.has(path), `Missing from npm package: ${path}`);
  }
  const license = await readFile(new URL('LICENSE', root), 'utf8');
  assert.match(license, /^MIT License/);
  assert.match(license, /Permission is hereby granted, free of charge/);
});
