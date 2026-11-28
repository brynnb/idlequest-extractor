const BMP_SIGNATURE_0 = 0x42;
const BMP_SIGNATURE_1 = 0x4d;
const BITMAP_INFO_HEADER_SIZE = 40;

export function decodeIndexedBmpWithTransparentIndex(buffer, transparentIndex = 0) {
  if (!Buffer.isBuffer(buffer) && !(buffer instanceof Uint8Array)) return null;
  if (buffer.length < 54 || buffer[0] !== BMP_SIGNATURE_0 || buffer[1] !== BMP_SIGNATURE_1) return null;

  const bytes = Buffer.isBuffer(buffer)
    ? buffer
    : Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const pixelOffset = bytes.readUInt32LE(10);
  const dibSize = bytes.readUInt32LE(14);
  const width = bytes.readInt32LE(18);
  const signedHeight = bytes.readInt32LE(22);
  const planes = bytes.readUInt16LE(26);
  const bitsPerPixel = bytes.readUInt16LE(28);
  const compression = bytes.readUInt32LE(30);

  if (
    dibSize < BITMAP_INFO_HEADER_SIZE ||
    width <= 0 ||
    signedHeight === 0 ||
    planes !== 1 ||
    bitsPerPixel !== 8 ||
    compression !== 0
  ) {
    return null;
  }

  const height = Math.abs(signedHeight);
  const paletteStart = 14 + dibSize;
  const declaredColors = bytes.readUInt32LE(46);
  const paletteSize = declaredColors > 0 ? declaredColors : 256;
  const rowStride = Math.ceil(width / 4) * 4;
  const requiredSize = pixelOffset + rowStride * height;
  if (paletteStart + paletteSize * 4 > pixelOffset || requiredSize > bytes.length) return null;

  const rgba = Buffer.alloc(width * height * 4);
  for (let sourceY = 0; sourceY < height; sourceY++) {
    const targetY = signedHeight > 0 ? height - sourceY - 1 : sourceY;
    const sourceRow = pixelOffset + sourceY * rowStride;
    for (let x = 0; x < width; x++) {
      const paletteIndex = bytes[sourceRow + x];
      if (paletteIndex >= paletteSize) return null;
      const paletteOffset = paletteStart + paletteIndex * 4;
      const targetOffset = (targetY * width + x) * 4;
      rgba[targetOffset] = bytes[paletteOffset + 2];
      rgba[targetOffset + 1] = bytes[paletteOffset + 1];
      rgba[targetOffset + 2] = bytes[paletteOffset];
      rgba[targetOffset + 3] = paletteIndex === transparentIndex ? 0 : 255;
    }
  }

  return { width, height, data: rgba };
}
