import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import JSZip from 'jszip';
import pLimit from 'p-limit';

async function webpFiles(root) {
  const files = [];
  async function walk(dir) {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(file);
      else if (entry.isFile() && /\.webp$/i.test(entry.name)) files.push(file);
    }
  }
  await walk(root);
  return files.sort();
}

async function archiveMatches(zipPath, files) {
  let zip;
  try { zip = await JSZip.loadAsync(await fs.readFile(zipPath)); }
  catch (error) {
    if (error.code === 'ENOENT') return false;
    // An invalid archive should be rebuilt, while I/O errors remain visible.
    if (error instanceof Error && /zip|corrupt|central directory/i.test(error.message)) return false;
    throw error;
  }
  const entries = Object.values(zip.files).filter(entry => !entry.dir);
  if (entries.length !== files.length) return false;
  for (const file of files) {
    const entry = zip.file(path.basename(file));
    if (!entry || !(await entry.async('nodebuffer')).equals(await fs.readFile(file))) return false;
  }
  return true;
}

async function writeAtomic(file, bytes) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, bytes);
    await fs.rename(temporary, file);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

/** Package each source folder under its own name; object aliases only fill gaps. */
export async function zipTextureFolders(texturesRoot, workers = 4) {
  const entries = await fs.readdir(texturesRoot, { withFileTypes: true });
  const limit = pLimit(workers);
  const folders = (await Promise.all(entries.filter(entry => entry.isDirectory()).map(entry => limit(async () => {
    const files = await webpFiles(path.join(texturesRoot, entry.name));
    const names = files.map(file => path.basename(file).toLowerCase());
    if (new Set(names).size !== names.length) throw new Error(`Duplicate texture filenames in ${entry.name}`);
    return { name: entry.name, files };
  })))).filter(folder => folder.files.length);

  let zipped = 0;
  await Promise.all(folders.map(folder => limit(async () => {
    const target = path.join(texturesRoot, `${folder.name}.zip`);
    // Checking content, rather than mtime, also repairs old aliases that
    // overwrote a terrain archive after its textures were last modified.
    if (await archiveMatches(target, folder.files)) return;
    const zip = new JSZip();
    for (const file of folder.files) zip.file(path.basename(file), await fs.readFile(file));
    await writeAtomic(target, await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
    zipped++;
  })));

  const realFolders = new Set(folders.map(folder => folder.name.toLowerCase()));
  let aliased = 0;
  for (const folder of folders) {
    const match = folder.name.match(/^(.+)_obj$/i);
    if (!match || realFolders.has(match[1].toLowerCase())) continue;
    const source = path.join(texturesRoot, `${folder.name}.zip`);
    const target = path.join(texturesRoot, `${match[1]}.zip`);
    const sourceBytes = await fs.readFile(source);
    const targetBytes = await fs.readFile(target).catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (targetBytes?.equals(sourceBytes)) continue;
    await writeAtomic(target, sourceBytes);
    aliased++;
  }
  return { zipped, aliased };
}
