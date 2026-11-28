import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { pcModels } from './character-model-policy.ts';

const sceneRenderMeshes = scene => scene.meshes.filter(mesh => mesh.name !== '__root__' && mesh.geometryId);

// Inspect every authored primitive independently of the exporter selection.
// The fitted face in a helmet can reuse the bare face bitmap with different
// geometry, so a material-name match alone is insufficient.
function playerHeadSurfaceKeys(sceneJson, meshes) {
  const materials = new Map(sceneJson.materials.map(m => [m.id, m]));
  const geometries = new Map(sceneJson.geometries.vertexData.map(g => [g.id, g]));
  return meshes.map(mesh => {
    const geometry = geometries.get(mesh.geometryId);
    const hash = createHash('sha256').update(JSON.stringify([
      geometry.positions, geometry.indices, geometry.uvs, geometry.matricesIndices, geometry.matricesWeights,
    ])).digest('hex');
    const material = materials.get(mesh.materialId);
    return [material.name.toLowerCase(), material.metadata?.gltf?.extras?.sourceBitmap, hash].join('@');
  });
}

export async function validatePlayerHelmetEmbeds(root, selectedModels = null) {
  const models = pcModels.filter(model => !selectedModels || selectedModels.has(model));
  if (!models.length) return;
  const babylonDir = path.join(root, 'babylon');
  const files = await fs.readdir(babylonDir);
  const readAtlas = async name => new Set(JSON.parse(await fs.readFile(
    path.join(root, 'basis', name + '.json'), 'utf8')));
  const sharedHelmAtlas = await readAtlas('helm');
  const failures = [];
  let actors = 0;
  for (const model of models) {
    const modelJson = JSON.parse(await fs.readFile(path.join(babylonDir, model + '.babylon'), 'utf8'));
    const raceAtlas = await readAtlas(model);
    const runtime = sceneRenderMeshes(modelJson);
    const heads = files.filter(name => new RegExp('^' + model + 'he[0-9]{2}[.]babylon$').test(name));
    if (!heads.length) failures.push(model + ': no source head actors');
    for (const name of heads) {
      const head = JSON.parse(await fs.readFile(path.join(babylonDir, name), 'utf8'));
      const variation = name.slice(5, 7);
      const authored = sceneRenderMeshes(head);
      const candidates = runtime.filter(mesh => {
        const extras = mesh.metadata?.gltf?.extras ?? {};
        return extras.headActor ? extras.variation === variation : variation === '00';
      });
      const available = playerHeadSurfaceKeys(modelJson, candidates);
      for (const key of playerHeadSurfaceKeys(head, authored)) {
        const index = available.indexOf(key);
        if (index >= 0) available.splice(index, 1);
        else failures.push(name + ': missing authored geometry for ' + key.split('@')[0]);
      }
      const materials = new Map(head.materials.map(material => [material.id, material]));
      for (const mesh of authored) {
        const material = materials.get(mesh.materialId);
        if (!material.albedoTexture && !material.diffuseTexture) continue;
        const bitmap = (material.metadata?.gltf?.extras?.sourceBitmap ?? material.name).toLowerCase().replace(/[.](dds|bmp|png)$/, '');
        const atlas = /^(helm|chain)/i.test(material.name) ? sharedHelmAtlas : raceAtlas;
        if (!atlas.has(bitmap)) failures.push(name + ': missing texture slice ' + bitmap);
      }
      actors++;
    }
  }
  if (failures.length) throw new Error('Player head validation failed:\n' + failures.join('\n'));
  console.log(`[Models] Validated all authored surfaces and textures in ${actors} player head actors.`);
}
