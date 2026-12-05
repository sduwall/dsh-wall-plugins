#!/usr/bin/env node
/**
 * 逐个跑各插件的校验脚本。
 *
 *   node scripts/check-all.mjs                  # 所有插件
 *   node scripts/check-all.mjs dsh-client-info  # 只跑指定插件
 *
 * 有 `check` 脚本跑 `check`（通常 = lint + typecheck + test + build），否则跑 `test`。
 * 未安装依赖（没有 node_modules）的插件会跳过并提示，不算失败。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const only = process.argv.slice(2).filter((a) => !a.startsWith('-'));
const isWindows = process.platform === 'win32';

const plugins = readdirSync(root, { withFileTypes: true })
  .filter((e) => e.isDirectory() && e.name.startsWith('dsh-'))
  .map((e) => e.name)
  .filter((name) => existsSync(join(root, name, 'package.json')))
  .filter((name) => only.length === 0 || only.includes(name))
  .sort();

if (plugins.length === 0) {
  console.error(`没有找到待校验的插件${only.length ? `：${only.join(', ')}` : ''}`);
  process.exit(1);
}

const results = [];

for (const name of plugins) {
  const dir = join(root, name);
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  const scripts = pkg.scripts ?? {};
  const script = scripts.check ? 'check' : scripts.test ? 'test' : null;

  if (!script) {
    results.push({ name, status: '无 test/check 脚本' });
    continue;
  }
  // 零依赖包（如共享工具包）不装 node_modules 也能跑，别误判成「未安装依赖」。
  const depCount =
    Object.keys(pkg.dependencies ?? {}).length +
    Object.keys(pkg.devDependencies ?? {}).length +
    Object.keys(pkg.peerDependencies ?? {}).length;
  if (depCount > 0 && !existsSync(join(dir, 'node_modules'))) {
    results.push({ name, status: `跳过：未安装依赖（cd ${name} && npm install）` });
    continue;
  }

  console.log(`\n=== ${name} · npm run ${script} ===`);
  const proc = spawnSync('npm', ['run', script], {
    cwd: dir,
    stdio: 'inherit',
    shell: isWindows,
  });
  results.push({ name, status: proc.status === 0 ? 'ok' : `失败（exit ${proc.status}）` });
}

console.log('\n=== 汇总 ===');
for (const { name, status } of results) console.log(`${name.padEnd(24)} ${status}`);

const failed = results.filter((r) => r.status.startsWith('失败'));
process.exit(failed.length === 0 ? 0 : 1);