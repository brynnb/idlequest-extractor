#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { build } from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);
const runnerPath = path.join(__dirname, 'eq_asset_runner.mjs');
const cacheDir = path.join(repoRoot, 'node_modules/.cache/idlequest');
const pathFlags = new Set(['--eq-dir', '--out-dir', '--soundfont', '--static-object-manifest']);
const args = process.argv.slice(2);
for (let i = 0; i < args.length - 1; i++) {
  if (pathFlags.has(args[i]) && args[i + 1] && !args[i + 1].startsWith('--')) {
    args[i + 1] = path.resolve(args[i + 1]);
    i++;
  }
}
if (!args.includes('--out-dir')) {
  args.push('--out-dir', path.resolve('idlequest_assets/idlequest'));
}

await fs.mkdir(cacheDir, { recursive: true });
const runDir = await fs.mkdtemp(path.join(cacheDir, 'extract-'));
const bundlePath = path.join(runDir, 'eq_asset_runner.bundle.mjs');

const dracoShim = {
  name: 'idlequest-draco-shim',
  setup(buildContext) {
    buildContext.onResolve({ filter: /^draco3dgltf$/ }, () => ({
      path: 'draco3dgltf-shim',
      namespace: 'draco-shim',
    }));

    buildContext.onLoad({ filter: /.*/, namespace: 'draco-shim' }, () => ({
      loader: 'js',
      contents: `
        const noopModule = {};
        export default {
          createDecoderModule: async () => noopModule,
          createEncoderModule: async () => noopModule,
        };
      `,
    }));
  },
};

const sageCoreSubpathResolver = {
  name: 'sage-core-subpath-resolver',
  setup(buildContext) {
    buildContext.onResolve({ filter: /^jimp\/browser\/lib\/jimp$/ }, () => ({
      path: 'jimp-browser-shim',
      namespace: 'jimp-browser-shim',
    }));

    buildContext.onLoad({ filter: /.*/, namespace: 'jimp-browser-shim' }, () => ({
      loader: 'js',
      contents: `
        import Jimp from 'jimp';
        globalThis.Jimp = Jimp;
        export default Jimp;
      `,
    }));

    buildContext.onResolve({ filter: /^sage-core\/.+/ }, (args) => {
      const subpath = args.path.slice('sage-core/'.length);
      const resolvedSubpath = subpath.endsWith('.js') ? subpath : `${subpath}.js`;
      return {
        path: require.resolve(`sage-core/${resolvedSubpath}`),
      };
    });
  },
};

try {
  await build({
    entryPoints: [runnerPath],
    outfile: bundlePath,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    sourcemap: false,
    define: {
      'import.meta.env.DEV': 'false',
      'import.meta.env.VITE_LOCAL_DEV': '"false"',
    },
    external: [
      'esbuild',
      '@gltf-transform/*',
      '@babylonjs/*',
      'jimp',
      'p-limit',
      'sharp',
    ],
    plugins: [sageCoreSubpathResolver, dracoShim],
  });

  const result = spawnSync(process.execPath, [bundlePath, ...args], {
    cwd: repoRoot,
    stdio: 'inherit',
  });

  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  await fs.rm(runDir, { recursive: true, force: true });
}
