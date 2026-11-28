import { isPlayerRace } from './character-model-policy.ts';

const HEAD_GEOMETRY_EPSILON = 0.001;

export function materialNameMap(sceneJson) {
  return new Map(
    (sceneJson.materials ?? []).map((material) => [
      String(material.id ?? material.name ?? '').toLowerCase(),
      String(material.name ?? material.id ?? '').toLowerCase(),
    ]),
  );
}

export function geometryMap(sceneJson) {
  return new Map(
    (sceneJson.geometries?.vertexData ?? []).map((geometry) => [geometry.id, geometry]),
  );
}

export function modelHeadMaterialName(model, materialName) {
  const normalizedModel = String(model ?? '').toLowerCase();
  const normalizedMaterial = String(materialName ?? '').toLowerCase();
  return new RegExp(`^${normalizedModel}he\\d{4}$`).test(normalizedMaterial);
}

export function modelMaterialName(model, materialName) {
  const normalizedModel = String(model ?? '').toLowerCase();
  const normalizedMaterial = String(materialName ?? '').toLowerCase();
  return new RegExp(`^${normalizedModel}[a-z]{2}\\d{4}$`).test(normalizedMaterial);
}

export function sharedHelmetMaterialName(materialName) {
  return /^(helm|chain)/i.test(String(materialName ?? ''));
}

export function raceCloakHoodMaterialName(model, materialName) {
  const normalizedModel = String(model ?? '').toLowerCase();
  const normalizedMaterial = String(materialName ?? '').toLowerCase();
  return normalizedMaterial === `clk${normalizedModel}06`;
}

export function meshMaterialName(mesh, materialsById) {
  const materialId = String(mesh?.materialId ?? '').toLowerCase();
  return materialsById.get(materialId) ?? materialId;
}

export function geometryExtent(geometry) {
  const positions = geometry?.positions ?? [];
  if (positions.length < 3) return null;

  const min = [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY];
  const max = [Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY];
  for (let i = 0; i < positions.length; i += 3) {
    for (let axis = 0; axis < 3; axis++) {
      const value = Number(positions[i + axis]);
      if (!Number.isFinite(value)) continue;
      min[axis] = Math.min(min[axis], value);
      max[axis] = Math.max(max[axis], value);
    }
  }

  if (!min.every(Number.isFinite) || !max.every(Number.isFinite)) return null;
  return max.map((value, axis) => value - min[axis]);
}

export function isNonDegenerate3DGeometry(geometry, epsilon = HEAD_GEOMETRY_EPSILON) {
  const extent = geometryExtent(geometry);
  return Boolean(extent && extent.every((value) => value > epsilon));
}

export function hasSubstantialModelHeadGeometry(sceneJson, model) {
  const materialsById = materialNameMap(sceneJson);
  const geometriesById = geometryMap(sceneJson);

  return (sceneJson.meshes ?? []).some((mesh) => {
    if (!mesh?.geometryId) return false;
    if (mesh.metadata?.gltf?.extras?.headActor === true) return false;
    const materialName = meshMaterialName(mesh, materialsById);
    if (!modelHeadMaterialName(model, materialName)) return false;
    return isNonDegenerate3DGeometry(geometriesById.get(mesh.geometryId));
  });
}

export function modelHeadMaterialNames(sceneJson, model, includeGenerated = false) {
  const materialsById = materialNameMap(sceneJson);
  return new Set(
    (sceneJson.meshes ?? [])
      .filter((mesh) => {
        if (!mesh?.geometryId) return false;
        if (!includeGenerated && mesh.metadata?.gltf?.extras?.headActor === true) return false;
        return true;
      })
      .map((mesh) => meshMaterialName(mesh, materialsById))
      .filter((materialName) => modelHeadMaterialName(model, materialName)),
  );
}

export function missingHeadActorMaterialNames(sceneJson, model, headActorMeshes, headMaterialsById) {
  const modelHeadMaterials = modelHeadMaterialNames(sceneJson, model, false);
  return new Set(
    (headActorMeshes ?? [])
      .map((mesh) => meshMaterialName(mesh, headMaterialsById))
      .filter((materialName) =>
        modelHeadMaterialName(model, materialName) &&
        !modelHeadMaterials.has(materialName)
      ),
  );
}

