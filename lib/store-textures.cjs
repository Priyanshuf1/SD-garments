// A fixed number of immutable transport bundles per Blender export. Length
// framing lets the browser decode each original WebP/PNG without re-encoding.
const fs = require('node:fs/promises');
const path = require('node:path');
const index = require('../sd-garments-3d/models/store-index.json');
const dir = path.join(__dirname, '../sd-garments-3d');
const files = Object.keys(index.files);
const groups = new Map([['fast-v1.bin', files]]);
const cache = new Map();
for (let i = 0; i < files.length; i += 12) {
  groups.set('detail-' + i / 12 + '-v1.bin', files.slice(i, i + 12));
}

async function readImage(file, fast) {
  const id = Number.parseInt(file, 10);
  let data;
  if (!fast && [23, 24, 25, 31, 38].includes(id)) {
    const [start, length] = index.files[file];
    const source = await fs.open(path.join(dir, 'models', index.file), 'r');
    try {
      data = Buffer.alloc(length);
      let offset = 0;
      while (offset < length) {
        const { bytesRead } = await source.read(data, offset, length - offset, start + offset);
        if (!bytesRead) throw Error('Incomplete model texture');
        offset += bytesRead;
      }
    } finally { await source.close(); }
  } else {
    data = await fs.readFile(path.join(dir, 'assets', fast ? 'web-tex-fast' : 'web-tex', id + '.webp'));
  }
  const header = Buffer.alloc(5);
  header.writeUInt8(id);
  header.writeUInt32LE(data.length, 1);
  return [header, data];
}

// Only the known names can populate this cache (~11 MB total). Coalesce
// concurrent cold requests and allow a retry after a missing file is restored.
module.exports = function textureBundle(asset) {
  if (!groups.has(asset)) return null;
  if (!cache.has(asset)) {
    const pending = Promise.all(groups.get(asset).map(file => readImage(file, asset === 'fast-v1.bin')))
      .then(parts => Buffer.concat(parts.flat()))
      .catch(error => { cache.delete(asset); throw error; });
    cache.set(asset, pending);
  }
  return cache.get(asset);
};
