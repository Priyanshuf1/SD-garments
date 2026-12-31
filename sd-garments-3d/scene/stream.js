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

export function progressiveLoader(loader,base,signal,optBase = '',optIds = null,fastBase = '') {
  const maps = new Map();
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
        // Decode the sign and solar cells during geometry preparation so
        // these small, highly visible details are ready for the first draw.
        if (image.name === 'blade_sign_real' || image.name === 'solar_panel_real') {
          const earlyUrl = fastUrl || record.url;
          record.early = loadImage(earlyUrl,signal).then(bitmap => {
            texture.image = bitmap;
            texture.needsUpdate = true;
            return bitmap;
          }).catch(() => null);
        }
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
    const source = new THREE.Source(image);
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

  async function runStage(items, useFast, concurrency, renderer, invalidate, gate) {
    const queue = items.map(item => ({
      item,
      url: useFast ? item.fastUrl : item.url,
      early: useFast ? item.early : null,
      retried: false
    }));
    const total = queue.length;
    let completed = 0;
    async function next() {
      while (queue.length && !signal.aborted) {
        if (gate?.paused?.()) await gate.wait();
        if (signal.aborted) return;
        const job = queue.shift();
        try {
          const image = await job.early || await loadImage(job.url, signal, false, useFast ? 'high' : 'low');
          if (gate?.paused?.()) await gate.wait();
          await yieldTask();
          if (signal.aborted) {
            if (typeof image?.close === 'function') try { image.close(); } catch {}
            return;
          }
          applyBitmap(job.item, image, renderer);
          completed++;
          invalidate();
        } catch {
          if (!job.retried && !signal.aborted) {
            job.retried = true;
            if (job.item.fallbackUrl && job.url !== job.item.fallbackUrl) job.url = job.item.fallbackUrl;
            queue.push(job);
          } else if (!signal.aborted) console.warn('Store texture unavailable', job.url);
        }
      }
    }
    await Promise.all(Array.from({length: concurrency}, next));
    return { completed, total };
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
      const stage1 = await runStage(items, true, 8, renderer, invalidate, gate);
      onStage1?.(stage1);
      // Let the user interact with Stage 1 immediately before Stage 2 swaps full HD silently.
      await yieldTask();
      const stage2 = await runStage(items, false, 3, renderer, invalidate, gate);
      return stage2;
    }
    return runStage(items, false, 6, renderer, invalidate, gate);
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
