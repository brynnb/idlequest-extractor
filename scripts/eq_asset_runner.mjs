#!/usr/bin/env node
import { readLegacyWldMesh } from './lib/legacy-wld-mesh.mjs';
import { attachSageMaterialSourceMetadata } from './lib/sage-material-policy.mjs';
import { collectMaterialTextureHints, getShaderHintForTextureBase } from './lib/material-texture-hints.mjs';
import fs from 'node:fs/promises';
import os from 'node:os';
import fsSync from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import sharp from 'sharp';
import Jimp from 'jimp';
import pLimit from 'p-limit';
import { Accessor, Document, NodeIO } from '@gltf-transform/core';
import { EXTTextureWebP, KHRMaterialsSpecular, KHRMaterialsUnlit } from '@gltf-transform/extensions';
import { prune } from '@gltf-transform/functions';
import * as BABYLON from '@babylonjs/core/index.js';
import { NullEngine } from '@babylonjs/core/Engines/nullEngine.js';
import { Scene } from '@babylonjs/core/scene.js';
import '@babylonjs/loaders/glTF/2.0/index.js';
import '@babylonjs/serializers';
import {
  hasSubstantialModelHeadGeometry,
  missingHeadActorMaterialNames,
  materialNameMap,
  meshMaterialName,
  modelMaterialName,
  modelHeadMaterialName,
  modelHeadMaterialNames,
  removeGeneratedHeadActorMeshes,
  removeModelHeadMeshes,
  selectHeadActorsForEmbedding,
  selectHeadEntriesForEmbedding,
  selectHeadActorMeshes,
} from './lib/model-head-geometry.mjs';
import { splitMaterialGroupsByPolygonSolidity } from './lib/sage-collision-groups.mjs';
import { decodeIndexedBmpWithTransparentIndex } from './lib/indexed-bmp-mask.mjs';
import { replaceZoneLightMetadata, serializeSageZoneLights } from './lib/sage-zone-lights.mjs';
import { orientTransparentMaskedObjectUvs } from './lib/masked-object-uv-orientation.mjs';
import { inferTextureAttachmentVByMaterialId } from './lib/masked-texture-attachment.mjs';
import { excludeKnownInvalidZoneObjectPlacements } from './lib/zone-object-placement-exclusions.mjs';
import { assertObjectPathManifest } from './validate-object-path-manifest.mjs';
import { EXPANSION_ZONES } from './lib/eq-zone-catalog.mjs';
import { ambiguousMaskedUvFlipArchives } from './lib/object-texture-orientation-policy.mjs';
import { validateCharacterTextureCatalog, validateCharacterTextureAssets } from './lib/character-texture-validation.mjs';
import { validatePlayerHelmetEmbeds } from './lib/player-head-validation.mjs';
import { pcModels } from './lib/character-model-policy.ts';
import { buildCharacterTextureSources, readCharacterTextureLibrary, restoreCharacterMaterialSources } from './lib/character-texture-sources.mjs';
import { readSourceActorParts } from './lib/character-model-sources.mjs';
import { bakeItemSkinPose } from './lib/item-pose.mjs';
import { compileItemEffects, readItemParticleCloud, sourceTextureCandidates } from './lib/item-visual-effects.mjs';
import { rebuildStaticObjects } from './lib/static-object-rebuild.mjs';
import { basisEncoderPath } from './lib/basis-encoder.mjs';
import { generateCharacterGrounding } from './lib/character-grounding.mjs';
import { extractCharacterArmorTextures, assertArmorAtlasCoverage } from './lib/character-armor-textures.mjs';
import { zipTextureFolders } from './lib/texture-archives.mjs';
import { stageMidiMusic } from './audio/stage-midi-music.mjs';


const gzip = promisify(zlib.gzip);
const LOCAL_ASSET_VERSION = '0.0.0';
const BASIS_ATLAS_VERSION = 'source-material-alpha-v6';
const TEXTURE_WEBP_MASK_VERSION = 'material-animation-masks-v2';
const BASIS_TEXTURE_SIZE = 128;
const BASIS_MASK_MAGIC = Buffer.from('IQM1');
const GRAY_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNoaGj4DwAFhAKAjM1mJgAAAABJRU5ErkJggg==';
const CHAR_TEXTURE_REGEX = /^([a-z]{3})([a-z]{2})(\d{2})(\d{2})\.(dds|bmp|png)$/i;
const CHAR_TEXTURE_STEM_REGEX = /^([a-z]{3})([a-z]{2})(\d{2})(\d{2})$/i;
const CLK_TEXTURE_REGEX = /^clk\d{4}\.(dds|bmp|png)$/i;
const HELM_TEXTURE_REGEX = /^(helm|chain).*\.(dds|bmp|png)$/i;
const SECONDARY_MESH_REGEX = /\w{3}he\d{2}$/;
const HUMANOID_EQUIPMENT_MATERIAL_PIECES = new Set(['ch', 'ua', 'fa', 'hn', 'lg', 'ft', 'he']);
const PLAYER_RACE_MODELS = new Set(pcModels);
const GLTF_ANIMATION_FPS = 60;
const OBJECT_BABYLON_CONVERSION_VERSION = 'masked-uv-orientation-v5';
const SAGE_SHADER_TYPE = {
  Diffuse: 0,
  Transparent25: 1,
  Transparent50: 2,
  Transparent75: 3,
  TransparentAdditive: 4,
  TransparentAdditiveUnlit: 5,
  TransparentMasked: 6,
  TransparentSkydome: 8,
  TransparentAdditiveUnlitSkydome: 9,
};
const SAGE_SHADER_ALPHA = new Map([
  [SAGE_SHADER_TYPE.Transparent25, 64],
  [SAGE_SHADER_TYPE.Transparent50, 128],
  [SAGE_SHADER_TYPE.TransparentSkydome, 128],
  [SAGE_SHADER_TYPE.Transparent75, 192],
  [SAGE_SHADER_TYPE.TransparentAdditive, 192],
  [SAGE_SHADER_TYPE.TransparentAdditiveUnlit, 192],
  [SAGE_SHADER_TYPE.TransparentAdditiveUnlitSkydome, 192],
]);
const MODEL_RUNTIME_ALIASES = [
  // P99's per-race DAM archive exports a static 104-bone body while the
  // animation supplier is the ELM skeleton family. Build the runtime DAM body
  // from ELM and let DAM's own basis/head assets provide the dark-elf look.
  { target: 'dam', source: 'elm', copyBasisSidecars: false },
  // Some S3D actor fragments export the real model under the authored mesh
  // fragment name rather than the race model id. Normalize those outputs here
  // so runtime lookups use database/race-data model names without guessing in
  // the browser.
  { target: 'ael', source: 'ael - mesh', copyBasisSidecars: true },
  { target: 'eel', source: 'eelmesh', copyBasisSidecars: true },
  // global5_chr exports HSM_ACTORDEF's hsm body as hsmmesh. Keep the
  // separately generated hsm material catalog/atlas; only geometry/VAT names differ.
  { target: 'hsm', source: 'hsmmesh', copyBasisSidecars: false },
  { target: 'fel', source: 'fel - mesh', copyBasisSidecars: true },
  { target: 'fgh', source: 'fghfrm', copyBasisSidecars: true },
  { target: 'muh', source: 'muhmesh', copyBasisSidecars: true },
  { target: 'rem', source: 'remmesh', copyBasisSidecars: true },
  { target: 'tpn', source: 'tpnbod', copyBasisSidecars: true },
];
const MODEL_ARCHIVE_DEPENDENCIES = {
  dra: ['dra_chr'],
};

const AMBIGUOUS_MASKED_UV_FLIP_ARCHIVES = ambiguousMaskedUvFlipArchives();

const FALLBACK_MODEL_ARCHIVES = [
  'global_chr',
  'global2_chr',
  'global3_chr',
  'global4_chr',
  'global5_chr',
  'global6_chr',
  'global7_chr',
];

const DEFAULT_OUT_DIR = 'idlequest_assets/idlequest';

const LOCAL_AUDIO_ALIASES = {
  'boulder_hit.mp3': 'rocks_tumble.mp3',
  'fire_torch01_lp.mp3': 'fire_lp.mp3',
  'lava_hiss.mp3': 'lava_lp.mp3',
  'mud_bubble01.mp3': 'bubble_goo.mp3',
  'mud_bubble02.mp3': 'bubble_brew.mp3',
  'mud_bubble03.mp3': 'bubble_goo.mp3',
  'mud_bubble04.mp3': 'bubble_brew.mp3',
  'rock_cave_fall01.mp3': 'cave_dro1.mp3',
  'rock_cave_fall02.mp3': 'cave_dro2.mp3',
  'rock_cave_fall03.mp3': 'rocks_tumble.mp3',
  'stomp_01.mp3': 'footstep_lg_cave.mp3',
  'stomp_02.mp3': 'footstep_lg_cave.mp3',
  'thunder_rolling.mp3': 'thunder2.mp3',
  'water_underwater_lp.mp3': 'waterlp.mp3',
  'wind_mountains.mp3': 'wind_strong_lp.mp3',
  'chanting_lp.mp3': 'ghost_lp.mp3',
};

function parseArgs(argv) {
  const options = {
    eqDir: null,
    outDir: DEFAULT_OUT_DIR,
    expansion: 'all',
    zones: null,
    skipSage: false,
    skipBabylon: false,
    skipTextures: false,
    skipAudio: false,
    skipMusic: false,
    skipSky: false,
    skipZones: false,
    skipModelRuntime: false,
    skipModelArchives: false,
    skipItemArchives: false,
    modelArchives: null,
    itemArchives: null,
    modelArchiveBatchSize: 64,
    runtimeModels: null,
    basisOnly: false,
    soundFont: null,
    verbose: false,
    staticObjectManifest: null,
    skyOnly: false,
    texturesOnly: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw new Error(arg + ' requires a value.');
      return value;
    };
    if (arg === '--eq-dir') options.eqDir = next();
    else if (arg === '--sky-only') options.skyOnly = true;
    else if (arg === '--player-heads-only') options.playerHeadsOnly = true;
    else if (arg === '--skeleton-runtime-only') options.skeletonRuntimeOnly = true;
    else if (arg === '--textures-only') options.texturesOnly = true;
    else if (arg === '--static-object-manifest') options.staticObjectManifest = path.resolve(next());
    else if (arg === '--out-dir') options.outDir = next();
    else if (arg === '--expansion') {
      const expansion = next();
      if (!EXPANSION_ZONES[expansion]) {
        throw new Error(`Unknown expansion "${expansion}". Expected one of: ${Object.keys(EXPANSION_ZONES).join(', ')}`);
      }
      options.expansion = expansion;
    }
    else if (arg === '--zones') options.zones = next().split(',').map((z) => z.trim()).filter(Boolean);
    else if (arg === '--zone') options.zones = [next()];
    else if (arg === '--all-zones') options.expansion = 'all';
    else if (arg === '--skip-sage') options.skipSage = true;
    else if (arg === '--skip-babylon') options.skipBabylon = true;
    else if (arg === '--skip-textures') options.skipTextures = true;
    else if (arg === '--skip-audio') options.skipAudio = true;
    else if (arg === '--skip-music') options.skipMusic = true;
    else if (arg === '--skip-sky') options.skipSky = true;
    else if (arg === '--skip-zones') options.skipZones = true;
    else if (arg === '--skip-model-archives') options.skipModelArchives = true;
    else if (arg === '--skip-item-archives') options.skipItemArchives = true;
    else if (arg === '--skip-model-runtime') options.skipModelRuntime = true;
    else if (arg === '--model-archives') options.modelArchives = next().split(',').map((archive) => archive.trim()).filter(Boolean);
    else if (arg === '--item-archives') options.itemArchives = next().split(',').map((archive) => archive.trim()).filter(Boolean);
    else if (arg === '--model-archive-batch-size') options.modelArchiveBatchSize = Number.parseInt(next(), 10);
    else if (arg === '--runtime-models' || arg === '--models') options.runtimeModels = parseList(next()).map(normalizeModelName);
    else if (arg === '--basis-only') options.basisOnly = true;
    else if (arg === '--soundfont') options.soundFont = next();
    else if (arg === '--with-models') options.skipModelRuntime = false;
    else if (arg === '--verbose') options.verbose = true;
    else if (arg === '--help') {
      printHelp();
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  options.outDir = path.resolve(options.outDir);
  if (options.eqDir) options.eqDir = fsSync.realpathSync(options.eqDir);
  if (options.soundFont) options.soundFont = path.resolve(options.soundFont);
  if (!options.eqDir && !options.texturesOnly) throw new Error('--eq-dir is required.');
  let ancestor = options.outDir;
  while (!fsSync.existsSync(ancestor)) ancestor = path.dirname(ancestor);
  const resolvedOutput = path.resolve(fsSync.realpathSync(ancestor), path.relative(ancestor, options.outDir));
  if (options.eqDir && (resolvedOutput === options.eqDir || resolvedOutput.startsWith(options.eqDir + path.sep))) {
    throw new Error('Choose an output directory outside the original EQ client folder.');
  }
  if (options.texturesOnly) return options;
  options.zones = options.zones ?? EXPANSION_ZONES[options.expansion];
  const safeName = /^[a-z0-9_]+$/i;
  if (!options.zones.length || options.zones.some(zone => !safeName.test(zone))) throw new Error('Invalid zone name.');
  options.zones = options.zones.map(zone => zone.toLowerCase());
  if (options.runtimeModels?.some(model => !safeName.test(model)) ||
      [...(options.modelArchives ?? []), ...(options.itemArchives ?? [])].some(archive => !/^[a-z0-9_]+(?:\.s3d)?$/i.test(archive))) {
    throw new Error('Invalid model or archive name.');
  }
  options.runtimeModels = options.runtimeModels ? new Set(options.runtimeModels.filter(Boolean)) : null;
  options.modelArchives = options.modelArchives ?? discoverDefaultModelArchives(options.eqDir);
  options.modelArchives = addModelArchiveDependencies(options);
  options.itemArchives = options.itemArchives ?? discoverDefaultItemArchives(options.eqDir);
  if (!Number.isFinite(options.modelArchiveBatchSize) || options.modelArchiveBatchSize < 1) {
    throw new Error('--model-archive-batch-size must be a positive integer.');
  }
  return options;
}

function parseList(value) {
  return value.split(',').map((entry) => entry.trim()).filter(Boolean);
}

function normalizeModelName(value) {
  return path.basename(value.trim().toLowerCase()).replace(/\.(glb|babylon)$/i, '');
}

function discoverDefaultModelArchives(eqDir) {
  const discovered = fsSync.readdirSync(eqDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /^global\d*_chr\.s3d$/i.test(entry.name))
    .map((entry) => entry.name.replace(/\.s3d$/i, '').toLowerCase())
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  return discovered.length ? [...new Set(discovered)] : FALLBACK_MODEL_ARCHIVES;
}

function addModelArchiveDependencies(options) {
  const archives = new Set((options.modelArchives ?? []).map((archive) =>
    archive.toLowerCase().replace(/\.s3d$/i, ''),
  ));

  const explicitArchives = new Set(Object.values(MODEL_ARCHIVE_DEPENDENCIES).flat());
  const selectedModels = options.runtimeModels
    ? [...options.runtimeModels].map((model) => normalizeModelName(model).slice(0, 3))
    : [];
  for (const model of new Set(selectedModels.filter(Boolean))) {
    explicitArchives.add(`${model}_chr`);
    for (const archive of MODEL_ARCHIVE_DEPENDENCIES[model] ?? []) {
      explicitArchives.add(archive);
    }
  }

  for (const archive of explicitArchives) {
    const archiveName = archive.toLowerCase().replace(/\.s3d$/i, '');
    if (fsSync.existsSync(path.join(options.eqDir, `${archiveName}.s3d`))) {
      archives.add(archiveName);
    }
  }

  return [...archives].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
}

async function addNpcModelArchiveDependencies(options) {
  if (options.skipModelArchives) return;

  const modelNames = [...(options.runtimeModels ?? [])].map(model => model.slice(0, 3));

  const archives = new Set(options.modelArchives ?? []);
  const added = [];
  for (const model of new Set(modelNames.filter(Boolean))) {
    const archive = `${model}_chr`;
    if (archives.has(archive)) continue;
    if (!fsSync.existsSync(path.join(options.eqDir, `${archive}.s3d`))) continue;
    archives.add(archive);
    added.push(archive);
  }

  if (added.length > 0) {
    options.modelArchives = [...archives].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    console.log(`[Models] Added ${added.length} NPC model archive dependencies: ${added.sort().join(', ')}`);
  }
}

function discoverDefaultItemArchives(eqDir) {
  return fsSync.readdirSync(eqDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /^gequip\d*\.s3d$/i.test(entry.name))
    .map((entry) => entry.name.replace(/\.s3d$/i, '').toLowerCase())
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
}

function printHelp() {
  console.log(`Usage: idlequest-extractor --eq-dir <path> [options]

Options:
  --eq-dir <path>        Raw EQ client folder.
  --out-dir <path>       IdleQuest asset output folder. Default: ${DEFAULT_OUT_DIR}
  --static-object-manifest <json>
                          Rebuild only explicit {file, archive, wld} static objects.
                          Writes local GLB/Babylon/gzip assets without changing release versions.
  --sky-only              Rebuild sky GLB/Babylon/gzip assets locally, without changing release versions.
  --textures-only         Rebuild external texture frames and archives locally, without changing release versions.
  --expansion <name>     Zone set to convert: classic, kunark, velious, all. Default: all.
  --zones a,b,c          Convert a comma-separated zone subset.
  --zone fieldofbone     Convert one zone.
  --all-zones            Convert all known localdev expansion zone lists.
  --with-models          Kept for compatibility; model runtime conversion is enabled by default.
  --skip-model-runtime   Skip Requiem-style model runtime outputs: babylon, vat, basis.
  --runtime-models a,b   Limit model runtime conversion to specific model basenames, useful for smoke tests.
  --skip-sage            Skip raw S3D/EQG conversion.
  --skip-babylon         Skip GLB to .babylon conversion.
  --skip-textures        Skip external texture WebP/zip generation.
  --skip-audio           Skip sound effects and MIDI music staging.
  --skip-music           Skip MIDI music staging.
  --skip-sky             Skip sky.s3d export.
  --skip-zones           Skip zone S3D/EQG conversion and zone metadata normalization.
  --skip-model-archives  Skip global character model archives.
  --skip-item-archives   Skip gequip item archives.
  --model-archives a,b   Convert specific global/model archive basenames. Default: global_chr through global7_chr files found.
  --item-archives a,b    Convert specific gequip item archive basenames. Default: all gequip*.s3d files found.
  --model-archive-batch-size <n>
                          Convert global/model archives in batches. Default: 64.
  --soundfont <path>     AWE32 1mgm.sf2 or verified combined EQ+AWE32 bank.
                         Defaults to the existing staged EQ+AWE32 bank.
  --player-heads-only    Rebuild and validate selected playable head meshes and texture atlases locally.
  --skeleton-runtime-only  Re-extract skeleton postures in the local runtime staging root.
  --verbose              Show Sage's low-level archive logs.
`);
}

function toArrayBuffer(buffer) {
  return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
}

function ensureBrowserGlobals() {
  globalThis.window = globalThis.window ?? globalThis;
  globalThis.self = globalThis.self ?? globalThis;
  globalThis.Jimp = globalThis.Jimp ?? Jimp;
  globalThis.window.addEventListener = globalThis.window.addEventListener ?? (() => {});
  globalThis.window.removeEventListener = globalThis.window.removeEventListener ?? (() => {});
  globalThis.window.dispatchEvent = globalThis.window.dispatchEvent ?? (() => false);
}

function bufferFromWritableData(data) {
  if (typeof data === 'string') return Buffer.from(data);
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof Uint8Array) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (data?.buffer instanceof ArrayBuffer) return Buffer.from(data.buffer);
  throw new Error(`Unsupported write data: ${Object.prototype.toString.call(data)}`);
}

class NodeFile {
  constructor(filePath, name = path.basename(filePath)) {
    this.path = filePath;
    this.name = name;
    this.kind = 'file';
  }

  async arrayBuffer() {
    const buffer = await fs.readFile(this.path);
    return toArrayBuffer(buffer);
  }

  async text() {
    return fs.readFile(this.path, 'utf8');
  }
}

class NodeWritable {
  constructor(filePath) {
    this.filePath = filePath;
    this.locked = false;
    this.chunks = [];
  }

  async write(data) {
    this.chunks.push(bufferFromWritableData(data));
  }

  getWriter() {
    return {
      releaseLock: () => {},
    };
  }

  async close() {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    let data = Buffer.concat(this.chunks);
    if (data.length >= 12 && data.toString('utf8', 0, 4) === 'glTF') {
      const glbLength = data.readUInt32LE(8);
      if (glbLength > 0 && glbLength <= data.length) {
        data = data.subarray(0, glbLength);
      }
    }
    await fs.writeFile(this.filePath, data);
  }
}

class NodeFileHandle {
  constructor(filePath, name = path.basename(filePath)) {
    this.path = filePath;
    this.name = name;
    this.kind = 'file';
  }

  async getFile() {
    return new NodeFile(this.path, this.name);
  }

  async createWritable() {
    return new NodeWritable(this.path);
  }
}

class NodeDirectoryHandle {
  constructor(dirPath, name = path.basename(dirPath)) {
    this.path = dirPath;
    this.name = name;
    this.kind = 'directory';
  }

  async getFileHandle(name, options = {}) {
    const filePath = path.join(this.path, name);
    if (!fsSync.existsSync(filePath)) {
      if (!options.create) throw new Error(`File not found: ${filePath}`);
      await fs.mkdir(path.dirname(filePath), { recursive: true });
    }
    return new NodeFileHandle(filePath, name);
  }

  async getDirectoryHandle(name, options = {}) {
    const dirPath = path.join(this.path, name);
    if (!fsSync.existsSync(dirPath)) {
      if (!options.create) throw new Error(`Directory not found: ${dirPath}`);
      await fs.mkdir(dirPath, { recursive: true });
    }
    return new NodeDirectoryHandle(dirPath, name);
  }

  async removeEntry(name, options = {}) {
    await fs.rm(path.join(this.path, name), {
      recursive: Boolean(options.recursive),
      force: true,
    });
  }

