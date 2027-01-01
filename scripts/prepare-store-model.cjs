// node scripts/prepare-store-model.cjs
// Follow with node scripts/bake-store-light.cjs when replacing the Blender model.
// Keep Blender's GLB intact. The first response shares repeated byte sequences
// and links the original embedded images. No geometry or image is re-encoded.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { gzipSync, brotliCompressSync } = require('node:zlib');
const assert = require('node:assert/strict');
const dir = path.join(__dirname,'../sd-garments-3d/models');
const file = 'sd_garments_3sided_photoreal.glb';
const master = fs.readFileSync(path.join(dir,file));
const sha = data => createHash('sha256').update(data).digest('hex');
const version = sha(master).slice(0,16);
assert.equal(master.toString('ascii',0,4),'glTF');
assert.equal(master.readUInt32LE(4),2);
const jsonEnd = master.readUInt32LE(12)+20;
const binStart = jsonEnd + 8;
const model = JSON.parse(master.toString('utf8',20,jsonEnd));
assert.equal(model.buffers.length,1);
assert.equal(master.toString('ascii',jsonEnd+4,binStart),'BIN\0');
// The progressive loader uses the Blender exporter's standard repeat sampler.
assert.deepEqual(model.samplers,[{magFilter:9729,minFilter:9987}]);
assert.ok(model.textures.every(texture => texture.sampler === 0));
const files = {};
const originals = model.bufferViews;
const bytes = view => {
  assert.equal(view.buffer,0);
  const start = binStart + (view.byteOffset || 0);
  const data = master.subarray(start,start + view.byteLength);
  assert.equal(data.length,view.byteLength);
  return data;
};
const textures = new Set();
for (const [i,image] of model.images.entries()) {
  const ext = {'image/png':'png','image/jpeg':'jpg'}[image.mimeType];
  assert.ok(ext && Number.isInteger(image.bufferView));
  const view = originals[image.bufferView];
  textures.add(image.bufferView);
  const offset = binStart + (view.byteOffset || 0);
  image.uri = i+'.'+ext;
  files[image.uri] = [offset,bytes(view).length];
  delete image.bufferView;
}

const chunks = [], unique = new Map(), remap = new Map();
let length = 0;
model.bufferViews = [];
for (const [i,view] of originals.entries()) {
  if (textures.has(i)) continue;
  const raw = bytes(view);
  const digest = sha(raw);
  if (!unique.has(digest)) {
    unique.set(digest,length);
    chunks.push(raw);
    length += raw.length;
    const pad = (4-length%4)%4;
    chunks.push(Buffer.alloc(pad));
    length += pad;
  }
  remap.set(i,model.bufferViews.length);
  model.bufferViews.push({...view,byteOffset:unique.get(digest)});
}
const binary = Buffer.concat(chunks);
for (const accessor of model.accessors) {
  assert.ok(!accessor.sparse && remap.has(accessor.bufferView));
  const previous = bytes(originals[accessor.bufferView]);
  accessor.bufferView = remap.get(accessor.bufferView);
  const view = model.bufferViews[accessor.bufferView];
  assert.ok(previous.equals(binary.subarray(view.byteOffset,view.byteOffset+view.byteLength)));
}
model.buffers[0].byteLength = length;
const json = Buffer.from(JSON.stringify(model));
const padded = Buffer.alloc(Math.ceil(json.length/4)*4,32);
json.copy(padded);
const header = Buffer.from(master.subarray(0,20));
header.writeUInt32LE(28+padded.length+length,8);
header.writeUInt32LE(padded.length,12);
const binHeader = Buffer.from(master.subarray(jsonEnd,binStart));
binHeader.writeUInt32LE(length,0);
const structure = Buffer.concat([header,padded,binHeader,binary]);
const packed = gzipSync(structure,{level:9});
fs.writeFileSync(path.join(dir,'structure.glb.br'),brotliCompressSync(structure));
for (const name of ['env_day_1k.hdr','env_night.hdr']) {
  const sky = path.join(dir,'../assets/scanned',name);
  fs.writeFileSync(sky+'.br',brotliCompressSync(fs.readFileSync(sky)));
}
fs.writeFileSync(path.join(dir,'structure.glb.gz'),packed);
fs.writeFileSync(path.join(dir,'store-index.json'),JSON.stringify({
  version, file, size:master.length, files
},null,2)+'\n');
const viewer = path.join(dir,'../index.html');
const html = fs.readFileSync(viewer,'utf8');
const updated = html.replace(/\.\/stream\/[a-f0-9]{16}\//g,'./stream/'+version+'/');
assert.ok(updated.includes('./stream/'+version+'/structure.glb'));
if (html !== updated) fs.writeFileSync(viewer,updated);
console.log('Store build',version,model.accessors.length,'verified accessors,',
  textures.size,'original images,',packed.length,'initial bytes');
