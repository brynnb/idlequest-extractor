import { KUNARK_ZONES } from './eq-zone-catalog.mjs';

// This policy records archive conventions established by rendered inspection.
// It is deliberately independent from the selected extraction expansion: new
// eras do not inherit an orientation override merely because they were added to
// the zone catalog. Geometry and decoded texture evidence remain the default.
export const OBJECT_TEXTURE_ORIENTATION_POLICY = Object.freeze({
  ambiguousMaskedUvFlip: Object.freeze({
    verifiedBy: 'Rendered Kunark tree and billboard regression checks',
    archives: Object.freeze(
      KUNARK_ZONES
        .filter((zone) => zone !== 'hole')
        .map((zone) => `${zone}_obj`),
    ),
  }),
});

export function ambiguousMaskedUvFlipArchives(policy = OBJECT_TEXTURE_ORIENTATION_POLICY) {
  return new Set(policy.ambiguousMaskedUvFlip.archives);
}