  async *entries() {
    const entries = await fs.readdir(this.path, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const entryPath = path.join(this.path, entry.name);
      yield [
        entry.name,
        entry.isDirectory()
          ? new NodeDirectoryHandle(entryPath, entry.name)
          : new NodeFileHandle(entryPath, entry.name),
      ];
    }
  }

  async *values() {
    for await (const [, handle] of this.entries()) {
      yield handle;
    }
  }
}

class HybridRootDirectoryHandle extends NodeDirectoryHandle {
  constructor(sourceDir, outputDir) {
    super(sourceDir, path.basename(sourceDir));
    this.sourceDir = sourceDir;
    this.outputDir = outputDir;
  }

  async getDirectoryHandle(name, options = {}) {
    if (name === 'idlequest') {
      await fs.mkdir(this.outputDir, { recursive: true });
      return new NodeDirectoryHandle(this.outputDir, name);
    }
    return super.getDirectoryHandle(name, options);
  }
}

function createSharpCanvas() {
  const state = {
    data: null,
    flipY: false,
  };

  const canvas = {
    width: 0,
    height: 0,
    getContext() {
      return {
        setTransform() {
          state.flipY = false;
        },
        translate() {},
        scale(_x, y) {
          if (y < 0) state.flipY = true;
        },
        createImageData(width, height) {
          return { data: new Uint8ClampedArray(width * height * 4) };
        },
        putImageData(image) {
          state.data = Buffer.from(image.data);
        },
      };
    },
    async convertToBlob(options = {}) {
      if (!state.data) throw new Error('Canvas has no image data');
      let image = sharp(state.data, {
        raw: {
          width: canvas.width,
          height: canvas.height,
          channels: 4,
        },
      });
      if (state.flipY) image = image.flip();
      const buffer = await image.webp({ quality: Math.round((options.quality ?? 0.8) * 100) }).toBuffer();
      return {
        async arrayBuffer() {
          return toArrayBuffer(buffer);
        },
      };
    },
    toBlob(callback, _type, quality) {
      this.convertToBlob({ quality }).then(callback);
    },
  };

  return canvas;
}

let patchedSageEquipmentExports = false;
const capturedLiquidBspByZone = new Map();
const capturedZoneLightsByZone = new Map();

function serializeLiquidBsp(wld) {
  const tree = wld?.bspTree;
  if (!tree?.nodes?.length) return null;

  const liquidMask = (1 << 1) | (1 << 5) | (1 << 6);
  const sourceNodes = tree.nodes;
  const liquidDescendantMemo = new Map();
  const hasLiquidDescendant = (nodeIndex, visiting = new Set()) => {
    if (nodeIndex < 0 || !sourceNodes[nodeIndex] || visiting.has(nodeIndex)) return false;
    if (liquidDescendantMemo.has(nodeIndex)) return liquidDescendantMemo.get(nodeIndex);
    visiting.add(nodeIndex);
    const node = sourceNodes[nodeIndex];
    const regionTypes = node.region?.regionType?.regionTypes ?? [];
    const regionMask = regionTypes.reduce((mask, type) => mask | (1 << Number(type)), 0);
    const result = Boolean(regionMask & liquidMask) ||
      hasLiquidDescendant(node.left, visiting) ||
      hasLiquidDescendant(node.right, visiting);
    visiting.delete(nodeIndex);
    liquidDescendantMemo.set(nodeIndex, result);
    return result;
  };

  if (!hasLiquidDescendant(0)) return null;

  const nodes = [];
  const appendNode = (sourceIndex) => {
    if (!hasLiquidDescendant(sourceIndex)) {
      const outputIndex = nodes.length;
      nodes.push([0, 0, 0, 0, -1, -1, 0]);
      return outputIndex;
    }

    const node = sourceNodes[sourceIndex];
    const regionTypes = node.region?.regionType?.regionTypes ?? [];
    const regionMask = regionTypes.reduce((mask, type) => mask | (1 << Number(type)), 0) & liquidMask;
    const outputIndex = nodes.length;
    const result = [
      node.normalX,
      node.normalY,
      node.normalZ,
      node.splitDistance,
      -1,
      -1,
      regionMask,
    ];
    nodes.push(result);
    if (node.isLeafNode) {
      if (!regionMask) return outputIndex;
      result.push(...node.boundingBoxMin, ...node.boundingBoxMax);
      return outputIndex;
    }

    result[4] = appendNode(node.left);
    result[5] = appendNode(node.right);
    return outputIndex;
  };

  appendNode(0);

  return { version: 1, nodes };
}

async function attachCapturedLiquidBsp(outDir, zone) {
  const liquidBsp = capturedLiquidBspByZone.get(zone.toLowerCase());
  if (!liquidBsp) return;

  const jsonPath = path.join(outDir, 'zones', `${zone}.json`);
  if (!fsSync.existsSync(jsonPath)) return;
  const metadata = JSON.parse(await fs.readFile(jsonPath, 'utf8'));
  metadata.liquidBsp = liquidBsp;
  await fs.writeFile(jsonPath, JSON.stringify(metadata));
}

function textureStem(name) {
  return String(name ?? '').toLowerCase().replace(/\.(dds|bmp|png)$/i, '');
}

