import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { build } from 'esbuild';
import { NodeIO } from '@gltf-transform/core';

const require = createRequire(import.meta.url);

test('Sage exports preserve mesh data and model-specific animations', async (t) => {
  const cache = path.resolve('node_modules/.cache');
  await fs.mkdir(cache, { recursive: true });
  const dir = await fs.mkdtemp(path.join(cache, 'sage-static-uv-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const bundle = path.join(dir, 'decoder.mjs');
  await build({
    entryPoints: [require.resolve('sage-core/s3d/s3d-decoder.js')],
    outfile: bundle, bundle: true, platform: 'node', format: 'esm',
    external: ['@gltf-transform/*', 'jimp'],
    define: { 'import.meta.env.DEV': 'false' },
    plugins: [{
      name: 'unused-browser-codecs',
      setup(build) {
        build.onResolve({ filter: /^sage-core\// }, ({ path: name }) => ({
          path: require.resolve(name.endsWith('.js') ? name : `${name}.js`),
        }));
        build.onResolve({ filter: /^draco3dgltf$/ }, () => ({ path: 'draco', namespace: 'test-codec' }));
        build.onLoad({ filter: /.*/, namespace: 'test-codec' }, () => ({
          contents: 'export default {createDecoderModule: async () => ({}), createEncoderModule: async () => ({})};',
        }));
        build.onResolve({ filter: /^jimp\/browser\/lib\/jimp$/ }, () => ({ path: 'jimp', external: true }));
      },
    }],
  });
  // Only the file-system boundary is in memory. Exercise the installed,
  // patch-package-managed exporter and deserialize its actual binary output.
  const files = new Map();
  const handle = {
    getDirectoryHandle: async () => handle,
    getFileHandle: async (name, options = {}) => {
      if (!options.create && !files.has(name)) throw new Error('File not found');
      return {
        getFile: async () => ({ arrayBuffer: async () => files.get(name) }),
        createWritable: async () => ({
          locked: false,
          write: async data => {
            await new Promise(resolve => setTimeout(resolve, 1));
            files.set(name, data);
          },
          getWriter: () => ({ releaseLock() {} }), close: async () => {},
        }),
      };
    },
  };
  const previousWindow = globalThis.window;
  globalThis.window = { gameController: { rootFileSystemHandle: handle } };
  t.after(() => { globalThis.window = previousWindow; });
  const { S3DDecoder } = await import(pathToFileURL(bundle).href);
  const decoder = new S3DDecoder(null);
  decoder.getMaterials = async (materials, doc) => Object.fromEntries(
    materials.map(m => [m.name, doc.createMaterial(m.name)]),
  );
  // Adjacent roof faces share a smooth edge in space but have separate UVs.
  // The last face repeats the first, so genuine duplicate vertices still merge.
  const positions = [[0, 0, 0], [1, 0, 0], [0.5, 0.5, 1], [0, 1, 0], [0, 0, 0], [0.5, 0.5, 1]];
  const uv = [[0, 0], [1, 0], [0.5, 1], [0, 0], [1, 0], [0.5, 1]];
  const triangles = [[0, 1, 2], [3, 4, 5], [0, 1, 2]];
  const mesh = {
    center: [2, 3, 4], vertices: positions, normals: positions.map(() => [0, 0, 1]),
    textureUvCoordinates: uv,
    indices: triangles.map(([v1, v2, v3]) => ({ v1, v2, v3, isSolid: true })),
    materialList: { materialList: [{ name: 'ROOF_MDF' }] },
    materialGroups: [{ materialIndex: 0, polygonCount: 3 }],
  };
  for (const animated of [false, true]) {
    const name = animated ? 'MOVINGROOF_ACTORDEF' : 'ROOF_ACTORDEF';
    mesh.animatedVerticesReference = animated ? { reference: {
      delay: 100, frames: [positions, positions.map(([x, y, z]) => [x, y, z + 0.25])],
    } } : null;
    await decoder.exportStaticActor({ name: 'test_obj.wld' }, mesh, name);
    const doc = await new NodeIO().readBinary(new Uint8Array(decoder.data[`${name.split('_')[0].toLowerCase()}.glb`]));
    const primitive = doc.getRoot().listMeshes()[0].listPrimitives()[0];
    const indices = primitive.getIndices().getArray();
    const tex = primitive.getAttribute('TEXCOORD_0');
    const pos = primitive.getAttribute('POSITION');
    assert.equal(pos.getCount(), 5, 'split the texture seam but reuse identical corners');
    for (let face = 0; face < triangles.length; face++) {
      for (let corner = 0; corner < 3; corner++) {
        const source = triangles[face][corner], index = indices[face * 3 + corner];
        assert.deepEqual(tex.getElement(index, []), uv[source]);
        const [x, y, z] = positions[source];
        assert.deepEqual(pos.getElement(index, []), [x + 2, z + 4, y + 3]);
      }
    }
    assert.equal(primitive.listTargets().length, animated ? 2 : 0);
    if (animated) {
      const delta = primitive.listTargets()[1].getAttribute('POSITION');
      assert.equal(delta.getCount(), pos.getCount());
      for (let i = 0; i < delta.getCount(); i++) assert.deepEqual(delta.getElement(i, []), [0, 0.25, 0]);
    }
  }
  // The celestial exporter also emits triangle corners. A quad with source
  // indices 3,0,1 / 0,3,2 must not reuse those indices in its six-vertex buffer.
  const quad = {
    ...mesh, name: 'SUN_DMSPRITEDEF', center: [0,0,0],
    vertices: [[-1,0,-1],[1,0,-1],[-1,0,1],[1,0,1]],
    normals: Array.from({length:4},()=>[0,1,0]),
    textureUvCoordinates: [[0,0],[1,0],[0,1],[1,1]],
    indices: [{v1:3,v2:0,v3:1},{v1:0,v2:3,v3:2}],
    materialGroups: [{materialIndex:0,polygonCount:2}],
  };
  const pose = {scale:1,rotation:[0,0,0,1],translation:[0,0,0]};
  const skeleton = {
    ClassName:'SkeletonHierarchy',name:'LAYER12_HS_DEF',modelBase:'layer12',boneMapping:['root'],
    skeleton:[{cleanedName:'root',children:[],meshReference:{mesh:quad},track:{frameMs:1000}}],
    animations:{pos:{frameCount:2,animationTimeMs:2000,tracksCleaned:{root:{trackDefFragment:{frames:[pose,pose]}}}}},
  };
  await decoder.exportSky({skeletons:[skeleton],meshes:[quad],materialList:[quad.materialList]});
  const sky = await new NodeIO().readBinary(new Uint8Array(files.get('layer12.glb')));
  const sprite=sky.getRoot().listMeshes()[0].listPrimitives()[0];
  assert.deepEqual(Array.from(sprite.getIndices().getArray()),[0,1,2,3,4,5]);
  assert.equal(sprite.getAttribute('POSITION').getCount(),6);
  for(let i=0;i<6;i++) {
    const source=[3,0,1,0,3,2][i];
    const [x,y,z]=quad.vertices[source];
    assert.deepEqual(sprite.getAttribute('POSITION').getElement(i,[]),[x,z,y]);
    assert.deepEqual(sprite.getAttribute('TEXCOORD_0').getElement(i,[]),[quad.textureUvCoordinates[source][0],-quad.textureUvCoordinates[source][1]]);
  }
  assert.equal(sky.getRoot().listSkins().length,1);
  assert.ok(sky.getRoot().listAnimations().some(a=>a.listSamplers().some(s=>s.getInput().getMax([])[0]>0)));

  // Exercise animation inheritance through actual exported GLBs. These numeric
  // tracks are synthetic, not reconstructed EQ poses or visual-fidelity proof.
  function characterSkeleton(modelBase, clips) {
    return {
      modelBase, secondaryMeshes: [], boneMapping: [modelBase, `${modelBase}chest`],
      skeleton: [
        { cleanedName: modelBase, children: [1], track: { frameMs: 100 } },
        { cleanedName: `${modelBase}chest`, children: [], track: { frameMs: 100 } },
      ],
      animations: Object.fromEntries(Object.entries(clips).map(([key, values]) => [key, {
        frameCount: values.length, animationTimeMs: values.length * 100,
        tracksCleanedStripped: {
          root: { trackDefFragment: { frames: values.map(x => ({ ...pose, translation: [x, 0, 0] })) } },
          // The supplier animates its chest. The native clip omits it, so that
          // bone must use the native bind pose, not retain the supplier track.
          ...(modelBase === 'elm' || key === 'pos' ? {
            chest: { trackDefFragment: { frames: values.map(() => ({ ...pose, translation: [0, 0, modelBase === 'elm' ? 20 : 3] })) } },
          } : {}),
        },
      }])),
    };
  }
  const actorMesh = {
    ...mesh, center: [0, 0, 0], mobPieces: { 0: { start: 0, count: positions.length } },
    materialList: { ...mesh.materialList, name: 'BODY_MDF' },
  };
  const supplierClips = { pos: [0], p02: [0, 10], c01: [0, 4] };
  const nativeClips = { pos: [1], p02: [1, 2], d05: [1, 5] };
  const exporter = () => {
    const instance = new S3DDecoder(null);
    instance.getMaterials = decoder.getMaterials;
    return instance;
  };
  async function exportActor(instance, name, clips) {
    await instance.exportSkinnedMeshes([actorMesh], name, characterSkeleton(name, clips), 'models', true);
    for (const write of instance.writePromises.splice(0)) await write();
    // The caller can immediately bake the completed file after the exporter
    // resolves, including when a larger write is still awaiting disk I/O.
    assert.ok(files.has(`${name}.glb`));
    return new NodeIO().readBinary(new Uint8Array(files.get(`${name}.glb`)));
  }
  function translations(doc, clip, bone = 'root') {
    const animation = doc.getRoot().listAnimations().filter(a => a.getName() === clip);
    assert.equal(animation.length, 1, `${clip} must have exactly one version`);
    return Array.from(animation[0].listChannels().find(c =>
      c.getTargetPath() === 'translation' && c.getTargetNode().getName() === bone,
    ).getSampler().getOutput().getArray());
  }
  function assertNativeClips(doc) {
    assert.deepEqual(translations(doc, 'p02'), [-1, 0, -0, -2, 0, -0]);
    assert.deepEqual(translations(doc, 'p02', 'chest'), [-0, 3, -0], 'missing native tracks use the native pose');
    assert.deepEqual(translations(doc, 'd05'), [-1, 0, -0, -5, 0, -0]);
    const meshNode = doc.getRoot().listNodes().find(n => n.getMesh());
    const skin = meshNode.getSkin();
    assert.ok(skin, 'a missing supplier must not leave the model unskinned');
    for (const animation of doc.getRoot().listAnimations()) {
      for (const channel of animation.listChannels()) {
        assert.ok(skin.listJoints().includes(channel.getTargetNode()), 'every clip targets the rendered native skeleton');
      }
    }
  }
  const warm = exporter();
  const supplier = await exportActor(warm, 'elm', supplierClips);
  const inheritedAttack = translations(supplier, 'c01');
  const inheritedSit = translations(supplier, 'p02');
  const native = await exportActor(warm, 'ske', nativeClips);
  assertNativeClips(native);
  assert.deepEqual(translations(native, 'c01'), inheritedAttack, 'retain shared clips absent from the native model');
  assert.deepEqual(translations(warm.animationSuppliers.elm, 'p02'), inheritedSit, 'do not mutate the shared supplier');

  const cold = await exportActor(exporter(), 'ske', nativeClips);
  assertNativeClips(cold);
  assert.deepEqual(translations(cold, 'c01'), inheritedAttack, 'inherit from a previously written supplier GLB too');

  files.delete('elm.glb');
  const withoutSupplier = await exportActor(exporter(), 'ske', nativeClips);
  assertNativeClips(withoutSupplier);
  assert.deepEqual(withoutSupplier.getRoot().listAnimations().map(a => a.getName()).sort(), ['d05', 'p02', 'pos']);

});
