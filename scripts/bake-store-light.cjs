// Build-time only. Project the Blender export into a world-space occlusion
// volume. The original geometry, UVs, material maps and GLB are never edited.
const path = require('node:path');
const fs = require('node:fs');
const { gzipSync, brotliCompressSync } = require('node:zlib');
const assert = require('node:assert/strict');
const dir = path.join(__dirname,'../sd-garments-3d/models');

async function bake() {
  const {Matrix4, Vector3, Quaternion} = await import('../sd-garments-3d/vendor/three/build/three.module.js');
  const asset = JSON.parse(fs.readFileSync(path.join(dir,'store-index.json')));
  const data = fs.readFileSync(path.join(dir,asset.file));
  const end = 20 + data.readUInt32LE(12);
  const gltf = JSON.parse(data.toString('utf8',20,end));
  function values(id) {
    const a = gltf.accessors[id], v = gltf.bufferViews[a.bufferView];
    const Type = {5123:Uint16Array,5125:Uint32Array,5126:Float32Array}[a.componentType];
    assert.ok(!v.byteStride && !a.sparse && Type);
    const offset = data.byteOffset + end + 8 + (v.byteOffset || 0) + (a.byteOffset || 0);
    return new Type(data.buffer,offset,a.count*(a.type === 'VEC3' ? 3 : 1));
  }

  // 7 cm cells. The precision of this indirect-light lookup is independent
  // of the original surface textures, geometry and direct shadow resolution.
  const w = 192, h = 128, d = 192, n = w*h*d;
  const solid = new Uint8Array(n);
  function raster(a,b,c) {
    const steps = Math.ceil(Math.max(a.distanceTo(b),a.distanceTo(c),b.distanceTo(c))*1.6) || 1;
    for (let i=0; i<=steps; i++) {
      for (let j=0; j<=steps-i; j++) {
        const t = steps-i-j;
        const x = Math.floor((t*a.x+i*b.x+j*c.x)/steps);
        const y = Math.floor((t*a.y+i*b.y+j*c.y)/steps);
        const z = Math.floor((t*a.z+i*b.z+j*c.z)/steps);
        if (x>=0 && x<w && y>=0 && y<h && z>=0 && z<d) solid[x+w*(y+h*z)] = 1;
      }
    }
  }
  function visit(index,parent) {
    const node = gltf.nodes[index];
    const local = node.matrix ? new Matrix4().fromArray(node.matrix) : new Matrix4().compose(
      new Vector3(...(node.translation || [])),new Quaternion(...(node.rotation || [])),
      new Vector3(...(node.scale || [1,1,1])));
    const world = new Matrix4().multiplyMatrices(parent,local);
    for (const prim of gltf.meshes[node.mesh]?.primitives || []) {
      if (gltf.materials[prim.material].alphaMode === 'BLEND') continue;
      const xyz = values(prim.attributes.POSITION), indices = values(prim.indices);
      const points = [];
      for (let j=0;j<xyz.length;j+=3) {
        const p = new Vector3().fromArray(xyz,j).applyMatrix4(world).multiplyScalar(1/0.07);
        p.x+=w/2; p.y+=4; p.z+=d/2;
        points.push(p);
      }
      for (let j=0;j<indices.length;j+=3) raster(points[indices[j]],points[indices[j+1]],points[indices[j+2]]);
    }
    for (const child of node.children || []) visit(child,world);
  }
  for (const node of gltf.scenes[gltf.scene ?? 0].nodes) visit(node,new Matrix4());

  // Trace 26 directions. Each sweep reuses the previous cell's distance
  // attenuation, so no ray marching is needed on the customer's phone.
  let field = new Float32Array(n), pass = new Float32Array(n);
  for (let dx=-1;dx<=1;dx++) for (let dy=-1;dy<=1;dy++) for(let dz=-1;dz<=1;dz++) {
    if (!(dx||dy||dz)) continue;
    pass.fill(0);
    const offset = dx+w*(dy+h*dz);
    const loss = Math.exp(-Math.hypot(dx,dy,dz)*0.07/0.62);
    for (let iz=1;iz<d-1;iz++) for (let iy=1;iy<h-1;iy++) {
      const z = dz<0 ? d-1-iz : iz, y = dy<0 ? h-1-iy : iy;
      for (let ix=1;ix<w-1;ix++) {
        const i = (dx<0 ? w-1-ix : ix)+w*(y+h*z);
        const ray = pass[i-offset]*loss;
        pass[i] = solid[i] || ray;
        field[i] += ray/26;
      }
    }
  }
  // Smooth quantization at diagonals for stable shadows as the camera orbits.
  for (const stride of [1,w,w*h]) {
    pass.fill(0);
    for (let i=stride;i<n-stride;i++) pass[i] = (field[i-stride]+2*field[i]+field[i+stride])*0.25;
    [field,pass] = [pass,field];
  }
  const bytes = Buffer.alloc(n);
  for (let i=0;i<n;i++) bytes[i] = Math.round(Math.min(1,Math.max(0,(field[i]-0.20)/0.62))*63)*4;
  fs.writeFileSync(path.join(dir,'ambient.bin.br'),brotliCompressSync(bytes));
  const packed = gzipSync(bytes,{level:9});
  fs.writeFileSync(path.join(dir,'ambient.bin.gz'),packed);
  console.log('Baked store occlusion',asset.version,packed.length,'bytes');
}
bake().catch(error=>{console.error(error);process.exitCode=1;});