function normalizeAssetSegment(value) {
  return String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/\.(s3d|eqg|wld)$/i, '')
    .replace(/[^a-z0-9_/-]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function findUniqueTextureStemByTextureNumber(textureStems, materialStem) {
  const match = textureStem(materialStem).match(CHAR_TEXTURE_STEM_REGEX);
  if (!match) return null;
  const [, model, piece, , textureNumber] = match;
  const texturePattern = new RegExp(`^${model}${piece}\\d{2}${textureNumber}$`, 'i');
  const matches = [...new Set([...textureStems].filter((stem) => texturePattern.test(stem)))];
  return matches.length === 1 ? matches[0] : null;
}

async function patchSageEquipmentExports() {
  if (patchedSageEquipmentExports) return;

  const { S3DDecoder } = await import('sage-core/s3d/s3d-decoder.js');
  const { MeshExportHelper } = await import('sage-core/util/mesh-export-helper.js');
  const { S3DAnimationWriter } = await import('sage-core/util/animation-helper.js');
  const { writeEQFile } = await import('sage-core/util/fileHandler.js');
  const { convertDDS2Jimp } = await import('sage-core/util/image-processing.js');
  const { Material, MaterialType, ShaderType } = await import('sage-core/s3d/materials/material.js');
  const { ActorType } = await import('sage-core/s3d/animation/actor.js');
  const { Wld } = await import('sage-core/s3d/wld/wld.js');
  const { Mesh } = await import('sage-core/s3d/mesh/mesh.js');
  const { ParticleCloud } = await import('sage-core/s3d/sprite/particle-sprite.js');
  ParticleCloud.prototype.initialize = function () {
    this.itemEffect = readItemParticleCloud(this.reader);
    this.spriteIdx = this.itemEffect.spriteIdx;
  };
  const originalProcessS3D = S3DDecoder.prototype.processS3D;
  const originalExportZone = S3DDecoder.prototype.exportZone;
  const originalExportModels = S3DDecoder.prototype.exportModels;
  const originalExportStaticActor = S3DDecoder.prototype.exportStaticActor;
  const originalProcessFragment = Wld.prototype.processFragment;
  attachSageMaterialSourceMetadata(Material, MaterialType, ShaderType);

  S3DDecoder.prototype.exportZone = async function exportZoneWithLiquidBsp(wld) {
    const originalMaterialGroups = new Map();
    for (const mesh of wld?.meshes ?? []) {
      originalMaterialGroups.set(mesh, mesh.materialGroups);
      mesh.materialGroups = splitMaterialGroupsByPolygonSolidity(mesh);
    }

    try {
      const result = await originalExportZone.call(this, wld);
      const zoneName = String(wld?.name ?? '').replace(/\.wld$/i, '').toLowerCase();
      const liquidBsp = serializeLiquidBsp(wld);
      if (zoneName && liquidBsp) capturedLiquidBspByZone.set(zoneName, liquidBsp);
      const lightWld = this.wldFiles?.find((candidate) => candidate.type === 2);
      if (zoneName && lightWld) {
        capturedZoneLightsByZone.set(zoneName, serializeSageZoneLights(lightWld));
      }
      return result;
    } finally {
      for (const [mesh, groups] of originalMaterialGroups) {
        mesh.materialGroups = groups;
      }
    }
  };

  Wld.prototype.processFragment = function processFragmentWithDebugLogging(fragSize, fragType, fragIndex) {
    if (fragType === 0x2c) {
      const end = this.reader.getCursor() + fragSize;
      const name = this.getString(this.reader.readInt32());
      const mesh = Object.assign(Object.create(Mesh.prototype), readLegacyWldMesh(this, name, this.reader));
      this.fragments[fragIndex] = mesh;
      this.meshes.push(mesh);
      if (this.reader.getCursor() > end) throw Error(`Legacy mesh overran fragment: ${name}`);
      this.reader.setCursor(end);
      return;
    }
    if (process.env.IDLEQUEST_DEBUG_WLD_FRAGS) {
      const cursor = this.reader.getCursor();
      const nameRef = this.reader.readInt32();
      const fragName = this.getString(nameRef);
      this.reader.setCursor(cursor);
      if (fragType === 0x17 || fragType === 0x18 || fragName.toLowerCase().includes(process.env.IDLEQUEST_DEBUG_WLD_FRAGS.toLowerCase())) {
        console.log(`[WLD] ${this.name} frag=${fragIndex} type=0x${fragType.toString(16)} name=${fragName || '(unnamed)'}`);
      }
    }

    return originalProcessFragment.call(this, fragSize, fragType, fragIndex);
  };

  function addUniqueItemMesh(entries, seenMeshes, mesh, boneIndex, source) {
    if (!mesh?.materialList || !mesh.vertices?.length || !mesh.materialGroups?.length || seenMeshes.has(mesh)) return;
    seenMeshes.add(mesh);
    entries.push({ mesh, boneIndex, source });
  }

  function escapeRegExp(value) {
    return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function startsWithItemToken(name, baseName) {
    const escapedBase = escapeRegExp(baseName);
    return new RegExp(`^${escapedBase}(?!\\d)`).test(String(name ?? '').toLowerCase());
  }

  function hasItemMeshName(mesh, baseName) {
    return startsWithItemToken(mesh?.name, baseName);
  }

  function hasItemMaterialName(mesh, baseName) {
    return (mesh?.materialList?.materialList ?? []).some((material) => {
      const [materialName] = String(material?.name ?? '').toLowerCase().split(/_mdf/i);
      return startsWithItemToken(materialName, baseName);
    });
  }

  function materialBitmapNames(material) {
    return (material?.bitmapInfo?.reference?.bitmapNames ?? [])
      .flatMap((bitmap) => [bitmap?.name, bitmap?.fileName])
      .filter(Boolean);
  }

  function findImageForStem(images, stem, sourceArchive, requireArchive = false) {
    if (!stem) return null;
    return images.find((candidate) => {
      if (textureStem(candidate.name) !== stem) return false;
      return !requireArchive || candidate.__idlequestSourceArchive === sourceArchive;
    }) ?? null;
  }

  function findUniqueArchiveImageByTextureNumber(images, materialStem, sourceArchive) {
    if (!materialStem || !sourceArchive) return null;
    const archiveImages = images.filter((candidate) => candidate.__idlequestSourceArchive === sourceArchive);
    const uniqueStem = findUniqueTextureStemByTextureNumber(
      new Set(archiveImages.map((candidate) => textureStem(candidate.name))),
      materialStem,
    );
    return uniqueStem
      ? archiveImages.find((candidate) => textureStem(candidate.name) === uniqueStem) ?? null
      : null;
  }

  function materialMatchesItem(material, itemName) {
    const materialName = String(material?.name ?? '').toLowerCase();
    return materialName.includes(itemName) ||
      materialBitmapNames(material).some((name) => String(name).toLowerCase().includes(itemName));
  }

  function meshMatchesItem(mesh, itemName) {
    return String(mesh?.name ?? '').toLowerCase().includes(itemName) ||
      (mesh?.materialList?.materialList ?? []).some((material) => materialMatchesItem(material, itemName));
  }

  function debugItemArchive(decoder, itemName) {
    if (!itemName) return;

    for (const wld of decoder.wldFiles ?? []) {
      const showAll = itemName === '*' || itemName === 'all';
      const materials = (wld.materialList ?? [])
        .flatMap((list) => list.materialList)
        .filter((material) => showAll || materialMatchesItem(material, itemName));
      const meshes = (wld.meshes ?? []).filter((mesh) => showAll || meshMatchesItem(mesh, itemName));
      const skeletons = (wld.skeletons ?? []).filter((skeleton) => {
        if (showAll) return true;
        const skeletonName = `${skeleton.name ?? ''} ${skeleton.modelBase ?? ''}`.toLowerCase();
        return skeletonName.includes(itemName) ||
          Object.values(skeleton.skeleton ?? []).some((bone) => meshMatchesItem(bone.meshReference?.mesh, itemName)) ||
          (skeleton.meshes ?? []).some((mesh) => meshMatchesItem(mesh, itemName)) ||
          (skeleton.secondaryMeshes ?? []).some((mesh) => meshMatchesItem(mesh, itemName));
      });

      if (!materials.length && !meshes.length && !skeletons.length) continue;

      console.log(`[Items] Debug ${itemName} in ${wld.name}: materials=${materials.length} meshes=${meshes.length} skeletons=${skeletons.length}`);
      for (const material of materials) {
        console.log(`  material ${material.name} bitmaps=${materialBitmapNames(material).join(', ')} shader=${material.shaderType}`);
      }
      for (const mesh of meshes) {
        console.log(`  mesh ${mesh.name} verts=${mesh.vertices?.length ?? 0} materials=${mesh.materialList?.materialList?.map((material) => material.name).join(', ')}`);
      }
      for (const skeleton of skeletons) {
        console.log(`  skeleton ${skeleton.name ?? ''} modelBase=${skeleton.modelBase ?? ''}`);
      }
    }
  }

  function collectLooseItemActorMeshes(entries, seenMeshes, wld, baseName, options = {}) {
    if (!baseName) return;

    for (const mesh of wld?.meshes ?? []) {
      if (seenMeshes.has(mesh)) continue;
      const matchesMeshName = hasItemMeshName(mesh, baseName);
      const matchesMaterialName = options.allowMaterialMatch && hasItemMaterialName(mesh, baseName);
      if (!matchesMeshName && !matchesMaterialName) {
        continue;
      }
      addUniqueItemMesh(entries, seenMeshes, mesh, -1, 'loose');
    }
  }

  function collectItemActorMeshes(wld, skeleton, name) {
    const entries = [];
    const seenMeshes = new Set();

    for (const [idx, bone] of Object.entries(skeleton.skeleton ?? [])) {
      addUniqueItemMesh(entries, seenMeshes, bone.meshReference?.mesh, +idx, 'bone');
    }

    for (const mesh of skeleton.meshes ?? []) {
      addUniqueItemMesh(entries, seenMeshes, mesh, -1, 'direct');
    }

    for (const mesh of skeleton.secondaryMeshes ?? []) {
      addUniqueItemMesh(entries, seenMeshes, mesh, -1, 'secondary');
    }

    const baseName = getItemActorBaseName(name, skeleton, entries);
    collectLooseItemActorMeshes(entries, seenMeshes, wld, baseName, {
      allowMaterialMatch: entries.length === 0,
    });

    return { baseName, entries };
  }

  function getItemActorBaseName(name, skeleton, entries) {
    return (name || entries[0]?.mesh?.name || skeleton.modelBase || 'item')
      .split('_')[0]
      .toLowerCase();
  }

  function getSourceMeshBoneIndex(mesh, vertexIndex, fallbackBoneIndex) {
    if (fallbackBoneIndex >= 0) return fallbackBoneIndex;

    for (const [boneIndex, mobPiece] of Object.entries(mesh.mobPieces ?? {})) {
      if (!mobPiece) continue;
      if (vertexIndex >= mobPiece.start && vertexIndex < mobPiece.start + mobPiece.count) {
        return +boneIndex;
      }
    }

    return 0;
  }

  function makePrimitiveKey(materialName, boneIndex) {
    return `${materialName}\u0000${boneIndex}`;
  }

  function isLegacyItemActor(baseName) {
    const match = String(baseName ?? '').toLowerCase().match(/^it(\d+)$/);
    return Boolean(match && Number.parseInt(match[1], 10) < 10000);
  }

  function hasRenderableItemGeometry(entries) {
    return entries.some((entry) =>
      entry.mesh?.vertices?.length &&
      entry.mesh?.indices?.length &&
      entry.mesh?.materialGroups?.some((group) => group.polygonCount > 0)
    );
  }

  function withFlippedMeshV(mesh, fn) {
    const uvs = mesh?.textureUvCoordinates ?? [];
    for (const uv of uvs) {
      uv[1] = -uv[1];
    }

    return Promise.resolve(fn()).finally(() => {
      for (const uv of uvs) {
        uv[1] = -uv[1];
      }
    });
  }

  function getOrCreateCombinedPrimitive(document, buffer, primitiveMap, gltfMesh, materialName, material, boneIndex) {
    const key = makePrimitiveKey(materialName, boneIndex);
    let primitive = primitiveMap.get(key);
    if (!primitive) {
      primitive = {
        accessorBuffer: buffer,
        gltfPrimitive: document
          .createPrimitive(`${materialName}_${boneIndex}`)
          .setMaterial(material)
          .setName(materialName),
        indices: [],
        joints: [],
        normals: [],
        positions: [],
        uvs: [],
      };
      primitiveMap.set(key, primitive);
      gltfMesh.addPrimitive(primitive.gltfPrimitive);
    }
    return primitive;
  }

  function appendTriangleToPrimitive(primitive, mesh, idxArr, boneIndex, options = {}) {
    const nextIndex = primitive.indices.length;
    primitive.indices.push(nextIndex + 2, nextIndex + 1, nextIndex);

    for (const idx of idxArr) {
      const vertex = mesh.vertices[idx];
      const normal = mesh.normals[idx];
      const uv = mesh.textureUvCoordinates[idx];

      primitive.positions.push(
        -1 * (vertex[0] + mesh.center[0]),
        vertex[2] + mesh.center[2],
        vertex[1] + mesh.center[1],
      );
      primitive.normals.push(normal[0], normal[2], normal[1]);
      primitive.uvs.push(uv[0], options.flipV ? -uv[1] : uv[1]);
      primitive.joints.push(getSourceMeshBoneIndex(mesh, idx, options.sourceBoneIndex ?? boneIndex), 0, 0, 0);
    }
  }

  S3DDecoder.prototype.getMaterials = async function getMaterialsWithShaderAwareTextureConversion(
    materialList,
    document,
    options = { unlit: false },
  ) {
    const materials = {};
    if (this.options.embedWebP && !document.didSetWebP) {
      document.createExtension(EXTTextureWebP).setRequired(true);
      document.didSetWebP = true;
    }

    for (const eqMaterial of materialList) {
      if (materials[eqMaterial.name]) {
        continue;
      }

      let [name] = eqMaterial.name.toLowerCase().split(/_mdf/i);
      if (/m\d+/.test(name) && eqMaterial.bitmapInfo?.reference) {
        name = eqMaterial.bitmapInfo.reference.bitmapNames[0].name;
      }

      const gltfMaterial = document
        .createMaterial()
        .setDoubleSided(false)
        .setRoughnessFactor(1)
        .setMetallicFactor(0)
        .setName(name);

      const specularExtension = document.createExtension(KHRMaterialsSpecular);
      const specular = specularExtension
        .createSpecular()
        .setSpecularFactor(0.0)
        .setSpecularColorFactor([0, 0, 0]);
      gltfMaterial.setExtension('KHR_materials_specular', specular);

      if (options.unlit) {
        const unlitExtension = document.createExtension(KHRMaterialsUnlit);
        gltfMaterial.setExtension('KHR_materials_unlit', unlitExtension.createUnlit());
      }

      const materialSourceArchive = `${eqMaterial.wld?.name?.split('.')[0] ?? ''}`.toLowerCase();
      let extras = {
        eqShader: eqMaterial.shaderType,
        sourceMaterialType: eqMaterial.sourceMaterialType,
        transparentMaskedPassable: eqMaterial.transparentMaskedPassable === true,
        file: materialSourceArchive,
        sourceBitmap: textureStem(
          eqMaterial.bitmapInfo?.reference?.bitmapNames?.[0]?.fileName ||
          eqMaterial.bitmapInfo?.reference?.bitmapNames?.[0]?.name ||
          name,
        ),
      };
      if (eqMaterial.bitmapInfo?.reference?.flags?.isAnimated) {
        name = eqMaterial.bitmapInfo.reference.bitmapNames[0].name;
        gltfMaterial.setName(name);
        extras = {
          ...extras,
          animationDelay: eqMaterial.bitmapInfo.reference.animationDelayMs,
          // Texture archives use the bitmap file names. A WLD fragment label
          // can point to a differently named file.
          frames: eqMaterial.bitmapInfo.reference.bitmapNames.map((bitmap) => textureStem(bitmap.fileName || bitmap.name)),
        };
      }

      let image = new Uint8Array(Buffer.from(GRAY_PNG_BASE64, 'base64'));
      if (this.options.embedWebP) {
        try {
          const materialStem = textureStem(name);
          const bitmap = eqMaterial.bitmapInfo?.reference?.bitmapNames?.[0];
          const bitmapStem = textureStem(bitmap?.fileName || bitmap?.name);
          const sourceVariantImage = !bitmapStem
            ? findUniqueArchiveImageByTextureNumber(this.images, materialStem, materialSourceArchive)
            : null;
          const sourceVariantStem = textureStem(sourceVariantImage?.name);
          const textureStems = sourceTextureCandidates(materialStem, bitmapStem);
          if (sourceVariantStem) textureStems.push(sourceVariantStem);
          const imgData = textureStems
            .map((stem) => findImageForStem(this.images, stem, materialSourceArchive, true))
            .find(Boolean) ||
            sourceVariantImage ||
            textureStems
              .map((stem) => findImageForStem(this.images, stem, materialSourceArchive, false))
              .find(Boolean);

          if (!imgData) {
            console.log(`[Items] No image data found for ${name}`);
          } else {
            if (imgData.__idlequestSourceArchive) {
              extras.file = imgData.__idlequestSourceArchive;
            }
            extras.sourceBitmap = textureStem(imgData.name) || extras.sourceBitmap;
            const converted = await convertTextureDataToWebP(
              imgData.data,
              name,
              convertDDS2Jimp,
              eqMaterial.shaderType,
            );
            if (converted) image = new Uint8Array(converted);
          }
        } catch (error) {
          console.warn(`[Items] Error converting ${name} to webp`, error);
        }
      }

      gltfMaterial.setExtras(extras);
      const texture = document
        .createTexture(name.toLowerCase())
        .setImage(image)
        .setURI(`/eq/textures/${name}`)
        .setExtras({
          name,
          eqShader: eqMaterial.shaderType,
          sourceMaterialType: eqMaterial.sourceMaterialType,
          transparentMaskedPassable: eqMaterial.transparentMaskedPassable === true,
        })
        .setMimeType(this.options.embedWebP ? 'image/webp' : 'image/png');

      gltfMaterial.setBaseColorTexture(texture);
      switch (eqMaterial.shaderType) {
        case ShaderType.TransparentMasked:
          gltfMaterial
            .setAlphaMode('MASK')
            .setDoubleSided(true)
            .setAlphaCutoff(0.5);
          break;
        case ShaderType.Transparent25:
        case ShaderType.Transparent50:
        case ShaderType.Transparent75:
        case ShaderType.TransparentAdditive:
        case ShaderType.TransparentAdditiveUnlit:
        case ShaderType.TransparentSkydome:
        case ShaderType.TransparentAdditiveUnlitSkydome:
          gltfMaterial.setAlphaMode('BLEND');
          break;
        case ShaderType.Boundary:
          gltfMaterial.setAlphaMode('BLEND');
          gltfMaterial.setAlpha(0);
          gltfMaterial.setExtras({ ...extras, boundary: true });
          break;
        default:
          gltfMaterial.setAlphaMode('OPAQUE');
          break;
      }

      materials[eqMaterial.name] = gltfMaterial;
    }

    return materials;
  };

  async function exportCombinedItemActor(decoder, skeleton, name, outPath, entries, baseName) {
    const debugName = process.env.IDLEQUEST_DEBUG_SAGE_ITEM?.toLowerCase();
    const shouldDebug = debugName && (debugName === baseName || debugName === name?.toLowerCase());

    if (shouldDebug) {
      console.log(`[Items] ${baseName} source meshes:`);
      for (const entry of entries) {
        const materials = entry.mesh.materialList.materialList
          .map((material) => material.name)
          .join(', ');
        console.log(`  - ${entry.source} bone=${entry.boneIndex} mesh=${entry.mesh.name} materials=${materials}`);
      }
    }

    const document = new Document(baseName);
    const buffer = document.createBuffer();
    const scene = document.createScene(baseName);
    const rootNode = document.createNode(baseName).setTranslation([0, 0, 0]);
    scene.addChild(rootNode);
    const itemEffects = await compileItemEffects(skeleton, async (bitmaps, archive, delayMs) => {
      const frames = [];
      for (const bitmap of bitmaps) {
        const image = findImageForStem(decoder.images, textureStem(bitmap.fileName || bitmap.name), archive.split('.')[0].toLowerCase(), true);
        if (!image) throw new Error(`Missing source particle image ${archive}/${bitmap.fileName}`);
        frames.push(await convertTextureDataToWebP(image.data, bitmap.name, convertDDS2Jimp, ShaderType.TransparentAdditive));
      }
      const metadata = await Promise.all(frames.map(frame => sharp(frame).metadata()));
      const width = Math.max(...metadata.map(m => m.width));
      const height = Math.max(...metadata.map(m => m.height));
      const columns = Math.ceil(Math.sqrt(frames.length));
      const atlas = await sharp({ create: { width: width * columns, height: height * Math.ceil(frames.length / columns), channels: 4, background: '#00000000' } })
        .composite(await Promise.all(frames.map(async (frame, i) => ({ input: await sharp(frame).resize(width, height).png().toBuffer(), left: i % columns * width, top: Math.floor(i / columns) * height }))))
        .png().toBuffer();
      return { texture: `data:image/png;base64,${atlas.toString('base64')}`, width, height, frameCount: frames.length, delayMs, sourceBitmaps: bitmaps.map(b => b.fileName) };
    });
    rootNode.setExtras({ secondaryMeshes: skeleton.secondaryMeshes.length, ...(itemEffects ? { itemEffects } : {}) });

    const materialList = entries.flatMap((entry) => entry.mesh.materialList.materialList);
    const materials = await decoder.getMaterials(materialList, document);
    const gltfMesh = document.createMesh(baseName);
    const primitiveMap = new Map();
    const flipV = isLegacyItemActor(baseName);

    for (const entry of entries) {
      const mesh = entry.mesh;
      let polygonIndex = 0;

      for (const matGroup of mesh.materialGroups) {
        const materialName = mesh.materialList.materialList[matGroup.materialIndex]?.name;
        const material = materials[materialName];
        if (!material) {
          console.warn(`[Items] ${baseName} had no material link ${materialName}`);
          polygonIndex += matGroup.polygonCount;
          continue;
        }

        for (let i = 0; i < matGroup.polygonCount; i += 1) {
          const sourceIndex = mesh.indices[polygonIndex++];
          const idxArr = [sourceIndex.v1, sourceIndex.v2, sourceIndex.v3];
          const boneIndex = getSourceMeshBoneIndex(mesh, sourceIndex.v1, entry.boneIndex);
          const primitive = getOrCreateCombinedPrimitive(
            document,
            buffer,
            primitiveMap,
            gltfMesh,
            materialName,
            material,
            boneIndex,
          );
          appendTriangleToPrimitive(primitive, mesh, idxArr, boneIndex, { flipV, sourceBoneIndex: entry.boneIndex });
        }
      }
    }

    for (const primitive of primitiveMap.values()) {
      primitive.gltfPrimitive
        .setIndices(
          document
            .createAccessor()
            .setType(Accessor.Type.SCALAR)
            .setArray(new Uint16Array(primitive.indices))
            .setBuffer(primitive.accessorBuffer),
        )
        .setAttribute(
          'POSITION',
          document
            .createAccessor()
            .setType(Accessor.Type.VEC3)
            .setArray(new Float32Array(primitive.positions))
            .setBuffer(primitive.accessorBuffer),
        )
        .setAttribute(
          'NORMAL',
          document
            .createAccessor()
            .setType(Accessor.Type.VEC3)
            .setArray(new Float32Array(primitive.normals))
            .setBuffer(primitive.accessorBuffer),
        )
        .setAttribute(
          'TEXCOORD_0',
          document
            .createAccessor()
            .setType(Accessor.Type.VEC2)
            .setArray(new Float32Array(primitive.uvs))
            .setBuffer(primitive.accessorBuffer),
        )
        .setAttribute(
          'JOINTS_0',
          document
            .createAccessor()
            .setType(Accessor.Type.VEC4)
            .setArray(new Uint16Array(primitive.joints))
            .setBuffer(primitive.accessorBuffer),
        )
        .setAttribute(
          'WEIGHTS_0',
          document
            .createAccessor()
            .setType(Accessor.Type.VEC4)
            .setArray(
              new Float32Array(primitive.joints.map((_joint, index) => (index % 4 === 0 ? 1 : 0))),
            )
            .setBuffer(primitive.accessorBuffer),
        );
    }

    const animWriter = new S3DAnimationWriter(document);
    const skeletonNodes = animWriter.addNewSkeleton(skeleton);
    const skin = document.createSkin('mesh-skeleton');
    for (const node of skeletonNodes) {
      skin.addJoint(node);
    }

    for (const animationKey of Object.keys(skeleton.animations)) {
      animWriter.applyAnimationToSkeleton(skeleton, animationKey, false, false, skeletonNodes);
    }

    rootNode.setMesh(gltfMesh).setSkin(skin).addChild(skeletonNodes[0]);

    decoder.writePromises.push(async () => {
      const io = new NodeIO().registerExtensions([EXTTextureWebP, KHRMaterialsSpecular]);
      const bytes = await io.writeBinary(document);
      const diskName = `${baseName}.glb`;
      decoder.data[diskName] = bytes.buffer;
      await writeEQFile(outPath, diskName, bytes);
    });
  }

  function bakeItemPose(mesh, skeleton, boneIndex) {
    const bakeKey = `pos:${boneIndex}`;
    if (mesh.__idlequestItemPoseBakeKey === bakeKey) {
      return true;
    }

    const originalVertices = MeshExportHelper.shiftMeshVertices(mesh, skeleton, false, 'pos', 0, boneIndex, false);
    if (!originalVertices.length) {
      return false;
    }

    Object.defineProperty(mesh, '__idlequestItemPoseBakeKey', {
      value: bakeKey,
      enumerable: false,
      configurable: true,
    });
    return true;
  }

  S3DDecoder.prototype.processS3D = async function processS3DWithMaterialTextureAliases(file, skipImages = false) {
    const existingImageCount = this.images?.length ?? 0;
    await originalProcessS3D.call(this, file, skipImages);
    const sourceArchive = path.basename(file.name, path.extname(file.name)).toLowerCase();
    for (const image of (this.images ?? []).slice(existingImageCount)) {
      image.__idlequestSourceArchive = sourceArchive;
      if (this.options.embedWebP && image?.name && image?.data) {
        const diskName = image.name
          .replace(/\.bmp$/i, '.dds')
          .toLowerCase();
        await writeEQFile('textures', diskName, image.data, sourceArchive);
      }
    }

    const existingImages = new Map();
    const existingImagesByArchive = new Map();
    for (const image of this.images ?? []) {
      const stem = textureStem(image.name);
      if (!existingImages.has(stem)) existingImages.set(stem, image);
      if (image.__idlequestSourceArchive) {
        existingImagesByArchive.set(`${image.__idlequestSourceArchive}/${stem}`, image);
      }
    }

    for (const wld of this.wldFiles ?? []) {
      for (const eqMaterial of wld.materialList?.flatMap((list) => list.materialList) ?? []) {
        const [materialStem] = eqMaterial.name.toLowerCase().split(/_mdf/i);
        const bitmap = eqMaterial.bitmapInfo?.reference?.bitmapNames?.[0];
        const bitmapStem = textureStem(bitmap?.fileName || bitmap?.name);
        const materialArchive = `${eqMaterial.wld?.name?.split('.')[0] ?? sourceArchive}`.toLowerCase();
        if (materialArchive !== sourceArchive) {
          continue;
        }

        if (
          !materialStem ||
          !bitmapStem ||
          materialStem === bitmapStem ||
          existingImagesByArchive.has(`${materialArchive}/${materialStem}`)
        ) {
          continue;
        }

        const sourceImage =
          existingImagesByArchive.get(`${materialArchive}/${bitmapStem}`) ||
          existingImages.get(bitmapStem);
        if (!sourceImage) {
          continue;
        }

        const extension = path.extname(sourceImage.name) || path.extname(bitmap?.fileName ?? '') || '.bmp';
        const aliasedImage = {
          ...sourceImage,
          name: `${materialStem}${extension}`,
        };
        this.images.push(aliasedImage);
        existingImages.set(materialStem, aliasedImage);
        existingImagesByArchive.set(`${materialArchive}/${materialStem}`, aliasedImage);
        if (this.options.embedWebP && aliasedImage?.name && aliasedImage?.data) {
          const diskName = aliasedImage.name
            .replace(/\.bmp$/i, '.dds')
            .toLowerCase();
          await writeEQFile('textures', diskName, aliasedImage.data, sourceArchive);
        }
      }
    }

    debugItemArchive(this, process.env.IDLEQUEST_DEBUG_SAGE_ITEM?.toLowerCase());
  };

  S3DDecoder.prototype.exportStaticActor = async function exportStaticActorWithItemTextureVFlip(wld, mesh, name, path = 'objects') {
    const baseName = String(name ?? mesh?.name ?? '').split('_')[0].toLowerCase();
    // Static WLD equipment uses the same UV convention on both sides of
    // IT10000. DDS images are normalized during conversion too. Restricting
    // this to old model numbers put IT10646's page edges onto its covers.
    // Skeletal actors use their separate exporter; zone objects are untouched.
    if (!/^it\d+$/.test(baseName)) {
      // Preserve per-polygon solidity for placed objects just as we do for
      // terrain. The exported primitive name carries this role to the client.
      const groups = mesh.materialGroups;
      mesh.materialGroups = splitMaterialGroupsByPolygonSolidity(mesh);
      try { return await originalExportStaticActor.call(this, wld, mesh, name, path); }
      finally { mesh.materialGroups = groups; }
    }

    return withFlippedMeshV(mesh, () => originalExportStaticActor.call(this, wld, mesh, name, path));
  };

  S3DDecoder.prototype.exportModels = async function exportModelsWithCharacterStaticActors(wld, ...args) {
    const result = await originalExportModels.call(this, wld, ...args);
    let exportedStaticActors = 0;
    const sourceArchive = normalizeAssetSegment(wld?.name);

    for (const obj of wld.objects ?? []) {
      if (obj.actorType !== ActorType.STATIC) continue;
      const mesh = obj.fragments?.[0]?.reference;
      if (!mesh) continue;
      await this.exportStaticActor(wld, mesh, obj.name, 'objects');
      if (sourceArchive) {
        await this.exportStaticActor(wld, mesh, obj.name, `objects/${sourceArchive}`);
      }
      exportedStaticActors++;
    }

    if (exportedStaticActors && process.env.IDLEQUEST_DEBUG_SAGE_STATIC_ACTORS) {
      console.log(`[Models] Exported ${exportedStaticActors} static actor(s) from ${wld.name}.`);
    }

    return result;
  };

  S3DDecoder.prototype.exportSkeletalActor = async function exportSkeletalActorWithDirectMeshes(wld, skeleton, name, path = 'objects') {
    const { baseName, entries } = collectItemActorMeshes(wld, skeleton, name);
    const meshes = entries.map((entry) => entry.mesh);
    const boneEntries = entries.filter((entry) => entry.source === 'bone');
    const directEntries = entries.filter((entry) => entry.source !== 'bone');
    const hasRenderableGeometry = hasRenderableItemGeometry(entries);
    const shouldUseCombinedExport = hasRenderableGeometry && (entries.length > 1 || isLegacyItemActor(baseName) || skeleton.skeleton.some(b => b.particleCloud));

    const debugName = process.env.IDLEQUEST_DEBUG_SAGE_ITEM?.toLowerCase();
    if (debugName && (debugName === baseName || debugName === name?.toLowerCase())) {
      console.log(`[Items] ${baseName} actor entries=${entries.length} combined=${shouldUseCombinedExport}`);
      for (const entry of entries) {
        const materials = entry.mesh.materialList.materialList
          .map((material) => material.name)
          .join(', ');
        console.log(`  - ${entry.source} bone=${entry.boneIndex} mesh=${entry.mesh.name} materials=${materials}`);
      }
    }

    if (!hasRenderableGeometry) {
      if (debugName && (debugName === baseName || debugName === name?.toLowerCase())) {
        console.log(`[Items] ${baseName} skipped; no renderable material groups.`);
      }
      return;
    }

    skeleton.buildSkeletonData(false);

    if (shouldUseCombinedExport) {
      await exportCombinedItemActor(this, skeleton, name, path, entries, baseName);
      return;
    }

    let exportBoneIdx = boneEntries.at(-1)?.boneIndex ?? -1;
    if (boneEntries.length === 0 && directEntries.length > 0) {
      let bakedAll = true;
      for (const mesh of meshes) {
        bakedAll = bakeItemPose(mesh, skeleton, -1) && bakedAll;
      }
      if (bakedAll) exportBoneIdx = 0;
    }

    await this.exportSkinnedMeshes(
      meshes,
      name,
      skeleton,
      path,
      false,
      exportBoneIdx,
    );
  };

  patchedSageEquipmentExports = true;
}

function isZoneSidecar(zone, fileName, fileSet) {
  const lower = fileName.toLowerCase();
  if (!/\.(s3d|eqg|txt|eff|emt|xmi)$/.test(lower)) return false;
  if (lower === `${zone}.s3d` || lower === `${zone}.eqg`) return true;
  if (lower.startsWith(`${zone}_`)) return true;
  const numberedSidecar = lower.match(new RegExp(`^(${zone}\\d+)_`));
  if (numberedSidecar) {
    const numberedZone = numberedSidecar[1];
    return !fileSet.has(`${numberedZone}.s3d`) && !fileSet.has(`${numberedZone}.eqg`);
  }
  return false;
}

async function collectZoneFiles(eqDir, zone) {
  const files = await fs.readdir(eqDir);
  const fileSet = new Set(files.map((file) => file.toLowerCase()));
  return files
    .filter((file) => isZoneSidecar(zone, file, fileSet))
    .sort((a, b) => {
      const aMain = a.toLowerCase() === `${zone}.s3d` || a.toLowerCase() === `${zone}.eqg`;
      const bMain = b.toLowerCase() === `${zone}.s3d` || b.toLowerCase() === `${zone}.eqg`;
      return Number(aMain) - Number(bMain) || a.localeCompare(b);
    });
}

async function snapshotZoneMetadataFiles(outDir) {
  const zonesDir = path.join(outDir, 'zones');
  const snapshot = new Map();
  if (!fsSync.existsSync(zonesDir)) return snapshot;

  const entries = await fs.readdir(zonesDir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    snapshot.set(entry.name, await fs.readFile(path.join(zonesDir, entry.name)));
  }
  return snapshot;
}

async function restoreCrossZoneMetadataWrites(outDir, requestedZone, snapshot) {
  const zonesDir = path.join(outDir, 'zones');
  if (!fsSync.existsSync(zonesDir)) return;

  const requestedFileName = `${requestedZone}.json`;
  const entries = await fs.readdir(zonesDir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name === requestedFileName) continue;

    const filePath = path.join(zonesDir, entry.name);
    const previous = snapshot.get(entry.name);
    if (previous) {
      await fs.writeFile(filePath, previous);
    } else {
      await fs.unlink(filePath);
    }
  }
}

function getZoneObjectAssetCandidateKeys(zone, model) {
  const normalizedZone = normalizeAssetSegment(zone);
  const normalizedModel = normalizeAssetSegment(model);
  if (!normalizedZone || !normalizedModel || normalizedModel.includes('/')) return [normalizedModel].filter(Boolean);

  return [
    `${normalizedZone}_obj/${normalizedModel}`,
    `${normalizedZone}2_obj/${normalizedModel}`,
    `${normalizedZone}_2_obj/${normalizedModel}`,
    `${normalizedZone}_chr/${normalizedModel}`,
    `${normalizedZone}2_chr/${normalizedModel}`,
    `${normalizedZone}_2_chr/${normalizedModel}`,
    normalizedModel,
  ];
}

async function namespaceZoneMetadataObjectKeys(outDir, zone) {
  const jsonPath = path.join(outDir, 'zones', `${zone}.json`);
  if (!fsSync.existsSync(jsonPath)) return;

  const metadata = JSON.parse(await fs.readFile(jsonPath, 'utf8'));
  if (!metadata.objects || typeof metadata.objects !== 'object') return;

  const nextObjects = {};
  for (const [model, transforms] of Object.entries(metadata.objects)) {
    let outputModel = model;
    for (const candidate of getZoneObjectAssetCandidateKeys(zone, model)) {
      const candidatePath = path.join(outDir, 'objects', `${candidate}.babylon`);
      if (fsSync.existsSync(candidatePath)) {
        outputModel = candidate;
        break;
      }
    }
    nextObjects[outputModel] = [...(nextObjects[outputModel] ?? []), ...transforms];
  }

  metadata.objects = Object.fromEntries(
    Object.entries(nextObjects).sort(([a], [b]) => a.localeCompare(b)),
  );
  await fs.writeFile(jsonPath, JSON.stringify(metadata));
}

async function convertZonesWithSage(options) {
  await patchSageEquipmentExports();
  ensureBrowserGlobals();
  globalThis.sageGlobals = { canvas: createSharpCanvas() };

  const { setGlobals } = await import('sage-core/globals.js');
  const { EQFileHandle } = await import('sage-core/model/file-handle.js');

  const rootHandle = new HybridRootDirectoryHandle(options.eqDir, options.outDir);
  globalThis.gameController = {
    rootFileSystemHandle: rootHandle,
  };
  setGlobals({
    gameController: globalThis.gameController,
    canvas: globalThis.sageGlobals.canvas,
    GlobalStore: {
      actions: {
        setLoading: () => {},
        setLoadingText: (text) => console.log(`[Sage] ${text}`),
        setLoadingTitle: (text) => console.log(`[Sage] ${text}`),
      },
    },
    root: 'idlequest',
  });

  let extracted = 0;
  for (const zone of options.zones) {
    const zoneFiles = await collectZoneFiles(options.eqDir, zone);
    const hasMainArchive = zoneFiles.some((file) => {
      const lower = file.toLowerCase();
      return lower === `${zone}.s3d` || lower === `${zone}.eqg`;
    });

    if (!hasMainArchive) {
      console.warn(`[Assets] Skipping ${zone}: missing ${zone}.s3d/.eqg`);
      continue;
    }

    console.log(`[Assets] Converting ${zone}: ${zoneFiles.join(', ')}`);
    const zoneMetadataSnapshot = await snapshotZoneMetadataFiles(options.outDir);
    const inputFiles = zoneFiles.map((fileName) => new NodeFile(path.join(options.eqDir, fileName), fileName));
    const handle = new EQFileHandle(
      zone,
      inputFiles,
      rootHandle,
      { forceReload: true },
      {
        embedWebP: true,
        skipSubload: false,
        forceReload: true,
      },
    );

    await handle.initialize();
    await withQuietSageLogs(!options.verbose, () => handle.process(true));
    await restoreCrossZoneMetadataWrites(options.outDir, zone, zoneMetadataSnapshot);
    await attachCapturedLiquidBsp(options.outDir, zone);
    const sourceLights = capturedZoneLightsByZone.get(zone.toLowerCase());
    if (sourceLights) await replaceZoneLightMetadata(options.outDir, zone, sourceLights);
    await namespaceZoneMetadataObjectKeys(options.outDir, zone);
    extracted++;
  }
  if (!extracted) throw new Error('None of the selected zone archives were found in --eq-dir.');
}

async function convertSkyWithSage(options) {
  const filePath = path.join(options.eqDir, 'sky.s3d');
  if (!fsSync.existsSync(filePath)) {
    console.warn('[Sky] Skipping sky export: missing sky.s3d');
    return;
  }

  ensureBrowserGlobals();
  globalThis.sageGlobals = { canvas: createSharpCanvas() };

  const { setGlobals } = await import('sage-core/globals.js');
  const { EQFileHandle } = await import('sage-core/model/file-handle.js');

  const rootHandle = new HybridRootDirectoryHandle(options.eqDir, options.outDir);
  globalThis.gameController = {
    rootFileSystemHandle: rootHandle,
  };
  setGlobals({
    gameController: globalThis.gameController,
    canvas: globalThis.sageGlobals.canvas,
    GlobalStore: {
      actions: {
        setLoading: () => {},
        setLoadingText: (text) => console.log(`[Sage] ${text}`),
        setLoadingTitle: (text) => console.log(`[Sage] ${text}`),
      },
    },
    root: 'idlequest',
  });

  console.log('[Sky] Converting sky.s3d');
  const handle = new EQFileHandle(
    'sky',
    [new NodeFile(filePath, 'sky.s3d')],
    rootHandle,
    { forceReload: true },
    {
      embedWebP: true,
      skipSubload: false,
      forceReload: true,
    },
  );

  await handle.initialize();
  await withQuietSageLogs(!options.verbose, () => handle.process(true));
}

async function normalizeZoneMetadata(options) {
  const zonesDir = path.join(options.outDir, 'zones');
  for (const zone of options.zones) {
    const jsonPath = path.join(zonesDir, `${zone}.json`);
    if (!fsSync.existsSync(jsonPath)) continue;

    const metadata = JSON.parse(await fs.readFile(jsonPath, 'utf8'));
    for (const transforms of Object.values(metadata.objects ?? {})) {
      for (const transform of transforms) {
        if (typeof transform.x === 'number') transform.x *= -1;
      }
    }
    for (const light of metadata.lights ?? []) {
      if (typeof light.x === 'number') light.x *= -1;
    }

    const exclusionResult = excludeKnownInvalidZoneObjectPlacements(zone, metadata.objects);
    if (exclusionResult.unmatched.length > 0) {
      throw new Error(
        `[Objects] ${zone}: ${exclusionResult.unmatched.length} configured placement exclusion(s) no longer match source metadata`,
      );
    }
    metadata.objects = exclusionResult.objects;
    if (exclusionResult.removed.length > 0) {
      console.log(`[Objects] ${zone}: removed ${exclusionResult.removed.length} confirmed invalid placement(s).`);
    }

    await fs.writeFile(jsonPath, JSON.stringify(metadata));
  }
}

async function convertModelArchivesWithSage(options) {
  if (!options.modelArchives.length) return;
  const batchSize = Math.max(1, Math.floor(options.modelArchiveBatchSize));
  const batches = [];
  for (let i = 0; i < options.modelArchives.length; i += batchSize) {
    batches.push(options.modelArchives.slice(i, i + batchSize));
  }

  for (let i = 0; i < batches.length; i++) {
    await convertModelArchiveBatchWithSage(options, batches[i], i + 1, batches.length);
  }
}

async function convertModelArchiveBatchWithSage(options, modelArchives, batchNumber, totalBatches) {
  ensureBrowserGlobals();
  globalThis.sageGlobals = { canvas: createSharpCanvas() };

  const { setGlobals } = await import('sage-core/globals.js');
  const { EQFileHandle } = await import('sage-core/model/file-handle.js');

  const rootHandle = new HybridRootDirectoryHandle(options.eqDir, options.outDir);
  globalThis.gameController = {
    rootFileSystemHandle: rootHandle,
  };
  setGlobals({
    gameController: globalThis.gameController,
    canvas: globalThis.sageGlobals.canvas,
    GlobalStore: {
      actions: {
        setLoading: () => {},
        setLoadingText: (text) => console.log(`[Sage] ${text}`),
        setLoadingTitle: (text) => console.log(`[Sage] ${text}`),
      },
    },
    root: 'idlequest',
  });

  const files = [];
  for (const archive of modelArchives) {
    const baseName = archive.toLowerCase().replace(/\.s3d$/i, '');
    const fileName = `${baseName}.s3d`;
    const filePath = path.join(options.eqDir, fileName);
    if (!fsSync.existsSync(filePath)) {
      console.warn(`[Models] Skipping missing archive: ${fileName}`);
      continue;
    }
    files.push(new NodeFile(filePath, fileName));
  }

  if (!files.length) {
    console.warn('[Models] No model archives found to convert.');
    return;
  }

  const handleName = files.some((file) => file.name.toLowerCase() === 'global_chr.s3d')
    ? 'global_chr'
    : files[0].name.replace(/\.s3d$/i, '');

  const batchLabel = totalBatches > 1 ? ` (batch ${batchNumber}/${totalBatches})` : '';
  console.log(`[Models] Converting ${files.length} model archives${batchLabel}: ${files.map((file) => file.name).join(', ')}`);
  const handle = new EQFileHandle(
    handleName,
    files,
    rootHandle,
    { forceReload: true },
    {
      embedWebP: true,
      skipSubload: false,
      forceReload: true,
    },
  );

  await handle.initialize();
  await withQuietSageLogs(!options.verbose, () => handle.process(true));
}

async function convertItemArchivesWithSage(options) {
  if (!options.itemArchives.length) return;
  await patchSageEquipmentExports();
  ensureBrowserGlobals();
  globalThis.sageGlobals = { canvas: createSharpCanvas() };

  const { setGlobals } = await import('sage-core/globals.js');
  const { EQFileHandle } = await import('sage-core/model/file-handle.js');

  const rootHandle = new HybridRootDirectoryHandle(options.eqDir, options.outDir);
  globalThis.gameController = {
    rootFileSystemHandle: rootHandle,
  };
  setGlobals({
    gameController: globalThis.gameController,
    canvas: globalThis.sageGlobals.canvas,
    GlobalStore: {
      actions: {
        setLoading: () => {},
        setLoadingText: (text) => console.log(`[Sage] ${text}`),
        setLoadingTitle: (text) => console.log(`[Sage] ${text}`),
      },
    },
    root: 'idlequest',
  });

  const files = [];
  for (const archive of options.itemArchives) {
    const baseName = archive.toLowerCase().replace(/\.s3d$/i, '');
    const fileName = `${baseName}.s3d`;
    const filePath = path.join(options.eqDir, fileName);
    if (!fsSync.existsSync(filePath)) {
      console.warn(`[Items] Skipping missing archive: ${fileName}`);
      continue;
    }
    files.push(new NodeFile(filePath, fileName));
  }

  if (!files.length) {
    console.warn('[Items] No gequip item archives found to convert.');
    return;
  }

  console.log(`[Items] Converting ${files.length} item archives: ${files.map((file) => file.name).join(', ')}`);
  const handle = new EQFileHandle(
    'gequip',
    files,
    rootHandle,
    { forceReload: true },
    {
      embedWebP: true,
      skipSubload: false,
      forceReload: true,
    },
  );

  await handle.initialize();
  await withQuietSageLogs(!options.verbose, () => handle.process(true));
}

async function withQuietSageLogs(enabled, fn) {
  if (!enabled) return fn();

  const originalLog = console.log;
  const originalWarn = console.warn;
  console.log = (...args) => {
    const first = String(args[0] ?? '');
    if (first.startsWith('[Assets]') || first.startsWith('[Sage]')) originalLog(...args);
  };
  console.warn = (...args) => {
    const first = String(args[0] ?? '');
    if (first.startsWith('[Assets]') || first.startsWith('[Sage]')) originalWarn(...args);
  };

  try {
    return await fn();
  } finally {
    console.log = originalLog;
    console.warn = originalWarn;
  }
}

async function collectFiles(root, predicate) {
  const results = [];
  const walk = async (dir) => {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(fullPath);
      else if (predicate(fullPath, entry.name)) results.push(fullPath);
    }
  };
  await walk(root);
  return results;
}

