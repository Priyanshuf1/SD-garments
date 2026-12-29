// Run from the project root. Do not log customer content or configuration values.
const fs = require('node:fs');
const files = require('node:child_process').execFileSync('git',['ls-files','--cached','--others','--exclude-standard','-z'],{encoding:'utf8'}).split('\0');
let count = 0, hits = 0;
for (const path of new Set(files)) {
  if (/^(?:assets|images|sd-garments-3d)\/.*(?:g[ei]n|j[ei]n)[\s_.-]*d?rage/i.test(path)) {
    console.error(path+' inherited media filename');
    hits++;
  }
  if (!/^(?:[^/]+\.html|server\.js|(?:assets|pages|lib|supabase|migrations|sd-garments-3d)\/.*\.(?:js|css|html|svg|json|sql)|data\/(?:settings|products|collections)\.json|sitemap.xml|robots.txt|.*\.webmanifest)$/i.test(path) || !fs.existsSync(path)) continue;
  count++;
  const lines = fs.readFileSync(path,'utf8').split('\n');
  lines.forEach((raw,i) => {
    const line = raw.replace(/\\u([\da-f]{4})|%([\da-f]{2})/gi,(_,u,p)=>String.fromCharCode(parseInt(u||p,16)));
    if (path === 'assets/js/brand-storage.js' && line.trim() === "const legacy = key => 'genrage_' + key;") return;
    if (path === 'server.js' && line.trim() === "if (cookies['genrage_session']) return cookies['genrage_session']; // Legacy session until expiry") return;
    if (path === 'server.js' && line.trim() === "const previousUploadPrefix = '/assets/uploads/genrage_';") return;
    if (/(?:g[ei]n|j[ei]n)[\s_.-]*d?rage|Z2VucmFnZQ==|R0VOUkFHRQ==|63393399022|judge\.me|notify-me\.app|myshopify\.com/i.test(line)) {
      console.error(path+':'+(i+1)+' inherited store reference');
      hits++;
    }
  });
}
console.log(count+' storefront and backend files scanned, '+hits+' unexpected references');
if (hits) process.exitCode=1;
