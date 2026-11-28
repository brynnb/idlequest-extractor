import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { build } from 'esbuild';
import pLimit from 'p-limit';
import { attachSageMaterialSourceMetadata } from './sage-material-policy.mjs';
const require = createRequire(import.meta.url);
let pfsModule;
function getPfsModule() {
  return pfsModule ??= (async () => {
    const dir = path.join(process.cwd(), 'node_modules/.cache/idlequest');
    await fs.mkdir(dir, { recursive: true });
    const outfile = path.join(dir, 'source-pfs.cjs');
    await build({ stdin: { contents: "export { PFSArchive } from 'sage-core/pfs/pfs.js'; export { Wld } from 'sage-core/s3d/wld/wld.js'; export { Material, MaterialType, ShaderType } from 'sage-core/s3d/materials/material.js';", resolveDir: process.cwd() }, outfile, bundle: true, platform: 'node', format: 'cjs' });
    const module = require(outfile);
    attachSageMaterialSourceMetadata(module.Material, module.MaterialType, module.ShaderType);
    return module;
  })();
}
const stem = file => path.basename(file).replace(/\.(dds|bmp|png)$/i, '').toLowerCase();
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const family = name => name.replace(/^([a-z]{5})\d{2}(\d{2})$/, '$1**$2');

// Read each original archive once, with bounded concurrency and memory. The
// extracted folders are discovery hints only: they may be incomplete or merged.
export async function readCharacterTextureLibrary(eqDir, extraArchives = []) {
  const { PFSArchive, Wld } = await getPfsModule();
  const cache = path.join(process.cwd(), 'node_modules/.cache/idlequest/source-bitmaps');
  await fs.mkdir(cache, { recursive: true });
  const entries = await fs.readdir(eqDir);
  const extra = new Set(extraArchives.map(a => a.toLowerCase()));
  const names = entries.filter(n => /_chr\.s3d$/i.test(n) ||
    (/\.s3d$/i.test(n) && extra.has(n.slice(0, -4).toLowerCase()))).sort();
  const limit = pLimit(4);
  const archives = await Promise.all(names.map(file => limit(async () => {
    const bytes = await fs.readFile(path.join(eqDir, file));
    const pfs = new PFSArchive();
    if (!pfs.openFromFile(bytes)) throw new Error(`Invalid character archive: ${file}`);
    const textures = [];
    for (const name of [...pfs.files.keys()].sort()) {
      if (!/\.(bmp|dds|png)$/i.test(name)) continue;
      const content = Buffer.from(pfs.getFile(name));
      const digest = hash(content);
      const output = path.join(cache, `${digest}${path.extname(name)}`);
      if (!(await fs.stat(output).catch(() => null))) await fs.writeFile(output, content);
      textures.push({ name: stem(name), path: output, digest });
    }
    const materialBitmaps = {};
    const materials = {};
    for (const name of pfs.files.keys()) {
      if (!name.endsWith('.wld')) continue;
      const wld = new Wld(pfs.getFile(name), name);
      for (const material of wld.fragments) {
        const bitmap = material?.bitmapInfo?.reference?.bitmapNames?.[0];
        if (!bitmap) continue;
        const slot = material.name.toLowerCase().replace(/_mdf$/, '');
        const actual = stem(bitmap.fileName || bitmap.name);
        const choices = materialBitmaps[slot] ??= [];
        if (!choices.includes(actual)) choices.push(actual);
        const records = materials[slot] ??= [];
        const shader = Number(material.shaderType);
        if (!records.some(r => r.bitmap === actual && r.shader === shader)) records.push({ bitmap: actual, shader });
      }
    }
    return { archive: file.slice(0, -4).toLowerCase(), sha256: hash(bytes), textures, materialBitmaps, materials };
  })));
  const imports = {};
  for (const file of entries.filter(n => /_chr\.txt$/i.test(n)).sort()) {
    const zone = file.replace(/_chr\.txt$/i, '').toLowerCase();
    for (const line of (await fs.readFile(path.join(eqDir, file), 'utf8')).split(/\r?\n/).slice(1)) {
      const [actor, archive] = line.toLowerCase().split(',').map(s => s.trim());
      if (actor && archive) (imports[actor] ??= {})[zone] = archive.replace(/\.s3d$/, '');
    }
  }
  return { archives, imports };
}

