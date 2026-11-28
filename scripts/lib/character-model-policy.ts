// Shared by the runtime renderer and asset generation/validation.
export const pcModels = [
    'bam',
    'baf',
    'erm',
    'erf',
    'elf',
    'elm',
    'gnf',
    'gnm',
    'trf',
    'trm',
    'hum',
    'huf',
    'daf',
    'dam',
    'dwf',
    'dwm',
    'haf',
    'ikf',
    'ikm',
    'ham',
    'hif',
    'him',
    'hof',
    'hom',
    'ogm',
    'ogf',
    'kef',
    'kem',
];

export const isPlayerRace = (model: string): boolean =>
    pcModels.includes(model.toLowerCase());
