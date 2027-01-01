import * as THREE from '../vendor/three/store-engine.min.js?v=blender2';
const {mergeGeometries} = THREE;

// The initial glTF has the complete mesh and original materials. Start each
// image at its approximate average so it can be replaced without recompiling
// shaders, preserving GLTFLoader's UV transforms, samplers and color spaces.
const baseColors = {
  1:'aaa29f',6:'6a6258',9:'4d4e4e',12:'b19c79',15:'7f7466',23:'343d53',
  24:'262524',25:'c7ccd3',27:'c2aa9c',29:'4d718d',31:'d5bfae',33:'a18640',
  36:'726e69',38:'3d341d',41:'ab8f5a',42:'646d68',43:'9d6669',45:'ab947c',
  47:'d5c5a1',48:'711b24',49:'89aacc',50:'706657',51:'767069',52:'c67886',
  53:'326c60',54:'9c2b29',55:'745e57',56:'956e66'
};

const yieldTask = () => globalThis.scheduler?.yield?.() ?? new Promise(done => setTimeout(done,0));

export async function loadImage(url,signal,flip = false,priority = 'low') {
  if (typeof createImageBitmap === 'function') {
    const response = await fetch(url,{signal,priority});
    if (!response.ok) throw Error('Image unavailable');
    return createImageBitmap(await response.blob(),{
      imageOrientation:flip ? 'flipY' : 'none', colorSpaceConversion:'none'
    });
  }
  const image = new Image();
  image.decoding = 'async';
  image.src = url;
  await image.decode();
  if (!flip) return image;
  const canvas = document.createElement('canvas');
  canvas.width = image.width;
  canvas.height = image.height;
  const ctx = canvas.getContext('2d');
  ctx.translate(0,canvas.height);
  ctx.scale(1,-1);
  ctx.drawImage(image,0,0);
  return canvas;
}

// Each bundle contains [image id, little-endian byte count, original image]
// records. A rolling deployment or cache miss can use the individual URLs.
async function readBundle(url, signal, priority) {
  if (typeof createImageBitmap !== 'function') return null;
  try {
    const response = await fetch(url, {signal, priority});
    if (!response.ok) return null;
    const data = new DataView(await response.arrayBuffer());
    const images = new Map();
    for (let pos = 0; pos < data.byteLength;) {
      const id = data.getUint8(pos);
      const length = data.getUint32(pos + 1, true);
      pos += 5;
      if (!length || pos + length > data.byteLength || images.has(id)) return null;
      const type = data.getUint8(pos) === 0x89 ? 'image/png' : 'image/webp';
      images.set(id, new Blob([new Uint8Array(data.buffer, pos, length)], {type}));
      pos += length;
    }
    return images;
  } catch { return null; }
}

