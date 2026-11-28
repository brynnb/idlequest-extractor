import fs from 'node:fs/promises';
import path from 'node:path';

// Explicit provenance avoids changing the chosen variant when several EQ
// archives contain an actor with the same name. Paths are relative to objects/.
export function validateStaticObjectManifest(records) {
  if (!Array.isArray(records) || records.length === 0) throw new Error('Static-object manifest must be a nonempty array.');
  const seen = new Set();
  return records.map(record => {
    if (!record || typeof record !== 'object') throw new Error('Invalid static-object manifest record.');
    const { file, archive, wld, mesh } = record;
    if (typeof file !== 'string' || !/^(?:[a-z0-9_-]+\/)*[a-z0-9_-]+\.babylon$/.test(file)) {
      throw new Error(`Invalid static-object output path: ${JSON.stringify(file)}`);
    }
    if (typeof archive !== 'string' || !/^[a-z0-9_-]+$/.test(archive)
      || typeof wld !== 'string' || !/^[a-z0-9_-]+\.wld$/.test(wld)) {
      throw new Error(`Missing or invalid source archive/WLD for ${file}`);
    }
    if (seen.has(file)) throw new Error(`Duplicate static-object output: ${file}`);
    if (mesh !== undefined && (typeof mesh !== 'string' || !/^[A-Za-z0-9_-]+$/.test(mesh))) {
      throw new Error(`Invalid source mesh for ${file}`);
    }
    seen.add(file);
    return { file, archive, wld, ...(mesh !== undefined ? { mesh } : {}) };
  });
}

export async function rebuildStaticObjects(options, {
  createDecoder, readArchive, exportActor, convert, gzip, limit, staticActorType,
}) {
  const records = validateStaticObjectManifest(JSON.parse(await fs.readFile(options.staticObjectManifest, 'utf8')));
  const archives = new Map();
  for (const record of records) {
    if (!archives.has(record.archive)) archives.set(record.archive, []);
    archives.get(record.archive).push(record);
  }
  let complete = 0;
  for (const [archive, outputs] of archives) {
    const decoder = createDecoder();
    await readArchive(decoder, path.join(options.eqDir, `${archive}.s3d`));
    await Promise.all(outputs.map(record => limit(async () => {
      const wld = decoder.wldFiles.find(w => w.name.toLowerCase() === record.wld);
      const name = path.basename(record.file, '.babylon');
      const actors = wld?.objects.filter(a => a.name.split('_')[0].toLowerCase() === name
        && (record.mesh === undefined || a.fragments[0]?.reference?.name === record.mesh)) ?? [];
      if (actors.length !== 1 || actors[0].actorType !== staticActorType) {
        throw new Error(`${archive}/${record.wld}: expected one static actor for ${record.file}; found ${actors.length}`);
      }
      const actor = actors[0];
      const folder = path.posix.dirname(`objects/${record.file}`);
      await exportActor(decoder, wld, actor.fragments[0].reference, actor.name, folder);
      // Use the queued canonical writer (including exact GLB length handling).
      // Flush below, once every export in the archive has finished.
    })));
    await Promise.all(decoder.writePromises.map(write => limit(write)));
    await Promise.all(outputs.map(record => limit(async () => {
      const target = path.join(options.outDir, 'objects', record.file);
      await convert(target.replace(/\.babylon$/, '.glb'), target);
      await gzip(target);
    })));
    complete += outputs.length;
    console.log(`[Objects] ${archive}: ${outputs.length} rebuilt (${complete}/${records.length}).`);
  }
  const report = { count: complete, objects: records };
  await fs.writeFile(path.join(options.outDir, 'static-object-rebuild.json'), `${JSON.stringify(report, null, 2)}\n`);
  return report;
}
