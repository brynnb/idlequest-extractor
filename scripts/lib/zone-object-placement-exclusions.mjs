const POSITION_EPSILON = 0.01;

const ZONE_OBJECT_PLACEMENT_EXCLUSIONS = Object.freeze({
  trakanon: Object.freeze([
    { model: 'jntree103', x: 2822, y: 500.5948181152344, z: 582 },
  ]),
  warslikswood: Object.freeze([
    { model: 'treepine103', x: -1656, y: 1044.4072265625, z: -4029 },
    { model: 'treepine103', x: -1672, y: 1044.4072265625, z: -3880 },
    { model: 'treepine103', x: -1673, y: 1044.4072265625, z: -4214 },
    { model: 'treepine103', x: -2123, y: 1044.4072265625, z: -3433 },
    { model: 'treepine103', x: -2183, y: 1044.4072265625, z: -3438 },
    { model: 'wardpine101', x: -1962, y: 1044.4072265625, z: -3441 },
    { model: 'treepine103', x: -1702, y: 1044.4072265625, z: -4184 },
    { model: 'treepine103', x: -2241, y: 1044.4072265625, z: -3450 },
    { model: 'wardpine101', x: -1732, y: 1044.4072265625, z: -3755 },
    { model: 'treepine103', x: -1895, y: 1044.4072265625, z: -3489 },
    { model: 'treepine103', x: -1744, y: 1044.4072265625, z: -3905 },
    { model: 'wardpine101', x: -1756, y: 1044.4072265625, z: -4061 },
    { model: 'treepine103', x: -2718, y: 486.1289978027344, z: 4422 },
  ]),
});

function modelBaseName(model) {
  return String(model).toLowerCase().split('/').at(-1);
}

function positionsMatch(transform, exclusion) {
  return Math.abs(Number(transform.x) - exclusion.x) <= POSITION_EPSILON
    && Math.abs(Number(transform.y) - exclusion.y) <= POSITION_EPSILON
    && Math.abs(Number(transform.z) - exclusion.z) <= POSITION_EPSILON;
}

export function excludeKnownInvalidZoneObjectPlacements(zone, objects = {}) {
  const exclusions = ZONE_OBJECT_PLACEMENT_EXCLUSIONS[String(zone).toLowerCase()] ?? [];
  if (exclusions.length === 0) return { objects, removed: [], unmatched: [] };

  const matchedExclusions = new Set();
  const removed = [];
  const filteredObjects = {};

  for (const [model, transforms] of Object.entries(objects)) {
    const baseModel = modelBaseName(model);
    const kept = [];
    for (const transform of transforms) {
      const exclusionIndex = exclusions.findIndex((exclusion, index) =>
        !matchedExclusions.has(index)
        && exclusion.model === baseModel
        && positionsMatch(transform, exclusion),
      );
      if (exclusionIndex < 0) {
        kept.push(transform);
        continue;
      }
      matchedExclusions.add(exclusionIndex);
      removed.push({ model, transform });
    }
    if (kept.length > 0) filteredObjects[model] = kept;
  }

  return {
    objects: filteredObjects,
    removed,
    unmatched: exclusions.filter((_, index) => !matchedExclusions.has(index)),
  };
}

export function expectedZoneObjectPlacementExclusionCount(zone) {
  return ZONE_OBJECT_PLACEMENT_EXCLUSIONS[String(zone).toLowerCase()]?.length ?? 0;
}

export function knownInvalidZoneObjectPlacements(zone) {
  return (ZONE_OBJECT_PLACEMENT_EXCLUSIONS[String(zone).toLowerCase()] ?? [])
    .map((exclusion) => ({ ...exclusion }));
}
