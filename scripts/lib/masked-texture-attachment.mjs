import sharp from 'sharp';

const DEFAULT_ALPHA_THRESHOLD = 128;
const DEFAULT_EDGE_FRACTION = 0.25;
const DEFAULT_CONFIDENCE_THRESHOLD = 0.25;

export function alphaSilhouetteAttachmentEdge(
  rgba,
  width,
  height,
  {
    alphaThreshold = DEFAULT_ALPHA_THRESHOLD,
    edgeFraction = DEFAULT_EDGE_FRACTION,
    confidenceThreshold = DEFAULT_CONFIDENCE_THRESHOLD,
  } = {},
) {
  if (!rgba || width < 2 || height < 2 || rgba.length < width * height * 4) return null;

  const edgeRows = Math.max(1, Math.floor(height * edgeFraction));
  let topOpaque = 0;
  let bottomOpaque = 0;
  let firstOpaqueRow = height;
  let lastOpaqueRow = -1;

  for (let row = 0; row < height; row += 1) {
    for (let column = 0; column < width; column += 1) {
      if (rgba[(row * width + column) * 4 + 3] < alphaThreshold) continue;
      firstOpaqueRow = Math.min(firstOpaqueRow, row);
      lastOpaqueRow = Math.max(lastOpaqueRow, row);
      if (row < edgeRows) topOpaque += 1;
      if (row >= height - edgeRows) bottomOpaque += 1;
    }
  }

  if (lastOpaqueRow < 0) return null;

  // Branch textures normally terminate at the image boundary where the trunk
  // leaves the card, while their leafy end has transparent padding. This is a
  // stronger signal than overall edge density for sparse or diagonal foliage.
  const topPadding = firstOpaqueRow;
  const bottomPadding = height - lastOpaqueRow - 1;
  if (topPadding !== bottomPadding) return topPadding < bottomPadding ? 'top' : 'bottom';

  const largerDensity = Math.max(topOpaque, bottomOpaque);
  if (largerDensity === 0) return null;
  const confidence = Math.abs(topOpaque - bottomOpaque) / largerDensity;
  if (confidence < confidenceThreshold) return null;

  // The narrow end is the branch/trunk attachment; the broad end is foliage.
  return topOpaque < bottomOpaque ? 'top' : 'bottom';
}

export async function inferMaterialTextureAttachmentV(material) {
  const texture = material?.albedoTexture;
  const encoded = texture?.base64String;
  if (typeof encoded !== 'string') return null;

  const separator = encoded.indexOf(',');
  if (separator < 0) return null;

  try {
    const { data, info } = await sharp(Buffer.from(encoded.slice(separator + 1), 'base64'))
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const edge = alphaSilhouetteAttachmentEdge(data, info.width, info.height);
    if (!edge) return null;

    // Serialized Babylon textures with invertY=false map V=0 to the image top.
    const topV = texture.invertY ? 1 : 0;
    return edge === 'top' ? topV : 1 - topV;
  } catch {
    return null;
  }
}

export async function inferTextureAttachmentVByMaterialId(materials = []) {
  const entries = await Promise.all(materials.map(async (material) => {
    const attachmentV = await inferMaterialTextureAttachmentV(material);
    return [material.id ?? material.name, attachmentV];
  }));

  return new Map(entries.filter(([, attachmentV]) => attachmentV !== null));
}
