// Serve the geometry first and stream image bytes directly from the export.
// A fixed generated index limits the routes to the current model's assets.
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const dir = path.join(__dirname,'../sd-garments-3d/models');
const { pipeline } = require('node:stream');
const textureBundle = require('./store-textures.cjs');
const sky = { 'sky-day-v1.bin':'env_day_1k.hdr.gz', 'sky-night-v1.bin':'env_night.hdr.gz' };
const index = require('../sd-garments-3d/models/store-index.json');

function encodingQuality(header, encoding) {
  for (const value of (header || '').split(',')) {
    const match = /^\s*(br|gzip)\s*(?:;\s*q\s*=\s*([\d.]+))?\s*$/i.exec(value);
    if (match && match[1].toLowerCase() === encoding) return Number(match[2] ?? 1);
  }
  return 0;
}

module.exports = function serveStoreModel(req,res,pathname) {
  if (!['GET','HEAD'].includes(req.method)) {
    res.writeHead(405,{Allow:'GET, HEAD'});
    return res.end();
  }
  const prefix = '/sd-garments-3d/stream/'+index.version+'/';
  const asset = pathname.startsWith(prefix) ? pathname.slice(prefix.length) : '';
  const scene = asset === 'structure.glb' || asset === 'mesh-v1.bin';
  const lighting = Object.hasOwn(sky,asset);
  const ambient = asset === 'ambient-v1.bin';
  const source = path.join(dir,index.file);
  if (fs.statSync(source,{throwIfNoEntry:false})?.size !== index.size) {
    res.writeHead(404,{'Cache-Control':'no-store'});
    return res.end();
  }
  const headers = {'Cache-Control':'public, max-age=31536000, immutable'};
  const pack = textureBundle(asset);
  if (pack) {
    return pack.then(data => {
      if (res.destroyed) return;
      res.writeHead(200,{...headers,'Content-Type':'application/octet-stream','Content-Length':data.length});
      res.end(req.method === 'HEAD' ? undefined : data);
    }, () => {
      if (res.destroyed) return;
      res.writeHead(503,{'Cache-Control':'no-store'});
      res.end();
    });
  }
  let file = source;
  let options;
  let decode = false;
  if (scene || ambient || lighting) {
    file = lighting ? path.join(dir,'../assets/scanned',sky[asset])
      : path.join(dir,ambient ? 'ambient.bin.gz' : 'structure.glb.gz');
    const accept = req.headers['accept-encoding'];
    const br = encodingQuality(accept,'br');
    const gzip = encodingQuality(accept,'gzip');
    const brotli = file.slice(0,-3)+'.br';
    const useBr = br > 0 && br >= gzip && fs.existsSync(brotli);
    if (useBr) file = brotli;
    const stat = fs.statSync(file,{throwIfNoEntry:false});
    if (!stat) {
      res.writeHead(404,{'Cache-Control':'no-store'});
      return res.end();
    }
    headers['Content-Type'] = asset === 'structure.glb' ? 'model/gltf-binary' : 'application/octet-stream';
    headers.Vary = 'Accept-Encoding';
    decode = !useBr && !(gzip > 0);
    if (!decode) {
      headers['Content-Encoding'] = useBr ? 'br' : 'gzip';
      headers['Content-Length'] = stat.size;
    }
  } else if (Object.hasOwn(index.files,asset)) {
    const [start,length] = index.files[asset];
    options = {start,end:start + length - 1};
    headers['Content-Length'] = length;
    headers['Content-Type'] = asset.endsWith('.png') ? 'image/png' : 'image/jpeg';
  } else {
    res.writeHead(404,{'Cache-Control':'no-store'});
    return res.end();
  }
  res.writeHead(200,headers);
  if (req.method === 'HEAD') return res.end();
  const stream = fs.createReadStream(file,options);
  const done = error => { if (error && !res.destroyed) res.destroy(); };
  if (decode) pipeline(stream,zlib.createGunzip(),res,done);
  else pipeline(stream,res,done);
};