export function restoreCharacterMaterialSources(model, materials, library) {
  let changed = 0;
  for (const material of materials) {
    if (!material.albedoTexture && !material.diffuseTexture) continue;
    const extras = material.metadata?.gltf?.extras;
    const source = library.archives.find(a => a.archive === extras?.file);
    // Original WLD material slots need not be bitmap filenames: Dain's crown,
    // beetle skins and borrowed Iksar surfaces all use explicit references.
    // Retire the texture-number guess and restore the authored reference.
    const choices = source?.materialBitmaps[material.name?.toLowerCase()];
    if (!choices?.length || choices.includes(extras.sourceBitmap)) continue;
    if (choices.length !== 1) throw new Error(`${model}: ambiguous original material ${material.name}`);
    extras.sourceBitmap = choices[0];
    changed++;
  }
  return changed;
}

export async function buildCharacterTextureSources(model, selectedFiles, sourceFiles, eqDir, library = null, materials = []) {
  library ??= await readCharacterTextureLibrary(eqDir, sourceFiles.map(f => path.basename(path.dirname(f))));
  const selected = new Map(await Promise.all(selectedFiles.map(async file => [stem(file), hash(await fs.readFile(file))])));
  const wanted = new Set([...selected.keys(), ...materials.map(m => m.bitmap)]);
  const families = new Set([...wanted].map(family));
  const archives = {}, archiveHashes = {}, additions = [], slices = new Map(), materialSources = {}, maskedSlices = {};
  const pathsBySlice = new Map(selectedFiles.map(file => [stem(file), file]));
  for (const { archive, sha256, textures } of library.archives) {
    for (const texture of textures) {
      const { name, digest } = texture;
      if (!name.startsWith(model.slice(0, 3)) && !families.has(family(name))) continue;
      const key = `${name}/${digest}`;
      let slice = slices.get(key);
      if (!slice) {
        // Reuse the original name only when its bytes match. A conflicting
        // same-name bitmap gets its own slice instead of recoloring other zones.
        slice = selected.get(name) === digest || !selected.has(name) ? name : `${archive}--${name}`;
        if (!selected.has(name)) selected.set(name, digest);
        if (!selectedFiles.some(f => stem(f) === slice)) additions.push({ path: texture.path, name: slice, sourceStem: name });
        slices.set(key, slice);
        pathsBySlice.set(slice, texture.path);
      }
      (archives[archive] ??= {})[name] = slice;
      archiveHashes[archive] = sha256;
    }
  }
  // Opacity belongs to a WLD material in an archive, not to a bitmap name.
  // Keep ordinary pixels raw. Only binary palette masks require a distinct
  // encoded slice, because the same BMP can also serve an opaque material.
  for (const { archive, materials: records = {} } of library.archives) {
    if (!archives[archive]) continue;
    const relevant = Object.fromEntries(Object.entries(records).map(([slot, entries]) =>
      [slot, entries.filter(r => archives[archive][r.bitmap])]).filter(([, entries]) => entries.length));
    materialSources[archive] = relevant;
    const maskedFamilies = new Set(Object.values(relevant).flat().filter(r => r.shader === 6).map(r => family(r.bitmap)));
    for (const [bitmap, slice] of Object.entries(archives[archive])) {
      if (!maskedFamilies.has(family(bitmap)) || maskedSlices[slice]) continue;
      maskedSlices[slice] = `${slice}--masked`;
      additions.push({ path: pathsBySlice.get(slice), name: maskedSlices[slice], sourceStem: bitmap, shaderType: 6 });
    }
  }
  for (const { bitmap, archive } of materials) {
    if (!archives[archive]?.[bitmap]) throw new Error(`${model}: original ${archive}.s3d does not supply material ${bitmap}`);
  }
  if (!Object.keys(archives).length) throw new Error(`${model}: no original character texture sources found`);
  return { additions, sources: { version: 3, archives, archiveHashes, materials: materialSources, maskedSlices, renderMaterials: materials,
    imports: library.imports[model.slice(0, 3)] ?? {} } };
}