async function textureBufferToSharp(buffer, sourceLabel, convertDDS2Jimp) {
  const signature = buffer.subarray(0, 4).toString('binary');

  if (buffer[0] === 0x42 && buffer[1] === 0x4d) {
    const image = await Jimp.read(buffer);
    return sharp(Buffer.from(image.bitmap.data), {
      raw: {
        width: image.bitmap.width,
        height: image.bitmap.height,
        channels: 4,
      },
    });
  }

  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    return sharp(buffer);
  }

  if (signature === 'DDS ') {
    const [decompressed, dds] = convertDDS2Jimp(new Uint8Array(buffer), path.basename(sourceLabel));
    const width = dds.mipmaps[0].width;
    const height = dds.mipmaps[0].height;
    const imageBuffer = Buffer.from(decompressed.slice(0, width * height * 4));
    return sharp(imageBuffer, {
      raw: {
        width,
        height,
        channels: 4,
      },
    }).flip();
  }

  throw new Error(`Unsupported texture format: ${sourceLabel}`);
}

async function textureFileToSharp(filePath, convertDDS2Jimp) {
  return textureBufferToSharp(await fs.readFile(filePath), filePath, convertDDS2Jimp);
}

async function convertTextureDataToWebP(data, name, convertDDS2Jimp, shaderType) {
  const sourceBuffer = Buffer.from(data);
  const image = await applyShaderAlphaToImage(
    await textureBufferToSharp(sourceBuffer, name, convertDDS2Jimp),
    shaderType,
    name,
    {
      encodeTransparentMaskAsChroma: false,
      sourceBuffer,
    },
  );
  return image.webp({ quality: 80 }).toBuffer();
}

async function convertTextureBufferToWebP(filePath, convertDDS2Jimp, shaderType) {
  const image = await applyShaderAlphaToImage(
    await textureFileToSharp(filePath, convertDDS2Jimp),
    shaderType,
    filePath,
    { encodeTransparentMaskAsChroma: false },
  );
  return image.webp({ quality: 80 }).toBuffer();
}

async function convertTextures(options) {
  const texturesRoot = path.join(options.outDir, 'textures');
  if (!fsSync.existsSync(texturesRoot)) return;

  const { convertDDS2Jimp } = await import('sage-core/util/image-processing.js');
  const shaderHintsByTextureBase = await collectMaterialTextureHints(options.outDir);
  const maskVersionPath = path.join(texturesRoot, '.webp-mask.version');
  const maskVersion = await fs.readFile(maskVersionPath, 'utf8').catch(() => '');
  const maskedTexturesNeedRefresh = maskVersion.trim() !== TEXTURE_WEBP_MASK_VERSION;
  const textureFiles = await collectFiles(texturesRoot, (_fullPath, name) =>
    /\.(dds|bmp|png)$/i.test(name)
  );

  let converted = 0;
  let sawMaskedTexture = false;
  const failures = [];
  const limit = pLimit(4);
  await Promise.all(textureFiles.map(texturePath => limit(async () => {
    const webpPath = texturePath.replace(/\.(dds|bmp|png)$/i, '.webp');
    const sourceStat = await fs.stat(texturePath);
    const base = path.basename(texturePath).replace(/\.(dds|bmp|png)$/i, '').toLowerCase();
    const shaderType = getShaderHintForTextureBase(shaderHintsByTextureBase, base, texturePath);
    if (shaderType === SAGE_SHADER_TYPE.TransparentMasked) sawMaskedTexture = true;
    const webpStat = await fs.stat(webpPath).catch(() => null);
    if (
      webpStat &&
      webpStat.mtimeMs >= sourceStat.mtimeMs &&
      (shaderType !== SAGE_SHADER_TYPE.TransparentMasked || !maskedTexturesNeedRefresh)
    ) {
      return;
    }

    try {
      const webp = await convertTextureBufferToWebP(texturePath, convertDDS2Jimp, shaderType);
      await fs.writeFile(webpPath, webp);
      converted++;
    } catch (error) {
      failures.push(`${texturePath}: ${error.message}`);
    }
  })));

  console.log(`[Textures] Converted ${converted} textures to WebP.`);
  if (failures.length) {
    const shown = failures.slice(0, 20);
    for (const failure of shown) console.warn(`[Textures] Failed ${failure}`);
    if (failures.length > shown.length) {
      console.warn(`[Textures] ${failures.length - shown.length} additional texture conversions failed.`);
    }
    throw new Error(`[Textures] ${failures.length} texture conversions failed; archives were not published.`);
  }
  if (sawMaskedTexture) {
    await fs.writeFile(maskVersionPath, `${TEXTURE_WEBP_MASK_VERSION}\n`);
  }
  const { zipped, aliased } = await zipTextureFolders(texturesRoot);
  console.log(`[Textures] Wrote ${zipped} texture zip archives.`);
  if (aliased) console.log(`[Textures] Wrote ${aliased} texture zip aliases.`);
}

async function needsUpdate(sourcePath, targetPath) {
  const source = await fs.stat(sourcePath).catch(() => null);
  const target = await fs.stat(targetPath).catch(() => null);
  return Boolean(source && (!target || target.mtimeMs < source.mtimeMs));
}

async function outputsNeedUpdate(sourcePaths, targetPaths) {
  const sources = (await Promise.all(sourcePaths.map((sourcePath) => fs.stat(sourcePath).catch(() => null))))
    .filter(Boolean);
  if (!sources.length) return false;
  const newestSource = Math.max(...sources.map((source) => source.mtimeMs));
  const targets = await Promise.all(targetPaths.map((targetPath) => fs.stat(targetPath).catch(() => null)));
  return targets.some((target) => !target || target.mtimeMs < newestSource);
}

function getBabylonValueArray(value) {
  if (Array.isArray(value)) {
    return value.map(Number);
  }

  if (ArrayBuffer.isView(value)) {
    return Array.from(value).map(Number);
  }

  if (value && typeof value === 'object') {
    const values = Object.values(value).map(Number);
    return values.every((entry) => Number.isFinite(entry)) ? values : null;
  }

  return null;
}

function getBabylonFirstKeyValues(animation) {
  const firstKey = animation?.keys?.[0];
  if (!firstKey) return null;
  return getBabylonValueArray(firstKey.value ?? firstKey.values);
}

function getBabylonItemBoneLocalPoseMatrix(sceneJson, bone) {
  const animationGroup =
    sceneJson.animationGroups?.find((group) => group.name === 'pos') ??
    sceneJson.animationGroups?.[0];
  if (!animationGroup) return null;

  let scaling = BABYLON.Vector3.One();
  let rotationQuaternion = BABYLON.Quaternion.Identity();
  let position = BABYLON.Vector3.Zero();
  let foundPose = false;

  for (const targetedAnimation of animationGroup.targetedAnimations ?? []) {
    if (targetedAnimation.targetId !== bone.name && targetedAnimation.targetId !== bone.id) {
      continue;
    }

    const values = getBabylonFirstKeyValues(targetedAnimation.animation);
    if (!values) continue;

    switch (targetedAnimation.animation?.property ?? targetedAnimation.animation?.targetProperty) {
      case 'scaling':
        if (values.length >= 3) {
          scaling = new BABYLON.Vector3(values[0], values[1], values[2]);
          foundPose = true;
        }
        break;
      case 'rotationQuaternion':
        if (values.length >= 4) {
          rotationQuaternion = new BABYLON.Quaternion(values[0], values[1], values[2], values[3]);
          foundPose = true;
        }
        break;
      case 'position':
        if (values.length >= 3) {
          position = new BABYLON.Vector3(values[0], values[1], values[2]);
          foundPose = true;
        }
        break;
      default:
        break;
    }
  }

  return foundPose ? BABYLON.Matrix.Compose(scaling, rotationQuaternion, position) : null;
}

function getBabylonItemBonePoseMatrix(sceneJson, bones, boneIndex) {
  const chain = [];
  let current = bones[boneIndex];
  while (current) {
    chain.unshift(current);
    current = current.parentBoneIndex >= 0 ? bones[current.parentBoneIndex] : null;
  }

  let poseMatrix = null;
  for (const bone of chain) {
    const localPoseMatrix = getBabylonItemBoneLocalPoseMatrix(sceneJson, bone);
    if (!localPoseMatrix) continue;
    poseMatrix = poseMatrix ? localPoseMatrix.multiply(poseMatrix) : localPoseMatrix;
  }

  return poseMatrix;
}

function bakeBabylonGeometryTransform(geometry, transform) {
  const positions = geometry.positions;
  if (!positions?.length) return false;

  for (let i = 0; i < positions.length; i += 3) {
    const point = BABYLON.Vector3.TransformCoordinates(
      new BABYLON.Vector3(positions[i], positions[i + 1], positions[i + 2]),
      transform,
    );
    positions[i] = point.x;
    positions[i + 1] = point.y;
    positions[i + 2] = point.z;
  }

  const normals = geometry.normals;
  if (normals?.length) {
    for (let i = 0; i < normals.length; i += 3) {
      const normal = BABYLON.Vector3.TransformNormal(
        new BABYLON.Vector3(normals[i], normals[i + 1], normals[i + 2]),
        transform,
      ).normalize();
      normals[i] = normal.x;
      normals[i + 1] = normal.y;
      normals[i + 2] = normal.z;
    }
  }

  const vertexCount = positions.length / 3;
  geometry.matricesIndices = Array.from({ length: vertexCount * 4 }, () => 0);
  geometry.matricesWeights = Array.from({ length: vertexCount * 4 }, (_unused, index) =>
    index % 4 === 0 ? 1 : 0,
  );

  return true;
}

function getBabylonGeometryBounds(geometries) {
  const min = [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY];
  const max = [Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY];
  let hasPositions = false;

  for (const geometry of geometries) {
    const positions = geometry.positions;
    if (!positions?.length) continue;

    hasPositions = true;
    for (let i = 0; i < positions.length; i += 3) {
      for (let axis = 0; axis < 3; axis += 1) {
        const value = positions[i + axis];
        if (value < min[axis]) min[axis] = value;
        if (value > max[axis]) max[axis] = value;
      }
    }
  }

  if (!hasPositions) return null;
  return { min, max, extents: max.map((value, index) => value - min[index]) };
}

function getReferencedBabylonGeometries(sceneJson) {
  const geometriesById = new Map(
    (sceneJson.geometries?.vertexData ?? []).map((geometry) => [geometry.id, geometry]),
  );
  const geometries = [];
  const seen = new Set();

  for (const mesh of sceneJson.meshes ?? []) {
    const geometry = geometriesById.get(mesh.geometryId ?? mesh.id);
    if (!geometry?.positions || seen.has(geometry.id)) continue;
    seen.add(geometry.id);
    geometries.push(geometry);
  }

  return geometries;
}

function transformItemEffects(sceneJson, transform) {
  const seen = new Set();
  for (const node of [...(sceneJson.transformNodes ?? []), ...(sceneJson.meshes ?? [])]) {
    const effects = node.metadata?.gltf?.extras?.itemEffects;
    if (!effects || seen.has(effects)) continue;
    seen.add(effects);
    for (const emitter of effects.emitters) {
      emitter.matrix = Array.from(BABYLON.Matrix.FromArray(emitter.matrix).multiply(transform).asArray());
    }
  }
}

function normalizeSkeletalItemGripOrigin(sceneJson) {
  const geometries = getReferencedBabylonGeometries(sceneJson);
  const bounds = getBabylonGeometryBounds(geometries);
  if (!bounds) return false;

  let dominantAxis = 0;
  for (let axis = 1; axis < 3; axis += 1) {
    if (bounds.extents[axis] > bounds.extents[dominantAxis]) {
      dominantAxis = axis;
    }
  }

  if (bounds.extents[dominantAxis] < 1) return false;

  const min = bounds.min[dominantAxis];
  const max = bounds.max[dominantAxis];
  let offset = 0;
  if (min > 0.5) {
    offset = -min;
  } else if (max < -0.5) {
    offset = -max;
  }

  if (Math.abs(offset) < 0.0001) return false;

  const translation = [0, 0, 0];
  translation[dominantAxis] = offset;
  const transform = BABYLON.Matrix.Translation(translation[0], translation[1], translation[2]);

  let normalized = false;
  for (const geometry of geometries) {
    normalized = bakeBabylonGeometryTransform(geometry, transform) || normalized;
  }

  transformItemEffects(sceneJson, transform);
  return normalized;
}

function bakeRuntimeWeaponFlipIntoSkeletalItem(sceneJson) {
  const geometries = getReferencedBabylonGeometries(sceneJson);
  if (!geometries.length) return false;

  // IdleQuest's loader has always flipped primary/offhand weapon vertices at
  // runtime. Skeletal gequip actors are already posed into hand space during
  // extraction, so pre-bake the same 180/180 basis here. Runtime's existing flip
  // then cancels out for these assets while static weapons keep the old path.
  const transform = BABYLON.Matrix.RotationX(Math.PI)
    .multiply(BABYLON.Matrix.RotationZ(Math.PI));

  let baked = false;
  for (const geometry of geometries) {
    baked = bakeBabylonGeometryTransform(geometry, transform) || baked;
  }

  transformItemEffects(sceneJson, transform);
  return baked;
}

function isIdentityBabylonMatrix(matrix) {
  return matrix.equalsWithEpsilon(BABYLON.Matrix.Identity(), 0.000001);
}

function bakeItemPosesIntoBabylonScene(sceneJson) {
  const bones = sceneJson.skeletons?.[0]?.bones ?? [];
  if (!bones.length) return false;

  const geometries = new Map(
    (sceneJson.geometries?.vertexData ?? []).map((geometry) => [geometry.id, geometry]),
  );
  const bakedGeometryIds = new Set();
  let baked = false;

  for (const mesh of sceneJson.meshes ?? []) {
    const geometry = geometries.get(mesh.geometryId ?? mesh.id);
    if (!geometry?.positions || bakedGeometryIds.has(geometry.id)) {
      continue;
    }

    baked = bakeItemSkinPose(geometry, index =>
      getBabylonItemBonePoseMatrix(sceneJson, bones, index)?.asArray()) || baked;
    bakedGeometryIds.add(geometry.id);
  }

  for (const node of [...(sceneJson.transformNodes ?? []), ...(sceneJson.meshes ?? [])]) {
    for (const emitter of node.metadata?.gltf?.extras?.itemEffects?.emitters ?? []) {
      const matrix = getBabylonItemBonePoseMatrix(sceneJson, bones, emitter.boneIndex);
      if (!matrix) throw new Error(`Missing particle attachment pose ${emitter.bone}`);
      emitter.matrix = Array.from(matrix.asArray());
    }
  }
  baked = normalizeSkeletalItemGripOrigin(sceneJson) || baked;
  baked = bakeRuntimeWeaponFlipIntoSkeletalItem(sceneJson) || baked;

  return baked;
}

