// Safe PII-free live PostgreSQL branding auditor & transactional cleaner.
// Usage:
//   docker exec -i alleyrich-storefront node - --audit < scripts/clean_live_branding.js
//   docker exec -i alleyrich-storefront node - --apply < scripts/clean_live_branding.js
'use strict';

const { Client } = require('pg');

const APPLY = process.argv.includes('--apply');
const TOKEN_RE_SQL = '(gen[-_ .]?rage|j[ei]n[-_ .]?rage|rage\\s*studios|\\yrage\\y|data-mce-|gokwik|0633/9339/9022|63393399022|cdn\\.shopify|myshopify|judge\\.me|notify[-_]me\\.app|Z2VucmFnZQ|R0VOUkFHRQ)';
const TOKEN_RE_JS = /(gen[-_ .]?rage|j[ei]n[-_ .]?rage|rage\s*studios|\brage\b|data-mce-|gokwik|0633\/9339\/9022|63393399022|cdn\.shopify|myshopify|judge\.me|notify[-_]me\.app|Z2VucmFnZQ|R0VOUkFHRQ)/gi;
const SKU_RE_SQL = '(^|[^A-Za-z0-9])GR-[A-Za-z0-9]+';

function replaceBrand(val) {
  if (typeof val !== 'string') return val;
  let out = val
    .replaceAll('/assets/uploads/genrage_', '/assets/uploads/alleyrich_')
    .replaceAll('genrage_basics', 'alleyrich_basics')
    .replaceAll('GENRAGE', 'ALLEYRICH')
    .replaceAll('Genrage', 'Alleyrich')
    .replaceAll('genrage', 'alleyrich')
    .replace(/gen[-_ .]?rage/gi, (m) => {
      if (m === m.toUpperCase()) return 'ALLEYRICH';
      if (m[0] === m[0].toUpperCase()) return 'Alleyrich';
      return 'alleyrich';
    })
    .replace(/j[ei]n[-_ .]?rage/gi, 'alleyrich')
    .replace(/RAGE\s+STUDIOS/gi, 'ALLEYRICH')
    .replaceAll('rage-black-unisex-shorts', 'alleyrich-black-unisex-shorts')
    .replaceAll('Rage Black Unisex Shorts', 'Alleyrich Black Unisex Shorts')
    .replaceAll('RAGE-BLACK-SHORTS', 'AR-BLACK-SHORTS')
    .replace(/\bRAGE\b/g, 'ALLEYRICH')
    .replace(/\bRage\b/g, 'Alleyrich')
    .replace(/\brage\b/g, 'alleyrich')
    .replace(/\s+data-mce-[a-z-]+="[^"]*"/gi, '');
  return out;
}

function deepCleanValue(val) {
  if (typeof val === 'string') return replaceBrand(val);
  if (Array.isArray(val)) return val.map(deepCleanValue);
  if (val && typeof val === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      if (k === 'sku' && typeof v === 'string' && /^GR-/i.test(v)) {
        out[k] = 'AR-' + v.slice(3);
      } else {
        out[k] = deepCleanValue(v);
      }
    }
    return out;
  }
  return val;
}

function extractTokens(str) {
  const found = new Set();
  for (const m of String(str || '').matchAll(TOKEN_RE_JS)) {
    found.add(m[0].toLowerCase());
  }
  return [...found].sort();
}

async function auditAllTables(client) {
  const { rows: tables } = await client.query(`
    SELECT table_name FROM information_schema.tables
    WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
    ORDER BY table_name
  `);
  console.log(`\n=== DATABASE AUDIT (${tables.length} tables, PII-free) ===`);
  let totalHits = 0;
  for (const { table_name } of tables) {
    if (!/^[a-z0-9_]+$/i.test(table_name)) continue;
    const { rows } = await client.query(
      `SELECT row_to_json(t) AS row_obj, row_to_json(t)::text AS row_txt FROM "${table_name}" t WHERE row_to_json(t)::text ~* $1`,
      [TOKEN_RE_SQL]
    );
    const hasUploadPrefix = rows.some((r) => /\/assets\/uploads\/genrage_/i.test(r.row_txt));
    const tokens = new Set();
    const fields = new Set();
    for (const r of rows) {
      for (const tok of extractTokens(r.row_txt)) tokens.add(tok);
      for (const [k, v] of Object.entries(r.row_obj || {})) {
        if (TOKEN_RE_JS.test(typeof v === 'string' ? v : JSON.stringify(v))) {
          fields.add(k);
        }
        TOKEN_RE_JS.lastIndex = 0;
      }
    }
    if (rows.length) {
      totalHits += rows.length;
      console.log(`  HIT  table=${table_name} rows=${rows.length} fields=${[...fields].sort().join(',')} uploadPrefix=${hasUploadPrefix} tokens=${[...tokens].join(',')}`);
    } else {
      console.log(`  OK   table=${table_name} rows=0`);
    }
    if (table_name === 'products' || table_name === 'product_variants' || table_name === 'orders') {
      const { rows: grRows } = await client.query(
        `SELECT COUNT(*)::int AS cnt FROM "${table_name}" t WHERE row_to_json(t)::text ~ $1`,
        [SKU_RE_SQL]
      );
      if (grRows[0].cnt > 0) {
        console.log(`  SKU  table=${table_name} rows_with_GR_prefix=${grRows[0].cnt}`);
      }
    }
  }
  console.log(`Total tables rows matching brand/legacy tokens: ${totalHits}`);
  return totalHits;
}

