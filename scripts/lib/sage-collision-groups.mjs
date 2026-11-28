/**
 * Split WLD material groups whenever polygon solidity changes.
 *
 * Sage normally marks an entire material group pass-through when any polygon
 * in that group is non-solid. Keeping contiguous solid/non-solid runs separate
 * preserves the collision flag carried by every source WLD polygon.
 */
export function splitMaterialGroupsByPolygonSolidity(mesh) {
  const groups = mesh?.materialGroups ?? [];
  const polygons = mesh?.indices ?? [];
  const splitGroups = [];
  let polygonOffset = 0;

  for (const group of groups) {
    const polygonCount = Math.max(0, Number(group?.polygonCount) || 0);
    let runStart = 0;
    while (runStart < polygonCount) {
      const firstPolygon = polygons[polygonOffset + runStart];
      const runIsSolid = firstPolygon?.isSolid !== false;
      let runEnd = runStart + 1;
      while (runEnd < polygonCount) {
        const polygon = polygons[polygonOffset + runEnd];
        if ((polygon?.isSolid !== false) !== runIsSolid) break;
        runEnd++;
      }

      splitGroups.push({
        ...group,
        polygonCount: runEnd - runStart,
      });
      runStart = runEnd;
    }
    polygonOffset += polygonCount;
  }

  return splitGroups;
}