function annotateZoneCollisionRoles(sceneJson) {
  for (const mesh of sceneJson.meshes ?? []) {
    const gltf = mesh.metadata?.gltf ?? {};
    const extras = gltf.extras ?? {};
    mesh.metadata = {
      ...(mesh.metadata ?? {}),
      gltf: {
        ...gltf,
        extras: {
          ...extras,
          collisionRole: extras.passThrough === true ? 'passThrough' : 'solid',
        },
      },
    };
  }
  return true;
}

async function orientObjectTransparentMaskedUvs(sceneJson) {
  const textureAttachmentVByMaterialId = await inferTextureAttachmentVByMaterialId(
    sceneJson.materials,
  );
  return orientTransparentMaskedObjectUvs(sceneJson, {
    transparentMaskedShaderType: SAGE_SHADER_TYPE.TransparentMasked,
    // Only archives with a recorded, rendered verification use the ambiguous
    // geometry override. Other archives, including Velious, stay on the
    // geometry/texture evidence path until their convention is verified.
    alwaysFlipTextureArchives: AMBIGUOUS_MASKED_UV_FLIP_ARCHIVES,
    textureAttachmentVByMaterialId,
  });
}

async function babylonConversionNeedsUpdate(glbPath, targetPath, conversionVersion) {
  if (await needsUpdate(glbPath, targetPath)) return true;
  if (!conversionVersion) return false;

  try {
    const existingScene = JSON.parse(await fs.readFile(targetPath, 'utf8'));
    return existingScene.metadata?.idlequestConversionVersion !== conversionVersion;
  } catch {
    return true;
  }
}

async function convertGlbToBabylon(
  glbPath,
  targetPath,
  postprocessScene = null,
  conversionVersion = null,
) {
  if (!(await babylonConversionNeedsUpdate(glbPath, targetPath, conversionVersion))) return false;

  const engine = new NullEngine();
  const scene = new Scene(engine);
  scene.useRightHandedSystem = true;

  try {
    const inputBuffer = await fs.readFile(glbPath);
    const dataUrl = `data:model/gltf-binary;base64,${inputBuffer.toString('base64')}`;
    await BABYLON.ImportMeshAsync(dataUrl, scene);
    const serializedScene = BABYLON.SceneSerializer.Serialize(scene);
    if (postprocessScene) {
      const postprocessed = await postprocessScene(serializedScene, { glbPath, targetPath });
      if (postprocessed && process.env.IDLEQUEST_DEBUG_ITEM_BAKE) {
        console.log(`[Babylon] Postprocessed ${path.relative(process.cwd(), targetPath)}`);
      }
    }
    if (conversionVersion) {
      serializedScene.metadata = {
        ...(serializedScene.metadata ?? {}),
        idlequestConversionVersion: conversionVersion,
      };
    }
    await fs.mkdir(path.dirname(targetPath), { recursive: true });
    await fs.writeFile(targetPath, JSON.stringify(serializedScene, null, 2));
    return true;
  } finally {
    scene.dispose();
    engine.dispose();
  }
}

function readGlbJson(inputBuffer) {
  if (inputBuffer.toString('utf8', 0, 4) !== 'glTF') return null;

  let offset = 12;
  while (offset + 8 <= inputBuffer.length) {
    const chunkLength = inputBuffer.readUInt32LE(offset);
    const chunkType = inputBuffer.toString('utf8', offset + 4, offset + 8);
    offset += 8;

    if (chunkType === 'JSON') {
      return JSON.parse(inputBuffer.subarray(offset, offset + chunkLength).toString('utf8'));
    }
    offset += chunkLength;
  }

  return null;
}

function getAnimationFrameRangesFromGlb(inputBuffer) {
  const json = readGlbJson(inputBuffer);
  if (!json?.animations?.length) return [];

  return json.animations.map((animation) => {
    let minTime = Number.POSITIVE_INFINITY;
    let maxTime = 0;

    for (const sampler of animation.samplers ?? []) {
      const inputAccessor = json.accessors?.[sampler.input];
      const min = inputAccessor?.min?.[0];
      const max = inputAccessor?.max?.[0];
      if (Number.isFinite(min)) minTime = Math.min(minTime, min);
      if (Number.isFinite(max)) maxTime = Math.max(maxTime, max);
    }

    if (!Number.isFinite(minTime)) minTime = 0;
    return {
      name: animation.name || '',
      from: Math.max(0, minTime * GLTF_ANIMATION_FPS),
      to: Math.max(0, maxTime * GLTF_ANIMATION_FPS),
    };
  });
}

function modelNameFromPath(filePath) {
  return normalizeModelName(path.basename(filePath));
}

function isRuntimeModelSelected(options, filePath) {
  if (!options.runtimeModels) return true;
  const modelName = modelNameFromPath(filePath);
  return options.runtimeModels.has(modelName) ||
    (SECONDARY_MESH_REGEX.test(modelName) && options.runtimeModels.has(modelName.slice(0, 3)));
}

async function collectGlbFiles(rootDir, predicate = () => true) {
  if (!fsSync.existsSync(rootDir)) return [];
  return collectFiles(rootDir, (fullPath, name) =>
    name.toLowerCase().endsWith('.glb') && predicate(fullPath)
  );
}

function buildSecondaryMeshCounts(glbPaths) {
  const counts = new Map();
  for (const glbPath of glbPaths) {
    const modelName = modelNameFromPath(glbPath);
    if (!SECONDARY_MESH_REGEX.test(modelName)) continue;
    const baseModel = modelName.slice(0, 3);
    counts.set(baseModel, (counts.get(baseModel) ?? 0) + 1);
  }
  return counts;
}

async function readGlbAnimationMetadata(inputBuffer, relPath) {
  const sourceAnimationRanges = getAnimationFrameRangesFromGlb(inputBuffer);
  let animationRanges = [];
  let boundingBox = null;
  const engine = new NullEngine();
  const scene = new Scene(engine);
  scene.activeCamera = new BABYLON.FreeCamera('camera', new BABYLON.Vector3(0, 0, -10), scene);
  scene.useRightHandedSystem = true;

  try {
    const dataUrl = `data:model/gltf-binary;base64,${inputBuffer.toString('base64')}`;
    const result = await BABYLON.ImportMeshAsync(dataUrl, scene);
    animationRanges = result.animationGroups.map((group, index) => {
      const sourceRange = sourceAnimationRanges[index];
      return {
        name: group.name || sourceRange?.name || '',
        from: sourceRange?.from ?? group.from,
        to: sourceRange?.to ?? group.to,
      };
    });

    const skeleton = result.skeletons[0];
    const meshes = result.meshes.filter((mesh) => mesh instanceof BABYLON.Mesh && mesh.getTotalVertices() > 0);
    if (animationRanges.length && skeleton && meshes.length) {
      const idleGroup = result.animationGroups.find((group) => group.name === 'pos') ?? result.animationGroups[0];
      meshes.forEach((mesh) => {
        mesh.computeBonesUsingShaders = false;
        mesh.skeleton = skeleton;
      });
      scene.beginAnimation(skeleton, idleGroup.from, idleGroup.from, false, 1);
      scene.render();
      scene.stopAnimation(skeleton);

      const rootMesh = BABYLON.Mesh.MergeMeshes(meshes, true, true, undefined, false, true);
      if (rootMesh) {
        const peBone = skeleton.bones.find((bone) => bone.name === 'pe');
        const yOffset = peBone?._localPosition?.y ?? 0;
        rootMesh.refreshBoundingInfo(true);
        const box = rootMesh.getBoundingInfo().boundingBox;
        const rootMin = box.minimum.asArray();
        const rootMax = box.maximum.asArray();
        const center = box.center.asArray();
        const min = rootMin.map((value, index) => value - center[index]);
        const max = rootMax.map((value, index) => value - center[index]);
        // Keep centered bounds for existing framing/picking consumers, while also
        // retaining the authored model-root relationship needed for grounding.
        boundingBox = { min, max, rootMin, rootMax, yOffset };
      }
    }
  } catch (error) {
    console.warn(`[Babylon] Unable to read animation metadata for ${relPath}: ${error.message}`);
  } finally {
    scene.dispose();
    engine.dispose();
  }

  return { animationRanges, boundingBox };
}

async function convertModelGlbToLeanBabylon(glbPath, targetPath, rootPath, secondaryMeshCounts) {
  if (!(await needsUpdate(glbPath, targetPath))) return false;

  const inputBuffer = await fs.readFile(glbPath);
  const relPath = path.relative(rootPath, glbPath);
  const { animationRanges, boundingBox } = await readGlbAnimationMetadata(inputBuffer, relPath);
  const grayPixelBuffer = Buffer.from(GRAY_PNG_BASE64, 'base64');

  const io = new NodeIO().registerExtensions([EXTTextureWebP, KHRMaterialsSpecular]);
  const document = await io.readBinary(new Uint8Array(inputBuffer));
  await document.transform(prune());

  const root = document.getRoot();
  const infoNode = root.listNodes()[0];
  if (infoNode && (animationRanges.length || boundingBox)) {
    infoNode.setExtras({
      animationRanges,
      boundingBox,
      ...(infoNode.getExtras() ?? {}),
    });
  }

  for (const animation of root.listAnimations()) {
    animation.dispose();
  }

  for (const texture of root.listTextures()) {
    texture.setImage(grayPixelBuffer);
    texture.setMimeType('image/png');
  }

  const outputBuffer = await io.writeBinary(document);
  const engine = new NullEngine();
  const scene = new Scene(engine);
  scene.activeCamera = new BABYLON.FreeCamera('camera', new BABYLON.Vector3(0, 0, -10), scene);

  try {
    const dataUrl = `data:model/gltf-binary;base64,${Buffer.from(outputBuffer).toString('base64')}`;
    await BABYLON.ImportMeshAsync(dataUrl, scene);
    const serializedScene = BABYLON.SceneSerializer.Serialize(scene);
    const modelName = modelNameFromPath(glbPath);
    const isSecondaryMesh = SECONDARY_MESH_REGEX.test(modelName);
    const realSecondaryMeshCount = isSecondaryMesh ? 0 : (secondaryMeshCounts.get(modelName.slice(0, 3)) ?? 0);
    const extras = serializedScene.transformNodes?.[0]?.metadata?.gltf?.extras;
    if (extras && extras.secondaryMeshes !== realSecondaryMeshCount) {
      extras.secondaryMeshes = realSecondaryMeshCount;
    }

    await fs.mkdir(path.dirname(targetPath), { recursive: true });
    await fs.writeFile(targetPath, JSON.stringify(serializedScene, null, 2));
    return true;
  } finally {
    scene.dispose();
    engine.dispose();
  }
}

async function gzipIfNeeded(filePath) {
  const gzPath = `${filePath}.gz`;
  if (!(await needsUpdate(filePath, gzPath))) return false;
  const zipped = await gzip(await fs.readFile(filePath), { level: 9 });
  await fs.writeFile(gzPath, zipped);
  return true;
}

async function convertBabylonAssets(options) {
  const sceneJobs = [
    {
      sourceDir: path.join(options.outDir, 'zones'),
      targetDir: path.join(options.outDir, 'zones'),
      postprocessScene: annotateZoneCollisionRoles,
    },
    {
      sourceDir: path.join(options.outDir, 'objects'),
      targetDir: path.join(options.outDir, 'objects'),
      postprocessScene: orientObjectTransparentMaskedUvs,
      conversionVersion: OBJECT_BABYLON_CONVERSION_VERSION,
    },
    {
      sourceDir: path.join(options.outDir, 'items'),
      targetDir: path.join(options.outDir, 'items'),
      postprocessScene: bakeItemPosesIntoBabylonScene,
    },
    { sourceDir: path.join(options.outDir, 'sky'), targetDir: path.join(options.outDir, 'sky') },
  ];

  let converted = 0;
  for (const job of sceneJobs) {
    const glbs = (await collectGlbFiles(job.sourceDir)).sort();
    for (const glbPath of glbs) {
      const rel = path.relative(job.sourceDir, glbPath).replace(/\.glb$/i, '.babylon');
      const targetPath = path.join(job.targetDir, rel);
      const conversionVersion=typeof job.conversionVersion==='function'
        ? job.conversionVersion(glbPath) : job.conversionVersion;
      try {
        if (await convertGlbToBabylon(
          glbPath,
          targetPath,
          job.postprocessScene,
          conversionVersion,
        )) converted++;
      } catch (error) {
        console.warn(`[Babylon] Failed ${glbPath}: ${error.message}`);
      }
    }
  }

  if (!options.skipModelRuntime) {
    const modelsDir = path.join(options.outDir, 'models');
    const babylonDir = path.join(options.outDir, 'babylon');
    const allModelGlbs = await collectGlbFiles(modelsDir);
    const modelGlbs = allModelGlbs.filter((glbPath) => isRuntimeModelSelected(options, glbPath));
    const secondaryMeshCounts = buildSecondaryMeshCounts(allModelGlbs);
    const limit = pLimit(4);
    let modelConverted = 0;
    await Promise.all(modelGlbs.map((glbPath) => limit(async () => {
      const rel = path.relative(modelsDir, glbPath).replace(/\.glb$/i, '.babylon');
      const targetPath = path.join(babylonDir, rel);
      try {
        if (await convertModelGlbToLeanBabylon(glbPath, targetPath, modelsDir, secondaryMeshCounts)) modelConverted++;
      } catch (error) {
        console.warn(`[Babylon] Failed lean model export ${glbPath}: ${error.message}`);
      }
    })));
    converted += modelConverted;
    console.log(`[Babylon] Lean-exported ${modelConverted} model GLBs into idlequest/babylon.`);
  }

  console.log(`[Babylon] Converted ${converted} GLBs.`);
}

