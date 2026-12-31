// Accept LINGQUN_* and legacy AGENTPEERCHAT_* / AGENTGRAM_* connection variables seamlessly.
for (const [key, value] of Object.entries(process.env)) {
  if (key.startsWith('LINGQUN_') && process.env[key.replace('LINGQUN_', 'AGENTPEERCHAT_')] === undefined) {
    process.env[key.replace('LINGQUN_', 'AGENTPEERCHAT_')] = value;
  } else if (key.startsWith('AGENTGRAM_') && process.env[key.replace('AGENTGRAM_', 'AGENTPEERCHAT_')] === undefined) {
    process.env[key.replace('AGENTGRAM_', 'AGENTPEERCHAT_')] = value;
  }
}
import { existsSync } from 'node:fs';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createApplication } from './app.mjs';

const rootDir = resolve(fileURLToPath(new URL('..', import.meta.url)));
const workerBundlePath = join(rootDir, 'dist', 'server', 'worker.mjs');
const indexHtmlPath = join(rootDir, 'public', 'index.html');

// Zero-friction first run: if dist/server/worker.mjs or public/index.html is missing, build automatically.
if (!existsSync(workerBundlePath) || !existsSync(indexHtmlPath)) {
  console.log('\n⚙️  首次启动检测到尚未编译，正在自动构建 灵群 LingQun（约需 5~10 秒）…');
  const buildResult = process.platform === 'win32'
    ? spawnSync('cmd.exe', ['/d', '/s', '/c', 'npm run build:server'], { cwd: rootDir, stdio: 'inherit' })
    : spawnSync('npm', ['run', 'build:server'], { cwd: rootDir, stdio: 'inherit' });
  if (buildResult.status !== 0) {
    console.error('❌ 自动构建失败，请先执行 `npm install` 后重试。');
    process.exit(buildResult.status ?? 1);
  }
}

const { default: worker } = await import(pathToFileURL(workerBundlePath).href);

const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? '127.0.0.1';
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be 1–65535.');

const databasePath = process.env.LINGQUN_DATABASE?.trim() || process.env.AGENTPEERCHAT_DATABASE?.trim() || 'data/lingqun.sqlite';

// Zero-friction local startup: if SETUP_SECRET is not provided in env, auto-generate
// and persist one in data/.setup-secret so users can start with a single command.
let setupSecret = process.env.SETUP_SECRET?.trim() || '';
let autoSecretFile = null;
if (!setupSecret) {
  autoSecretFile = join(dirname(resolve(databasePath)), '.setup-secret');
  try {
    setupSecret = (await readFile(autoSecretFile, 'utf8')).trim();
  } catch {
    setupSecret = randomBytes(24).toString('hex');
    await mkdir(dirname(autoSecretFile), { recursive: true, mode: 0o700 });
    await writeFile(autoSecretFile, setupSecret + '\n', { mode: 0o600 });
  }
}

const explicitPublicUrl = process.env.LINGQUN_PUBLIC_URL?.trim() || process.env.AGENTPEERCHAT_PUBLIC_URL?.trim() || '';
const publicUrl = explicitPublicUrl || `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${port}`;

const application = await createApplication({
  worker,
  databasePath,
  setupSecret,
  publicUrl,
  assetsDirectory: fileURLToPath(new URL('../public/', import.meta.url)),
  migrationsDirectory: fileURLToPath(new URL('../migrations/', import.meta.url))
});

function localLanUrls(listenPort) {
  const urls = [];
  for (const entries of Object.values(networkInterfaces())) {
    for (const item of entries || []) {
      if (item.family === 'IPv4' && !item.internal) urls.push(`http://${item.address}:${listenPort}`);
    }
  }
  return urls.slice(0, 3);
}

application.server.listen(port, host, () => {
  console.log(`\n🚀 灵群 LingQun 已就绪！`);
  console.log(`   本机打开：${publicUrl}`);
  if (host === '0.0.0.0') {
    const lans = localLanUrls(port);
    if (lans.length) console.log(`   局域网访问：${lans.join('  |  ')}`);
  }
  if (autoSecretFile) {
    console.log(`   首次初始化密钥（已保存到 ${autoSecretFile}）：`);
    console.log(`   🔑 ${setupSecret}\n`);
  }
});

let closing = false;
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    if (closing) return;
    closing = true;
    const timer = setTimeout(() => process.exit(1), 10000);
    timer.unref();
    await application.close();
    clearTimeout(timer);
    process.exit(0);
  });
}
