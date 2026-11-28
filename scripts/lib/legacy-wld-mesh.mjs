// Original WLD 0x2c (DMSPRITEDEF) uses floating-point geometry and per-face
// material IDs, unlike 0x36. Format cross-check: LanternExtractor LegacyMesh.cs.
// Preserve its own vertices/material palette; a similarly named modern mesh
// is a different fragment and is not a substitute (SoulFire uses this form).
export function readLegacyWldMesh(wld, name, r) {
  const flags=r.readUint32();
  const counts=Array.from({length:5},()=>r.readUint32());
  if(counts.some(n=>n>1_000_000)) throw Error(`Invalid legacy mesh counts: ${name}`);
  const [vertexCount,uvCount,normalCount,colorCount,faceCount]=counts;
  const meshOps=r.readUint16();r.readUint16();
  const pieceCount=r.readUint32(),materialListIdx=r.readInt32()-1,animatedVerticesReferenceIdx=r.readInt32()-1;
  r.readFloat32();r.readInt32();
  const vector=n=>Array.from({length:n},()=>r.readFloat32());
  const sourceCenter=vector(3),radius=r.readFloat32();
  const mesh={wld,name,ClassName:'Mesh',flags,materialListIdx,animatedVerticesReferenceIdx,
    center:flags&1?sourceCenter:[0,0,0],maxDistance:flags&2?radius:1,isHandled:false,
    vertices:Array.from({length:vertexCount},()=>vector(3)),textureUvCoordinates:Array.from({length:uvCount},()=>vector(2)),
    normals:Array.from({length:normalCount},()=>vector(3)),colors:[],indices:[],mobPieces:[],materialGroups:[]};
  for(let i=0;i<colorCount;i++)r.readUint32(); // Legacy auxiliary per-vertex records, not RGBA.
  for(let i=0;i<faceCount;i++){
    const face=Array.from({length:8},()=>r.readUint16());
    const [v1,v2,v3]=face.slice(5);
    if([v1,v2,v3].some(v=>v>=vertexCount))throw Error(`Invalid legacy mesh triangle: ${name}/${i}`);
    mesh.indices.push({isSolid:!(face[0]&0x10),v1,v2,v3,materialIndex:face[2]});
  }
  for(let i=0;i<meshOps;i++){r.readInt32();r.readUint32();r.readUint32();}
  let start=0;
  for(let i=0;i<pieceCount;i++){const count=r.readUint16(),index=r.readUint16();mesh.mobPieces[index]={start,count};start+=count;}
  if(flags&0x200){const count=r.readUint32();for(let i=0;i<count;i++)r.readUint32();}
  if(flags&0x400){const count=r.readUint32();for(let i=0;i<count;i++){const [b,g,red,a]=Array.from({length:4},()=>r.readUint8());mesh.colors.push({r:red,g,b,a});}}
  if(flags&0x800){const count=r.readUint32();for(let i=0;i<count;i++)mesh.materialGroups.push({polygonCount:r.readUint16(),materialIndex:r.readUint16()});}
  if(flags&0x1000){const count=r.readUint32();for(let i=0;i<count;i++){r.readUint16();r.readUint16();}}
  if(flags&0x2000)vector(3);
  if(flags&0x4000){mesh.minPosition=vector(3);mesh.maxPosition=vector(3);}
  // A missing palette group can be reconstructed exactly from each face's
  // authored material ID, preserving triangle order and contiguous groups.
  if(!mesh.materialGroups.length)for(const face of mesh.indices){const last=mesh.materialGroups.at(-1);if(last?.materialIndex===face.materialIndex)last.polygonCount++;else mesh.materialGroups.push({polygonCount:1,materialIndex:face.materialIndex});}
  if(mesh.materialGroups.reduce((n,g)=>n+g.polygonCount,0)!==faceCount || uvCount!==vertexCount || normalCount!==vertexCount)
    throw Error(`Incomplete legacy mesh attributes: ${name}`);
  return mesh;
}
