import { mat4 } from 'gl-matrix';

// WLD 0x34 layout: corroborated against Quail raw/rawfrag/particle_cloud_def.go.
// Preserve unknown flags; they must not silently acquire invented semantics.
export function readItemParticleCloud(reader) {
  const vector = () => [
    reader.readFloat32(),
    reader.readFloat32(),
    reader.readFloat32(),
  ];
  const recordFlags = reader.readUint32();
  const particleType = reader.readUint32();
  const movement = reader.readUint32();
  const flags = reader.readUint32();
  const capacity = reader.readUint32();
  const gravityMultiplier = reader.readFloat32();
  const gravity = vector();
  const durationMs = reader.readUint32();
  const radius = reader.readFloat32();
  const angle = reader.readFloat32();
  const lifespanMs = reader.readUint32();
  const velocity = reader.readFloat32();
  const direction = vector();
  const intervalMs = reader.readUint32();
  const scale = reader.readFloat32();
  const [b, g, r, a] = reader.readManyUint8(4);
  const spawnBox = recordFlags & 1 ? [vector(), vector()] : null;
  const bounds = recordFlags & 2 ? [vector(), vector()] : null;
  const spriteIdx = recordFlags & 4 ? reader.readUint32() - 1 : -1;
  return {
    recordFlags,
    particleType,
    movement,
    flags,
    capacity,
    gravityMultiplier,
    gravity,
    durationMs,
    radius,
    angle,
    lifespanMs,
    velocity,
    direction,
    intervalMs,
    scale,
    color: [r / 255, g / 255, b / 255, a / 255],
    spawnBox,
    bounds,
    spriteIdx,
  };
}

export function sourceTextureCandidates(materialStem, bitmapStem) {
  // Material labels are identifiers, not bitmap references. IT153SKULL1 labels
  // IT153SKULLONE.BMP while a DIFFERENT IT153SKULL1.BMP also exists in gequip.
  return [...new Set([bitmapStem, materialStem].filter(Boolean))];
}

const basis = mat4.fromValues(-1, 0, 0, 0, 0, 0, 1, 0, 0, 1, 0, 0, 0, 0, 0, 1);
export function itemSourceMatrix(matrix) {
  return Array.from(
    mat4.multiply(
      mat4.create(),
      mat4.multiply(mat4.create(), basis, matrix),
      basis,
    ),
  );
}

export async function compileItemEffects(skeleton, makeSprite) {
  const definitions = {};
  const emitters = [];
  for (const bone of skeleton.skeleton) {
    const cloud = bone.particleCloud;
    if (!cloud) continue;
    if (!cloud.itemEffect)
      throw new Error(`Unclassified item effect ${cloud.name} on ${bone.name}`);
    const id = cloud.name;
    if (!definitions[id]) {
      const bitmap = cloud.sprite?.bitmapReference?.reference;
      if (!bitmap?.bitmapNames?.length)
        throw new Error(`Missing particle bitmap: ${id}`);
      const sprite = await makeSprite(
        bitmap.bitmapNames,
        cloud.wld.name,
        bitmap.animationDelayMs,
      );
      definitions[id] = { ...cloud.itemEffect, name: id, sprite };
    }
    const tracks = skeleton.animations.pos?.tracksCleaned;
    if (!tracks) throw new Error(`Missing item attachment pose: ${bone.name}`);
    emitters.push({
      bone: bone.name,
      boneIndex: bone.index,
      definition: id,
      matrix: itemSourceMatrix(skeleton.getBoneMatrix(bone.index, tracks, 0)),
    });
  }
  return emitters.length ? { version: 1, definitions, emitters } : null;
}
