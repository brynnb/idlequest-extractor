import { mat3, vec3 } from 'gl-matrix';

/** Bake each vertex's own skin weights, not the most common bone in its material. */
export function bakeItemSkinPose(geometry, poseForBone) {
  const {
    positions,
    normals,
    matricesIndices: indices,
    matricesWeights: weights,
  } = geometry;
  if (!positions?.length || !indices?.length) return false;
  const expanded = indices.length === (positions.length / 3) * 4;
  const matrixCache = new Map();
  for (let vertex = 0; vertex < positions.length / 3; vertex++) {
    const p = positions.slice(vertex * 3, vertex * 3 + 3),
      n = normals?.slice(vertex * 3, vertex * 3 + 3);
    const posed = vec3.create(),
      normal = vec3.create();
    let total = 0;
    for (let influence = 0; influence < 4; influence++) {
      const weight =
        weights?.[vertex * 4 + influence] ?? (influence === 0 ? 1 : 0);
      if (weight <= 0) continue;
      const bone = expanded
        ? indices[vertex * 4 + influence]
        : (indices[vertex] >>> (influence * 8)) & 255;
      if (!matrixCache.has(bone)) {
        const matrix = poseForBone(bone);
        if (!matrix) throw new Error(`Missing item pose for bone ${bone}`);
        matrixCache.set(bone, {
          matrix,
          normal: mat3.normalFromMat4(mat3.create(), matrix),
        });
      }
      const transform = matrixCache.get(bone);
      vec3.scaleAndAdd(
        posed,
        posed,
        vec3.transformMat4(vec3.create(), p, transform.matrix),
        weight,
      );
      if (n)
        vec3.scaleAndAdd(
          normal,
          normal,
          vec3.transformMat3(vec3.create(), n, transform.normal),
          weight,
        );
      total += weight;
    }
    if (!total) throw new Error(`Unweighted item vertex ${vertex}`);
    positions.splice(vertex * 3, 3, ...vec3.scale(posed, posed, 1 / total));
    if (n) normals.splice(vertex * 3, 3, ...vec3.normalize(normal, normal));
  }
  geometry.matricesIndices = Array.from(
    { length: (positions.length / 3) * 4 },
    () => 0,
  );
  geometry.matricesIndicesExpanded = true;
  geometry.matricesWeights = geometry.matricesIndices.map((_, i) =>
    i % 4 === 0 ? 1 : 0,
  );
  return true;
}
