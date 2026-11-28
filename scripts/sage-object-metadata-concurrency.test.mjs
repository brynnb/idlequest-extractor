import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { build } from 'esbuild';

const require = createRequire(import.meta.url);

class MemoryFileHandle {
  constructor(files, filePath) {
    this.files = files;
    this.filePath = filePath;
    this.kind = 'file';
    this.name = filePath.split('/').at(-1);
  }

  async getFile() {
    const contents = this.files.get(this.filePath);
    if (!contents) throw new Error(`File not found: ${this.filePath}`);
    return {
      arrayBuffer: async () => contents.buffer.slice(
        contents.byteOffset,
        contents.byteOffset + contents.byteLength,
      ),
    };
  }

  async createWritable() {
    const chunks = [];
    return {
      locked: false,
      write: async (data) => chunks.push(Buffer.from(data)),
      getWriter: () => ({ releaseLock() {} }),
      close: async () => {
        await new Promise((resolve) => setTimeout(resolve, 1));
        this.files.set(this.filePath, Buffer.concat(chunks));
      },
    };
  }
}

class MemoryDirectoryHandle {
  constructor(files, directoryPath = '') {
    this.files = files;
    this.directoryPath = directoryPath;
    this.kind = 'directory';
  }

  async getDirectoryHandle(name) {
    return new MemoryDirectoryHandle(this.files, [this.directoryPath, name].filter(Boolean).join('/'));
  }

  async getFileHandle(name, options = {}) {
    const filePath = [this.directoryPath, name].filter(Boolean).join('/');
    if (!options.create && !this.files.has(filePath)) throw new Error(`File not found: ${filePath}`);
    return new MemoryFileHandle(this.files, filePath);
  }
}

test('concurrent Sage object exports retain every object-path mapping', async (t) => {
  const bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'idlequest-sage-metadata-'));
  const bundlePath = path.join(bundleDir, 'file-handler.mjs');
  t.after(() => fs.rmSync(bundleDir, { recursive: true, force: true }));
  await build({
    entryPoints: [require.resolve('sage-core/util/fileHandler.js')],
    outfile: bundlePath,
    bundle: true,
    platform: 'node',
    format: 'esm',
    define: { 'import.meta.env.DEV': 'false' },
  });
  const { appendObjectMetadata } = await import(pathToFileURL(bundlePath).href);

  const files = new Map();
  const rootFileSystemHandle = new MemoryDirectoryHandle(files);
  globalThis.window = { gameController: { rootFileSystemHandle } };

  const expected = Object.fromEntries(
    Array.from({ length: 100 }, (_, index) => [`MODEL${index}`, `zone_${index}`]),
  );
  await Promise.all(Object.entries(expected).map(([model, source]) =>
    appendObjectMetadata(model, source),
  ));

  const manifest = JSON.parse(files.get('eqsage/data/objectPaths.json').toString('utf8'));
  assert.deepEqual(manifest, expected);
});
