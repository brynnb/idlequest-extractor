#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

const OBJECT_PATH_MANIFEST = path.join('data', 'objectPaths.json');

function isSafeAssetFolder(value) {
  return typeof value === 'string'
    && value.length > 0
    && !path.isAbsolute(value)
    && !value.split(/[\\/]+/).includes('..');
}

export function validateObjectPathManifest(assetsDir) {
  const manifestPath = path.join(assetsDir, OBJECT_PATH_MANIFEST);
  if (!fs.existsSync(manifestPath)) {
    return [`missing object-path manifest: ${manifestPath}`];
  }

  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (error) {
    return [`invalid object-path manifest ${manifestPath}: ${error instanceof Error ? error.message : String(error)}`];
  }

  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return [`object-path manifest ${manifestPath} must contain a JSON object`];
  }

  const failures = [];
  const entries = Object.entries(manifest);
  if (entries.length === 0) failures.push(`object-path manifest ${manifestPath} is empty`);

  for (const [model, folder] of entries) {
    if (!model.trim()) {
      failures.push(`object-path manifest ${manifestPath} contains an empty model name`);
      continue;
    }
    if (!isSafeAssetFolder(folder)) {
      failures.push(`${model}: invalid object asset folder ${JSON.stringify(folder)}`);
    }
  }

  return failures;
}

export function assertObjectPathManifest(assetsDir) {
  const failures = validateObjectPathManifest(assetsDir);
  if (failures.length > 0) {
    throw new Error(`Object-path manifest validation failed:\n${failures.map((failure) => `  ${failure}`).join('\n')}`);
  }
}

const isMain = path.basename(process.argv[1] ?? '') === 'validate-object-path-manifest.mjs';
if (isMain) {
  const assetsDir = path.resolve(process.argv[2] ?? 'idlequest_assets/idlequest');
  try {
    assertObjectPathManifest(assetsDir);
    console.log(`[ObjectPaths] Manifest is valid in ${assetsDir}.`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
