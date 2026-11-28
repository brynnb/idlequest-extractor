#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { isPlayerRace } from './character-model-policy.ts';

export function validateCharacterTextureCatalog(model, sources, atlas, materials) {
  const errors = [];
  if (sources?.version !== 3 || !Array.isArray(sources.renderMaterials) || !sources.materials || !sources.maskedSlices || !sources.archives || !Object.keys(sources.archives).length) {
    return [`${model}: missing current NPC texture catalog; regenerate character assets`];
  }
  if (!Array.isArray(atlas) || !atlas.length) return [`${model}: missing texture atlas`];
  const slices = new Set(atlas);
  if (slices.size !== atlas.length) errors.push(`${model}: duplicate atlas slices`);
  for (const [archive, palette] of Object.entries(sources.archives)) {
    if (!/^[a-f0-9]{64}$/.test(sources.archiveHashes?.[archive] ?? '')) errors.push(`${model}: missing original archive hash for ${archive}`);
    for (const [bitmap, slice] of Object.entries(palette)) {
      if (!slices.has(slice)) errors.push(`${model}: ${archive}/${bitmap} references missing slice ${slice}`);
    }
  }
  for (const [raw, masked] of Object.entries(sources.maskedSlices)) {
    if (!slices.has(raw) || !slices.has(masked)) errors.push(`${model}: missing masked slice ${raw}/${masked}`);
  }
  for (const [archive, slots] of Object.entries(sources.materials)) {
    for (const [slot, records] of Object.entries(slots)) {
      for (const record of records) {
        if (!sources.archives[archive]?.[record.bitmap] || !Number.isInteger(record.shader)) {
          errors.push(`${model}: invalid original material ${archive}/${slot}`);
        }
      }
    }
  }
  for (const entry of sources.renderMaterials) {
    const records = sources.materials[entry.archive]?.[entry.slot];
    if (!records?.some(r => r.bitmap === entry.bitmap) || !Number.isInteger(entry.shader)) {
      errors.push(`${model}: missing source material ${entry.archive}/${entry.slot}/${entry.bitmap}`);
    }
  }
  for (const material of materials) {
    if (!material.albedoTexture && !material.diffuseTexture) continue;
    const extras = material.metadata?.gltf?.extras ?? material.extras ?? {};
    const { sourceBitmap: bitmap, file: archive } = extras;
    if (!bitmap || !archive || !sources.archives[archive]?.[bitmap]) {
      errors.push(`${model}: material ${material.name} has no original source ${archive}/${bitmap}`);
    } else if (!sources.renderMaterials.some(m => m.slot === material.name?.toLowerCase() && m.bitmap === bitmap && m.archive === archive)) {
      errors.push(`${model}: material ${material.name} absent from render material catalog`);
    }
  }
  return errors;
}

export async function validateCharacterTextureAssets(root) {
  const errors = [];
  let models = 0;
  const atlases = new Set();
  const read = async f => JSON.parse(await fs.readFile(f, 'utf8'));
  for (const file of (await fs.readdir(path.join(root, 'babylon'))).filter(f => f.endsWith('.babylon')).sort()) {
    const model = file.slice(0, -8);
    if (isPlayerRace(model.slice(0, 3))) continue;
    const modelPath = path.join(root, 'babylon', file);
    const bytes = await fs.readFile(modelPath);
    const json = JSON.parse(bytes);
    // Original invisible boundary actors have no texture and need no atlas.
    if (!(json.materials ?? []).some(m => m.albedoTexture || m.diffuseTexture)) continue;
    models++;
    let label = model;
    try { await fs.access(path.join(root, 'basis', `${label}.basis`)); }
    catch { label = model.slice(0, 3); }
    atlases.add(label);
    try {
      const [sources, atlas, metadata, encoded, compressed] = await Promise.all([
        read(path.join(root, 'basis', `${label}.sources.json`)),
        read(path.join(root, 'basis', `${label}.json`)),
        read(path.join(root, 'basis', `${label}.meta.json`)),
        fs.readFile(path.join(root, 'basis', `${label}.basis`)),
        fs.readFile(`${modelPath}.gz`),
      ]);
      errors.push(...validateCharacterTextureCatalog(model, sources, atlas, json.materials ?? []));
      if (metadata.layerCount !== atlas.length || !encoded.length) errors.push(`${model}: mismatched or empty encoded atlas`);
      if (!gunzipSync(compressed).equals(bytes)) errors.push(`${model}: compressed model is stale`);
    } catch (e) { errors.push(`${model}: ${e.message}`); }
  }
  if (!models) errors.push('No textured NPC models found');
  return { models, atlases: atlases.size, errors };
}