export function progressiveLoader(loader,base,signal,optBase = '',optIds = null,fastBase = '') {
  const maps = new Map();
  const preview = fastBase && readBundle(base + 'fast-v1.bin', signal, 'high');
  loader.register(parser => ({
    name:'StoreTextures',
    loadTexture(index) {
      const def = parser.json.textures[index];
      const image = parser.json.images[def.source];
      const id = def.source;
      let record = maps.get(id);
      if (!record) {
        const fill = typeof OffscreenCanvas === 'function' ? new OffscreenCanvas(1,1) : document.createElement('canvas');
        fill.width = fill.height = 1;
        const ctx = fill.getContext('2d');
        ctx.fillStyle = '#' + (baseColors[id] || (image.name?.includes('_nor') ? '8080ff' : 'bfbfbf'));
        ctx.fillRect(0,0,1,1);
        const texture = new THREE.Texture(fill);
        texture.flipY = false;
        texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
        texture.name = image.name;
        texture.userData.sourceIndex = id;
        const fallbackUrl = base + image.uri;
        const url = optBase && optIds?.has(id) ? optBase + id + '.webp' : fallbackUrl;
        const fastUrl = fastBase ? fastBase + id + '.webp' : '';
        record = {texture, url, fastUrl, fallbackUrl, targets:new Set(), id};
        maps.set(id,record);
      }
      const texture = record.texture.clone();
      parser.associations.set(texture,{textures:index});
      return Promise.resolve(texture);
    }
  }));

  function applyBitmap(item, image, renderer) {
    const first = item.targets.values().next().value;
    const prevSource = first?.source;
    const prevData = prevSource?.data;
    const source = new THREE.Texture(image).source;
    for (const texture of item.targets) {
      texture.dispose();
      texture.source = source;
      texture.needsUpdate = true;
    }
    renderer.initTexture(first);
    if (prevData && prevData !== image && typeof prevData.close === 'function') {
      try { prevData.close(); } catch {}
    }
  }

  async function runStage(items, fast, renderer, invalidate, gate) {
    const queue = items.slice();
    const packs = new Map();
    let completed = 0;
    async function decode(item) {
      const group = Math.floor(item.id / 12);
      if (!fast && !packs.has(group)) {
        packs.set(group, readBundle(base + 'detail-' + group + '-v1.bin', signal, 'low'));
      }
      const images = await (fast ? preview : packs.get(group));
      const blob = images?.get(item.id);
      if (blob) {
        images.delete(item.id);
        try { return await createImageBitmap(blob, {imageOrientation:'none',colorSpaceConversion:'none'}); }
        catch { /* Try the individual asset below. */ }
      }
      const url = fast ? item.fastUrl : item.url;
      try { return await loadImage(url, signal, false, fast ? 'high' : 'low'); }
      catch (err) {
        if (signal.aborted || url === item.fallbackUrl) throw err;
        return loadImage(item.fallbackUrl, signal);
      }
    }
    async function next() {
      // Reserve work before waiting. Several decoders can wake on the same
      // pointer release even if only one texture is left in the queue.
      while (queue.length && !signal.aborted) {
        const item = queue.shift();
        if (!fast && gate?.paused()) await gate.wait();
        if (signal.aborted) return;
        try {
          const image = await decode(item);
          if (!fast) {
            await yieldTask();
            if (gate?.paused()) await gate.wait();
          }
          if (signal.aborted) { image.close?.(); return; }
          applyBitmap(item, image, renderer);
          completed++;
          if (!fast && completed % 6 === 0) invalidate();
        } catch {
          if (!signal.aborted) console.warn('Store texture unavailable', item.id);
        }
      }
    }
    await Promise.all(Array.from({length: fast ? 6 : 3}, next));
    return {completed, total:items.length};
  }

  async function finish(materials,renderer,invalidate,gate,onStage1) {
    for (const material of materials) {
      for (const texture of Object.values(material)) {
        if (texture?.isTexture) maps.get(texture.userData.sourceIndex)?.targets.add(texture);
      }
    }
    // Decals, solar array and display colors before surface-detail maps.
    const order = [24,23,38,33,6,15,9,42,43,55,56,54,53,52,1,12,31,25];
    const priority = id => order.includes(id) ? order.indexOf(id) : 100+id;
    const items = [...maps.values()].filter(item=>item.targets.size)
      .sort((a,b)=>priority(a.id)-priority(b.id));
    if (fastBase) {
      const stage1 = await runStage(items, true, renderer, invalidate, gate);
      onStage1?.(stage1);
      // Let the user interact with Stage 1 immediately before Stage 2 swaps full HD silently.
      await yieldTask();
    }
    return runStage(items, false, renderer, invalidate, gate);
  }
  return finish;
}

// Collapse static, opaque draws by material. Every vertex, face and UV stays
// in the scene. Leave transparent panes separate for correct depth sorting.
export async function batchBuilding(root) {
  root.updateMatrixWorld(true);
  const groups = new Map();
  root.traverse(mesh => {
    if (!mesh.isMesh || mesh.isSkinnedMesh || mesh.material.transparent ||
        Array.isArray(mesh.material) || mesh.children.length || mesh.morphTargetInfluences) return;
    const geometry = mesh.geometry;
    const key = [mesh.material.id,!!geometry.index,mesh.castShadow,mesh.receiveShadow,
      ...Object.keys(geometry.attributes).sort()].join(':');
    if (!groups.has(key)) groups.set(key,[]);
    groups.get(key).push(mesh);
  });
  const inverse = root.matrixWorld.clone().invert();
  let until = performance.now()+10;
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const first = group[0];
    const parts = group.map(mesh => mesh.geometry.clone()
      .applyMatrix4(new THREE.Matrix4().multiplyMatrices(inverse,mesh.matrixWorld)));
    const combined = mergeGeometries(parts);
    if (!combined) continue;
    const batch = new THREE.Mesh(combined,first.material);
    batch.castShadow = first.castShadow;
    batch.receiveShadow = first.receiveShadow;
    root.add(batch);
    for (const mesh of group) mesh.removeFromParent();
    if (performance.now() >= until) {
      await yieldTask();
      until = performance.now()+10;
    }
  }
  root.traverse(obj => {obj.updateMatrix(); obj.matrixAutoUpdate = false;});
}
