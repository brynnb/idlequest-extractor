import type { Mesh } from '@babylonjs/core/Meshes/mesh';

/** Serialized character geometry has a conversion-root transform. Both the VAT
 * renderer and offline measurements must apply it before merging. Measuring a
 * differently prepared mesh produced a 10.8-unit error for the classic dragon. */
export function prepareCharacterMesh(mesh: Mesh): void {
    mesh.computeWorldMatrix(true);
    mesh.bakeTransformIntoVertices(mesh.getWorldMatrix());
    mesh.flipFaces(true);
}

export interface CharacterGroundingMetadata {
    version: number;
    method: 'standing-feet' | 'standing-body' | 'static-body';
    animation: string;
    frame: number;
    supportBones: string[];
    supportVertexCount: number;
    inputHash?: string;
}

export interface CharacterSkinGeometry {
    positions: ArrayLike<number>;
    indices: ArrayLike<number>;
    weights: ArrayLike<number>;
    extraIndices?: ArrayLike<number> | null;
    extraWeights?: ArrayLike<number> | null;
}

export interface CharacterBone {
    name: string;
    index: number;
    parentIndex: number;
}

export interface CharacterBodyMetadata {
    version: 1;
    method: 'core-bones' | 'no-core-bones';
    radius: number;
    minY: number;
    maxY: number;
    bones: string[];
}

export interface CharacterAnimationRange {
    name: string;
    from: number;
    to: number;
}

export const CHARACTER_GROUNDING_VERSION = 1;

/** EQ's bo_l/bo_r bones are the boot/foot joints. Include their authored toe
 * descendants, not wings, tails, robes or hand/weapon attachment vertices. */
export function characterSupportBones(bones: readonly CharacterBone[]): Set<number> {
    const result = new Set(bones.filter(b => /^bo_[lr]$/i.test(b.name)).map(b => b.index));
    let previousSize = -1;
    while (result.size !== previousSize) {
        previousSize = result.size;
        for (const bone of bones) if (result.has(bone.parentIndex)) result.add(bone.index);
    }
    return result;
}

export function characterSupportVertices(geometry: CharacterSkinGeometry, bones: ReadonlySet<number>): number[] {
    const vertices: number[] = [];
    for (let vertex = 0; vertex < geometry.positions.length / 3; vertex++) {
        let strongestWeight = 0;
        let strongestBone = -1;
        for (const [indices, weights] of [[geometry.indices, geometry.weights], [geometry.extraIndices, geometry.extraWeights]]) {
            if (!indices || !weights) continue;
            for (let i = vertex * 4; i < vertex * 4 + 4; i++) {
                if (weights[i] > strongestWeight) {
                    strongestWeight = weights[i];
                    strongestBone = indices[i];
                }
            }
        }
        if (bones.has(strongestBone)) vertices.push(vertex);
    }
    return vertices;
}

/** Same column-major weighted matrix calculation as Babylon's VAT shader.
 * The caller supplies prepared/merged vertices and a decoded float32 VAT. */
export function sampleCharacterVertexY(
    geometry: CharacterSkinGeometry, vat: Float32Array, boneCount: number, frame: number, vertex: number,
): number {
    return sampleCharacterVertex(geometry, vat, boneCount, frame, vertex, 1);
}

export function sampleCharacterVertex(
    geometry: CharacterSkinGeometry, vat: Float32Array, boneCount: number, frame: number, vertex: number, axis: 0 | 1 | 2,
): number {
    const p = vertex * 3;
    let y = 0;
    let totalWeight = 0;
    for (const [indices, weights] of [[geometry.indices, geometry.weights], [geometry.extraIndices, geometry.extraWeights]]) {
        if (!indices || !weights) continue;
        for (let i = vertex * 4; i < vertex * 4 + 4; i++) {
            const weight = weights[i];
            if (!weight) continue;
            const bone = indices[i];
            if (!Number.isInteger(bone) || bone < 0 || bone >= boneCount) throw new Error(`Invalid skin bone ${bone}`);
            const j = frame * (boneCount + 1) * 16 + bone * 16;
            y += weight * (geometry.positions[p] * vat[j + axis] + geometry.positions[p + 1] * vat[j + 4 + axis] +
                geometry.positions[p + 2] * vat[j + 8 + axis] + vat[j + 12 + axis]);
            totalWeight += weight;
        }
    }
    if (!Number.isFinite(y) || Math.abs(totalWeight - 1) > 0.001) throw new Error(`Invalid skin weights/position at vertex ${vertex}`);
    return y;
}