export function removeModelHeadMeshes(sceneJson, model) {
  const materialsById = materialNameMap(sceneJson);
  const removedGeometryIds = new Set();
  const originalCount = sceneJson.meshes?.length ?? 0;

  sceneJson.meshes = (sceneJson.meshes ?? []).filter((mesh) => {
    if (!mesh?.geometryId) return true;
    if (mesh.metadata?.gltf?.extras?.headActor === true) return true;
    const materialName = meshMaterialName(mesh, materialsById);
    if (!modelHeadMaterialName(model, materialName)) return true;
    removedGeometryIds.add(mesh.geometryId);
    return false;
  });

  if (sceneJson.geometries?.vertexData) {
    sceneJson.geometries.vertexData = sceneJson.geometries.vertexData
      .filter((geometry) => !removedGeometryIds.has(geometry.id));
  }

  return (sceneJson.meshes?.length ?? 0) !== originalCount;
}

export function removeGeneratedHeadActorMeshes(sceneJson) {
  const generatedHeadMeshes = (sceneJson.meshes ?? []).filter(
    (mesh) => mesh?.metadata?.gltf?.extras?.headActor === true && mesh.geometryId,
  );
  if (!generatedHeadMeshes.length) return false;

  const removedGeometryIds = new Set(generatedHeadMeshes.map((mesh) => mesh.geometryId));
  sceneJson.meshes = (sceneJson.meshes ?? []).filter(
    (mesh) => mesh?.metadata?.gltf?.extras?.headActor !== true,
  );
  if (sceneJson.geometries?.vertexData) {
    sceneJson.geometries.vertexData = sceneJson.geometries.vertexData
      .filter((geometry) => !removedGeometryIds.has(geometry.id));
  }

  return true;
}

export function selectBaseHeadEntries(headEntries) {
  return [...headEntries]
    .filter(({ variation }) => variation === '00')
    .sort((a, b) => a.head.localeCompare(b.head));
}

export function selectHeadEntriesForEmbedding(headEntries) {
  return [...headEntries]
    .filter(({ variation }) => /^\d{2}$/.test(String(variation ?? '')))
    .sort((a, b) => {
      const variationDelta = Number.parseInt(a.variation, 10) - Number.parseInt(b.variation, 10);
      return variationDelta || a.head.localeCompare(b.head);
    });
}

/**
 * A substantial head already authored into the base model is variation 00.
 * A separate he00 actor can still supply additive pieces absent from the base
 * (the Ghoul's composite head and the Spectre's scythe are canonical examples),
 * but it must never replace or delete the base geometry. Nonzero actors remain
 * valid alternate appearance/helmet replacements.
 */
export function selectHeadActorsForEmbedding(baseHasSubstantialHead, topology, headActors) {
  const supportedTopology = [
    'embeddedActorVariant',
    'compositeActorVariant',
    'duplicateMaterialGeometryVariant',
  ].includes(topology?.kind);
  if (!supportedTopology) return [];
  if (!baseHasSubstantialHead) return [...headActors];
  return headActors.filter((actor) =>
    actor.variation !== '00' ||
    actor.isComposite ||
    actor.missingMaterials?.size > 0
  );
}

export function selectHeadActorMeshes(sceneJson, model) {
  const materialsById = materialNameMap(sceneJson);
  const renderMeshes = (sceneJson.meshes ?? []).filter(
    (mesh) => mesh?.name !== '__root__' && mesh?.geometryId,
  );
  // Playable head actors sometimes borrow the other sex's head bitmaps,
  // use longer Iksar surface IDs, or contain the Gnome's shared mage cap.
  const raceHeadMaterial = isPlayerRace(model)
    ? new RegExp(`^${model.slice(0, 2)}[mf]he[0-9]{4,5}$`, 'i')
    : null;
  const headMeshes = renderMeshes.filter((mesh) => {
    const materialName = meshMaterialName(mesh, materialsById);
    return modelHeadMaterialName(model, materialName) ||
      (raceHeadMaterial && (raceHeadMaterial.test(materialName) || /^magecap[0-9]+$/.test(materialName))) ||
      sharedHelmetMaterialName(materialName) ||
      raceCloakHoodMaterialName(model, materialName);
  });
  const isComposite = renderMeshes.some((mesh) => {
    const materialName = meshMaterialName(mesh, materialsById);
    return modelMaterialName(model, materialName) && !modelHeadMaterialName(model, materialName);
  }) || (renderMeshes.length > 0 && headMeshes.length === 0);

  return {
    isComposite,
    materialsById,
    meshes: isComposite ? renderMeshes : headMeshes,
  };
}
