import assert from 'node:assert/strict';
import test from 'node:test';
import { serializeSageZoneLights } from './sage-zone-lights.mjs';

test('preserves original radius, current brightness, and animated source frames', () => {
  const lightSource = {
    frameCount: 2,
    currentFrame: 1,
    sleep: 125,
    flags: { skipFrames: true },
    colors: [
      { r: 0.5, g: 0.25, b: 0.1 },
      { r: 0.8, g: 0.4, b: 0.2 },
    ],
    lightLevels: [0.75, 1.25],
  };
  const [result] = serializeSageZoneLights({
    lights: [{
      position: [10, 20, 30],
      radius: 87.5,
      reference: { lightSource },
    }],
  });

  assert.deepEqual(result, {
    x: 10,
    y: 30,
    z: 20,
    radius: 87.5,
    r: 0.8,
    g: 0.4,
    b: 0.2,
    intensity: 1.25,
    animation: {
      frameCount: 2,
      currentFrame: 1,
      frameDurationMs: 125,
      skipFrames: true,
      colors: lightSource.colors,
      lightLevels: lightSource.lightLevels,
    },
  });
});

test('keeps static colors and does not invent source intensity or animation', () => {
  const [result] = serializeSageZoneLights({
    lights: [{
      position: [-1, -2, -3],
      radius: 40,
      reference: { lightSource: { colors: [{ r: 0.2, g: 0.3, b: 0.4 }] } },
    }],
  });

  assert.deepEqual(result, {
    x: -1,
    y: -3,
    z: -2,
    radius: 40,
    r: 0.2,
    g: 0.3,
    b: 0.4,
  });
});
