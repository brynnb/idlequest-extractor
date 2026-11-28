// Apply the same original-material decoding policy to full Sage exports and
// the lightweight WLD catalog reader. MaterialType 0x07 retains palette masks.
export function attachSageMaterialSourceMetadata(Material, MaterialType, ShaderType) {
  const installed = Symbol.for('idlequest.material-source-metadata');
  if (Material.prototype[installed]) return;
  Material.prototype[installed] = true;
  const initialize = Material.prototype.initialize;
  Material.prototype.initialize = function () {
    const start = this.reader.getCursor();
    const sourceFlags = this.reader.readUint32();
    const sourceMaterialType = this.reader.readUint32() & ~0x80000000;
    this.reader.setCursor(start);
    initialize.call(this);
    this.sourceFlags = sourceFlags;
    this.sourceMaterialType = sourceMaterialType;
    if (sourceMaterialType === MaterialType.TransparentMaskedPassable) {
      this.shaderType = ShaderType.TransparentMasked;
      this.transparentMaskedPassable = true;
    }
  };
}
