import fs from 'node:fs/promises';
import path from 'node:path';

// These original texture-only archives supply the Velious armor materials.
// They contain no character actors, so rebuilding models will not export them.
export const VELIOUS_ARMOR_ARCHIVES = Array.from({ length: 7 }, (_, i) => `global${17 + i}_amr`);
const ARMOR_BITMAP = /^([a-z]{3})(ch|ua|fa|hn|lg|ft)(\d{2})\d{2}\.(bmp|dds)$/i;

export async function extractCharacterArmorTextures(eqDir, texturesRoot, readArchive, models = null) {
  const files = new Map((await fs.readdir(eqDir)).map(name => [name.toLowerCase(), name]));
  // Validate the complete source set before changing output. Missing archives
  // must not turn a partial export into an apparently successful asset release.
  for (const archive of VELIOUS_ARMOR_ARCHIVES) {
    if (!files.has(`${archive}.s3d`)) throw new Error(`Missing Velious armor archive: ${archive}.s3d`);
  }
  const byModel = new Map();
  let changed = 0;
  for (const archive of VELIOUS_ARMOR_ARCHIVES) {
    const entries = await readArchive(path.join(eqDir, files.get(`${archive}.s3d`)));
    let bitmapCount = 0;
    for (const [name, bytes] of entries) {
      const match = name.match(ARMOR_BITMAP);
      if (!match) continue; // palette.bmp and the texture-list WLD are not surfaces.
      const model = match[1].toLowerCase();
      if (Number(match[3]) !== Number(archive.match(/\d+/)[0])) {
        throw new Error(`Unexpected armor material in ${archive}/${name}`);
      }
      bitmapCount++;
      if (models && !models.has(model)) continue;
      const output = path.join(texturesRoot, archive, name.toLowerCase());
      const content = Buffer.from(bytes);
      const previous = await fs.readFile(output).catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return null;
      });
      if (!previous?.equals(content)) {
        await fs.mkdir(path.dirname(output), { recursive: true });
        await fs.writeFile(output, content);
        changed++;
      }
      if (!byModel.has(model)) byModel.set(model, new Map());
      byModel.get(model).set(name.replace(/\.(bmp|dds)$/i, '').toLowerCase(), output);
    }
    if (!bitmapCount) throw new Error(`No armor bitmaps in ${archive}.s3d`);
  }
  return { byModel, changed };
}

export function assertArmorAtlasCoverage(model, expected, atlas) {
  const actual = new Set(atlas);
  const missing = [...expected.keys()].filter(name => !actual.has(name));
  if (missing.length) throw new Error(`${model}: missing ${missing.length} Velious armor textures: ${missing.join(', ')}`);
}
