// Rebuild with esbuild 0.25.12 available on NODE_PATH (development only).
// Only the Three.js classes used by this storefront and its three addons ship.
const path = require('node:path');
const fs = require('node:fs');
const esbuild = require('esbuild');
const root = path.resolve(__dirname, '../sd-garments-3d');
const source = ['index.html','scene/buildStore.js','scene/batch.js']
  .map(f => fs.readFileSync(path.join(root,f),'utf8')).join('\n');
const symbols = [...new Set([...source.matchAll(/\bTHREE\.(\w+)/g)].map(m=>m[1]))];
const vendor = path.join(root,'vendor/three');
const inputs = [
  'export { '+symbols.join(',')+' } from "three";',
  'export { OrbitControls } from "./examples/jsm/controls/OrbitControls.js";',
  'export { FontLoader } from "./examples/jsm/loaders/FontLoader.js";',
  'export { TextGeometry } from "./examples/jsm/geometries/TextGeometry.js";'
];
esbuild.buildSync({
  stdin:{contents:inputs.join('\n'),resolveDir:vendor},
  format:'esm',bundle:true,minify:true,legalComments:'inline',target:'es2020',
  // Escape embedded GLSL newlines so Windows checkouts preserve shader bytes.
  supported:{'template-literal':false},
  alias:{three:path.join(vendor,'build/three.module.js')},
  outfile:path.join(vendor,'store-engine.min.js')
});
