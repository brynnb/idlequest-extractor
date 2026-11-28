import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { build } from 'esbuild';
const require = createRequire(import.meta.url);
let parser;
const archives = new Map();

// The original skeleton's mesh-reference list is composition, not a list of
// selectable helmets. A nonzero HE name in that list can be a required body
// section (COKHE01 contains Dain's limbs). Unreferenced secondary meshes remain
// alternate heads; never infer composition from materials or the HE suffix.
export function requiredAdditionalActorParts(model, meshNames) {
  const prefix = model.toLowerCase();
  return meshNames.map(name => name.split('_')[0].toLowerCase())
    .filter(name => name.startsWith(prefix + 'he') && /^\d{2}$/.test(name.slice(prefix.length + 2)) && !name.endsWith('00'));
}

export async function readSourceActorParts(eqDir, archive) {
  const key = path.join(eqDir, `${archive}.s3d`);
  if (!archives.has(key)) archives.set(key, (async () => {
    parser ??= (async () => {
      const outfile = path.join(process.cwd(), 'node_modules/.cache/idlequest/source-models.cjs');
      await fs.mkdir(path.dirname(outfile), { recursive: true });
      await build({ stdin: { contents: "export { Wld } from 'sage-core/s3d/wld/wld.js'; export { PFSArchive } from 'sage-core/pfs/pfs.js';", resolveDir: process.cwd() }, outfile, bundle: true, platform: 'node', format: 'cjs' });
      return require(outfile);
    })();
    const { Wld, PFSArchive } = await parser;
    const pfs = new PFSArchive();
    pfs.openFromFile(await fs.readFile(key));
    const result = new Map();
    for (const name of pfs.files.keys()) {
      if (!name.endsWith('.wld')) continue;
      const wld = new Wld(pfs.getFile(name), name);
      for (const skeleton of wld.skeletons) {
        result.set(skeleton.modelBase.toLowerCase(), requiredAdditionalActorParts(skeleton.modelBase, skeleton.meshes.map(mesh => mesh.name)));
      }
    }
    return result;
  })());
  return archives.get(key);
}
