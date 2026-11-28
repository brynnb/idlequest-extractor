import fs from 'node:fs/promises';
import path from 'node:path';

const finiteNumber = (value) => {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
};

const serializeColor = (color) => {
  const r = finiteNumber(color?.r);
  const g = finiteNumber(color?.g);
  const b = finiteNumber(color?.b);
  return r === null || g === null || b === null ? null : { r, g, b };
};

const currentValue = (values, currentFrame) => (
  values[currentFrame] ?? values[0] ?? null
);

export function serializeSageZoneLights(lightWld) {
  return (lightWld?.lights ?? []).map((light) => {
    const [sourceX = 0, sourceY = 0, sourceZ = 0] = light.position ?? [];
    const lightSource = light.reference?.lightSource;
    const colors = (lightSource?.colors ?? []).map(serializeColor).filter(Boolean);
    const lightLevels = (lightSource?.lightLevels ?? [])
      .map(finiteNumber)
      .filter((value) => value !== null);
    const currentFrame = Math.max(0, Math.trunc(finiteNumber(lightSource?.currentFrame) ?? 0));
    const color = currentValue(colors, currentFrame) ?? { r: 1, g: 1, b: 1 };
    const intensity = currentValue(lightLevels, currentFrame);
    const frameCount = Math.max(
      1,
      Math.trunc(finiteNumber(lightSource?.frameCount) ?? 0),
      colors.length,
      lightLevels.length,
    );
    const record = {
      x: finiteNumber(sourceX) ?? 0,
      y: finiteNumber(sourceZ) ?? 0,
      z: finiteNumber(sourceY) ?? 0,
      radius: finiteNumber(light.radius) ?? 0,
      ...color,
    };

    if (intensity !== null) record.intensity = intensity;
    if (frameCount > 1 || colors.length > 1 || lightLevels.length > 1) {
      record.animation = {
        frameCount,
        currentFrame,
        frameDurationMs: Math.max(0, Math.trunc(finiteNumber(lightSource?.sleep) ?? 0)),
        skipFrames: lightSource?.flags?.skipFrames === true,
        colors,
        lightLevels,
      };
    }
    return record;
  });
}

export async function replaceZoneLightMetadata(outDir, zone, lights) {
  const jsonPath = path.join(outDir, 'zones', `${zone}.json`);
  let metadata;
  try {
    metadata = JSON.parse(await fs.readFile(jsonPath, 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
  metadata.lights = lights;
  await fs.writeFile(jsonPath, JSON.stringify(metadata));
  return true;
}
