// Build the two patched entry points with the pinned esbuild installed next to dsh-pet.
const { createRequire } = require('node:module');
const path = require('node:path');
const { readFileSync } = require('node:fs');
const { runInNewContext } = require('node:vm');
const pet = process.argv[2];
const { buildSync } = createRequire(path.join(pet, 'package.json'))('esbuild');
const build = options => buildSync({ absWorkingDir: pet, bundle: true, ...options });
build({
  entryPoints: ['src/standalone/cli.ts'], outfile: 'lib/standalone.js',
  platform: 'node', format: 'esm', packages: 'external',
  alias: Object.fromEntries(['dsh-llm', 'dsh-credentials', 'dsh-home-paths'].map(
    name => ['@deepseek-ai/' + name, './src/standalone/shims/' + name + '.ts'])),
});
const shared = 'runtime/electron-helper/shared-core.js';
build({ entryPoints: ['src/shared/index.ts'], outfile: shared, platform: 'browser',
        format: 'iife', globalName: 'PetShared' });
const context = {};
runInNewContext(readFileSync(path.join(pet, shared), 'utf8'), context);
if (typeof context.PetShared?.mountContextMenu !== 'function') {
  throw new Error('桌宠菜单构建失败');
}
