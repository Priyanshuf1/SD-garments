// Run with node tests/store_model_stream.cjs. No database or network services required.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const {createHash} = require('node:crypto');
const {gunzipSync,brotliDecompressSync} = require('node:zlib');
const serve = require('../lib/store-3d.cjs');
const index = require('../sd-garments-3d/models/store-index.json');
const dir = path.join(__dirname,'../sd-garments-3d');
const prefix = '/sd-garments-3d/stream/'+index.version+'/';

function parse(buf) {
  assert.equal(buf.toString('ascii',0,4),'glTF');
  assert.equal(buf.readUInt32LE(8),buf.length);
  const end = 20+buf.readUInt32LE(12);
  const model = JSON.parse(buf.toString('utf8',20,end));
  return {model,read(i) {
    const view = model.bufferViews[i];
    const offset = end+8+(view.byteOffset || 0);
    return buf.subarray(offset,offset+view.byteLength);
  }};
}

async function run() {
  const master = fs.readFileSync(path.join(dir,'models',index.file));
  assert.equal(createHash('sha256').update(master).digest('hex').slice(0,16),index.version,
    'Run node scripts/prepare-store-model.cjs after replacing the Blender export');
  assert.equal(index.size,master.length);
  const html = fs.readFileSync(path.join(dir,'index.html'),'utf8');
  assert.ok(html.includes('.'+prefix.split('/sd-garments-3d')[1]+'structure.glb'));
  const home = fs.readFileSync(path.join(dir,'../index.html'),'utf8');
  assert.ok(!home.includes('warm3D()') && !html.includes('rel="preload" as="fetch"'),
    'The worker owns texture, lighting and environment downloads');
  const server = http.createServer((req,res)=>serve(req,res,req.url));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const fetchPart = (name,encoding='identity',method='GET') => new Promise((resolve,reject)=>{
    const req = http.request({hostname:'127.0.0.1',port:server.address().port,path:prefix+name,
      method,headers:{'Accept-Encoding':encoding}},res=>{
      const chunks = [];
      res.on('error',reject);
      res.on('data',data=>chunks.push(data));
      res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body:Buffer.concat(chunks)}));
    });
    req.on('error',reject);
    req.end();
  });
  try {
    const gz = await fetchPart('structure.glb','gzip');
    assert.equal(gz.status,200);
    assert.equal(gz.headers['content-encoding'],'gzip');
    assert.equal(gz.headers.vary,'Accept-Encoding');
    assert.ok(gz.body.length < master.length/10, 'Keep the initial transfer below 10% of the original');
    const head = await fetchPart('structure.glb','gzip','HEAD');
    assert.equal(Number(head.headers['content-length']),gz.body.length);
    assert.equal(head.body.length,0);
    const plain = await fetchPart('structure.glb','gzip;q=0');
    assert.ok(!plain.headers['content-encoding']);
    assert.ok(plain.body.equals(gunzipSync(gz.body)));
    const alias = await fetchPart('mesh-v1.bin','gzip');
    assert.equal(alias.headers['content-encoding'],'gzip');
    assert.ok(alias.body.equals(gz.body));
    for (const [name,source] of [['day','env_day_1k'], ['night','env_night']]) {
      const sky = await fetchPart('sky-'+name+'-v1.bin','gzip');
      assert.equal(sky.headers['content-encoding'],'gzip');
      assert.ok(gunzipSync(sky.body).equals(fs.readFileSync(path.join(dir,'assets/scanned/'+source+'.hdr'))));
    }
    for (const name of ['mesh-v1.bin','ambient-v1.bin','sky-day-v1.bin','sky-night-v1.bin']) {
      const compressed = await fetchPart(name,'gzip, deflate, br, zstd');
      assert.equal(compressed.headers['content-encoding'],'br');
      assert.ok(brotliDecompressSync(compressed.body).equals((await fetchPart(name)).body));
      if (name === 'mesh-v1.bin') assert.ok(compressed.body.length < gz.body.length * 0.6);
      console.log('PASS',name,compressed.body.length,'Brotli bytes, exact decoded content');
    }
    assert.equal((await fetchPart('mesh-v1.bin','br;q=0, gzip')).headers['content-encoding'],'gzip');
    assert.equal((await fetchPart('mesh-v1.bin','br;q=0.1, gzip')).headers['content-encoding'],'gzip');
    const old = parse(master);
    const next = parse(plain.body);
    for (const key of ['nodes','scenes','meshes','materials','textures','samplers','animations','extensionsUsed']) {
      assert.deepEqual(next.model[key],old.model[key],key);
    }
    assert.equal(next.model.accessors.length,old.model.accessors.length);
    for (const [i,{bufferView,...meta}] of old.model.accessors.entries()) {
      const {bufferView:newView,...newMeta} = next.model.accessors[i];
      assert.deepEqual(newMeta,meta);
      assert.ok(old.read(bufferView).equals(next.read(newView)),'accessor '+i);
    }
    assert.equal(next.model.images.length,old.model.images.length);
    assert.equal(Object.keys(index.files).length,old.model.images.length);
    for (const [i,image] of old.model.images.entries()) {
      const asset = await fetchPart(next.model.images[i].uri);
      assert.equal(asset.status,200);
      assert.equal(asset.headers['content-type'],image.mimeType);
      assert.match(asset.headers['cache-control'],/immutable/);
      assert.ok(asset.body.equals(old.read(image.bufferView)),image.name);
    }
    for (const fast of [true,false]) {
      const ids = new Set();
      const names = fast ? ['fast-v1.bin'] : Array.from({length:Math.ceil(next.model.images.length/12)},
        (_,i) => 'detail-'+i+'-v1.bin');
      for (const name of names) {
        const [pack,meta] = await Promise.all([fetchPart(name),fetchPart(name,'gzip','HEAD')]);
        assert.equal(pack.status,200);
        assert.equal(meta.body.length,0);
        assert.equal(Number(meta.headers['content-length']),pack.body.length);
        assert.match(pack.headers['cache-control'],/immutable/);
        if (fast) assert.ok(pack.body.length < 250000);
        for (let pos = 0; pos < pack.body.length;) {
          const id = pack.body.readUInt8(pos);
          const length = pack.body.readUInt32LE(pos+1);
          assert.ok(!ids.has(id) && length > 0 && pos+5+length <= pack.body.length);
          assert.ok(fast || name === 'detail-'+Math.floor(id/12)+'-v1.bin');
          ids.add(id);
          const file = path.join(dir,'assets',fast?'web-tex-fast':'web-tex',id+'.webp');
          const original = fs.existsSync(file) ? fs.readFileSync(file) : old.read(old.model.images[id].bufferView);
          pos += 5;
          assert.ok(pack.body.subarray(pos,pos+length).equals(original),name+' texture '+id);
          pos += length;
        }
      }
      assert.equal(ids.size,next.model.images.length);
      console.log('PASS',ids.size,'identical',fast?'preview':'full','textures in',names.length,'requests');
    }
    assert.equal((await fetchPart('detail-5-v1.bin')).status,404);
    assert.equal((await fetchPart('fast-v1.bin','gzip','POST')).status,405);
    const lighting = await fetchPart('ambient-v1.bin','gzip');
    assert.equal(lighting.status,200);
    assert.equal(lighting.headers['content-type'],'application/octet-stream');
    assert.equal(lighting.headers['content-encoding'],'gzip');
    const volume = gunzipSync(lighting.body);
    assert.equal(volume.length,192*128*192);
    assert.ok(volume.some(n=>n>128) && volume.some(n=>n===0));
    assert.ok(volume.equals((await fetchPart('ambient-v1.bin')).body));
    assert.equal((await fetchPart('missing.jpg')).status,404);
    assert.equal((await fetchPart('structure.glb','gzip','POST')).status,405);
    console.log('PASS',old.model.accessors.length,'exact geometry references,',old.model.images.length,
      'original images,',gz.body.length,'initial bytes, identity, gzip, HEAD and cache headers');
  } finally {
    server.close();
  }
}
run().catch(error=>{console.error(error);process.exitCode=1;});
