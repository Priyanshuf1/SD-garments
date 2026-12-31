import * as THREE from '../vendor/three/store-engine.min.js?v=1';

// Only the building is static. Keep the title, lights and translucent glass
// separate so their camera-facing animation and depth sorting are unchanged.
export async function batchStore(root, yieldToPage) {
  root.updateMatrixWorld(true);
  const byMaterial = new Map();
  const originals = [];
  root.traverse(mesh => {
    if (!mesh.isMesh) return;
    const geo = mesh.geometry;
    const multi = Array.isArray(mesh.material);
    const materials = multi ? mesh.material : [mesh.material];
    if (!geo.attributes.uv || !geo.attributes.normal ||
        materials.some(m => m.transparent && m.blending !== THREE.AdditiveBlending)) return;
    const groups = multi ? geo.groups : [{start:0, count:geo.index?.count ?? geo.attributes.position.count, materialIndex:0}];
    if (!groups.length) return;
    originals.push(mesh);
    for (const group of groups) {
      const mat = materials[group.materialIndex];
      const key = mat.id + ':' + Number(mesh.castShadow) + Number(mesh.receiveShadow);
      if (!byMaterial.has(key)) byMaterial.set(key,{mat, mesh, parts:[], count:0});
      const batch = byMaterial.get(key);
      batch.count += group.count;
      batch.parts.push({mesh,start:group.start,count:group.count});
    }
  });

  // Transform positions/normals once, with a single allocation per attribute.
  const normalMatrix = new THREE.Matrix3();
  const v = new THREE.Vector3();
  let deadline = performance.now() + 8;
  for (const {mat, mesh, parts, count} of byMaterial.values()) {
    if (performance.now() >= deadline) {
      await yieldToPage();
      deadline = performance.now() + 8;
    }
    const geo = new THREE.BufferGeometry();
    const position = new THREE.BufferAttribute(new Float32Array(count*3),3);
    const normal = new THREE.BufferAttribute(new Float32Array(count*3),3);
    const uv = new THREE.BufferAttribute(new Float32Array(count*2),2);
    let next = 0;
    for (const part of parts) {
      const {geometry, matrixWorld} = part.mesh;
      normalMatrix.getNormalMatrix(matrixWorld);
      const attrs = geometry.attributes;
      for (let i=part.start, end=i+part.count; i<end; ++i,++next) {
        const src = geometry.index ? geometry.index.getX(i) : i;
        v.fromBufferAttribute(attrs.position,src).applyMatrix4(matrixWorld);
        position.setXYZ(next,v.x,v.y,v.z);
        v.fromBufferAttribute(attrs.normal,src).applyNormalMatrix(normalMatrix);
        normal.setXYZ(next,v.x,v.y,v.z);
        uv.setXY(next,attrs.uv.getX(src),attrs.uv.getY(src));
      }
    }
    geo.setAttribute('position',position);
    geo.setAttribute('normal',normal);
    geo.setAttribute('uv',uv);
    const merged = new THREE.Mesh(geo,mat);
    merged.castShadow = mesh.castShadow;
    merged.receiveShadow = mesh.receiveShadow;
    merged.matrixAutoUpdate = false;
    root.add(merged);
  }
  for (const mesh of originals) mesh.removeFromParent();
  root.traverse(node => {node.updateMatrix();node.matrixAutoUpdate=false;});
}