/** Original rig names identify torso, head and leg joints. Select their weighted
 * vertices plus the foot/toe chains, excluding wing/tail and held attachments.
 * A rotationally invariant cylinder avoids
 * changing reach as a dragon turns or plays an attack animation. */
export function measureCharacterBody(geometry: CharacterSkinGeometry, vat: Float32Array,
    bones: readonly CharacterBone[], frame: number): CharacterBodyMetadata {
    const feet = characterSupportBones(bones);
    // Include the legs and authored foot/toe chains. A pelvis-only lower bound
    // would put a large dragon's entire melee volume above a standing player.
    const core = bones.filter(b => feet.has(b.index) || /^(pe|wa|st|ch\d*|ne\d*|he\d*|ja(?:_[lr])?|th_[lr]|ca_[lr])$/i.test(b.name));
    const vertices = characterSupportVertices(geometry, new Set(core.map(b => b.index)));
    let radius = 0, minY = Infinity, maxY = -Infinity;
    for (const vertex of vertices) {
        const x = sampleCharacterVertex(geometry, vat, bones.length, frame, vertex, 0);
        const y = sampleCharacterVertexY(geometry, vat, bones.length, frame, vertex);
        const z = sampleCharacterVertex(geometry, vat, bones.length, frame, vertex, 2);
        radius = Math.max(radius, Math.hypot(x, z));
        minY = Math.min(minY, y); maxY = Math.max(maxY, y);
    }
    return { version: 1, method: vertices.length ? 'core-bones' : 'no-core-bones', radius,
        minY: vertices.length ? minY : 0, maxY: vertices.length ? maxY : 0,
        bones: vertices.length ? core.map(b => b.name) : [] };
}

export function measureCharacterGrounding(
    geometry: CharacterSkinGeometry, vat: Float32Array, bones: readonly CharacterBone[], animations: readonly CharacterAnimationRange[],
): { groundedAnimationOffset: number; grounding: CharacterGroundingMetadata } {
    const stride = (bones.length + 1) * 16;
    if (!bones.length || !vat.length || vat.length % stride !== 0) throw new Error('Invalid character VAT dimensions');
    const vertexCount = geometry.positions.length / 3;
    if (!vertexCount || !Number.isInteger(vertexCount) || geometry.indices.length !== vertexCount * 4 ||
        geometry.weights.length !== vertexCount * 4 ||
        Boolean(geometry.extraIndices) !== Boolean(geometry.extraWeights) ||
        (geometry.extraIndices && (geometry.extraIndices.length !== vertexCount * 4 || geometry.extraWeights?.length !== vertexCount * 4))) {
        throw new Error('Invalid character skin geometry');
    }
    // p01 is the runtime's normal standing loop; pos is the source bind pose and
    // can have completely different leg/root heights (particularly on dragons).
    const standing = animations.find(a => a.name.toLowerCase() === 'p01') ?? animations.find(a => a.name.toLowerCase() === 'o01');
    const reference = standing ?? animations.find(a => a.name.toLowerCase() === 'pos');
    if (!reference) throw new Error('Character has neither a standing animation nor a static pose');
    if (!Number.isInteger(reference.from) || reference.from < 0 || reference.to < reference.from || reference.to >= vat.length / stride) {
        throw new Error(`Invalid grounding animation range: ${reference.name}`);
    }
    const supportBones = characterSupportBones(bones);
    const feet = standing ? characterSupportVertices(geometry, supportBones) : [];
    const vertices = feet.length ? feet : Array.from({ length: vertexCount }, (_, i) => i);
    let minimumY = Infinity;
    for (const vertex of vertices) minimumY = Math.min(minimumY,
        sampleCharacterVertexY(geometry, vat, bones.length, reference.from, vertex));
    return {
        groundedAnimationOffset: -minimumY,
        grounding: {
            version: CHARACTER_GROUNDING_VERSION,
            method: feet.length ? 'standing-feet' : standing ? 'standing-body' : 'static-body',
            animation: reference.name,
            frame: reference.from,
            supportBones: feet.length ? bones.filter(b => supportBones.has(b.index)).map(b => b.name) : [],
            supportVertexCount: vertices.length,
        },
    };
}
