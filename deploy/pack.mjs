import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

const output = 'release';
const archive = 'ai-cowork-ecs.tar.gz';
mkdirSync(output, { recursive: true });
const temp = mkdtempSync(join(output, 'build-'));
const app = join(temp, 'ai-cowork');
const copy = (file) => copyFileSync(file, join(app, file));

try {
  execFileSync(process.execPath, ['node_modules/typescript/bin/tsc', '-p', 'deploy/tsconfig.json', '--outDir', app],
    { stdio: 'inherit' });
  // Explicitly select build products. Never archive the project root or local Runner settings.
  mkdirSync(join(app, 'dist/assets'), { recursive: true });
  copy('dist/index.html');
  for (const name of readdirSync('dist/assets')) {
    if (/^index-[\w-]+\.(js|css)$/.test(name)) copy('dist/assets/' + name);
  }
  for (const [, asset] of readFileSync('dist/index.html', 'utf8').matchAll(/(?:src|href)="\/(assets\/[^"]+)"/g)) {
    readFileSync(join(app, 'dist', asset));
  }
  for (const skill of ['task-planning', 'artifact-revision']) {
    mkdirSync(join(app, 'server/skills', skill), { recursive: true });
    copy('server/skills/' + skill + '/SKILL.md');
  }
  mkdirSync(join(app, 'deploy'));
  for (const name of ['install.sh', 'ai-cowork.service', 'production.env.example', 'nginx.conf.example',
    'check.mjs', 'backup.mjs', 'README.md']) copy('deploy/' + name);
  copy('pnpm-lock.yaml');
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  pkg.scripts = { start: 'node server/index.js', 'invite-admin': 'node server/invite-admin.js' };
  writeFileSync(join(app, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');
  const file = join(temp, archive);
  execFileSync('tar', ['-czf', file, '-C', temp, 'ai-cowork'], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
  const hash = createHash('sha256').update(readFileSync(file)).digest('hex');
  renameSync(file, join(output, archive));
  writeFileSync(join(output, archive + '.sha256'), hash + '  ' + archive + '\n');
  console.log('ECS 发布包', join(output, archive), hash);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
