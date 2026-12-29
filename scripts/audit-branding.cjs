// Run from the project root. Do not log customer content or configuration values.
const fs = require('node:fs');
const files = require('node:child_process').execFileSync('git',['ls-files','--cached','--others','--exclude-standard','-z'],{encoding:'utf8'}).split('\0');
const BRAND_RE = /(?:g[ei]n|j[ei]n)[\s_.-]*d?rage|Z2VucmFnZQ==|R0VOUkFHRQ==|Z2VuLXJhZ2U|Z2VuX3JhZ2U|63393399022|0633\/9339\/9022|judge\.me|notify[-_]me\.app|myshopify\.com|cdn\.shopify\.com|shopify-section|shopify-account/i;
const SKU_FILES = new Set(['data/products.json','seed_admin_data.js','migrate_catalog_to_supabase.js','supabase/schema.sql']);
let count = 0, hits = 0;
for (const path of new Set(files)) {
  if (!path) continue;
  if (/(?:g[ei]n|j[ei]n)[\s_.-]*d?rage|purge_demo_shopify/i.test(path)) {
    console.error(path+' inherited filename');
    hits++;
  }
  const checkSku = SKU_FILES.has(path);
  const checkContent = checkSku || /^(?:[^/]+\.html|server\.js|(?:assets|pages|lib|supabase|migrations|sd-garments-3d)\/.*\.(?:js|css|html|svg|json|sql)|data\/(?:settings|products|collections)\.json|sitemap\.xml|robots\.txt|.*\.webmanifest)$/i.test(path);
  if (!checkContent || !fs.existsSync(path)) continue;
  count++;
  const lines = fs.readFileSync(path,'utf8').split('\n');
  lines.forEach((raw,i) => {
    const line = raw.replace(/\\u([\da-f]{4})|%([\da-f]{2})/gi,(_,u,p)=>String.fromCharCode(parseInt(u||p,16)));
    // Temporary: retained only until live EC2 DB/uploads audit confirms zero legacy upload paths.
    if (path === 'server.js' && line.trim() === "const previousUploadPrefix = '/assets/uploads/genrage_';") return;
    if (BRAND_RE.test(line)) {
      console.error(path+':'+(i+1)+' inherited store reference');
      hits++;
    }
    if (checkSku && /(?:\b|['"`])GR-[A-Z0-9]+/.test(line)) {
      console.error(path+':'+(i+1)+' legacy GR- SKU/ID reference');
      hits++;
    }
  });
}
console.log(count+' storefront, catalog and backend files scanned, '+hits+' unexpected references');
if (hits) process.exitCode=1;