(async () => {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error('DATABASE_URL missing inside container');
  const client = new Client({ connectionString });
  await client.connect();
  try {
    console.log(`Mode: ${APPLY ? 'APPLY (transactional)' : 'AUDIT (read-only)'}`);
    await auditAllTables(client);

    if (!APPLY) return;

    await client.query('BEGIN');
    try {
      // 1. Clean products table (keep handle rename map for updating wishlists/carts)
      const { rows: prodRows } = await client.query(
        'SELECT id, handle, title, body_html, vendor, category, product_type, homepage_section, tags, variants, images, raw_data FROM products'
      );
      const handleMap = new Map();
      const existingHandles = new Set(prodRows.map((p) => p.handle));
      let prodUpdated = 0;

      for (const p of prodRows) {
        let newHandle = replaceBrand(p.handle);
        if (newHandle !== p.handle) {
          if (existingHandles.has(newHandle)) {
            let suffix = 2;
            while (existingHandles.has(`${newHandle}-${suffix}`)) suffix++;
            newHandle = `${newHandle}-${suffix}`;
          }
          existingHandles.delete(p.handle);
          existingHandles.add(newHandle);
          handleMap.set(p.handle, newHandle);
        }
        const newTitle = replaceBrand(p.title);
        const newBody = replaceBrand(p.body_html);
        const newVendor = replaceBrand(p.vendor);
        const newCat = replaceBrand(p.category);
        const newType = replaceBrand(p.product_type);
        const newHome = replaceBrand(p.homepage_section);
        const newTags = deepCleanValue(p.tags);
        const newVariants = deepCleanValue(p.variants);
        const newImages = deepCleanValue(p.images);
        const newRaw = deepCleanValue(p.raw_data);

        const changed =
          newHandle !== p.handle ||
          newTitle !== p.title ||
          newBody !== p.body_html ||
          newVendor !== p.vendor ||
          newCat !== p.category ||
          newType !== p.product_type ||
          newHome !== p.homepage_section ||
          JSON.stringify(newTags) !== JSON.stringify(p.tags) ||
          JSON.stringify(newVariants) !== JSON.stringify(p.variants) ||
          JSON.stringify(newImages) !== JSON.stringify(p.images) ||
          JSON.stringify(newRaw) !== JSON.stringify(p.raw_data);

        if (changed) {
          await client.query(
            `UPDATE products
             SET handle=$1, title=$2, body_html=$3, vendor=$4, category=$5, product_type=$6,
                 homepage_section=$7, tags=$8::jsonb, variants=$9::jsonb, images=$10::jsonb,
                 raw_data=$11::jsonb, updated_at=NOW()
             WHERE id=$12`,
            [
              newHandle,
              newTitle,
              newBody,
              newVendor,
              newCat,
              newType,
              newHome,
              JSON.stringify(newTags),
              JSON.stringify(newVariants),
              JSON.stringify(newImages),
              newRaw === null ? null : JSON.stringify(newRaw),
              p.id,
            ]
          );
          prodUpdated++;
        }
      }
      console.log(`\nProducts updated: ${prodUpdated} | Handles renamed: ${handleMap.size}`);

      // 2. Clean product_variants SKUs (GR- -> AR-) safely checking uniqueness
      const { rows: allVars } = await client.query('SELECT id, sku FROM product_variants');
      const skuSet = new Set(allVars.map((v) => v.sku).filter(Boolean));
      let skuUpdated = 0;
      for (const v of allVars) {
        if (!v.sku || !/^GR-/i.test(v.sku)) continue;
        let nextSku = 'AR-' + v.sku.slice(3);
        if (skuSet.has(nextSku)) {
          nextSku = `AR-${v.sku.slice(3)}-${String(v.id).slice(0, 6)}`;
        }
        skuSet.delete(v.sku);
        skuSet.add(nextSku);
        await client.query('UPDATE product_variants SET sku=$1, updated_at=NOW() WHERE id=$2', [nextSku, v.id]);
        skuUpdated++;
      }
      console.log(`Variant SKUs updated (GR- -> AR-): ${skuUpdated}`);

      // 3. Clean legacy brand/upload strings inside customer wishlists & carts (always run even if handleMap is empty; never touch customer email/name/phone!)
      const { rows: tablesExist } = await client.query(
        `SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_name='customers'`
      );
      if (tablesExist.length) {
        const { rows: custs } = await client.query(
          `SELECT id, wishlist, cart FROM customers WHERE (wishlist::text ~* $1 OR cart::text ~* $1)`,
          [TOKEN_RE_SQL]
        );
        let custUpdated = 0;
        for (const c of custs) {
          const origW = JSON.stringify(c.wishlist ?? []);
          const origK = JSON.stringify(c.cart ?? []);
          let w = JSON.stringify(deepCleanValue(c.wishlist ?? []));
          let k = JSON.stringify(deepCleanValue(c.cart ?? []));
          for (const [oldH, newH] of handleMap.entries()) {
            w = w.replaceAll(oldH, newH);
            k = k.replaceAll(oldH, newH);
          }
          if (w !== origW || k !== origK) {
            await client.query('UPDATE customers SET wishlist=$1::jsonb, cart=$2::jsonb, updated_at=NOW() WHERE id=$3', [w, k, c.id]);
            custUpdated++;
          }
        }
        console.log(`Customer carts/wishlists updated: ${custUpdated}`);
      }

      // 4. Replace dead legacy Shopify CDN image URLs inside orders.raw_data AND orders.items (never touch order IDs, amounts, or customer PII!)
      const { rows: ordTbl } = await client.query(
        `SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_name='orders'`
      );
      if (ordTbl.length) {
        const deadRe = /https:\/\/cdn\.shopify\.com\/s\/files\/1\/0633\/9339\/9022\/files\/[^"\\]+/gi;
        const { rows: ordRows } = await client.query(
          `SELECT id, items, raw_data FROM orders WHERE raw_data::text ~* 'cdn\\.shopify\\.com/s/files/1/0633/9339/9022/|gokwik' OR items::text ~* 'cdn\\.shopify\\.com/s/files/1/0633/9339/9022/'`
        );
        let ordUpdated = 0;
        for (const o of ordRows) {
          const origItems = o.items === null ? null : JSON.stringify(o.items);
          const origRaw = o.raw_data === null ? null : JSON.stringify(o.raw_data);
          const nextItems = origItems === null ? null : origItems.replace(deadRe, '/assets/photo-pending.svg');
          const nextRaw = origRaw === null ? null : origRaw.replace(deadRe, '/assets/photo-pending.svg').replace(/Gokwik\s*UPI/gi, 'UPI').replace(/gokwik/gi, 'online');
          if (nextItems !== origItems || nextRaw !== origRaw) {
            await client.query('UPDATE orders SET items=$1::jsonb, raw_data=$2::jsonb, updated_at=NOW() WHERE id=$3', [nextItems, nextRaw, o.id]);
            ordUpdated++;
          }
        }
        console.log(`Order items/raw_data dead Shopify image URLs replaced: ${ordUpdated}`);
      }

      // 5. Assert zero remaining brand/GR- hits in products & product_variants before COMMIT!
      const { rows: leftProd } = await client.query(
        `SELECT COUNT(*)::int AS cnt FROM products t WHERE row_to_json(t)::text ~* $1`,
        [TOKEN_RE_SQL]
      );
      const { rows: leftVar } = await client.query(
        `SELECT COUNT(*)::int AS cnt FROM product_variants t WHERE row_to_json(t)::text ~* $1 OR sku ~* '^GR-'`,
        [TOKEN_RE_SQL]
      );
      const { rows: leftProdSku } = await client.query(
        `SELECT COUNT(*)::int AS cnt FROM products t WHERE row_to_json(t)::text ~ $1`,
        [SKU_RE_SQL]
      );
      if (leftProd[0].cnt || leftVar[0].cnt || leftProdSku[0].cnt) {
        throw new Error(`POST-CLEAN CHECK FAILED: products=${leftProd[0].cnt}, variants=${leftVar[0].cnt}, product_GR=${leftProdSku[0].cnt}`);
      }

      await client.query('COMMIT');
      console.log('COMMITTED cleanly. Zero remaining brand or GR- SKU hits in products & product_variants!');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    }

    await auditAllTables(client);
  } finally {
    await client.end();
  }
})().catch((err) => {
  console.error('ERROR:', err.message);
  process.exit(1);
});
