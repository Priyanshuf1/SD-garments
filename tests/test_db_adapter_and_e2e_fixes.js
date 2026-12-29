/**
 * ALLEYRICH Production PostgreSQL Adapter, Security & E2E Verification Suite
 * Exercises every SQL query builder with parameter validation, transaction flows,
 * coupon & stock fixes, CSRF/path-traversal shields, session revocation,
 * AI chat endpoint, and cross-device empty-array cart/wishlist clearing.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');

// Snapshot mutable data/*.json so tests remain completely clean on disk
const DATA_DIR = path.join(__dirname, '..', 'data');
const SNAPSHOT_FILES = ['customers.json', 'orders.json', 'discounts.json', 'subscribers.json', 'sessions.json', 'otps.json'];
const snapshots = {};
for (const file of SNAPSHOT_FILES) {
  const full = path.join(DATA_DIR, file);
  snapshots[file] = fs.existsSync(full) ? fs.readFileSync(full, 'utf8') : null;
}

function restoreSnapshots() {
  for (const file of SNAPSHOT_FILES) {
    const full = path.join(DATA_DIR, file);
    if (snapshots[file] !== null) {
      fs.writeFileSync(full, snapshots[file], 'utf8');
    } else if (fs.existsSync(full)) {
      fs.unlinkSync(full);
    }
  }
}

// Configure test environment before requiring db/security/server
process.env.NODE_ENV = 'test';
process.env.ALLOW_JSON_FALLBACK = 'true';
process.env.ALLOW_SYNTHETIC_AWB = 'true';
process.env.APP_DOMAIN = 'alleyrich.com';
process.env.TRUST_PROXY = 'true';
process.env.ADMIN_SECRET_KEY = 'test-admin-secret-key-not-for-production-32';
process.env.AUTH_SESSION_SECRET = 'test-auth-session-secret-not-for-prod-32';
process.env.DATABASE_URL = 'postgres://test_user:test_pass@127.0.0.1:5432/test_db?sslmode=disable';
process.env.BREVO_API_KEY = 'mock_brevo_key_offline_test';
process.env.RESEND_API_KEY = 'mock_resend_key_offline_test';
delete process.env.REDIS_URL;

// Build an in-memory SQL-validating mock PostgreSQL Pool before loading lib/db.js
const recordedQueries = [];
const mockStore = {
  products: new Map(),
  variants: new Map(),
  skuIndex: new Map(),
  coupons: new Map(),
  couponUsages: [],
  customers: new Map(),
  orders: new Map(),
  payments: [],
  subscribers: new Map(),
  sessions: new Map(),
  auditLogs: []
};

function validateSqlAndParams(sql, params = []) {
  assert(!sql.includes('{'), `SQL contains unexpanded/broken JS brace syntax: ${sql}`);
  const placeholders = [...sql.matchAll(/\$(\d+)/g)].map(m => parseInt(m[1], 10));
  if (placeholders.length > 0) {
    const maxParam = Math.max(...placeholders);
    assert(
      params.length >= maxParam,
      `SQL expects $${maxParam} but only ${params.length} params given.\nSQL: ${sql}`
    );
  }
}

async function handleMockQuery(sql, params = []) {
  validateSqlAndParams(sql, params);
  recordedQueries.push({ sql: sql.trim(), params });
  const norm = sql.replace(/\s+/g, ' ').trim();

  if (norm === 'BEGIN;' || norm === 'COMMIT;' || norm === 'ROLLBACK;' || norm === 'SELECT 1 AS ok;') {
    return { rows: [{ ok: 1 }], rowCount: 1 };
  }
  if (norm.includes('pg_advisory_lock') || norm.includes('pg_advisory_unlock')) {
    return { rows: [{ ok: 1 }], rowCount: 1 };
  }
  // Mirror the catalog and current stock join used by db.products.getAll().
  if (norm.startsWith('SELECT p.*, stock.quantities FROM products p')) {
    const rows = [...mockStore.products.values()].map(product => ({
      ...product,
      quantities: Object.fromEntries([...mockStore.variants.values()]
        .filter(v => String(v.product_id) === String(product.id))
        .map(v => [v.id, v.inventory_quantity]))
    }));
    return {rows, rowCount: rows.length};
  }
  if (norm.startsWith('SELECT count(*) FROM products')) {
    return { rows: [{ count: String(mockStore.products.size || 304) }], rowCount: 1 };
  }
  if (norm.startsWith('SELECT count(*) FROM product_variants')) {
    return { rows: [{ count: String(mockStore.variants.size || 1434) }], rowCount: 1 };
  }
  if (norm.startsWith('SELECT count(*) FROM coupons')) {
    return { rows: [{ count: String(mockStore.coupons.size || 10) }], rowCount: 1 };
  }
  if (norm.startsWith('SELECT id FROM product_variants WHERE sku = $1')) {
    const owner = mockStore.skuIndex.get(params[0]);
    return owner ? { rows: [{ id: owner }], rowCount: 1 } : { rows: [], rowCount: 0 };
  }
  if (norm.startsWith('INSERT INTO product_variants')) {
    const [id, product_id, sku, title, size, price_paise, compare_at_price_paise, inventory_quantity, is_drop_item, max_qty_per_customer] = params;
    if (sku) {
      const existingOwner = mockStore.skuIndex.get(sku);
      if (existingOwner && existingOwner !== id) {
        throw new Error(`duplicate key value violates unique constraint "product_variants_sku_key" (${sku})`);
      }
      mockStore.skuIndex.set(sku, id);
    }
    const row = { id, product_id, sku, title, size, price_paise, compare_at_price_paise, inventory_quantity, is_drop_item, max_qty_per_customer };
    mockStore.variants.set(id, row);
    return { rows: [row], rowCount: 1 };
  }
  if (norm.startsWith('UPDATE product_variants SET inventory_quantity = inventory_quantity - $1')) {
    const [qty, id] = params;
    const v = mockStore.variants.get(id);
    if (!v || v.inventory_quantity < qty) return { rows: [], rowCount: 0 };
    v.inventory_quantity -= qty;
    return { rows: [v], rowCount: 1 };
  }
  if (norm.startsWith('UPDATE product_variants SET inventory_quantity = inventory_quantity + $1')) {
    const [qty, id] = params;
    const v = mockStore.variants.get(id);
    if (!v) return { rows: [], rowCount: 0 };
    v.inventory_quantity += qty;
    return { rows: [v], rowCount: 1 };
  }
  if (norm.startsWith('SELECT * FROM product_variants WHERE id = $1')) {
    const v = mockStore.variants.get(params[0]);
    return v ? { rows: [v], rowCount: 1 } : { rows: [], rowCount: 0 };
  }
  if (norm.startsWith('INSERT INTO coupons')) {
    if (norm.includes("VALUES ($1, 'percentage', 0, true)")) {
      const code = params[0];
      if (!mockStore.coupons.has(code)) {
        mockStore.coupons.set(code, { code, type: 'percentage', value: 0, is_active: true, usage_count: 0 });
      }
      return { rows: [], rowCount: 1 };
    }
    const [code, type, value, min_order_paise, max_discount_paise, global_usage_limit, per_user_limit, usage_count, is_active, expires_at] = params;
    const row = { code, type, value, min_order_paise, max_discount_paise, global_usage_limit, per_user_limit, usage_count, is_active, expires_at };
    mockStore.coupons.set(code, row);
    return { rows: [row], rowCount: 1 };
  }
  if (norm.startsWith('SELECT * FROM coupons WHERE UPPER(code) = $1')) {
    const c = mockStore.coupons.get(String(params[0]).toUpperCase());
    return c ? { rows: [c], rowCount: 1 } : { rows: [], rowCount: 0 };
  }
  if (norm.startsWith('SELECT code FROM coupons WHERE UPPER(code) = $1')) {
    const c = mockStore.coupons.get(String(params[0]).toUpperCase());
    return c ? { rows: [{ code: c.code }], rowCount: 1 } : { rows: [], rowCount: 0 };
  }
  if (norm.startsWith('SELECT * FROM coupons ORDER BY')) {
    return { rows: Array.from(mockStore.coupons.values()), rowCount: mockStore.coupons.size };
  }
  if (norm.startsWith('DELETE FROM coupons WHERE UPPER(code) = $1')) {
    const existed = mockStore.coupons.delete(String(params[0]).toUpperCase());
    return { rows: [], rowCount: existed ? 1 : 0 };
  }
  if (norm.startsWith('SELECT count(*)::int AS cnt FROM coupon_usages')) {
    const [code, email] = params;
    const cnt = mockStore.couponUsages.filter(u => u.coupon_code.toUpperCase() === code && u.customer_email === email).length;
    return { rows: [{ cnt }], rowCount: 1 };
  }
  if (norm.startsWith('INSERT INTO coupon_usages')) {
    const [coupon_code, order_id, customer_id, customer_email, discount_paise] = params;
    assert(mockStore.coupons.has(coupon_code), `FK violation: missing coupon ${coupon_code}`);
    const row = { id: mockStore.couponUsages.length + 1, coupon_code, order_id, customer_id, customer_email, discount_paise };
    mockStore.couponUsages.push(row);
    return { rows: [row], rowCount: 1 };
  }
  if (norm.startsWith('UPDATE coupons SET usage_count = usage_count + 1')) {
    const c = mockStore.coupons.get(params[0]);
    if (c) c.usage_count = (c.usage_count || 0) + 1;
    return { rows: c ? [c] : [], rowCount: c ? 1 : 0 };
  }
  if (norm.startsWith('INSERT INTO orders')) {
    const existing = mockStore.orders.get(params[0]);
    const row = {
      id: params[0],
      customer_id: params[1],
      customer_email: params[2],
      total: params[3],
      subtotal: params[4],
      shipping_address: params[5],
      items: params[6],
      payment_status: params[7],
      fulfillment_status: params[8],
      awb: params[9],
      raw_data: params[10],
      subtotal_paise: params[11],
      discount_paise: params[12],
      shipping_paise: params[13],
      cod_fee_paise: params[14],
      tax_paise: params[15],
      total_paise: params[16],
      idempotency_key: params[17],
      status: params[18],
      cod_risk_score: params[19],
      cod_risk_reasons: params[20],
      cod_risk_mode: params[21],
      cod_risk_action: params[22],
      cod_confirmed: params[23],
      created_at: existing?.created_at || new Date().toISOString()
    };
    mockStore.orders.set(row.id, row);
    return { rows: [row], rowCount: 1 };
  }
  if (norm.startsWith('SELECT * FROM orders WHERE idempotency_key = $1')) {
    const match = Array.from(mockStore.orders.values()).find(o => o.idempotency_key === params[0]);
    return match ? { rows: [match], rowCount: 1 } : { rows: [], rowCount: 0 };
  }
  if (norm.startsWith('SELECT * FROM orders WHERE id = $1')) {
    const o = mockStore.orders.get(params[0]);
    return o ? { rows: [o], rowCount: 1 } : { rows: [], rowCount: 0 };
  }
  if (norm.includes("raw_data->>'inventoryReleasedAt' IS NULL")) {
    const timeoutMs = Number(params[0] || 0);
    const cutoff = Date.now() - timeoutMs;
    const rows = Array.from(mockStore.orders.values()).filter(r => {
      let raw = {};
      try { raw = typeof r.raw_data === 'string' ? JSON.parse(r.raw_data) : (r.raw_data || {}); } catch (_) {}
      const status = String(r.status || '').toLowerCase();
      const payStatus = String(r.payment_status || '');
      const fulStatus = String(r.fulfillment_status || '');
      const isTarget = status === 'payment_pending' || (!r.cod_confirmed && payStatus.toLowerCase() === 'pending cod confirmation');
      const createdMs = new Date(r.created_at || 0).getTime();
      return isTarget &&
        payStatus !== 'Paid' &&
        !['Cancelled', 'Delivered', 'Refunded'].includes(fulStatus) &&
        !raw.inventoryReleasedAt &&
        createdMs < cutoff;
    });
    return { rows, rowCount: rows.length };
  }
  if (norm.startsWith('SELECT * FROM orders ORDER BY')) {
    return { rows: Array.from(mockStore.orders.values()), rowCount: mockStore.orders.size };
  }
  if (norm.startsWith('UPDATE orders SET')) {
    const id = norm.includes('WHERE id = $2') ? params[1] : params[0];
    const existing = mockStore.orders.get(id);
    if (!existing) return { rows: [], rowCount: 0 };
    if (norm.includes('WHERE id = $2 AND status = $3') && existing.status !== params[2]) {
      return { rows: [], rowCount: 0 };
    }
    const next = { ...existing, updated: true };
    if (norm.startsWith('UPDATE orders SET status = $1')) {
      next.status = params[0];
      if (params[0] === 'paid') next.payment_status = 'Paid';
      if (params[0] === 'refunded') { next.payment_status = 'Refunded'; next.fulfillment_status = 'Refunded'; }
      if (params[0] === 'cancelled') next.fulfillment_status = 'Cancelled';
      if (params[0] === 'fulfilled') next.fulfillment_status = 'Delivered';
    }
    mockStore.orders.set(id, next);
    return { rows: [next], rowCount: 1 };
  }
  if (norm.startsWith('INSERT INTO payments')) {
    const row = {
      id: params[0], order_id: params[1], provider: params[2],
      provider_order_id: params[3], provider_payment_id: params[4],
      amount_paise: params[5], currency: params[6], status: params[7], raw_response: params[8]
    };
    mockStore.payments.push(row);
    return { rows: [row], rowCount: 1 };
  }
  if (norm.startsWith('DELETE FROM subscribers')) {
    const val = String(params[0]).toLowerCase();
    const deleted = mockStore.subscribers.delete(val);
    return { rows: [], rowCount: deleted ? 1 : 0 };
  }
  if (norm.startsWith('INSERT INTO subscribers')) {
    const [id, email, source] = params;
    const row = { id, email, source, status: 'Active' };
    mockStore.subscribers.set(email.toLowerCase(), row);
    return { rows: [row], rowCount: 1 };
  }
  if (norm.startsWith('SELECT id, admin_username, ip_address, action')) {
    return { rows: mockStore.auditLogs, rowCount: mockStore.auditLogs.length };
  }
  if (norm.startsWith('INSERT INTO audit_log')) {
    mockStore.auditLogs.push({ id: mockStore.auditLogs.length + 1, action: params[2] });
    return { rows: [{ id: mockStore.auditLogs.length, created_at: new Date() }], rowCount: 1 };
  }
  if (norm.startsWith('INSERT INTO customer_sessions')) {
    const [id, user_id, email, token_hash, ip, user_agent, idle_expires_at, absolute_expires_at] = params;
    const row = { id, user_id, email, token_hash, ip, user_agent, idle_expires_at, absolute_expires_at };
    mockStore.sessions.set(token_hash, row);
    return { rows: [row], rowCount: 1 };
  }
  if (norm.startsWith('SELECT * FROM customer_sessions WHERE token_hash = $1')) {
    const s = mockStore.sessions.get(params[0]);
    return s ? { rows: [s], rowCount: 1 } : { rows: [], rowCount: 0 };
  }
  if (norm.startsWith('UPDATE customer_sessions')) {
    return { rows: [], rowCount: 1 };
  }
  if (norm.startsWith('DELETE FROM customer_sessions WHERE token_hash = $1')) {
    mockStore.sessions.delete(params[0]);
    return { rows: [], rowCount: 1 };
  }
  if (norm.startsWith('INSERT INTO customers')) {
    const [id, email, name, phone, role, status, address, locality, city, state, pincode, country, wishlistJson, cartJson, password_hash] = params;
    const existing = mockStore.customers.get(email);
    const parsedWish = JSON.parse(wishlistJson || '[]');
    const parsedCart = JSON.parse(cartJson || '[]');
    const row = existing ? {
      ...existing,
      name: name || existing.name,
      phone: phone || existing.phone,
      address: address || existing.address,
      locality: locality || existing.locality,
      city: city || existing.city,
      state: state || existing.state,
      pincode: pincode || existing.pincode,
      country: country || existing.country,
      wishlist: parsedWish.length > 0 ? parsedWish : existing.wishlist,
      cart: parsedCart,
      password_hash: password_hash || existing.password_hash
    } : {
      id, email, name, phone, role, status, address, locality, city, state, pincode, country,
      wishlist: parsedWish,
      cart: parsedCart,
      password_hash
    };
    mockStore.customers.set(email, row);
    return { rows: [row], rowCount: 1 };
  }
  if (norm.startsWith('UPDATE customers SET wishlist = $1')) {
    const email = String(params[1]).toLowerCase();
    const row = mockStore.customers.get(email);
    if (!row) return { rows: [], rowCount: 0 };
    row.wishlist = JSON.parse(params[0]);
    return { rows: [row], rowCount: 1 };
  }
  if (norm.startsWith('UPDATE customers SET cart = $1')) {
    const email = String(params[1]).toLowerCase();
    const row = mockStore.customers.get(email);
    if (!row) return { rows: [], rowCount: 0 };
    row.cart = JSON.parse(params[0]);
    return { rows: [row], rowCount: 1 };
  }
  if (norm.startsWith('SELECT * FROM customers WHERE LOWER(email) = LOWER($1)')) {
    const row = mockStore.customers.get(String(params[0]).toLowerCase());
    return row ? { rows: [row], rowCount: 1 } : { rows: [], rowCount: 0 };
  }
  if (norm.startsWith('SELECT * FROM customers WHERE id = $1')) {
    const row = Array.from(mockStore.customers.values()).find(c => String(c.id) === String(params[0]));
    return row ? { rows: [row], rowCount: 1 } : { rows: [], rowCount: 0 };
  }
  if (norm.startsWith('SELECT * FROM customers ORDER BY')) {
    return { rows: Array.from(mockStore.customers.values()), rowCount: mockStore.customers.size };
  }

  return { rows: [], rowCount: 0 };
}

class MockPool {
  constructor() {}
  on() {}
  async query(sql, params) { return handleMockQuery(sql, params); }
  async connect() {
    return {
      query: async (sql, params) => handleMockQuery(sql, params),
      release: () => {}
    };
  }
}

// Intercept require('pg') with MockPool BEFORE loading db.js / server.js
const pgMod = require('pg');
pgMod.Pool = MockPool;

const db = require('../lib/db.js');
const security = require('../lib/security.js');
const reconciliation = require('../lib/reconciliation.js');
const appHandler = require('../server.js');

const PORT = 3899;
const BASE_URL = `http://127.0.0.1:${PORT}`;

function reqHttp(method, urlPath, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlPath, BASE_URL);
    const reqHeaders = { ...headers };
    let payloadStr = null;
    if (body !== null) {
      payloadStr = typeof body === 'string' ? body : JSON.stringify(body);
      if (!reqHeaders['Content-Type']) reqHeaders['Content-Type'] = 'application/json';
      reqHeaders['Content-Length'] = Buffer.byteLength(payloadStr);
    }
    const r = http.request({
      hostname: '127.0.0.1',
      port: PORT,
      path: parsed.pathname + parsed.search,
      method,
      headers: reqHeaders
    }, (res) => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(data); } catch (_) {}
        resolve({ status: res.statusCode, headers: res.headers, body: data, json });
      });
    });
    r.on('error', reject);
    if (payloadStr !== null) r.write(payloadStr);
    r.end();
  });
}

async function runTests() {
  let passed = 0;
  function pass(msg) {
    passed++;
    console.log(`  ✅ [${passed}] ${msg}`);
  }

  console.log('\n🧪 Running ALLEYRICH DB Adapter & E2E Fix Verification...\n');

  // ── 1. Unit tests for fixed lib/db.js queries ──
  console.log('--- 1. PostgreSQL Adapter Query & Schema Unit Tests ---');
  assert(db.isConfigured === true, 'db.isConfigured should be true');

  // Sync duplicate-SKU products from data/products.json into product_variants
  const rawProds = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'products.json'), 'utf8'));
  const productsList = Array.isArray(rawProds) ? rawProds : (rawProds.products || []);
  const dupProd1 = productsList.find(p => p.variants?.some(v => v.id === 'var_90028_0'));
  const dupProd2 = productsList.find(p => p.variants?.some(v => v.id === 'var_90037_0'));
  assert(dupProd1 && dupProd2, 'Both duplicate-SKU catalog products exist');
  await db.variants.syncFromProduct(dupProd1);
  await db.variants.syncFromProduct(dupProd2);
  assert(mockStore.variants.has('var_90028_0') && mockStore.variants.has('var_90037_0'), 'Duplicate SKUs disambiguated without constraint error');
  assert.strictEqual(mockStore.variants.get('var_90037_0').sku, 'AR-GIRLS-FL-34Y-var_90037_0');
  pass('db.variants.syncFromProduct handles duplicate SKUs and missing inventory_quantity defaults');

  // Seed the product as well as its variants. An empty database is authoritative.
  assert.deepStrictEqual(await db.products.getAll(), []);
  mockStore.products.set(productsList[0].id, productsList[0]);
  await db.variants.syncFromProduct(productsList[0], null, { forceStock: true });
  const testVarId = String(productsList[0].variants[0].id);
  const startQty = mockStore.variants.get(testVarId).inventory_quantity;
  const dec1 = await db.variants.decrementStock(testVarId, 2);
  assert(dec1 && dec1.inventory_quantity === startQty - 2, 'decrementStock decrements atomically');
  const [listed] = await db.products.getAll();
  assert.strictEqual(listed.variants[0].inventory_quantity, startQty - 2);
  const decFail = await db.variants.decrementStock(testVarId, 999999);
  assert.strictEqual(decFail, null, 'decrementStock returns null on insufficient stock');
  const inc1 = await db.variants.incrementStock(testVarId, 2);
  assert.strictEqual(inc1.inventory_quantity, startQty, 'incrementStock restores stock');
  pass('db.variants decrementStock & incrementStock atomic guards verified');

  // Coupons upsert, get, usage ledger, delete
  const discountsData = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'discounts.json'), 'utf8'));
  for (const d of discountsData) await db.coupons.upsert(d);
  const welcomeC = await db.coupons.get('welcome');
  assert(welcomeC && welcomeC.code === 'WELCOME', 'db.coupons.get case-insensitive match works');
  await db.coupons.recordUsage({
    coupon_code: 'welcome',
    order_id: 'ORD-UNIT-1',
    customer_id: 'CUST-1',
    customer_email: 'unit@alleyrich.com',
    discount_paise: 12000
  });
  const usageCnt = await db.coupons.getUserUsageCount('WELCOME', 'unit@alleyrich.com');
  assert.strictEqual(usageCnt, 1, 'db.coupons.recordUsage & getUserUsageCount work with FK');
  pass('db.coupons namespace (get, upsert, recordUsage, getUserUsageCount) verified');

  // Legacy & state-machine orders.updateStatus SQL binding check
  await db.orders.create({ id: 'ORD-SQL-1', status: 'payment_pending', total: 1000, subtotal: 1000, items: [], customer: { email: 'u@x.com' }, cod_risk_score: 12 });
  assert.strictEqual(mockStore.orders.get('ORD-SQL-1').status, 'payment_pending');
  await db.orders.updateStatus('ORD-SQL-1', { status: 'paid', payment_status: 'Paid', fulfillment_status: 'Shipped', awb: 'AWB123' });
  await db.orders.updateStatus('ORD-SQL-1', 'payment_pending', 'paid');
  pass('db.orders.create (status/risk columns) & orders.updateStatus ($2..$5 bindings) SQL verified');

  // auditLog.query SQL binding check
  await db.auditLog.create({ adminUsername: 'admin', ipAddress: '127.0.0.1', action: 'TEST', targetType: 'order', targetId: 'ORD-1' });
  const auditRows = await db.auditLog.query({ action: 'TEST', targetType: 'order', targetId: 'ORD-1', limit: 10, offset: 0 });
  assert(Array.isArray(auditRows) && auditRows.length === 1);
  pass('db.auditLog.query ($1..$5 bindings) SQL verified');

  // subscribers.delete check
  mockStore.subscribers.set('subdel@alleyrich.com', { email: 'subdel@alleyrich.com' });
  const delSub = await db.subscribers.delete('subdel@alleyrich.com');
  assert.strictEqual(delSub, true);
  pass('db.subscribers.delete verified');

  // ── 2. HTTP Server Security & End-to-End Integration Tests ──
  console.log('\n--- 2. HTTP Server E2E & Security Fixes ---');
  const server = http.createServer(appHandler);
  await new Promise(r => server.listen(PORT, '127.0.0.1', r));

  try {
    // Health check reports postgres + redis
    db.schemaReady=false;
    assert.strictEqual((await reqHttp('GET','/api/health')).status,503);
    db.schemaReady=true; // The in-memory adapter fixture has no migration runner.
    const healthRes = await reqHttp('GET', '/api/health');
    assert.strictEqual(healthRes.status, 200);
    assert.strictEqual(healthRes.json.postgres, 'connected', '/api/health must report postgres connected');
    pass('/api/health reports postgres & redis health');

    // Static leakage shields
    const dockerRes = await reqHttp('GET', '/Dockerfile');
    assert.strictEqual(dockerRes.status, 403, '/Dockerfile must return 403');
    const migRes = await reqHttp('GET', '/migrations/001_phase1_pricing_inventory.up.sql');
    assert.strictEqual(migRes.status, 404, '/migrations/* must return 404');
    const travJsRes = await reqHttp('GET', '/pages/%2e%2e/server.js');
    assert.strictEqual(travJsRes.status, 403, '/pages/%2e%2e/server.js traversal must return 403');
    const travDataRes = await reqHttp('GET', '/pages/%2e%2e/data/orders.json');
    assert.strictEqual(travDataRes.status, 401, '/pages/%2e%2e/data/orders.json traversal must require admin (401)');
    const prevAllowIps = process.env.ADMIN_IP_ALLOWLIST;
    process.env.ADMIN_IP_ALLOWLIST = '10.0.0.99';
    const travAdminRes = await reqHttp('GET', '/pages/%2e%2e/admin.html', null, { 'x-forwarded-for': '203.0.113.55' });
    process.env.ADMIN_IP_ALLOWLIST = prevAllowIps || '';
    if (!prevAllowIps) delete process.env.ADMIN_IP_ALLOWLIST;
    assert.strictEqual(travAdminRes.status, 403, '/pages/%2e%2e/admin.html from external IP must return 403');
    const badEncRes = await reqHttp('GET', '/%E0%A4%A');
    assert.strictEqual(badEncRes.status, 400, 'Malformed URL encoding must return 400 instead of 500');
    pass('Sensitive static files (/Dockerfile, /migrations/, traversal, bad URI encoding) blocked');

    // CSRF strict subdomain suffix check
    const evilOriginRes = await reqHttp('POST', '/api/subscribers', { email: 'csrf@test.com' }, { Origin: 'https://evilalleyrich.com' });
    assert.strictEqual(evilOriginRes.status, 403, 'evilalleyrich.com must be rejected by CSRF check');
    pass('CSRF domain boundary rejects evilalleyrich.com suffix spoof');

    // clearSessionCookie Secure attribute for __Host-
    const prevNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    const mockResHeaders = {};
    const mockRes = {
      getHeader: k => mockResHeaders[k],
      setHeader: (k, v) => { mockResHeaders[k] = v; }
    };
    security.clearSessionCookie(mockRes, 'alleyrich_session');
    process.env.NODE_ENV = prevNodeEnv;
    const clearedCookies = Array.isArray(mockResHeaders['Set-Cookie']) ? mockResHeaders['Set-Cookie'] : [mockResHeaders['Set-Cookie']];
    const hostCleared = clearedCookies.find(c => c.startsWith('__Host-alleyrich_session='));
    assert(hostCleared && hostCleared.includes('Secure'), '__Host- cookie clearing must include Secure');
    pass('clearSessionCookie includes Secure attribute for __Host- prefix');

    // AI chat endpoint must not crash with clientIp ReferenceError
    const chatRes = await reqHttp('POST', '/api/ai/chat', { message: 'Do you ship COD across India?' });
    assert.strictEqual(chatRes.status, 200, `Expected 200 on /api/ai/chat, got ${chatRes.status}`);
    assert.strictEqual(chatRes.json.success, true);
    pass('POST /api/ai/chat returns 200 OK');

    // Coupon FREESHIP vs WELCOME behavior
    const freeshipRes = await reqHttp('POST', '/api/discounts/validate', { code: 'FREESHIP', subtotal: 1200 });
    assert.strictEqual(freeshipRes.status, 200);
    assert.strictEqual(freeshipRes.json.freeShipping, true, 'FREESHIP must set freeShipping=true');
    assert.strictEqual(freeshipRes.json.discountAmount, 0, 'FREESHIP must NOT discount subtotal by 150 INR');

    const welcomeRes = await reqHttp('POST', '/api/checkout/validate-discount', { code: 'WELCOME', subtotal: 1000 });
    assert.strictEqual(welcomeRes.status, 200);
    assert.strictEqual(welcomeRes.json.discountAmount, 100, 'WELCOME must apply 10% off 1000');
    pass('Coupon validation handles FREESHIP (shipping waiver) and WELCOME accurately via db.coupons');

    // Signup -> Wishlist add & clear -> Cart sync & clear -> Order creation -> Logout revocation
    const testEmail = `e2e_${Date.now()}@example.com`;
    const signupRes = await reqHttp('POST', '/api/auth/signup', {
      name: 'E2E Tester',
      email: testEmail,
      phone: '+919876543210',
      password: 'Password123!'
    });
    assert.strictEqual(signupRes.status, 201, `Signup failed: ${signupRes.body}`);
    const token = signupRes.json.token;
    assert(token, 'Signup returned bearer token');

    // Add & clear wishlist (verifying DB [] wins over stale JSON)
    const wishAddRes = await reqHttp('POST', '/api/wishlist/sync', { wishlist: ['item-one', 'item-two'] }, { Authorization: `Bearer ${token}` });
    assert.strictEqual(wishAddRes.status, 200);
    assert.strictEqual(wishAddRes.json.count, 2);

    const wishClearRes = await reqHttp('POST', '/api/wishlist/sync', { wishlist: [] }, { Authorization: `Bearer ${token}` });
    assert.strictEqual(wishClearRes.status, 200);

    const wishGetRes = await reqHttp('GET', '/api/wishlist', null, { Authorization: `Bearer ${token}` });
    assert.strictEqual(wishGetRes.status, 200);
    assert.deepStrictEqual(wishGetRes.json.wishlist, [], 'Cleared wishlist [] must persist and not resurrect from stale JSON');
    pass('Cross-device wishlist add & empty [] clearing persisted authoritatively');

    // Add & clear cart (verifying /api/auth/me and /api/cart reflect [])
    const cartAddRes = await reqHttp('POST', '/api/cart/sync', {
      cart: [{ id: productsList[0].id, handle: productsList[0].handle, variantId: testVarId, size: 'M', quantity: 1, price: Number(productsList[0].variants[0].price) }]
    }, { Authorization: `Bearer ${token}` });
    assert.strictEqual(cartAddRes.status, 200);
    assert.strictEqual(cartAddRes.json.count, 1);

    const cartClearRes = await reqHttp('POST', '/api/cart/sync', { cart: [] }, { Authorization: `Bearer ${token}` });
    assert.strictEqual(cartClearRes.status, 200);

    const meRes = await reqHttp('GET', '/api/auth/me', null, { Authorization: `Bearer ${token}` });
    assert.strictEqual(meRes.status, 200);
    assert.deepStrictEqual(meRes.json.user.cart, [], 'GET /api/auth/me must return cleared cart []');
    assert.deepStrictEqual(meRes.json.user.wishlist, [], 'GET /api/auth/me must return cleared wishlist []');
    pass('Cross-device cart & auth/me reflect empty cleared arrays consistently');

    // Transactional Checkout with FREESHIP + DB decrementStock
    const orderRes = await reqHttp('POST', '/api/checkout/create-order', {
      customer: {
        name: 'E2E Tester',
        email: testEmail,
        phone: '9876543210',
        address: '123 Test Street',
        city: 'Delhi',
        state: 'Delhi',
        pincode: '110001'
      },
      items: [{ id: productsList[0].id, handle: productsList[0].handle, variantId: testVarId, quantity: 1 }],
      couponCode: 'FREESHIP',
      paymentMethod: 'Cash on Delivery (COD)'
    }, {
      Authorization: `Bearer ${token}`,
      'Idempotency-Key': `idemp-e2e-${Date.now()}`
    });
    assert.strictEqual(orderRes.status, 201, `Checkout failed: ${orderRes.body}`);
    assert.strictEqual(orderRes.json.order.shipping, 0, 'FREESHIP waived shipping fee');
    assert.strictEqual(orderRes.json.order.discount, 0, 'FREESHIP did not subtract from subtotal');
    assert.strictEqual(mockStore.variants.get(testVarId).inventory_quantity, startQty - 1, 'PG decrementStock ran inside transaction');
    pass('Transactional checkout decremented DB variant stock and applied FREESHIP accurately');

    // Non-admin GET /api/orders/:id redaction & ownership enforcement
    const createdOrderId = orderRes.json.order.id;
    const ownerOrderRes = await reqHttp('GET', `/api/orders/${encodeURIComponent(createdOrderId)}`, null, { Authorization: `Bearer ${token}` });
    assert.strictEqual(ownerOrderRes.status, 200, 'Order owner must be allowed to read own order');
    assert.strictEqual(ownerOrderRes.json.order.checkoutTokenHash, undefined, 'Customer view must not expose checkoutTokenHash');
    assert.strictEqual(ownerOrderRes.json.order.codConfirmationHash, undefined, 'Customer view must not expose codConfirmationHash');
    const unauthOrderRes = await reqHttp('GET', `/api/orders/${encodeURIComponent(createdOrderId)}`);
    assert.strictEqual(unauthOrderRes.status, 404, 'Unauthenticated GET /api/orders/:id must return 404 without checkout token');
    pass('GET /api/orders/:id redacts internal security hashes and blocks non-owner access');

    // Admin upload magic-byte & media signature validation
    const adminHdrs = { 'x-admin-key': process.env.ADMIN_SECRET_KEY };
    const fakePngRes = await reqHttp('POST', '/api/admin/upload', {
      filename: 'evil.png',
      data: 'data:image/png;base64,' + Buffer.from('<script>alert(1)</script>').toString('base64')
    }, adminHdrs);
    assert.strictEqual(fakePngRes.status, 400, 'Image upload must reject HTML/script payload disguised with PNG mime header');

    const fakeVideoRes = await reqHttp('POST', '/api/admin/videos/upload', {
      videoName: 'evil.mp4',
      data: 'data:video/mp4;base64,' + Buffer.from('<script>alert(1)</script>').toString('base64')
    }, adminHdrs);
    assert.strictEqual(fakeVideoRes.status, 400, 'Video upload must reject non-MP4/WebM binary payload');
    pass('Admin image & video uploads enforce binary magic-byte validation');

    // Production forgot-password never leaks devCode & reset-password enforces reset: isolation + 5-attempt lockout
    const savedNodeEnv = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = 'production';
      const prodForgotRes = await reqHttp('POST', '/api/auth/forgot-password', { email: testEmail }, { 'x-forwarded-for': '198.51.100.71' });
      assert.strictEqual(prodForgotRes.status, 503, 'Production forgot-password without working mailer fails closed with 503');
      assert.strictEqual(prodForgotRes.json.devCode, undefined, 'Production forgot-password must NEVER leak devCode');
    } finally {
      process.env.NODE_ENV = savedNodeEnv;
    }

    const resetVictimEmail = `reset_victim_${Date.now()}@gmail.com`;
    await reqHttp('POST', '/api/auth/signup', { name: 'Reset Victim', email: resetVictimEmail, password: 'Password123!' });
    const loginOtpSend = await reqHttp('POST', '/api/auth/send-otp', { email: resetVictimEmail }, { 'x-forwarded-for': '198.51.100.72' });
    assert.strictEqual(loginOtpSend.status, 200);
    if (loginOtpSend.json.devCode) {
      const crossResetRes = await reqHttp('POST', '/api/auth/reset-password', {
        email: resetVictimEmail,
        token: loginOtpSend.json.devCode,
        newPassword: 'NewPassword123!'
      }, { 'x-forwarded-for': '198.51.100.72' });
      assert.strictEqual(crossResetRes.status, 400, 'Login OTP must not be redeemable on /api/auth/reset-password');
    }

    const resetLockEmail = `reset_lock_${Date.now()}@gmail.com`;
    await reqHttp('POST', '/api/auth/signup', { name: 'Reset Lock', email: resetLockEmail, password: 'Password123!' });
    const resetForgotRes = await reqHttp('POST', '/api/auth/forgot-password', { email: resetLockEmail }, { 'x-forwarded-for': '198.51.100.73' });
    assert.strictEqual(resetForgotRes.status, 200);
    for (let attempt = 1; attempt <= 4; attempt++) {
      const failReset = await reqHttp('POST', '/api/auth/reset-password', {
        email: resetLockEmail,
        token: `00000${attempt}`,
        newPassword: 'NewPassword123!'
      }, { 'x-forwarded-for': '198.51.100.73' });
      assert.strictEqual(failReset.status, 400, `Reset attempt ${attempt}/5 must return 400`);
    }
    const lockResetRes = await reqHttp('POST', '/api/auth/reset-password', {
      email: resetLockEmail,
      token: '999999',
      newPassword: 'NewPassword123!'
    }, { 'x-forwarded-for': '198.51.100.73' });
    assert.strictEqual(lockResetRes.status, 429, '5th failed reset attempt must trigger 429 lockout');
    pass('Password reset isolates reset: OTPs, suppresses production devCode, and enforces 5-attempt lockout');

    // Scheduled / manual reconciliation releases stuck inventory once and skips Paid orders
    const recVarId = 'var_rec_unit_1';
    mockStore.variants.set(recVarId, {
      id: recVarId,
      product_id: 'prod_rec_1',
      sku: 'SKU-REC-1',
      title: 'M',
      size: 'M',
      price_paise: 99900,
      compare_at_price_paise: null,
      inventory_quantity: 5
    });
    const staleCreatedAt = new Date(Date.now() - 45 * 60 * 1000).toISOString();
    mockStore.orders.set('ORD-REC-UNPAID', {
      id: 'ORD-REC-UNPAID',
      status: 'payment_pending',
      payment_status: 'Pending',
      fulfillment_status: 'Unfulfilled',
      items: JSON.stringify([{ variantId: recVarId, quantity: 2 }]),
      raw_data: JSON.stringify({ id: 'ORD-REC-UNPAID', status: 'payment_pending', paymentStatus: 'Pending', items: [{ variantId: recVarId, quantity: 2 }], createdAt: staleCreatedAt }),
      created_at: staleCreatedAt
    });
    mockStore.orders.set('ORD-REC-PAID', {
      id: 'ORD-REC-PAID',
      status: 'payment_pending',
      payment_status: 'Paid',
      fulfillment_status: 'Unfulfilled',
      items: JSON.stringify([{ variantId: recVarId, quantity: 3 }]),
      raw_data: JSON.stringify({ id: 'ORD-REC-PAID', status: 'payment_pending', paymentStatus: 'Paid', items: [{ variantId: recVarId, quantity: 3 }], createdAt: staleCreatedAt }),
      created_at: staleCreatedAt
    });
    const releaseMockStock = async (items) => {
      for (const it of items) {
        if (it.variantId) await db.variants.incrementStock(String(it.variantId), Number(it.quantity || 1));
      }
    };
    const recRun1 = await reconciliation.reconcileStuckOrders({ maxAgeMinutes: 30, releaseInventoryFn: releaseMockStock });
    assert.strictEqual(recRun1.reconciledCount, 1, 'Reconciliation cancels exactly 1 unpaid stuck order and skips Paid orders');
    assert.deepStrictEqual(recRun1.cancelledOrders, ['ORD-REC-UNPAID']);
    assert.strictEqual(mockStore.variants.get(recVarId).inventory_quantity, 7, 'Reconciliation restores reserved stock once');
    const recRun2 = await reconciliation.reconcileStuckOrders({ maxAgeMinutes: 30, releaseInventoryFn: releaseMockStock });
    assert.strictEqual(recRun2.reconciledCount, 0, 'Repeated reconciliation must be idempotent and never double-release stock');
    assert.strictEqual(mockStore.variants.get(recVarId).inventory_quantity, 7, 'Stock remains at 7 after second reconciliation pass');
    pass('Order reconciliation cancels unpaid holds once, skips Paid orders, and prevents double stock release');

    // Logout must revoke session token server-side
    const logoutRes = await reqHttp('POST', '/api/auth/logout', {}, { Authorization: `Bearer ${token}` });
    assert.strictEqual(logoutRes.status, 200);
    const afterLogoutMe = await reqHttp('GET', '/api/auth/me', null, { Authorization: `Bearer ${token}` });
    assert.strictEqual(afterLogoutMe.status, 401, 'Bearer token must return 401 after POST /api/auth/logout');
    pass('POST /api/auth/logout revokes session token immediately');

    console.log(`\n🎉 ALL ${passed} DB ADAPTER, SECURITY & E2E ASSERTIONS PASSED!\n`);
  } finally {
    server.close();
    restoreSnapshots();
  }
  process.exit(0);
}

runTests().catch(err => {
  restoreSnapshots();
  console.error('\n❌ TEST FAILURE:', err);
  process.exit(1);
});
