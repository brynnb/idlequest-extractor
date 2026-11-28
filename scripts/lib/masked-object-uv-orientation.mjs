const DEFAULT_VERTICAL_CORRELATION_THRESHOLD = 0.25;
const DEFAULT_BRANCH_ATTACHMENT_THRESHOLD = 0.25;

export function vertexYUvVCorrelation(geometry) {
  const vertexCount = Math.min(
    Math.floor((geometry?.positions?.length ?? 0) / 3),
    Math.floor((geometry?.uvs?.length ?? 0) / 2),
  );
  if (vertexCount < 3) return null;

  let meanY = 0;
  let meanV = 0;
  for (let index = 0; index < vertexCount; index += 1) {
    meanY += geometry.positions[index * 3 + 1];
    meanV += geometry.uvs[index * 2 + 1];
  }
  meanY /= vertexCount;
  meanV /= vertexCount;

  let covariance = 0;
  let yVariance = 0;
  let vVariance = 0;
  for (let index = 0; index < vertexCount; index += 1) {
    const y = geometry.positions[index * 3 + 1] - meanY;
    const v = geometry.uvs[index * 2 + 1] - meanV;
    covariance += y * v;
    yVariance += y * y;
    vVariance += v * v;
  }

  if (yVariance <= Number.EPSILON || vVariance <= Number.EPSILON) return null;
  return covariance / Math.sqrt(yVariance * vVariance);
}

export function radialUvVAttachmentScore(geometry) {
  const vertexCount = Math.min(
    Math.floor((geometry?.positions?.length ?? 0) / 3),
    Math.floor((geometry?.uvs?.length ?? 0) / 2),
  );
  if (vertexCount < 6) return null;

  const vertices = [];
  let minV = Number.POSITIVE_INFINITY;
  let maxV = Number.NEGATIVE_INFINITY;
  for (let index = 0; index < vertexCount; index += 1) {
    const x = geometry.positions[index * 3];
    const z = geometry.positions[index * 3 + 2];
    const v = geometry.uvs[index * 2 + 1];
    vertices.push({ radius: Math.hypot(x, z), v });
    minV = Math.min(minV, v);
    maxV = Math.max(maxV, v);
  }

  const vRange = maxV - minV;
  if (vRange <= Number.EPSILON) return null;

  vertices.sort((left, right) => left.radius - right.radius);
  const sampleSize = Math.max(2, Math.floor(vertexCount / 3));
  const nearMeanV = vertices
    .slice(0, sampleSize)
    .reduce((sum, vertex) => sum + vertex.v, 0) / sampleSize;
  const farMeanV = vertices
    .slice(-sampleSize)
    .reduce((sum, vertex) => sum + vertex.v, 0) / sampleSize;

  return (farMeanV - nearMeanV) / vRange;
}

export function orientTransparentMaskedObjectUvs(sceneJson, {
  transparentMaskedShaderType = 6,
  alwaysFlipTextureArchives = new Set(),
  verticalCorrelationThreshold = DEFAULT_VERTICAL_CORRELATION_THRESHOLD,
  branchAttachmentThreshold = DEFAULT_BRANCH_ATTACHMENT_THRESHOLD,
  textureAttachmentVByMaterialId = new Map(),
} = {}) {
  const materialsById = new Map(
    (sceneJson.materials ?? []).map((material) => [
      material.id ?? material.name,
      material,
    ]),
  );
  const geometriesById = new Map(
    (sceneJson.geometries?.vertexData ?? []).map((geometry) => [
      geometry.id,
      geometry,
    ]),
  );
  const geometryIdsToFlip = new Set();

  for (const mesh of sceneJson.meshes ?? []) {
    const material = materialsById.get(mesh.materialId);
    const extras = material?.metadata?.gltf?.extras ?? {};
    if (Number(extras.eqShader) !== transparentMaskedShaderType) continue;

    const geometry = geometriesById.get(mesh.geometryId);
    if (!geometry?.uvs) continue;

    // Angled tree cards encode a meaningful radial direction between the trunk
    // and foliage. Some EQ archives store otherwise-identical branch textures
    // vertically inverted, so geometry alone cannot tell which UV end contains
    // the trunk. Prefer the attachment end measured from the actual texture.
    const branchAttachmentScore = radialUvVAttachmentScore(geometry);
    if (
      branchAttachmentScore !== null
      && Math.abs(branchAttachmentScore) > branchAttachmentThreshold
    ) {
      const materialId = material.id ?? material.name;
      const textureAttachmentV = textureAttachmentVByMaterialId.get(materialId);
      if (textureAttachmentV !== undefined) {
        const nearGeometryUsesLowV = branchAttachmentScore > 0;
        const textureAttachesAtLowV = textureAttachmentV < 0.5;
        if (nearGeometryUsesLowV !== textureAttachesAtLowV) {
          geometryIdsToFlip.add(geometry.id);
        }
      }
      continue;
    }

    const archive = String(extras.file ?? '').toLowerCase();
    const correlation = vertexYUvVCorrelation(geometry);
    if (
      alwaysFlipTextureArchives.has(archive)
      || (correlation !== null && correlation > verticalCorrelationThreshold)
    ) {
      geometryIdsToFlip.add(geometry.id);
    }
  }

  for (const geometryId of geometryIdsToFlip) {
    const geometry = geometriesById.get(geometryId);
    for (let index = 1; index < geometry.uvs.length; index += 2) {
      geometry.uvs[index] = 1 - geometry.uvs[index];
    }
  }

  return geometryIdsToFlip.size > 0;
}
