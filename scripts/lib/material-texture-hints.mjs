import fs from 'node:fs/promises';
import path from 'node:path';
import pLimit from 'p-limit';

const stem = name => path.basename(String(name || '')).replace(/\.(dds|bmp|png|webp)$/i, '').toLowerCase();

export function addMaterialTextureHints(hints, materials) {
  for (const material of materials) {
    const extras = material.metadata?.gltf?.extras ?? material.extras ?? {};
    const shader = Number(extras.eqShader);
    if (!extras.file || !Number.isFinite(shader)) continue;
    // Every frame inherits the material's shader, not only its first bitmap.
    for (const texture of [extras.sourceBitmap, ...(extras.frames ?? [])]) {
      const name = stem(texture);
      if (!name) continue;
      const key = `${extras.file.toLowerCase()}/${name}`;
      const values = hints.get(key) ?? new Set();
      values.add(shader);
      hints.set(key, values);
    }
  }
}

export function getShaderHintForTextureBase(hintsByTexture, base, sourceFile, maskOnly = false) {
  const archive = path.basename(path.dirname(sourceFile)).toLowerCase();
  const hints = hintsByTexture.get(`${archive}/${base}`);
  // Fractional opacity is a material property when the bitmap has multiple
  // users. Palette masks must survive conversion regardless of other users.
  if (hints?.has(6)) return 6;
  if (!maskOnly && hints?.size === 1) return [...hints][0];
  return 0;
}

export async function collectMaterialTextureHints(outDir) {
  const hints = new Map();
  const files = [];
  async function scan(dir) {
    for (const entry of await fs.readdir(dir, { withFileTypes: true }).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) await scan(file);
      else if (entry.name.endsWith('.babylon') && !entry.name.endsWith('.gpu.babylon')) files.push(file);
    }
  }
  for (const folder of ['babylon', 'zones', 'objects', 'items', 'sky']) await scan(path.join(outDir, folder));
  const limit = pLimit(4);
  await Promise.all(files.map(file => limit(async () => {
    // Fail with the producing file's name instead of publishing opaque frames
    // when its metadata is malformed.
    let scene;
    try { scene = JSON.parse(await fs.readFile(file, 'utf8')); }
    catch (error) { throw new Error(`Cannot read texture material metadata from ${file}: ${error.message}`); }
    addMaterialTextureHints(hints, scene.materials ?? []);
  })));
  return hints;
}