async function writeAssetKindManifest(options) {
  const entries = {};
  const priority = {
    character: 40,
    object: 30,
    item: 20,
    sky: 10,
  };

  const addEntries = async (folderName, kind, extra = {}) => {
    const folderPath = path.join(options.outDir, folderName);
    const files = await collectFiles(folderPath, (_fullPath, name) => name.toLowerCase().endsWith('.babylon') && !name.toLowerCase().endsWith('.gpu.babylon'));
    for (const filePath of files) {
      const relativePath = path
        .relative(folderPath, filePath)
        .replace(/\\/g, '/')
        .replace(/\.babylon$/i, '')
        .toLowerCase();
      const model = relativePath;
      const relativeFolder = path.dirname(relativePath).replace(/\\/g, '/');
      const assetFolder = relativeFolder === '.'
        ? `idlequest/${folderName}`
        : `idlequest/${folderName}/${relativeFolder}`;
      const existing = entries[model];
      const entry = {
        kind,
        folder: assetFolder,
        hasBabylon: true,
        ...extra,
      };

      if (!existing || priority[kind] > priority[existing.kind]) {
        entries[model] = {
          ...entry,
          alternatives: existing ? [existing, ...(existing.alternatives ?? [])] : [],
        };
      } else {
        existing.alternatives = [...(existing.alternatives ?? []), entry];
      }
    }
  };

  await addEntries('sky', 'sky');
  await addEntries('items', 'item');
  await addEntries('objects', 'object');
  await addEntries('babylon', 'character');

  const vatDir = path.join(options.outDir, 'vat');
  for (const [model, entry] of Object.entries(entries)) {
    if (entry.kind !== 'character' && entry.kind !== 'object') continue;
    entry.hasVat = fsSync.existsSync(path.join(vatDir, `${model}.bin`)) ||
      fsSync.existsSync(path.join(vatDir, `${model}.bin.gz`)) ||
      fsSync.existsSync(path.join(vatDir, `${model}_32.bin`)) ||
      fsSync.existsSync(path.join(vatDir, `${model}_32.bin.gz`));
  }

  const manifest = {
    version: 1,
    assetVersion: LOCAL_ASSET_VERSION,
    generatedAt: new Date().toISOString(),
    models: Object.fromEntries(Object.entries(entries).sort(([a], [b]) => a.localeCompare(b))),
  };

  const outputPath = path.join(options.outDir, 'data', 'asset-kind-manifest.json');
  await fs.mkdir(path.dirname(outputPath), { recursive: true });
  await fs.writeFile(outputPath, `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`[Assets] Wrote asset-kind manifest with ${Object.keys(manifest.models).length} model(s).`);
}

function nextBabylonUniqueId(sceneJson) {
  let maxId = 0;
  const visit = (value) => {
    if (!value || typeof value !== 'object') return;
    if (Number.isFinite(value.uniqueId)) maxId = Math.max(maxId, value.uniqueId);
    for (const child of Object.values(value)) {
      if (Array.isArray(child)) child.forEach(visit);
      else if (child && typeof child === 'object') visit(child);
    }
  };
  visit(sceneJson);
  return () => ++maxId;
}

async function embedBaseHeadMeshes(options) {
  if (options.skipModelRuntime) return;

  const babylonDir = path.join(options.outDir, 'babylon');
  const headFiles = await collectFiles(babylonDir, (_fullPath, name) => /^[a-z0-9]{3}he\d{2}\.babylon$/i.test(name));
  const headsByModel = new Map();
  for (const headPath of headFiles) {
    const head = path.basename(headPath, '.babylon').toLowerCase();
    const model = head.slice(0, 3);
    if (!headsByModel.has(model)) headsByModel.set(model, []);
    headsByModel.get(model).push({
      head,
      headPath,
      variation: head.slice(5, 7),
    });
  }

  let embeddedModels = 0;
  let embeddedMeshes = 0;

  for (const [model, allHeads] of [...headsByModel.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (options.runtimeModels && !options.runtimeModels.has(model)) continue;
    const modelPath = path.join(babylonDir, `${model}.babylon`);
    if (!fsSync.existsSync(modelPath)) continue;

    const modelJson = JSON.parse(await fs.readFile(modelPath, 'utf8'));
    const modelRoot = modelJson.meshes?.find((mesh) => mesh.name === '__root__') ?? modelJson.meshes?.[0];
    if (!modelRoot) continue;

    modelJson.materials ??= [];
    modelJson.geometries ??= {};
    modelJson.geometries.vertexData ??= [];
    modelJson.meshes ??= [];

    const sourceArchives = [...new Set((modelJson.materials ?? [])
      .map(material => material.metadata?.gltf?.extras?.file).filter(Boolean))];
    const requiredParts = new Set();
    for (const archive of sourceArchives) {
      const parts = (await readSourceActorParts(options.eqDir, archive)).get(model);
      for (const part of parts ?? []) requiredParts.add(part);
    }
    const heads = selectHeadEntriesForEmbedding(allHeads);
    if (!heads.length) continue;

    const removedGeneratedHeads = removeGeneratedHeadActorMeshes(modelJson);
    const modelAlreadyHasHead = hasSubstantialModelHeadGeometry(modelJson, model);
    const headActors = [];
    for (const headEntry of heads) {
      const headJson = JSON.parse(await fs.readFile(headEntry.headPath, 'utf8'));
      const { isComposite, materialsById: headMaterialsById, meshes: headMeshes } =
        selectHeadActorMeshes(headJson, model);
      const missingMaterials = missingHeadActorMaterialNames(modelJson, model, headMeshes, headMaterialsById);
      const summary = summarizeHeadActor(model, headEntry, headJson, headMaterialsById, headMeshes, isComposite, missingMaterials);
      headActors.push({ ...headEntry, ...summary, headJson, headMaterialsById, headMeshes, missingMaterials });
    }
    const topology = classifyModelHeadTopology(model, modelJson, headActors);
    const headActorsToEmbed = selectHeadActorsForEmbedding(modelAlreadyHasHead, topology, headActors);
    const shouldSkipEmbedding = !headActorsToEmbed.length;
    if (shouldSkipEmbedding) {
      if (removedGeneratedHeads) {
        await fs.writeFile(modelPath, JSON.stringify(modelJson, null, 2));
        await fs.rm(`${modelPath}.gz`, { force: true });
      }
      continue;
    }
    // Replace only a degenerate/incomplete source head. A substantial base
    // head is variation 00; nonzero actors are embedded alongside it.
    if (!modelAlreadyHasHead && headActorsToEmbed.some((actor) => actor.variation === '00')) {
      removeModelHeadMeshes(modelJson, model);
    }

    const nextId = nextBabylonUniqueId(modelJson);
    const materialUniqueIds = new Map(
      modelJson.materials.map((material) => [material.id ?? material.name, material.uniqueId]),
    );

    const modelBones = modelJson.skeletons?.[0]?.bones?.map((bone) => bone.name).join('|') ?? '';
    let modelChanged = false;
    for (const { head, headJson, headMaterialsById, headMeshes, variation } of headActorsToEmbed) {
      const headBones = headJson.skeletons?.[0]?.bones?.map((bone) => bone.name).join('|') ?? '';
      if (!modelBones || modelBones !== headBones) {
        console.warn(`[Models] Skipping ${model} <- ${head} head embed; skeletons do not match.`);
        continue;
      }

      const headRoot = headJson.meshes?.find((mesh) => mesh.name === '__root__') ?? headJson.meshes?.[0];
      const actorMeshes = headMeshes.filter((mesh) => mesh !== headRoot);
      if (!actorMeshes.length) continue;

      const headGeometryIds = new Set(actorMeshes.map((mesh) => mesh.geometryId));
      for (const mesh of actorMeshes) {
        const material = (headJson.materials ?? []).find((entry) => entry.id === mesh.materialId);
        if (material && !materialUniqueIds.has(material.id ?? material.name)) {
          const copiedMaterial = structuredClone(material);
          copiedMaterial.uniqueId = nextId();
          modelJson.materials.push(copiedMaterial);
          materialUniqueIds.set(copiedMaterial.id ?? copiedMaterial.name, copiedMaterial.uniqueId);
        }
      }

      const geometryIdMap = new Map();
      for (const geometry of headJson.geometries?.vertexData ?? []) {
        if (!headGeometryIds.has(geometry.id)) continue;
        const newGeometry = structuredClone(geometry);
        const newId = `${model}_head${variation}_${geometry.id}`;
        newGeometry.id = newId;
        newGeometry.uniqueId = nextId();
        geometryIdMap.set(geometry.id, { id: newId, uniqueId: newGeometry.uniqueId });
        modelJson.geometries.vertexData.push(newGeometry);
      }

      for (const mesh of actorMeshes) {
        const geometry = geometryIdMap.get(mesh.geometryId);
        if (!geometry) continue;
        const copiedMesh = structuredClone(mesh);
        const materialName = headMaterialsById.get(String(mesh.materialId ?? '').toLowerCase()) ?? '';
        const materialParts = materialName.match(new RegExp(`^${model}([a-z]{2})(\\d{2})(\\d{2})$`));
        const piece = materialParts?.[1] ?? 'he';
        const textureNumber = materialParts?.[3] ?? '';
        copiedMesh.name = `${model}_head${variation}_${mesh.name}`;
        copiedMesh.id = `${model}_head${variation}_${mesh.id}`;
        copiedMesh.uniqueId = nextId();
        copiedMesh.parentId = modelRoot.uniqueId;
        copiedMesh.geometryId = geometry.id;
        copiedMesh.geometryUniqueId = geometry.uniqueId;
        copiedMesh.materialUniqueId = materialUniqueIds.get(copiedMesh.materialId) ?? copiedMesh.materialUniqueId;
        copiedMesh.skeletonId = modelJson.skeletons?.[0]?.id ?? copiedMesh.skeletonId;
        copiedMesh.metadata = {
          ...(copiedMesh.metadata ?? {}),
          gltf: {
            ...(copiedMesh.metadata?.gltf ?? {}),
            extras: {
              ...(copiedMesh.metadata?.gltf?.extras ?? {}),
              model,
              piece,
              variation,
              texNum: textureNumber,
              headActor: true,
              requiredActorPart: requiredParts.has(head),
            },
          },
        };
        modelJson.meshes.push(copiedMesh);
        embeddedMeshes++;
        modelChanged = true;
      }
    }

    if (!modelChanged) continue;
    await fs.writeFile(modelPath, JSON.stringify(modelJson, null, 2));
    await fs.rm(`${modelPath}.gz`, { force: true });
    embeddedModels++;
  }

  if (embeddedModels) {
    console.log(`[Models] Embedded ${embeddedMeshes} explicit head mesh(es) into ${embeddedModels} runtime model(s).`);
  }
}

async function tagIksarCompositeHeadMeshes(options) {
  if (options.skipModelRuntime) return;

  // Iksar base heads are made from several required submeshes. Some of those
  // materials look like alternate face variants (ikmhe01xx), but they are
  // mouth/overlay pieces and need to stay visible with the base head.
  const models = ['ikm', 'ikf'];
  const babylonDir = path.join(options.outDir, 'babylon');
  let taggedModels = 0;
  let taggedMeshes = 0;

  for (const model of models) {
    if (options.runtimeModels && !options.runtimeModels.has(model)) continue;

    const modelPath = path.join(babylonDir, `${model}.babylon`);
    if (!fsSync.existsSync(modelPath)) continue;

    const modelJson = JSON.parse(await fs.readFile(modelPath, 'utf8'));
    const materialsById = new Map(
      (modelJson.materials ?? []).map((entry) => [
        String(entry.id ?? entry.name ?? '').toLowerCase(),
        String(entry.name ?? entry.id ?? '').toLowerCase(),
      ]),
    );
    let changed = false;

    for (const mesh of modelJson.meshes ?? []) {
      const materialId = String(mesh.materialId ?? '').toLowerCase();
      const materialName = materialsById.get(materialId) ?? materialId;
      const match = materialName.match(new RegExp(`^${model}he\\d{2}(\\d{2})$`));
      if (!match) continue;

      const headActorMatch = String(mesh.name ?? '').toLowerCase().match(new RegExp(`^${model}_head(\\d{2})_`));
      const headActorVariation = headActorMatch?.[1] ?? '';

      const extras = mesh.metadata?.gltf?.extras ?? {};
      if (
        extras.model === model &&
        extras.piece === 'he' &&
        extras.variation === headActorVariation &&
        extras.texNum === match[1]
      ) {
        continue;
      }

      mesh.metadata = {
        ...(mesh.metadata ?? {}),
        gltf: {
          ...(mesh.metadata?.gltf ?? {}),
          extras: {
            ...extras,
            model,
            piece: 'he',
            variation: headActorVariation,
            texNum: match[1],
          },
        },
      };
      changed = true;
      taggedMeshes++;
    }

    if (!changed) continue;
    await fs.writeFile(modelPath, JSON.stringify(modelJson, null, 2));
    await fs.rm(`${modelPath}.gz`, { force: true });
    taggedModels++;
  }

  if (taggedModels) {
    console.log(`[Models] Tagged ${taggedMeshes} Iksar composite head mesh(es) in ${taggedModels} runtime model(s).`);
  }
}

async function embedPlayerRobeMeshes(options) {
  if (options.skipModelRuntime) return;

  const babylonDir = path.join(options.outDir, 'babylon');
  // Classic robe geometry is authored as each playable model's 01 actor. The
  // browser renders one shared base model per race/gender, so embed only the
  // cloak primitives from that actor and select them per character instance.
  // Discovering the pairs from extracted files also makes the asset data—not
  // a hand-maintained race exception—the authority for robe availability.
  const pairs = [...PLAYER_RACE_MODELS]
    .sort()
    .map((model) => ({ model, robe: `${model}01` }))
    .filter(({ model, robe }) =>
      fsSync.existsSync(path.join(babylonDir, `${model}.babylon`)) &&
      fsSync.existsSync(path.join(babylonDir, `${robe}.babylon`))
    );
  let embedded = 0;

  for (const { model, robe } of pairs) {
    if (options.runtimeModels && !options.runtimeModels.has(model)) continue;

    const modelPath = path.join(babylonDir, `${model}.babylon`);
    const robePath = path.join(babylonDir, `${robe}.babylon`);
    if (!fsSync.existsSync(modelPath) || !fsSync.existsSync(robePath)) continue;

    const modelJson = JSON.parse(await fs.readFile(modelPath, 'utf8'));
    const robeJson = JSON.parse(await fs.readFile(robePath, 'utf8'));
    const hasEmbeddedRobe = (modelJson.meshes ?? []).some((mesh) =>
      mesh.metadata?.gltf?.extras?.piece === 'cl' ||
      String(mesh.name ?? '').startsWith(`${model}_robe_`)
    );
    if (hasEmbeddedRobe) continue;

    const modelBones = modelJson.skeletons?.[0]?.bones?.map((bone) => bone.name).join('|') ?? '';
    const robeBones = robeJson.skeletons?.[0]?.bones?.map((bone) => bone.name).join('|') ?? '';
    if (!modelBones || modelBones !== robeBones) {
      console.warn(`[Models] Skipping ${model} <- ${robe} robe embed; skeletons do not match.`);
      continue;
    }

    const modelRoot = modelJson.meshes?.find((mesh) => mesh.name === '__root__') ?? modelJson.meshes?.[0];
    const robeRoot = robeJson.meshes?.find((mesh) => mesh.name === '__root__') ?? robeJson.meshes?.[0];
    if (!modelRoot || !robeRoot) continue;

    const robeMeshes = (robeJson.meshes ?? []).filter((mesh) =>
      mesh !== robeRoot &&
      mesh.name !== '__root__' &&
      mesh.geometryId &&
      String(mesh.materialId ?? '').toLowerCase().startsWith('clk')
    );
    if (!robeMeshes.length) continue;

    modelJson.materials ??= [];
    modelJson.geometries ??= {};
    modelJson.geometries.vertexData ??= [];
    modelJson.meshes ??= [];

    const nextId = nextBabylonUniqueId(modelJson);
    const materialUniqueIds = new Map(
      modelJson.materials.map((material) => [material.id ?? material.name, material.uniqueId]),
    );
    const robeGeometryIds = new Set(robeMeshes.map((mesh) => mesh.geometryId));

    for (const mesh of robeMeshes) {
      const material = (robeJson.materials ?? []).find((entry) => entry.id === mesh.materialId);
      if (material && !materialUniqueIds.has(material.id ?? material.name)) {
        const copiedMaterial = structuredClone(material);
        copiedMaterial.uniqueId = nextId();
        modelJson.materials.push(copiedMaterial);
        materialUniqueIds.set(copiedMaterial.id ?? copiedMaterial.name, copiedMaterial.uniqueId);
      }
    }

    const geometryIdMap = new Map();
    for (const geometry of robeJson.geometries?.vertexData ?? []) {
      if (!robeGeometryIds.has(geometry.id)) continue;
      const newGeometry = structuredClone(geometry);
      const newId = `${model}_robe_${geometry.id}`;
      newGeometry.id = newId;
      newGeometry.uniqueId = nextId();
      geometryIdMap.set(geometry.id, { id: newId, uniqueId: newGeometry.uniqueId });
      modelJson.geometries.vertexData.push(newGeometry);
    }

    for (const mesh of robeMeshes) {
      const geometry = geometryIdMap.get(mesh.geometryId);
      if (!geometry) continue;
      const copiedMesh = structuredClone(mesh);
      const materialName = String(copiedMesh.materialId ?? '').toLowerCase();
      const cloakMatch = materialName.match(/^clk(\d{2})(\d{2})$/);
      copiedMesh.name = `${model}_robe_${mesh.name}`;
      copiedMesh.id = `${model}_robe_${mesh.id}`;
      copiedMesh.uniqueId = nextId();
      copiedMesh.parentId = modelRoot.uniqueId;
      copiedMesh.geometryId = geometry.id;
      copiedMesh.geometryUniqueId = geometry.uniqueId;
      copiedMesh.materialUniqueId = materialUniqueIds.get(copiedMesh.materialId) ?? copiedMesh.materialUniqueId;
      copiedMesh.skeletonId = modelJson.skeletons?.[0]?.id ?? copiedMesh.skeletonId;
      copiedMesh.metadata = {
        ...(copiedMesh.metadata ?? {}),
        gltf: {
          ...(copiedMesh.metadata?.gltf ?? {}),
          extras: {
            ...(copiedMesh.metadata?.gltf?.extras ?? {}),
            model,
            piece: 'cl',
            variation: cloakMatch?.[1] ?? '',
            texNum: cloakMatch?.[2] ?? '',
          },
        },
      };
      modelJson.meshes.push(copiedMesh);
    }

    await fs.writeFile(modelPath, JSON.stringify(modelJson, null, 2));
    await fs.rm(`${modelPath}.gz`, { force: true });
    embedded++;
  }

  if (embedded) {
    console.log(`[Models] Embedded robe meshes into ${embedded} player runtime model(s).`);
  }

  const missingEmbeddedRobes = [];
  for (const { model } of pairs) {
    const modelJson = JSON.parse(await fs.readFile(path.join(babylonDir, `${model}.babylon`), 'utf8'));
    const hasRobeGeometry = (modelJson.meshes ?? []).some((mesh) =>
      mesh.metadata?.gltf?.extras?.piece === 'cl'
    );
    if (!hasRobeGeometry) missingEmbeddedRobes.push(model);
  }
  if (missingEmbeddedRobes.length) {
    throw new Error(`Extracted player robe actor(s) were not embedded: ${missingEmbeddedRobes.join(', ')}`);
  }
}

async function tagIksarTailMeshes(options) {
  if (options.skipModelRuntime) return;

  const tails = [
    { model: 'ikm', material: 'ikmlg0004' },
    { model: 'ikf', material: 'ikflg0004' },
  ];
  const babylonDir = path.join(options.outDir, 'babylon');
  let taggedModels = 0;
  let taggedMeshes = 0;

  for (const { model, material } of tails) {
    if (options.runtimeModels && !options.runtimeModels.has(model)) continue;

    const modelPath = path.join(babylonDir, `${model}.babylon`);
    if (!fsSync.existsSync(modelPath)) continue;

    const modelJson = JSON.parse(await fs.readFile(modelPath, 'utf8'));
    const materialsById = new Map(
      (modelJson.materials ?? []).map((entry) => [
        String(entry.id ?? entry.name ?? '').toLowerCase(),
        String(entry.name ?? entry.id ?? '').toLowerCase(),
      ]),
    );
    let changed = false;

    for (const mesh of modelJson.meshes ?? []) {
      const materialId = String(mesh.materialId ?? '').toLowerCase();
      const materialName = materialsById.get(materialId) ?? materialId;
      if (materialId !== material && materialName !== material) continue;

      const extras = mesh.metadata?.gltf?.extras ?? {};
      if (
        extras.model === model &&
        extras.piece === 'tail' &&
        extras.variation === '00' &&
        extras.texNum === '04'
      ) {
        continue;
      }

      mesh.metadata = {
        ...(mesh.metadata ?? {}),
        gltf: {
          ...(mesh.metadata?.gltf ?? {}),
          extras: {
            ...extras,
            model,
            piece: 'tail',
            variation: '00',
            texNum: '04',
          },
        },
      };
      changed = true;
      taggedMeshes++;
    }

    if (!changed) continue;
    await fs.writeFile(modelPath, JSON.stringify(modelJson, null, 2));
    await fs.rm(`${modelPath}.gz`, { force: true });
    taggedModels++;
  }

  if (taggedModels) {
    console.log(`[Models] Tagged ${taggedMeshes} Iksar tail mesh(es) in ${taggedModels} runtime model(s).`);
  }
}

async function gzipRuntimeAssets(options) {
  const sceneFiles = await collectFiles(options.outDir, (_fullPath, name) =>
    name.toLowerCase().endsWith('.babylon') || name.toLowerCase().endsWith('.bin')
  );
  let gzipped = 0;
  for (const file of sceneFiles) {
    if (await gzipIfNeeded(file)) gzipped++;
  }

  console.log(`[Assets] Gzipped ${gzipped} Babylon/VAT files.`);
}

function replaceModelPrefixText(text, sourceModel, targetModel) {
  const source = sourceModel.toLowerCase();
  const target = targetModel.toLowerCase();
  const escapedSource = source.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const upperSource = source.toUpperCase();
  const upperTarget = target.toUpperCase();
  const escapedUpperSource = upperSource.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return text
    .replace(new RegExp(escapedSource, 'g'), target)
    .replace(new RegExp(escapedUpperSource, 'g'), upperTarget);
}

async function copyIfExists(sourcePath, targetPath) {
  if (!fsSync.existsSync(sourcePath)) return false;
  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  await fs.copyFile(sourcePath, targetPath);
  return true;
}

async function applyRuntimeModelAliases(options) {
  if (options.skipModelRuntime) return;

  let patched = 0;
  for (const { target, source, copyBasisSidecars = true } of MODEL_RUNTIME_ALIASES) {
    if (options.runtimeModels && !options.runtimeModels.has(target)) continue;

    const babylonDir = path.join(options.outDir, 'babylon');
    const vatDir = path.join(options.outDir, 'vat');
    const sourceBabylon = path.join(babylonDir, `${source}.babylon`);
    const targetBabylon = path.join(babylonDir, `${target}.babylon`);
    if (!fsSync.existsSync(sourceBabylon)) {
      console.warn(`[Models] Runtime alias ${target} <- ${source} skipped; missing ${sourceBabylon}`);
      continue;
    }

    const text = await fs.readFile(sourceBabylon, 'utf8');
    await fs.writeFile(targetBabylon, replaceModelPrefixText(text, source, target));

    for (const suffix of ['.bin', '_32.bin', '.json']) {
      await copyIfExists(
        path.join(vatDir, `${source}${suffix}`),
        path.join(vatDir, `${target}${suffix}`),
      );
    }
    if (copyBasisSidecars) {
      for (const suffix of ['.basis', '.basis.version', '.json', '.meta.json', '.mask.bin', '.mask.bin.gz', '.mask.json']) {
        await copyIfExists(
          path.join(options.outDir, 'basis', `${source}${suffix}`),
          path.join(options.outDir, 'basis', `${target}${suffix}`),
        );
      }
    }
    patched++;
  }

  if (patched) {
    console.log(`[Models] Applied ${patched} runtime model alias repairs.`);
  }
}

function getAttachmentAnchorBone(pointBone, side) {
  const anchorPattern = side === 'r'
    ? /^(fi_r|fihandr)$/i
    : /^(fi_l|fihandl)$/i;
  let current = pointBone?.getParent?.() ?? null;
  const fallback = current;

  while (current) {
    if (anchorPattern.test(current.name)) return current;
    current = current.getParent?.() ?? null;
  }

  return fallback;
}

function getAttachmentLocalOffset(skeleton, mesh, pointName, oppositePointName) {
  const pointBone = skeleton.bones.find((bone) => bone.name === pointName);
  const oppositeBone = skeleton.bones.find((bone) => bone.name === oppositePointName);
  if (!pointBone || !oppositeBone) return null;

  const side = pointName.startsWith('l_') ? 'l' : 'r';
  const anchorBone = getAttachmentAnchorBone(pointBone, side);
  if (!anchorBone) return null;

  const pointPosition = pointBone.getAbsolutePosition(mesh);
  const oppositePosition = oppositeBone.getAbsolutePosition(mesh);
  const anchorPosition = anchorBone.getAbsolutePosition(mesh);

  const inwardAxis = oppositePosition.subtract(pointPosition);
  if (inwardAxis.lengthSquared() < 0.000001) return null;
  inwardAxis.normalize();

  const anchorDirection = anchorPosition.subtract(pointPosition);
  const inwardDistance = BABYLON.Vector3.Dot(anchorDirection, inwardAxis);
  if (inwardDistance <= 0.00001) return null;

  const worldOffset = inwardAxis.scale(inwardDistance);
  const matrices = skeleton.getTransformMatrices(mesh);
  const boneMatrix = BABYLON.Matrix.FromArray(matrices, pointBone.getIndex() * 16);
  const inverseBoneMatrix = boneMatrix.clone().invert();
  const localOffset = BABYLON.Vector3.TransformNormal(worldOffset, inverseBoneMatrix);

  return localOffset.asArray().map((value) => Math.abs(value) < 0.000001 ? 0 : Number(value.toFixed(6)));
}

function getVatAttachmentOffsets(skeleton, mesh, animationGroups) {
  const posGroup = animationGroups.find((group) => group.name === 'pos') ?? animationGroups[0];
  if (!posGroup) return null;

  skeleton.returnToRest();
  posGroup.reset();
  posGroup.start(false, 1, posGroup.from, posGroup.to);
  posGroup.pause();
  posGroup.goToFrame(posGroup.from);
  mesh.getScene().render();
  skeleton.computeAbsoluteMatrices(true);

  const offsets = {
    r_point: getAttachmentLocalOffset(skeleton, mesh, 'r_point', 'l_point'),
    l_point: getAttachmentLocalOffset(skeleton, mesh, 'l_point', 'r_point'),
  };

  posGroup.stop();

  return Object.values(offsets).some(Boolean) ? offsets : null;
}

async function bakeVatForGlb(glbPath, rootPath, outputDir) {
  const baseName = modelNameFromPath(glbPath);
  const binPath = path.join(outputDir, `${baseName}.bin`);
  const bin32Path = path.join(outputDir, `${baseName}_32.bin`);
  const jsonPath = path.join(outputDir, `${baseName}.json`);
  if (!(await outputsNeedUpdate([glbPath], [binPath, bin32Path, jsonPath]))) return false;

  const fileBuffer = await fs.readFile(glbPath);
  const sourceAnimationRanges = getAnimationFrameRangesFromGlb(fileBuffer);
  const dataUrl = `data:model/gltf-binary;base64,${fileBuffer.toString('base64')}`;
  const engine = new NullEngine();
  const scene = new Scene(engine);
  scene.activeCamera = new BABYLON.FreeCamera('camera', new BABYLON.Vector3(0, 0, -10), scene);

  try {
    const { meshes, animationGroups, skeletons } = await BABYLON.ImportMeshAsync(dataUrl, scene);
    if (!animationGroups.length || !skeletons.length) return false;

    const sourceMeshes = meshes.filter((mesh) => mesh instanceof BABYLON.Mesh && mesh.getTotalVertices() > 0);
    if (!sourceMeshes.length) return false;

    const mesh = BABYLON.Mesh.MergeMeshes(sourceMeshes, true, true, undefined, true, true);
    if (!mesh) return false;
    mesh.skeleton = skeletons[0];

    const ranges = [];
    let offset = 0;
    for (let i = 0; i < animationGroups.length; i++) {
      const animationGroup = animationGroups[i];
      const sourceRange = sourceAnimationRanges[i];
      const fromFrame = Math.floor(sourceRange?.from ?? animationGroup.from);
      const toFrame = Math.max(fromFrame, Math.floor(sourceRange?.to ?? animationGroup.to));
      const count = Math.max(1, toFrame - fromFrame + 1);
      ranges.push({ name: animationGroup.name, from: offset, to: offset + count - 1 });
      offset += count;
    }

    const skeleton = mesh.skeleton;
    const attachmentOffsets = getVatAttachmentOffsets(skeleton, mesh, animationGroups);
    const floatsPerFrame = (skeleton.bones.length + 1) * 16;
    const totalFrames = ranges.reduce((sum, range) => sum + (range.to - range.from + 1), 0);
    const vertexData16 = new Uint16Array(floatsPerFrame * totalFrames);
    const vertexData32 = new Float32Array(floatsPerFrame * totalFrames);

    let frameIdx = 0;
    for (let i = 0; i < animationGroups.length; i++) {
      const animationGroup = animationGroups[i];
      const sourceRange = sourceAnimationRanges[i];
      const fromFrame = Math.floor(sourceRange?.from ?? animationGroup.from);
      const toFrame = Math.max(fromFrame, Math.floor(sourceRange?.to ?? animationGroup.to));

      skeleton.returnToRest();
      animationGroup.reset();
      animationGroup.start(false, 1, fromFrame, toFrame);
      animationGroup.pause();

      // Classic skeleton P02 assembles a pile into a standing skeleton. Runtime
      // sit clips run standing -> seated, with the reverse for rising.
      const reverse = baseName === 'ske' && animationGroup.name.toLowerCase() === 'p02';
      for (let frame = fromFrame; frame <= toFrame; frame++) {
        animationGroup.goToFrame(reverse ? toFrame - (frame - fromFrame) : frame);
        scene.render();
        skeleton.computeAbsoluteMatrices(true);
        const matrices = skeleton.getTransformMatrices(mesh);
        const base = frameIdx * floatsPerFrame;
        for (let i = 0; i < matrices.length; i++) {
          vertexData16[base + i] = BABYLON.ToHalfFloat(matrices[i]);
          vertexData32[base + i] = matrices[i];
        }
        frameIdx++;
      }
      animationGroup.stop();
    }

    const json = { animations: ranges };
    if (attachmentOffsets) {
      json.attachmentOffsets = attachmentOffsets;
    }

    await fs.mkdir(outputDir, { recursive: true });
    await fs.writeFile(binPath, Buffer.from(vertexData16.buffer));
    await fs.writeFile(bin32Path, Buffer.from(vertexData32.buffer));
    await fs.writeFile(jsonPath, JSON.stringify(json, null, 2));
    return true;
  } finally {
    scene.dispose();
    engine.dispose();
  }
}

async function bakeVatAssets(options) {
  const outputDir = path.join(options.outDir, 'vat');
  const modelGlbs = options.skipModelRuntime
    ? []
    : await collectGlbFiles(path.join(options.outDir, 'models'), (glbPath) => isRuntimeModelSelected(options, glbPath));
  const objectGlbs = options.runtimeModels
    ? []
    : await collectGlbFiles(path.join(options.outDir, 'objects'));
  const glbs = [...modelGlbs, ...objectGlbs];
  if (!glbs.length) {
    console.warn('[VAT] No model/object GLBs found to bake.');
    return;
  }

  const limit = pLimit(4);
  let baked = 0;
  await Promise.all(glbs.map((glbPath) => limit(async () => {
    try {
      if (await bakeVatForGlb(glbPath, options.outDir, outputDir)) baked++;
    } catch (error) {
      console.warn(`[VAT] Failed ${path.relative(options.outDir, glbPath)}: ${error.message}`);
    }
  })));

  console.log(`[VAT] Baked ${baked} animated model/object GLBs into idlequest/vat.`);
}

function newestMtime(stats) {
  return Math.max(...stats.map((stat) => stat.mtimeMs));
}

async function basisOutputsCurrent(sourcePaths, basisPath, jsonPath, metadataPath, maskJsonPath, maskBinPath, versionPath) {
  const sourceStats = (await Promise.all(sourcePaths.map((sourcePath) => fs.stat(sourcePath).catch(() => null))))
    .filter(Boolean);
  if (!sourceStats.length) return true;
  const newestSource = newestMtime(sourceStats);
  const basisStat = await fs.stat(basisPath).catch(() => null);
  const jsonStat = await fs.stat(jsonPath).catch(() => null);
  const metadataStat = await fs.stat(metadataPath).catch(() => null);
  const maskJsonStat = await fs.stat(maskJsonPath).catch(() => null);
  const maskBinStat = await fs.stat(maskBinPath).catch(() => null);
  const version = await fs.readFile(versionPath, 'utf8').catch(() => '');
  return Boolean(
    basisStat &&
    jsonStat &&
    metadataStat &&
    maskJsonStat &&
    maskBinStat &&
    version.trim() === BASIS_ATLAS_VERSION &&
    basisStat.mtimeMs >= newestSource &&
    jsonStat.mtimeMs >= newestSource &&
    metadataStat.mtimeMs >= newestSource &&
    maskJsonStat.mtimeMs >= newestSource &&
    maskBinStat.mtimeMs >= newestSource
  );
}

async function runBasisu(pngPaths, outputBasisPath, options) {
  const args = [...pngPaths, '-output_file', outputBasisPath, '-tex_type', '2darray', '-max_threads', '4'];
  const result = spawnSync(basisEncoderPath(), args, {
    encoding: 'utf8',
    stdio: options.verbose ? 'inherit' : 'pipe',
  });
  if (result.status !== 0) {
    const stderr = result.stderr ? `\n${result.stderr}` : '';
    throw new Error(`basisu failed for ${path.basename(outputBasisPath)}${stderr}`);
  }
}

async function textureIsFullyTransparent(image) {
  const { data, info } = await image
    .clone()
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  for (let i = 3; i < data.length; i += info.channels) {
    if (data[i] > 8) return false;
  }
  return true;
}

async function prepareBasisMaskedTexture(image) {
  const { data, info } = await image
    .clone()
    .resize({ width: BASIS_TEXTURE_SIZE, height: BASIS_TEXTURE_SIZE, fit: 'fill', kernel: sharp.kernel.nearest })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const transparentBits = Buffer.alloc(Math.ceil((info.width * info.height) / 8));
  let transparentPixels = 0;

  for (let pixel = 0, offset = 0; pixel < info.width * info.height; pixel++, offset += info.channels) {
    if (data[offset + 3] <= 8) {
      transparentBits[pixel >> 3] |= 1 << (pixel & 7);
      transparentPixels++;
    }
    // Preserve alpha in the Basis payload so supported browsers can transcode
    // directly to a GPU-compressed alpha format. The one-bit sidecar remains a
    // compatibility fallback for devices that must decode through RGB565.
  }

  return {
    image: sharp(data, {
      raw: {
        width: info.width,
        height: info.height,
        channels: info.channels,
      },
    }),
    transparentBits,
    transparentPixels,
  };
}

function encodeBasisAlphaMasks(entries) {
  const bytesPerMask = Math.ceil((BASIS_TEXTURE_SIZE * BASIS_TEXTURE_SIZE) / 8);
  const output = Buffer.alloc(10 + entries.length * (2 + bytesPerMask));
  BASIS_MASK_MAGIC.copy(output, 0);
  output.writeUInt16LE(BASIS_TEXTURE_SIZE, 4);
  output.writeUInt16LE(BASIS_TEXTURE_SIZE, 6);
  output.writeUInt16LE(entries.length, 8);
  let offset = 10;
  for (const entry of entries) {
    output.writeUInt16LE(entry.atlasIndex, offset);
    offset += 2;
    entry.transparentBits.copy(output, offset);
    offset += bytesPerMask;
  }
  return output;
}

async function applyShaderAlphaToImage(
  image,
  shaderType,
  sourceFile,
  { encodeTransparentMaskAsChroma = false, sourceBuffer = null } = {},
) {
  if (!Number.isFinite(shaderType) || shaderType === SAGE_SHADER_TYPE.Diffuse) return image;

  if (shaderType === SAGE_SHADER_TYPE.TransparentMasked) {
    const maskSourceBuffer = sourceBuffer ?? await fs.readFile(sourceFile);
    const indexedBmp = decodeIndexedBmpWithTransparentIndex(maskSourceBuffer);
    if (indexedBmp) {
      const rgba = indexedBmp.data;
      if (encodeTransparentMaskAsChroma) {
        for (let i = 0; i < rgba.length; i += 4) {
          if (rgba[i + 3] !== 0) continue;
          // The runtime's cross-platform Basis fallback is RGB565. Encode the
          // source palette mask as a reserved chroma value, then discard it only
          // for materials explicitly tagged TransparentMasked by EQ's WLD data.
          rgba[i] = 255;
          rgba[i + 1] = 0;
          rgba[i + 2] = 255;
          rgba[i + 3] = 255;
        }
      }
      return sharp(rgba, {
        raw: {
          width: indexedBmp.width,
          height: indexedBmp.height,
          channels: 4,
        },
      });
    }
  }

  const { data, info } = await image
    .clone()
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  if (shaderType === SAGE_SHADER_TYPE.TransparentMasked) {
    const maskR = data[0];
    const maskG = data[1];
    const maskB = data[2];
    const maskA = data[3];
    for (let i = 0; i < data.length; i += info.channels) {
      if (
        data[i] === maskR &&
        data[i + 1] === maskG &&
        data[i + 2] === maskB &&
        data[i + 3] === maskA
      ) {
        data[i + 3] = 0;
      }
    }
  } else {
    const alpha = SAGE_SHADER_ALPHA.get(shaderType);
    if (!alpha) return image;
    for (let i = 3; i < data.length; i += info.channels) {
      data[i] = Math.min(data[i], alpha);
    }
  }

  return sharp(data, {
    raw: {
      width: info.width,
      height: info.height,
      channels: info.channels,
    },
  });
}

async function writeBasisAtlas(label, sourceFiles, outputDir, convertDDS2Jimp, options, shaderHintsByTextureBase, dependencyFiles = []) {
  if (!sourceFiles.length) {
    console.warn(`[Basis] No source textures for ${label}; skipping.`);
    return false;
  }

  const basisPath = path.join(outputDir, `${label}.basis`);
  const jsonPath = path.join(outputDir, `${label}.json`);
  const metadataPath = path.join(outputDir, `${label}.meta.json`);
  const maskJsonPath = path.join(outputDir, `${label}.mask.json`);
  const maskBinPath = path.join(outputDir, `${label}.mask.bin`);
  const versionPath = path.join(outputDir, `${label}.basis.version`);
  // An added source bitmap may be older than the existing output. Modification
  // times alone silently keep an incomplete atlas when its input set changes.
  const sourceSignature = createHash('sha256').update(JSON.stringify({
    sources: sourceFiles,
    preserveTransparentTextures: options.preserveTransparentTextures === true,
  })).digest('hex');
  const previousMetadata = JSON.parse(await fs.readFile(metadataPath, 'utf8').catch(() => '{}'));
  if (previousMetadata.sourceSignature === sourceSignature &&
      await basisOutputsCurrent([...sourceFiles.map(file => typeof file === 'string' ? file : file.path), ...dependencyFiles], basisPath, jsonPath, metadataPath, maskJsonPath, maskBinPath, versionPath)) {
    // Subset rebuilds return before the whole-tree gzip pass. An atlas owns
    // its runtime mask too, including repairing an absent compressed copy.
    await gzipIfNeeded(maskBinPath);
    return false;
  }

  const tempDir = path.join(process.cwd(), 'node_modules', '.cache', 'idlequest', 'basis', `${label}-${process.pid}`);
  await fs.rm(tempDir, { recursive: true, force: true });
  await fs.mkdir(tempDir, { recursive: true });

  const atlasNames = [];
  const maskedAtlasNames = [];
  const alphaMaskEntries = [];
  const pngPaths = [];
  try {
    for (const sourceEntry of sourceFiles) {
      const sourceFile = typeof sourceEntry === 'string' ? sourceEntry : sourceEntry.path;
      const sourceStem = typeof sourceEntry === 'string' ? path.basename(sourceFile).replace(/\.(dds|bmp|png)$/i, '').toLowerCase() : sourceEntry.sourceStem;
      const base = typeof sourceEntry === 'string' ? sourceStem : sourceEntry.name;
      const pngPath = path.join(tempDir, `${base}.png`);
      const shaderType = typeof sourceEntry !== 'string' && sourceEntry.shaderType !== undefined
        ? sourceEntry.shaderType
        : getShaderHintForTextureBase(shaderHintsByTextureBase, sourceStem, sourceFile, true);
      const sourceImage = await applyShaderAlphaToImage(
        await textureFileToSharp(sourceFile, convertDDS2Jimp),
        shaderType,
        sourceFile,
        { encodeTransparentMaskAsChroma: false },
      );
      if (!options.preserveTransparentTextures &&
        shaderType !== SAGE_SHADER_TYPE.TransparentMasked &&
        await textureIsFullyTransparent(sourceImage)
      ) {
        continue;
      }
      let basisImage = sourceImage;
      let transparentBits = null;
      let transparentPixels = 0;
      if (shaderType === SAGE_SHADER_TYPE.TransparentMasked) {
        const prepared = await prepareBasisMaskedTexture(sourceImage);
        basisImage = prepared.image;
        transparentBits = prepared.transparentBits;
        transparentPixels = prepared.transparentPixels;
      }
      await basisImage.resize({ width: BASIS_TEXTURE_SIZE, height: BASIS_TEXTURE_SIZE, fit: 'fill' }).png().toFile(pngPath);
      atlasNames.push(base);
      if (shaderType === SAGE_SHADER_TYPE.TransparentMasked) {
        maskedAtlasNames.push(base);
        if (transparentBits && transparentPixels > 0) {
          alphaMaskEntries.push({ atlasIndex: atlasNames.length - 1, transparentBits });
        }
      }
      pngPaths.push(pngPath);
    }

    if (!pngPaths.length) {
      console.warn(`[Basis] All source textures for ${label} were transparent; skipping.`);
      return false;
    }

    await fs.mkdir(outputDir, { recursive: true });
    await runBasisu(pngPaths, basisPath, options);
    await fs.writeFile(jsonPath, JSON.stringify(atlasNames, null, 2));
    await fs.writeFile(metadataPath, JSON.stringify({
      version: BASIS_ATLAS_VERSION,
      embeddedAlpha: true,
      width: BASIS_TEXTURE_SIZE,
      height: BASIS_TEXTURE_SIZE,
      layerCount: atlasNames.length,
      sourceSignature,
    }, null, 2));
    await fs.writeFile(maskJsonPath, JSON.stringify(maskedAtlasNames, null, 2));
    await fs.writeFile(maskBinPath, encodeBasisAlphaMasks(alphaMaskEntries));
    await gzipIfNeeded(maskBinPath);
    await fs.writeFile(versionPath, `${BASIS_ATLAS_VERSION}\n`);
    await fs.rm(path.join(outputDir, `${label}.transparent.json`), { force: true });
    return true;
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
}

async function repairBabylonMaterialSourceBitmaps(options, library) {
  const babylonDir = path.join(options.outDir, 'babylon');
  const selected = options.runtimeModels;
  const changed = [];
  let changedMaterials = 0;
  for (const file of await collectFiles(babylonDir, (_full, name) => name.endsWith('.babylon'))) {
    const model = path.basename(file, '.babylon');
    if (PLAYER_RACE_MODELS.has(model.slice(0, 3)) || (selected && !selected.has(model))) continue;
    const json = JSON.parse(await fs.readFile(file, 'utf8'));
    const count = restoreCharacterMaterialSources(model, json.materials ?? [], library);
    changedMaterials += count;
    if (count) {
      const output = JSON.stringify(json, null, 2);
      await fs.writeFile(file, output);
      await fs.writeFile(`${file}.gz`, await gzip(output));
      changed.push(model);
    }
  }
  if (changed.length) {
    console.log(`[Babylon] Restored ${changedMaterials} original material references in ${changed.length} models.`);
    // Grounding hashes cover the whole serialized model, including materials.
    return generateCharacterGrounding(options.outDir, { models: changed, write: true, workers: 4 });
  }
  return [];
}

async function createBasisAtlases(options) {
  if (options.skipModelRuntime) return;
  const texturesRoot = path.join(options.outDir, 'textures');
  const selectedPlayers = options.runtimeModels
    ? new Set([...options.runtimeModels].filter(model => PLAYER_RACE_MODELS.has(model)))
    : null;
  let armorTextures = new Map();
  if (!selectedPlayers || selectedPlayers.size > 0) {
    const { PFSArchive } = await import('sage-core/pfs/pfs.js');
    const extracted = await extractCharacterArmorTextures(options.eqDir, texturesRoot, async file => {
      const archive = new PFSArchive();
      if (!archive.openFromFile(await fs.readFile(file))) throw new Error(`Invalid armor archive: ${file}`);
      return new Map([...archive.files.keys()].map(name => [name, archive.getFile(name)]));
    }, selectedPlayers);
    armorTextures = extracted.byModel;
    console.log(`[Armor] Staged ${extracted.changed} changed Velious textures for ${armorTextures.size} player models.`);
  }
  if (!fsSync.existsSync(texturesRoot)) {
    console.warn(`[Basis] Textures folder not found: ${texturesRoot}`);
    return;
  }

  const { convertDDS2Jimp } = await import('sage-core/util/image-processing.js');
  const shaderHintsByTextureBase = await collectMaterialTextureHints(options.outDir);
  const allTextureFiles = await collectFiles(texturesRoot, (_fullPath, name) => /\.(dds|bmp|png)$/i.test(name));
  const textureFilesByName = new Map();
  const textureFilesByArchiveAndName = new Map();
  for (const filePath of allTextureFiles) {
    const baseName = path.basename(filePath).toLowerCase();
    const archiveName = path.basename(path.dirname(filePath)).toLowerCase();
    if (!textureFilesByName.has(baseName)) textureFilesByName.set(baseName, []);
    textureFilesByName.get(baseName).push(filePath);
    textureFilesByArchiveAndName.set(`${archiveName}/${baseName}`, filePath);
  }

  const selectedBaseModels = options.runtimeModels
    ? new Set([...options.runtimeModels].map((entry) => entry.slice(0, 3)))
    : null;
  const selectedModels = options.runtimeModels
    ? new Set([...options.runtimeModels].map((entry) => entry.toLowerCase()))
    : null;
  const modelTextures = new Map();
  const modelMaterials = new Map();
  const needsNpcTextures = !options.runtimeModels || [...options.runtimeModels].some(m => !PLAYER_RACE_MODELS.has(m.slice(0, 3)));
  const textureLibrary = needsNpcTextures ? await readCharacterTextureLibrary(options.eqDir) : null;
  const grounding = textureLibrary ? await repairBabylonMaterialSourceBitmaps(options, textureLibrary) : [];
  const shouldIncludeModel = (model) => {
    const normalizedModel = model.toLowerCase();
    return !selectedBaseModels || selectedBaseModels.has(normalizedModel.slice(0, 3));
  };
  const addModelTextureFile = (model, filePath, prefer = false) => {
    if (!model || !filePath) return;
    const normalizedModel = model.toLowerCase();
    if (!shouldIncludeModel(normalizedModel)) return;
    const textureBase = path.basename(filePath).replace(/\.(dds|bmp|png)$/i, '').toLowerCase();
    if (!modelTextures.has(normalizedModel)) modelTextures.set(normalizedModel, new Map());
    const filesByTexture = modelTextures.get(normalizedModel);
    if (!filesByTexture.has(textureBase) || prefer) filesByTexture.set(textureBase, filePath);
  };
  const resolveTextureFile = (textureBase, sourceArchive) => {
    if (!textureBase) return null;
    const candidates = [
      `${textureBase}.dds`,
      `${textureBase}.bmp`,
      `${textureBase}.png`,
    ];
    const normalizedArchive = sourceArchive?.toLowerCase?.() ?? '';
    if (normalizedArchive) {
      const archiveMatch = candidates
        .map((name) => textureFilesByArchiveAndName.get(`${normalizedArchive}/${name}`))
        .find(Boolean);
      if (archiveMatch) return archiveMatch;
    }
    const uniqueMatches = candidates
      .flatMap((name) => textureFilesByName.get(name) ?? []);
    return uniqueMatches.length === 1 ? uniqueMatches[0] : null;
  };
  const addModelTexture = (model, textureBase, sourceArchive) => {
    const filePath = resolveTextureFile(textureBase, sourceArchive);
    addModelTextureFile(model, filePath, Boolean(sourceArchive));
  };
  const clkTexturesByName = new Map();
  const helmTextures = [];
  const seenSharedTextures = new Set();
  for (const filePath of allTextureFiles) {
    const baseName = path.basename(filePath).toLowerCase();
    if (CLK_TEXTURE_REGEX.test(baseName)) {
      const existing = clkTexturesByName.get(baseName);
      const archiveName = path.basename(path.dirname(filePath)).toLowerCase();
      const existingArchive = existing ? path.basename(path.dirname(existing)).toLowerCase() : '';
      // The same cloak filenames are repeated across several global archives,
      // and some repetitions contain different pixels. Use the classic
      // global_chr source when available, then a stable archive-name order, so
      // atlas slices never depend on filesystem enumeration order.
      if (!existing ||
          (archiveName === 'global_chr' && existingArchive !== 'global_chr') ||
          (existingArchive !== 'global_chr' && archiveName.localeCompare(existingArchive) < 0)) {
        clkTexturesByName.set(baseName, filePath);
      }
    }
    if (HELM_TEXTURE_REGEX.test(baseName) && !seenSharedTextures.has(baseName)) {
      helmTextures.push(filePath);
      seenSharedTextures.add(baseName);
    }

    const match = baseName.match(CHAR_TEXTURE_REGEX);
    if (!match) continue;
    const model = match[1].toLowerCase();
    addModelTextureFile(model, filePath);
  }

  const babylonDir = path.join(options.outDir, 'babylon');
  if (fsSync.existsSync(babylonDir)) {
    const babylonFiles = await collectFiles(babylonDir, (_fullPath, name) => name.toLowerCase().endsWith('.babylon'));
    for (const filePath of babylonFiles) {
      const model = path.basename(filePath, '.babylon').toLowerCase();
      if (selectedModels && !selectedModels.has(model)) continue;
      let sceneJson;
      try {
        sceneJson = JSON.parse(await fs.readFile(filePath, 'utf8'));
      } catch {
        continue;
      }
      const materialTextures = [];
      for (const material of sceneJson.materials ?? []) {
        const extras = material.metadata?.gltf?.extras ?? material.extras ?? {};
        // Boundary and untextured source materials are not missing images.
        if (!material.albedoTexture && !material.diffuseTexture) continue;
        const textureBase = textureStem(extras.sourceBitmap || material.name || material.id || '');
        addModelTexture(
          model,
          textureBase,
          extras.file,
        );
        if (textureBase) materialTextures.push({ textureBase, sourceArchive: extras.file, slot: material.name.toLowerCase(), shader: Number(extras.eqShader ?? 0) });
      }
      modelMaterials.set(model, materialTextures.map(m => ({ bitmap: m.textureBase, archive: m.sourceArchive, slot: m.slot, shader: m.shader })));

      // Robe actors provide cloak pieces 01-05 while playable Erudite heads
      // provide the reusable hood geometry as clkerm06/clkerf06. Include the
      // full cloak 06 palette in the race atlas so runtime can dress that
      // same hood geometry with every equipped robe, not just the default.
      const hasRaceHood = materialTextures.some(({ textureBase }) => /^clk[a-z]{3}06$/i.test(textureBase));
      if (hasRaceHood) {
        for (let skin = 4; skin <= 10; skin++) {
          const name = `clk${String(skin).padStart(2, '0')}06`;
          // Use the same canonical source as the shared body cloak atlas.
          const file = ['dds', 'bmp', 'png'].map(ext => clkTexturesByName.get(`${name}.${ext}`)).find(Boolean);
          if (!file) throw new Error(`${model}: missing robe hood texture ${name}`);
          addModelTextureFile(model, file, true);
        }
      }
    }
  }

  const outputDir = path.join(options.outDir, 'basis');
  // Original armor archives own these names even if a previous export left a
  // merged copy elsewhere in textures/. Do not depend on directory ordering.
  for (const [model, textures] of armorTextures) {
    for (const file of textures.values()) addModelTextureFile(model, file, true);
  }
  const sortByBaseName = (files) => files.sort((a, b) => path.basename(a).localeCompare(path.basename(b), undefined, { numeric: true }));
  let written = 0;

  const clkTextures = [...clkTexturesByName.values()];
  if (await writeBasisAtlas('clk', sortByBaseName(clkTextures), outputDir, convertDDS2Jimp, options, shaderHintsByTextureBase)) written++;
  if (await writeBasisAtlas('helm', sortByBaseName(helmTextures), outputDir, convertDDS2Jimp, options, shaderHintsByTextureBase)) written++;

  const limit = pLimit(4);
  // Texture folders also contain object/obsolete prefixes (e.g. rhp) with no
  // character model. Only runtime characters require a character source catalog.
  const runtimeAtlasModels = new Set([...modelMaterials.keys()].flatMap(model => [model, model.slice(0, 3)]));
  await Promise.all([...modelTextures.entries()].filter(([model]) => runtimeAtlasModels.has(model)).map(([model, filesByTexture]) => limit(async () => {
    try {
      const files = [...filesByTexture.values()];
      const babylonDependency = path.join(babylonDir, `${model}.babylon`);
      const dependencyFiles = fsSync.existsSync(babylonDependency) ? [babylonDependency] : [];
      if (!PLAYER_RACE_MODELS.has(model.slice(0, 3))) {
        const { additions, sources } = await buildCharacterTextureSources(model, files, allTextureFiles, options.eqDir, textureLibrary, [...modelMaterials.entries()].filter(([key]) => key === model || key.startsWith(`${model}he`)).flatMap(([, entries]) => entries));
        const sourcesPath = path.join(outputDir, `${model}.sources.json`);
        const serialized = JSON.stringify(sources, null, 2);
        await fs.mkdir(outputDir, { recursive: true });
        if (await fs.readFile(sourcesPath, 'utf8').catch(() => '') !== serialized) {
          await fs.writeFile(sourcesPath, serialized);
        }
        dependencyFiles.push(sourcesPath);
        const rawEntries = [...sortByBaseName(files), ...additions].map(file => typeof file === 'string'
          ? { path: file, name: textureStem(path.basename(file)), sourceStem: textureStem(path.basename(file)), shaderType: 0 }
          : { shaderType: 0, ...file });
        if (await writeBasisAtlas(model, rawEntries, outputDir, convertDDS2Jimp, { ...options, preserveTransparentTextures: true }, shaderHintsByTextureBase, dependencyFiles)) written++;
        const atlas = JSON.parse(await fs.readFile(path.join(outputDir, `${model}.json`), 'utf8'));
        const errors = validateCharacterTextureCatalog(model, sources, atlas, []);
        if (errors.length) throw new Error(errors.join('; '));
      } else {
        if (await writeBasisAtlas(model, sortByBaseName(files), outputDir, convertDDS2Jimp, options, shaderHintsByTextureBase, dependencyFiles)) written++;
        assertArmorAtlasCoverage(model, armorTextures.get(model) ?? new Map(), JSON.parse(await fs.readFile(path.join(outputDir, `${model}.json`), 'utf8')));
      }
    } catch (error) {
      throw new Error(`[Basis] Failed ${model}: ${error.message}`, { cause: error });
    }
  })));

  if (!options.runtimeModels) {
    const validation = await validateCharacterTextureAssets(options.outDir);
    if (validation.errors.length) throw new Error(validation.errors.join('\n'));
  }
  console.log(`[Basis] Wrote ${written} Basis texture atlases into idlequest/basis.`);
  return grounding;
}

function sceneRenderMeshes(sceneJson) {
  return (sceneJson?.meshes ?? []).filter((mesh) => mesh?.name !== '__root__' && mesh?.geometryId);
}

function sceneModelMaterialPieces(sceneJson, model) {
  const materialsById = materialNameMap(sceneJson);
  const pieces = new Set();
  for (const mesh of sceneRenderMeshes(sceneJson)) {
    const materialName = meshMaterialName(mesh, materialsById);
    const match = materialName.match(new RegExp(`^${model}([a-z]{2})\\d{4}$`, 'i'));
    if (match) pieces.add(match[1].toLowerCase());
  }
  return pieces;
}

function hasHumanoidEquipmentMaterialTopology(sceneJson, model) {
  const pieces = sceneModelMaterialPieces(sceneJson, model);
  return [...HUMANOID_EQUIPMENT_MATERIAL_PIECES].every((piece) => pieces.has(piece));
}

function materialNamesForMeshes(meshes, materialsById) {
  return new Set(
    (meshes ?? [])
      .map((mesh) => meshMaterialName(mesh, materialsById))
      .filter(Boolean),
  );
}

function materialSetIsSubset(candidateSet, containingSet) {
  if (!candidateSet.size) return false;
  for (const materialName of candidateSet) {
    if (!containingSet.has(materialName)) return false;
  }
  return true;
}

function summarizeHeadActor(model, headEntry, headJson, headMaterialsById, headMeshes, isComposite, missingMaterials) {
  const materialNames = materialNamesForMeshes(headMeshes, headMaterialsById);
  const hasModelHeadMaterials = [...materialNames].some((materialName) => modelHeadMaterialName(model, materialName));
  const hasNonModelMaterials = [...materialNames].some((materialName) => !modelMaterialName(model, materialName));
  return {
    actor: headEntry.head,
    variation: headEntry.variation,
    meshCount: headMeshes.length,
    materialNames,
    isComposite,
    hasModelHeadMaterials,
    hasNonModelMaterials,
    missingMaterials,
  };
}

function classifyModelHeadTopology(model, modelJson, headActors) {
  const modelHasRuntimeFile = Boolean(modelJson);
  const baseHasHeadGeometry = modelHasRuntimeFile && hasSubstantialModelHeadGeometry(modelJson, model);
  const baseHeadMaterials = modelHasRuntimeFile
    ? modelHeadMaterialNames(modelJson, model, false)
    : new Set();
  const hasHumanoidEquipmentPieces = modelHasRuntimeFile &&
    hasHumanoidEquipmentMaterialTopology(modelJson, model);
  const renderMeshCount = modelHasRuntimeFile ? sceneRenderMeshes(modelJson).length : 0;
  const nonZeroActors = headActors.filter((actor) => actor.variation !== '00' && actor.meshCount > 0);
  const nonZeroActorMaterialsAreBaseHeadSubsets = nonZeroActors.length > 0 && nonZeroActors.every((actor) =>
    materialSetIsSubset(actor.materialNames, baseHeadMaterials)
  );

  if (!modelHasRuntimeFile && headActors.some((actor) => actor.meshCount > 0)) {
    return {
      kind: 'completeVariantActor',
      reason: 'no-base-runtime-model-with-complete-he-actors',
      baseHasHeadGeometry,
      hasHumanoidEquipmentPieces,
      renderMeshCount,
    };
  }

  if (baseHasHeadGeometry && hasHumanoidEquipmentPieces && nonZeroActorMaterialsAreBaseHeadSubsets) {
    return {
      kind: 'humanoidEquipmentHead',
      reason: 'base-humanoid-actor-already-contains-head-and-armor-materials',
      baseHasHeadGeometry,
      hasHumanoidEquipmentPieces,
      renderMeshCount,
    };
  }

  if (headActors.some((actor) => actor.isComposite || actor.hasNonModelMaterials)) {
    return {
      kind: 'compositeActorVariant',
      reason: 'referenced-he-actors-contain-composite-or-nonstandard-materials',
      baseHasHeadGeometry,
      hasHumanoidEquipmentPieces,
      renderMeshCount,
    };
  }

  if (baseHasHeadGeometry && nonZeroActors.some((actor) =>
    materialSetIsSubset(actor.materialNames, baseHeadMaterials)
  )) {
    return {
      kind: 'duplicateMaterialGeometryVariant',
      reason: 'variant-actor-changes-geometry-while-reusing-base-head-materials',
      baseHasHeadGeometry,
      hasHumanoidEquipmentPieces,
      renderMeshCount,
    };
  }

  if (headActors.some((actor) => actor.meshCount > 0)) {
    return {
      kind: 'embeddedActorVariant',
      reason: 'authored-he-actor-geometry-selects-npc-appearance',
      baseHasHeadGeometry,
      hasHumanoidEquipmentPieces,
      renderMeshCount,
    };
  }

  return {
    kind: 'baseModelOnly',
    reason: 'no-authored-he-actor-geometry',
    baseHasHeadGeometry,
    hasHumanoidEquipmentPieces,
    renderMeshCount,
  };
}

function shouldEmbedHeadActorsForTopology(topology) {
  return [
    'embeddedActorVariant',
    'compositeActorVariant',
    'duplicateMaterialGeometryVariant',
  ].includes(topology?.kind);
}

async function loadSceneJsonIfExists(filePath) {
  try {
    return JSON.parse(await fs.readFile(filePath, 'utf8'));
  } catch {
    return null;
  }
}

async function loadHeadActorSummariesForModel(babylonDir, model, availableModelFiles) {
  const summaries = [];
  for (const actorName of [...availableModelFiles].filter((entry) =>
    entry.startsWith(`${model}he`) && /^\w{3}he\d{2}$/.test(entry)
  ).sort()) {
    const variation = actorName.slice(5, 7);
    const headPath = path.join(babylonDir, `${actorName}.babylon`);
    const headJson = await loadSceneJsonIfExists(headPath);
    if (!headJson) continue;
    const headEntry = { head: actorName, headPath, variation };
    const { isComposite, materialsById: headMaterialsById, meshes: headMeshes } =
      selectHeadActorMeshes(headJson, model);
    const summary = summarizeHeadActor(
      model,
      headEntry,
      headJson,
      headMaterialsById,
      headMeshes,
      isComposite,
      new Set(),
    );
    summaries.push({
      ...summary,
      materialNames: [...summary.materialNames].sort(),
    });
  }
  return summaries;
}

async function stageAudio(options) {
  if (!options.skipMusic) {
    if (options.soundFont || fsSync.existsSync(path.join(options.outDir, 'music-midi', 'eq-awe32.sf2'))) {
      await stageMidiMusic(options.eqDir, options.outDir, options.soundFont);
    } else {
      console.log('[Music] No SoundFont supplied. Use --soundfont to stage XMI music.');
    }
  }

  const soundsOut = path.join(options.outDir, 'sounds_extracted');
  await fs.mkdir(soundsOut, { recursive: true });
  const { PFSArchive } = await import('sage-core/pfs/pfs.js');
  const archiveNames = (await fs.readdir(options.eqDir))
    .filter(name => /^snd[1-9]\.pfs$/i.test(name))
    .sort()
    .reverse();
  if (!archiveNames.length) console.warn('[Audio] No classic sound archives (snd1.pfs through snd9.pfs) found.');

  let extracted = 0;
  // Lantern overwrites duplicate names with the higher-numbered archive.
  // Read those archives first so existing files can still be reused on reruns.
  for (const archiveName of archiveNames) {
    const archivePath = path.join(options.eqDir, archiveName);
    const archive = new PFSArchive();
    if (!archive.openFromFile(await fs.readFile(archivePath))) {
      throw new Error(`Invalid sound archive: ${archivePath}`);
    }

    for (const name of archive.files.keys()) {
      if (!/\.wav$/i.test(name)) continue;
      if (path.posix.basename(name) !== name || path.win32.basename(name) !== name) {
        throw new Error(`Invalid WAV filename in ${archiveName}: ${name}`);
      }
      const target = path.join(soundsOut, name.toLowerCase());
      if (!fsSync.existsSync(target)) {
        await fs.writeFile(target, archive.getFile(name));
        extracted++;
      }
    }
  }
  console.log(`[Audio] Extracted ${extracted} WAV files from ${archiveNames.length} sound archives.`);

  let copied = 0;
  const rootMp3s = await collectFiles(options.eqDir, (fullPath, name) =>
    path.dirname(fullPath) === options.eqDir && name.toLowerCase().endsWith('.mp3')
  );
  for (const mp3 of rootMp3s) {
    const target = path.join(soundsOut, path.basename(mp3).toLowerCase());
    if (!(await fs.stat(target).catch(() => null))) {
      await fs.copyFile(mp3, target);
      copied++;
    }
  }

  console.log(`[Audio] Copied ${copied} source audio files.`);

  const ffmpeg = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' });
  if (ffmpeg.status !== 0) {
    console.warn('[Audio] ffmpeg not available; leaving WAV files unconverted.');
    return;
  }

  const stagedWavs = await collectFiles(soundsOut, (_fullPath, name) => name.toLowerCase().endsWith('.wav'));
  let converted = 0;
  for (const wav of stagedWavs) {
    const mp3 = wav.replace(/\.wav$/i, '.mp3');
    if (!(await needsUpdate(wav, mp3))) continue;
    const result = spawnSync('ffmpeg', ['-y', '-i', wav, '-q:a', '2', mp3], { stdio: 'ignore' });
    if (result.status === 0) {
      converted++;
    } else {
      console.warn(`[Audio] Failed to convert ${wav}`);
    }
  }

  console.log(`[Audio] Converted ${converted} WAV files to MP3.`);
  await stageAudioAliases(soundsOut);
}

async function stageAudioAliases(soundsOut) {
  let copied = 0;
  let current = 0;
  const missing = [];

  for (const [targetName, sourceName] of Object.entries(LOCAL_AUDIO_ALIASES)) {
    const sourcePath = path.join(soundsOut, sourceName);
    const targetPath = path.join(soundsOut, targetName);
    if (!fsSync.existsSync(sourcePath)) {
      missing.push(`${targetName} <- ${sourceName}`);
      continue;
    }

    if (await needsUpdate(sourcePath, targetPath)) {
      await fs.copyFile(sourcePath, targetPath);
      copied++;
    } else {
      current++;
    }
  }

  console.log(`[Audio] Created ${copied} local alias MP3 files (${current} already current).`);
  if (missing.length) {
    console.warn(`[Audio] Missing alias source files: ${missing.join(', ')}`);
  }
}

async function writeVersion(outDir) {
  await fs.mkdir(outDir, { recursive: true });
  await fs.writeFile(path.join(outDir, 'version.txt'), `${LOCAL_ASSET_VERSION}\n`);
}

async function main() {
  ensureBrowserGlobals();
  const options = parseArgs(process.argv.slice(2));
  if (options.playerHeadsOnly) {
    options.runtimeModels ??= PLAYER_RACE_MODELS;
    for (const model of options.runtimeModels) {
      if (!PLAYER_RACE_MODELS.has(model)) throw new Error('Expected a playable model: ' + model);
    }
    await embedBaseHeadMeshes(options);
    await tagIksarCompositeHeadMeshes(options);
    await createBasisAtlases(options);
    await validatePlayerHelmetEmbeds(options.outDir);
    const grounding = await generateCharacterGrounding(options.outDir, {
      models: options.runtimeModels, write: true, workers: 4,
    });

    console.log('[Models] Player head assets staged. Release version unchanged.');
    return;
  }
  if (options.skeletonRuntimeOnly) {
    // SKE borrows its melee/social clips from ELM. Extract native overrides
    // into an isolated workspace so the archive cannot replace other models.
    const stage = await fs.mkdtemp(path.join(os.tmpdir(), 'idlequest-skeleton-'));
    try {
      const local = { ...options, outDir: stage, modelArchives: ['global_chr'], runtimeModels: new Set(['ske']) };
      await fs.access(path.join(options.eqDir, 'global_chr.s3d'));
      await fs.mkdir(path.join(stage, 'models'), { recursive: true });
      await fs.copyFile(path.join(options.outDir, 'models/elm.glb'), path.join(stage, 'models/elm.glb'));
      await patchSageEquipmentExports();
      await convertModelArchivesWithSage(local);
      const glb = path.join(stage, 'models/ske.glb');
      await bakeVatForGlb(glb, stage, path.join(stage, 'vat'));
      const clips = JSON.parse(await fs.readFile(path.join(stage, 'vat/ske.json'), 'utf8')).animations;
      for (const code of ['p01','p02','d05','l01','l02','c01','c05','c08']) {
        if (!clips.some(clip => clip.name === code && clip.to > clip.from)) throw new Error('Missing skeleton animation ' + code);
      }
      // The staging root includes the existing appearance family/atlas and
      // attachments. Re-measure its shipped mesh against the corrected VAT.
      await fs.mkdir(path.join(stage, 'babylon'), { recursive: true });
      await fs.copyFile(path.join(options.outDir, 'babylon/ske.babylon'), path.join(stage, 'babylon/ske.babylon'));
      await generateCharacterGrounding(stage, { models: ['ske'], write: true, workers: 1 });
      for (const name of ['ske.bin', 'ske_32.bin']) await gzipIfNeeded(path.join(stage, 'vat', name));
      for (const file of ['models/ske.glb','vat/ske.json','vat/ske.bin','vat/ske.bin.gz',
        'vat/ske_32.bin','vat/ske_32.bin.gz','babylon/ske.babylon','babylon/ske.babylon.gz']) {
        const target = path.join(options.outDir, file);
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.copyFile(path.join(stage, file), target);
      }
    } finally {
      await fs.rm(stage, { recursive: true, force: true });
    }
    console.log('[Skeleton] Native poses and shared clips staged. Release version unchanged.');
    return;
  }
  if (options.texturesOnly) {
    await fs.access(path.join(options.outDir, 'textures'));
    await convertTextures(options);
    console.log("[Textures] Local texture rebuild complete; cache/release versions were not changed.");
    return;
  }
  if (options.skyOnly) {
    // A requested subset rebuild must not report success using stale output.
    await fs.access(path.join(options.eqDir, 'sky.s3d'));
    await patchSageEquipmentExports();
    await convertSkyWithSage(options);
    const glbs = await collectGlbFiles(path.join(options.outDir, 'sky'));
    const limit = pLimit(4);
    await Promise.all(glbs.map(glb => limit(async () => {
      const target = glb.replace(/\.glb$/i, '.babylon');
      await convertGlbToBabylon(glb, target);
      await gzipIfNeeded(target);
    })));
    console.log(`[Sky] Rebuilt ${glbs.length} local assets; cache/release versions were not changed.`);
    return;
  }
  if (options.staticObjectManifest) {
    await patchSageEquipmentExports();
    const { S3DDecoder } = await import('sage-core/s3d/s3d-decoder.js');
    const { ActorType } = await import('sage-core/s3d/animation/actor.js');
    const { setGlobals } = await import('sage-core/globals.js');
    globalThis.gameController = {
      rootFileSystemHandle: new HybridRootDirectoryHandle(options.eqDir, options.outDir),
    };
    setGlobals({ gameController: globalThis.gameController, root: 'idlequest' });
    console.log(`[Objects] Rebuilding manifest ${options.staticObjectManifest} into ${options.outDir}`);
    await rebuildStaticObjects(options, {
      createDecoder: () => new S3DDecoder(null, { embedWebP: true }),
      staticActorType: ActorType.STATIC,
      readArchive: (decoder, file) => withQuietSageLogs(!options.verbose, () => decoder.processS3D(new NodeFile(file))),
      exportActor: (decoder, ...args) => decoder.exportStaticActor(...args),
      convert: (source, target) => convertGlbToBabylon(source, target, orientObjectTransparentMaskedUvs, OBJECT_BABYLON_CONVERSION_VERSION),
      gzip: gzipIfNeeded,
      limit: pLimit(4),
    });
    console.log('[Objects] Local subset rebuild complete. Cache/release versions were not changed.');
    return;
  }
  console.log(`[Assets] EQ source: ${options.eqDir}`);
  console.log(`[Assets] Output: ${options.outDir}`);
  console.log(`[Assets] Expansion: ${options.expansion}`);
  console.log(`[Assets] Local extraction version: ${LOCAL_ASSET_VERSION}`);
  console.log(`[Assets] Zones: ${options.zones.join(', ')}`);
  if (!options.skipModelArchives) {
    console.log(`[Assets] Model archives: ${options.modelArchives.join(', ')}`);
  }
  if (!options.skipItemArchives) {
    console.log(`[Assets] Item archives: ${options.itemArchives.join(', ') || '(none found)'}`);
  }

  if (options.basisOnly) {
    await createBasisAtlases(options);

    await writeAssetKindManifest(options);
    await writeVersion(options.outDir);
    console.log('[Assets] Basis atlas staging complete.');
    return;
  }

  await addNpcModelArchiveDependencies(options);

  if (!options.skipSage) {
    await patchSageEquipmentExports();
    if (!options.skipModelArchives) await convertModelArchivesWithSage(options);
    if (!options.skipZones) {
      await convertZonesWithSage(options);
      await normalizeZoneMetadata(options);
    }
    if (!options.skipSky) await convertSkyWithSage(options);
    if (!options.skipItemArchives) await convertItemArchivesWithSage(options);
  }
  if (!options.skipBabylon) await convertBabylonAssets(options);
  await embedBaseHeadMeshes(options);
  await tagIksarCompositeHeadMeshes(options);
  await embedPlayerRobeMeshes(options);
  await tagIksarTailMeshes(options);
  if (!options.skipTextures) await convertTextures(options);
  if (!options.skipModelRuntime) {
    await bakeVatAssets(options);
    await applyRuntimeModelAliases(options);
    await embedBaseHeadMeshes(options);
    await tagIksarCompositeHeadMeshes(options);
    await embedPlayerRobeMeshes(options);
    await tagIksarTailMeshes(options);
    await createBasisAtlases(options);
    await validatePlayerHelmetEmbeds(options.outDir, options.runtimeModels);
    // Measure the final composed/aliased runtime mesh, not the intermediate GLB.
    // A missing or malformed skin/VAT must fail the asset build, not silently
    // publish a static-bounds fallback for an animated character.
    const grounding = await generateCharacterGrounding(options.outDir, {
      models: options.runtimeModels, write: true, workers: 4,
    });
    console.log(`[Grounding] Validated ${grounding.length} models; updated ${grounding.filter(entry => entry.changed).length}.`);
  }
  await writeAssetKindManifest(options);
  if (!options.skipZones || fsSync.existsSync(path.join(options.outDir, 'data', 'objectPaths.json'))) {
    assertObjectPathManifest(options.outDir);
  }
  await gzipRuntimeAssets(options);
  if (!options.skipAudio) await stageAudio(options);
  await writeVersion(options.outDir);

  console.log('[Assets] Asset staging complete.');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
