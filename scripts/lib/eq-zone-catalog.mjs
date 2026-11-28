export const CLASSIC_ZONES = Object.freeze([
  'airplane', 'akanon', 'arena', 'befallen', 'beholder', 'blackburrow',
  'butcher', 'cauldron', 'cazicthule', 'commons', 'crushbone', 'eastkarana',
  'ecommons', 'erudnext', 'erudnint', 'erudsxing', 'everfrost', 'fearplane',
  'feerrott', 'felwithea', 'felwitheb', 'freporte', 'freportn', 'freportw',
  'gfaydark', 'grobb', 'gukbottom', 'guktop', 'halas', 'hateplane',
  'hateplaneb', 'highkeep', 'highpass', 'hole', 'innothule', 'kaladima',
  'kaladimb', 'kedge', 'kerraridge', 'kithicor', 'lakerathe', 'lavastorm',
  'lfaydark', 'load', 'load2', 'mistmoore', 'misty', 'najena', 'nektulos',
  'neriaka', 'neriakb', 'neriakc', 'northkarana', 'nro', 'oasis', 'oggok',
  'oot', 'paineel', 'paw', 'permafrost', 'qcat', 'qey2hh1', 'qeynos',
  'qeynos2', 'qeytoqrg', 'qrg', 'rathemtn', 'rivervale', 'runnyeye',
  'soldunga', 'soldungb', 'soltemple', 'southkarana', 'sro', 'steamfont',
  'tox', 'unrest',
]);

export const KUNARK_ZONES = Object.freeze([
  'burningwood', 'cabeast', 'cabwest', 'charasis', 'chardok', 'citymist',
  'dalnir', 'dreadlands', 'droga', 'emeraldjungle', 'fieldofbone', 'firiona',
  'frontiermtns', 'hole', 'kaesora', 'karnor', 'kurn', 'lakeofillomen',
  'nurga', 'overthere', 'sebilis', 'skyfire', 'swampofnohope', 'timorous',
  'trakanon', 'veeshan', 'veksar', 'warslikswood',
]);

// Base Velious continent; the Odus additions share the era, not its geography.
export const VELIOUS_ZONES = Object.freeze([
  'iceclad', 'frozenshadow', 'velketor', 'kael', 'skyshrine', 'thurgadina',
  'eastwastes', 'cobaltscar', 'greatdivide', 'wakening', 'westwastes',
  'crystal', 'necropolis', 'templeveeshan', 'sirens', 'mischiefplane',
  'growthplane', 'sleeper', 'thurgadinb',
]);

export const ODUS_ADDITIONS = Object.freeze(['warrens', 'stonebrunt']);

export const EXPANSION_ZONES = Object.freeze({
  classic: CLASSIC_ZONES,
  kunark: KUNARK_ZONES,
  velious: Object.freeze([...VELIOUS_ZONES, ...ODUS_ADDITIONS]),
  all: Object.freeze([...new Set([...CLASSIC_ZONES, ...KUNARK_ZONES, ...VELIOUS_ZONES, ...ODUS_ADDITIONS])]),
});
