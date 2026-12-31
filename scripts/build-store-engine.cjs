// Rebuild with esbuild 0.25.12 available on NODE_PATH (development only).
// Only the Three.js classes used by this storefront and its addons ship.
const path = require('node:path');
const fs = require('node:fs');
const esbuild = require('esbuild');
const root = path.resolve(__dirname, '../sd-garments-3d');
const source = ['index.html','scene/buildStore.js','scene/batch.js','scene/stream.js','scene/render.js']
  .map(f => fs.readFileSync(path.join(root,f),'utf8')).join('\n');
const symbols = [...new Set([...source.matchAll(/\bTHREE\.(\w+)/g)].map(m=>m[1]))];
const vendor = path.join(root,'vendor/three');
const inputs = [
  'export { '+symbols.join(',')+' } from "three";',
  'export { OrbitControls } from "./examples/jsm/controls/OrbitControls.js";',
  'export { GLTFLoader } from "./examples/jsm/loaders/GLTFLoader.js";',
  'export { HDRLoader } from "./examples/jsm/loaders/HDRLoader.js";',
  'export { EffectComposer } from "./examples/jsm/postprocessing/EffectComposer.js";',
  'export { RenderPass } from "./examples/jsm/postprocessing/RenderPass.js";',
  'export { UnrealBloomPass } from "./examples/jsm/postprocessing/UnrealBloomPass.js";',
  'export { OutputPass } from "./examples/jsm/postprocessing/OutputPass.js";',
  'export { mergeGeometries } from "./examples/jsm/utils/BufferGeometryUtils.js";',
  'export { FontLoader } from "./examples/jsm/loaders/FontLoader.js";',
  'export { TextGeometry } from "./examples/jsm/geometries/TextGeometry.js";'
];
const options = {
  format:'esm',bundle:true,minify:true,legalComments:'inline',target:'es2020',
  // Escape embedded GLSL newlines so Windows checkouts preserve shader bytes.
  supported:{'template-literal':false},
  alias:{three:path.join(vendor,'build/three.module.js')},
};
function build(file,lines) {
  esbuild.buildSync({...options,stdin:{contents:lines.join('\n'),resolveDir:vendor},outfile:path.join(vendor,file)});
}
build('store-engine.min.js',inputs);
// Keep WebGL and the material compilers off the browsing thread.
build('store-controls.min.js',[
  'export { PerspectiveCamera, Vector3, MathUtils } from "three";',
  'export { OrbitControls } from "./examples/jsm/controls/OrbitControls.js";'
]);
