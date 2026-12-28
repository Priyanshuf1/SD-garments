const fs = require('node:fs');
const path = require('node:path');
const {randomUUID} = require('node:crypto');

// Pending photos must never be served by the static file handler.
const directory = path.join(__dirname, '..', 'data', 'review-photos');
const validKey = key => /^[a-f0-9-]{36}\.jpg$/.test(key);
const published = r => !/^REV-200[1-5]$/.test(r.id) && r.status === 'Approved' &&
  Number.isInteger(r.rating) && r.rating >= 1 && r.rating <= 5 && !!String(r.comment || '').trim();

// The shared browser uploader normalizes photos to baseline JPEG.
function decode(value) {
  if (typeof value !== 'string' || value.length > 1400000 || !/^data:image\/jpeg;base64,[a-zA-Z0-9+/]+=*$/.test(value)) return null;
  const data = Buffer.from(value.slice(23), 'base64');
  if (data.length < 64 || data.readUInt16BE(0) !== 0xffd8 || data.readUInt16BE(data.length-2) !== 0xffd9) return null;
  let frame = false;
  const parts = [data.subarray(0,2)];
  for (let offset = 2; offset+4 < data.length;) {
    if (data[offset] !== 255) return null;
    const marker = data[offset+1], length = data.readUInt16BE(offset+2);
    if (length < 2 || offset+length+2 >= data.length) return null;
    // Browsers can add ICC or EXIF blocks on export. Strip all APP and comment segments.
    if ((marker >= 0xe0 && marker <= 0xef) || marker === 0xfe) {
      offset += length + 2;
      continue;
    }
    if (marker === 0xc0) {
      if (frame || length < 11) return null;
      const height = data.readUInt16BE(offset+5), width = data.readUInt16BE(offset+7);
      if (!height || !width || Math.max(width,height) > 1600) return null;
      frame = true;
    } else if (marker === 0xda) {
      return frame && length >= 8 ? Buffer.concat([...parts,data.subarray(offset)]) : null;
    } else if (![0xdb,0xc4,0xdd].includes(marker)) return null;
    parts.push(data.subarray(offset,offset+length+2));
    offset += length + 2;
  }
  return null;
}

function save(bytes) {
  fs.mkdirSync(directory, {recursive:true, mode:0o700});
  const key = randomUUID()+'.jpg';
  fs.writeFileSync(path.join(directory,key), bytes, {flag:'wx',mode:0o600});
  return key;
}
function remove(key) {
  if (validKey(key)) fs.rmSync(path.join(directory,key), {force:true});
}
function serve(res, review) {
  if (!review || !validKey(review.photoKey)) { res.writeHead(404); return res.end(); }
  fs.readFile(path.join(directory, review.photoKey), (err, bytes)=>{
    if (err) { res.writeHead(404); return res.end(); }
    res.writeHead(200, {'Content-Type':'image/jpeg','Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'});
    res.end(bytes);
  });
}
module.exports = {decode, save, remove, serve, published};