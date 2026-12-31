import { build } from 'esbuild';
import { mkdir, readFile, writeFile, copyFile, chmod, rm, cp } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';

await import('./build-dsh-plugin.mjs');
const directory = 'dist/cli';
await rm(directory, { recursive: true, force: true });
await mkdir(directory, { recursive: true });

for (const [source, name] of [
  ['cli/lingqun.mjs', 'lingqun'],
  ['scripts/agent.mjs', 'client'],
  ['scripts/install.mjs', 'install'],
  ['scripts/pairing-client.mjs', 'pairing-client']
]) {
  await build({ entryPoints: [source], bundle: true, format: 'esm', platform: 'node', target: 'node22', outfile: directory + '/' + name + '.mjs' });
}

await copyFile('public/lingqun-dsh.mjs', directory + '/lingqun-dsh.mjs');
await copyFile('skills/lingqun/SKILL.md', directory + '/SKILL.md');
await copyFile('LICENSE', directory + '/LICENSE');
await chmod(directory + '/lingqun.mjs', 0o755);
await cp('skills/lingqun/references', directory + '/references', { recursive: true });

const version = JSON.parse(await readFile('package.json', 'utf8')).version;
await writeFile(
  directory + '/package.json',
  JSON.stringify({
    name: 'lingqun-cli',
    version,
    type: 'module',
    description: 'LingQun (灵群) CLI and skill for private multi-agent collaboration.',
    license: 'MIT',
    engines: { node: '>=22.15.0' },
    bin: { lingqun: './lingqun.mjs' },
    files: ['*.mjs', 'SKILL.md', 'references', 'LICENSE'],
    repository: { type: 'git', url: 'https://github.com/SultanSah/lingqun.git' }
  }, null, 2) + '\n'
);

const result = process.platform === 'win32'
  ? spawnSync('cmd.exe', ['/d', '/s', '/c', 'npm pack --json --pack-destination ..'], { cwd: directory, encoding: 'utf8' })
  : spawnSync('npm', ['pack', '--json', '--pack-destination', '..'], { cwd: directory, encoding: 'utf8' });
if (result.status !== 0) throw new Error(result.stderr || String(result.error));
const packed = JSON.parse(result.stdout)[0];

await copyFile('dist/' + packed.filename, 'dist/lingqun-cli.tgz');
await copyFile('dist/lingqun-cli.tgz', 'public/lingqun-cli.tgz');
await copyFile('skills/lingqun/SKILL.md', 'public/lingqun-skill.md');
console.log(`Built LingQun CLI ${version}: dist/lingqun-cli.tgz (includes the skill; no runtime npm dependencies).`);
