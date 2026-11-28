import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import * as B from '@babylonjs/core/index.js';
import '@babylonjs/core/Loading/Plugins/babylonFileLoader.js';
import pLimit from 'p-limit';
import { measureCharacterBody, measureCharacterGrounding, prepareCharacterMesh, sampleCharacterVertexY } from './character-geometry.ts';

function boundsRecords(sceneJson) {
  return [...(sceneJson.transformNodes ?? []), ...(sceneJson.meshes ?? [])]
    .map(node => node.metadata?.gltf?.extras?.boundingBox).filter(Boolean);
}

async function matchingCompressedModel(modelPath, modelBytes) {
  try { return gunzipSync(await fs.readFile(`${modelPath}.gz`)).equals(modelBytes); }
  catch (error) {
    if (error.code === 'ENOENT' || error.code === 'Z_DATA_ERROR' || error.code === 'Z_BUF_ERROR') return false;
    throw error;
  }
}

// Sample the same upright VAT frame as grounding, including every part of the model.
function standingVisualHeight(geometry, vat, boneCount, frame) {
  let minY = Infinity, maxY = -Infinity;
  for (let vertex = 0; vertex < geometry.positions.length / 3; vertex++) {
    const y = sampleCharacterVertexY(geometry, vat, boneCount, frame, vertex);
    minY = Math.min(minY, y);
    maxY = Math.max(maxY, y);
  }
  return maxY - minY;
}

/** Compile the final serialized model, after composition and aliases, against
 * its matching VAT. Metadata lives in the asset, never in a separately generated
 * source-code table that can fall out of sync when a model is rebuilt. */
export async function compileCharacterGrounding(outDir, model, { write = false, check = false } = {}) {
  const modelPath = path.join(outDir, 'babylon', `${model}.babylon`);
  const [modelBytes, vatBytes, animationBytes] = await Promise.all([
    fs.readFile(modelPath), fs.readFile(path.join(outDir, 'vat', `${model}_32.bin`)),
    fs.readFile(path.join(outDir, 'vat', `${model}.json`)),
  ]);
  const json = JSON.parse(modelBytes);
  const bounds = boundsRecords(json);
  if (!bounds.length) throw new Error(`${model}: missing character bounds metadata`);
  const previousRecords = bounds.map(box => ({ groundedAnimationOffset: box.groundedAnimationOffset, grounding: box.grounding, combatBody: box.combatBody }));
  for (const box of bounds) {
    delete box.grounding;
    delete box.groundedAnimationOffset;
    delete box.combatBody;
  }
  const inputHash = createHash('sha256').update(JSON.stringify(json)).update(vatBytes).update(animationBytes).digest('hex');
  const engine = new B.NullEngine({ renderWidth: 16, renderHeight: 16 });
  const scene = new B.Scene(engine);
  scene.useRightHandedSystem = true;
  try {
    const container = await B.LoadAssetContainerAsync(`data:application/json;base64,${modelBytes.toString('base64')}`, scene, { pluginExtension: '.babylon' });
    container.addAllToScene();
    const skeleton = container.skeletons[0];
    const meshes = container.rootNodes[0]?.getChildMeshes(false).filter(m => m instanceof B.Mesh && m.getTotalVertices() > 0) ?? [];
    if (!skeleton || !meshes.length) throw new Error(`${model}: missing character skin or skeleton`);
    for (const mesh of meshes) prepareCharacterMesh(mesh);
    const merged = B.Mesh.MergeMeshes(meshes, false, false, undefined, false, false);
    if (!merged) throw new Error(`${model}: failed to merge character geometry`);
    const geometry = {
      positions: merged.getVerticesData(B.VertexBuffer.PositionKind),
      indices: merged.getVerticesData(B.VertexBuffer.MatricesIndicesKind),
      weights: merged.getVerticesData(B.VertexBuffer.MatricesWeightsKind),
      extraIndices: merged.getVerticesData(B.VertexBuffer.MatricesIndicesExtraKind),
      extraWeights: merged.getVerticesData(B.VertexBuffer.MatricesWeightsExtraKind),
    };
    if (!geometry.positions || !geometry.indices || !geometry.weights) throw new Error(`${model}: missing character skin buffers`);
    const bones = skeleton.bones.map(b => ({ name: b.name, index: b.getIndex(), parentIndex: b.getParent()?.getIndex() ?? -1 }));
    const vat = new Float32Array(vatBytes.buffer.slice(vatBytes.byteOffset, vatBytes.byteOffset + vatBytes.byteLength));
    const contact = measureCharacterGrounding(geometry, vat, bones, JSON.parse(animationBytes).animations ?? []);
    const measurement = { ...contact, combatBody: measureCharacterBody(geometry, vat, bones, contact.grounding.frame) };
    measurement.grounding.inputHash = inputHash;
    // The catalog consumes the visual height. Keep the runtime model payload and its hash independent.
    const visualHeight = standingVisualHeight(geometry, vat, bones.length, contact.grounding.frame);
    const unchanged = previousRecords.every(record => record.groundedAnimationOffset === measurement.groundedAnimationOffset && JSON.stringify(record.grounding) === JSON.stringify(measurement.grounding) && JSON.stringify(record.combatBody) === JSON.stringify(measurement.combatBody));
    if (check && !unchanged) {
      throw new Error(`${model}: grounding metadata missing or stale; regenerate the model's grounding metadata`);
    }
    const compressedMatches = (check || write) && await matchingCompressedModel(modelPath, modelBytes);
    if (check && !compressedMatches) throw new Error(`${model}: compressed runtime model is missing or stale`);
    if (unchanged && (!write || compressedMatches)) return { model, changed: false, visualHeight, ...measurement };
    if (write) {
      for (const box of bounds) Object.assign(box, measurement);
      const output = JSON.stringify(json, null, 2);
      await fs.writeFile(modelPath, output);
      // Standalone rebuilds must refresh the gzip actually consumed by browsers.
      await fs.writeFile(`${modelPath}.gz`, gzipSync(output, { level: 9 }));
    }
    return { model, changed: write, visualHeight, ...measurement };
  } finally {
    scene.dispose();
    engine.dispose();
  }
}

export async function generateCharacterGrounding(outDir, { models, write = false, check = false, workers = 4 } = {}) {
  if (!Number.isInteger(workers) || workers < 1) throw new Error('Grounding workers must be a positive integer');
  const available = (await fs.readdir(path.join(outDir, 'babylon')))
    .filter(name => name.endsWith('.babylon')).map(name => name.slice(0, -8)).sort();
  const selected = models ? new Set(models) : null;
  const names = selected ? available.filter(model => selected.has(model) || selected.has(model.slice(0, 3))) : available;
  if (selected) for (const model of selected) if (!available.includes(model)) throw new Error(`Grounding: missing requested model ${model}`);
  const limit = pLimit(workers);
  const results = await Promise.allSettled(names.map(model => limit(async () => {
    try { return await compileCharacterGrounding(outDir, model, { write, check }); }
    catch (error) { throw new Error(`${model}: ${error.message}`, { cause: error }); }
  })));
  const failures = results.filter(r => r.status === 'rejected').map(r => r.reason);
  if (failures.length) throw new AggregateError(failures, `Grounding failed for ${failures.length} model(s): ${failures.map(e => e.message).join('; ')}`);
  return results.map(r => r.value);
}
