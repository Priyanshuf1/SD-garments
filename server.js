// A failed test bootstrap must never exit successfully without running assertions.
if (process.env.NODE_ENV !== 'test' && !process.env.CI) {
  process.on('uncaughtException', (err) => { console.error('[UNCAUGHT EXCEPTION GUARD]', err.message); });
  process.on('unhandledRejection', (reason) => { console.error('[UNHANDLED REJECTION GUARD]', reason); });
}
/**
 * ALLEYRICH - Video Streaming and Admin Control Hub API
 */

const http = require('http');
const https = require('https');
const dns = require('dns').promises;
const fs = require('fs');
const path = require('path');
const url = require('url');
const crypto = require('crypto');
const zlib = require('zlib');

// Load environment variables from .env and .env.local if present
['.env', '.env.local'].forEach(file => {
  const p = path.join(__dirname, file);
  if (fs.existsSync(p)) {
    try {
      const content = fs.readFileSync(p, 'utf8');
      content.split(/\r?\n/).forEach(line => {
        const trimmed = line.trim();
        if (trimmed && !trimmed.startsWith('#') && trimmed.includes('=')) {
          const idx = trimmed.indexOf('=');
          const key = trimmed.substring(0, idx).trim();
          let val = trimmed.substring(idx + 1).trim();
          if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
            val = val.substring(1, val.length - 1);
          }
          if (!process.env[key]) {
            process.env[key] = val;
          }
        }
      });
    } catch (e) {}
  }
});

const supabase = require('./lib/supabase.js');
const security = require('./lib/security.js');
const redis = require('./lib/redis.js');
const whatsapp = require('./lib/whatsapp.js');
const delhivery = require('./lib/delhivery.js');
const totp = require('./lib/totp.js');
const orderStateMachine = require('./lib/orderStateMachine.js');
const payments = require('./lib/payments');
const reconciliation = require('./lib/reconciliation.js');
const codRisk = require('./lib/codRisk.js');
let db = null;
try {
  db = require('./lib/db.js');
} catch (e) {
  console.warn('AWS RDS adapter not loaded:', e.message);
}

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = __dirname;
const DATA_DIR = path.join(PUBLIC_DIR, 'data');
const reviewPhotos = require('./lib/review-photos');

async function createReview(req, res, customer = null) {
  const payload = await parseBody(req);
  const product = (await getAllProducts()).find(p => String(p.id) === String(payload.productId));
  const rating = Number(payload.rating);
  const comment = cleanText(payload.comment, 2000);
  if (!product || !Number.isInteger(rating) || rating < 1 || rating > 5 || !comment)
    return sendJson(res,400,{success:false,message:'Choose a product, rating and review text.'});
  const photo = payload.photo && reviewPhotos.decode(payload.photo);
  if (payload.photo && !photo)
    return sendJson(res,400,{success:false,message:'Please choose another photo.'});
  const review = {
    id:'REV-'+crypto.randomUUID(), productId:product.id, productTitle:product.title,
    customerName:cleanText(payload.customerName,80) || 'Customer',
    title:cleanText(payload.title,100), rating, comment, verified:false,
    status: !customer && payload.status === 'Approved' ? 'Approved' : 'Pending',
    date:new Date().toISOString()
  };
  if (customer) review.customerId = customer.id;
  return withReviewWriter(res, () => {
    // A fresh volume starts empty. Avoid overwriting an existing file if parsing failed.
    const reviews = readJsonFile('reviews.json', fs.existsSync(path.join(DATA_DIR,'reviews.json')) ? null : []);
    if (!Array.isArray(reviews)) return sendJson(res,503,{success:false,message:'Reviews temporarily unavailable.'});
    if (photo) review.photoKey = reviewPhotos.save(photo);
    reviews.unshift(review);
    if (!writeJsonFile('reviews.json',reviews)) {
      reviewPhotos.remove(review.photoKey);
      return sendJson(res,503,{success:false,message:'Could not save the review.'});
    }
    return sendJson(res,201,customer ? {success:true,status:review.status} : {success:true,review});
  });
}

// Serialize synchronous read/modify/write operations across workers on one volume.
// Fail closed on storage errors. A lock left by a killed worker requires operator cleanup.
async function withReviewWriter(res, mutate) {
  return withFileWriter('reviews',res,mutate);
}

async function withFileWriter(name,res,mutate) {
  const lock=path.join(DATA_DIR,'.'+name+'.lock');
  // Writers perform only synchronous local operations. Reclaim abandoned locks after 15 minutes.
  try {
    if (Date.now()-fs.statSync(lock).mtimeMs > 900000) fs.rmdirSync(lock);
  } catch { /* absent or already reclaimed */ }
  for (let attempt = 0; attempt < 25; attempt++) {
    try {
      fs.mkdirSync(lock);
    } catch (error) {
      if (error.code !== 'EEXIST') break;
      await new Promise(resolve => setTimeout(resolve, 20));
      continue;
    }
    try {
      return await mutate();
    } finally {
      fs.rmdirSync(lock);
    }
  }
  return sendJson(res,503,{success:false,message:'Updates are busy. Please retry shortly.'});
}
const otpCache = new Map();
let orderMutationQueue = Promise.resolve();
const FREE_SHIPPING_THRESHOLD = 1999;
const DEFAULT_SHIPPING_FEE = Number.isFinite(Number(process.env.SHIPPING_FEE_INR)) ? Math.max(0, Number(process.env.SHIPPING_FEE_INR)) : 99;
const CASHFREE_API_VERSION = '2023-08-01';

// Phase 2 Production Database Startup Guard
if (process.env.NODE_ENV === 'production' && process.env.ALLOW_JSON_FALLBACK === 'false') {
  if (!db || !db.isConfigured) {
    console.error('FATAL [PRODUCTION STARTUP ABORT]: PostgreSQL database is unconfigured. In production, database is required when ALLOW_JSON_FALLBACK=false.');
    process.exit(1);
  }
}

// ── Phase 1 Server-Authoritative Pricing & Inventory Controls ──
const STRICT_PRICING_ENFORCED = process.env.STRICT_PRICING_ENFORCED !== 'false';
const MAX_CART_ITEMS = Math.max(1, parseInt(process.env.MAX_CART_ITEMS || '50', 10));
const MAX_QTY_PER_ITEM = Math.max(1, parseInt(process.env.MAX_QTY_PER_ITEM || '10', 10));
const DROP_ITEM_MAX_QTY = Math.max(1, parseInt(process.env.DROP_ITEM_MAX_QTY || '2', 10));
const IDEMPOTENCY_REQUIRED = process.env.IDEMPOTENCY_REQUIRED === 'true';
function shippingThreshold(settings = readJsonFile('settings.json', {})) {
  const value = settings.shippingThreshold ?? settings.freeShippingThreshold;
  return String(value ?? '').trim() && Number.isFinite(Number(value)) && Number(value) >= 0
    ? Math.round(Number(value) * 100) / 100 : FREE_SHIPPING_THRESHOLD;
}

function storefrontHtml(filePath) {
  const settings = readJsonFile('settings.json', {});
  const amount = shippingThreshold(settings);
  let html = fs.readFileSync(filePath, 'utf8')
    .replace(/<head>/i, '<head><meta name="shipping-threshold" content="' + amount + '"><meta name="cart-limit" content="'+MAX_CART_ITEMS+'"><meta name="drop-limit" content="'+DROP_ITEM_MAX_QTY+'">')
    .replace(/(ON ORDERS OF ₹|Add Rs\. )1,999/g, '$1' + amount.toLocaleString('en-IN'));
  if (process.env.TURNSTILE_ENABLED==='true' && process.env.TURNSTILE_SITE_KEY) {
    const key=escapeHtml(process.env.TURNSTILE_SITE_KEY);
    html=html.replace(/<head>/i,()=>'<head><script src="/assets/js/turnstile.js" data-sitekey="'+key+'"></script>');
  }
  const handle = String(settings.instagram ?? settings.instagramHandle ?? '').trim().replace(/^@/,'');
  if (/^[a-zA-Z0-9_.]{1,30}$/.test(handle)) {
    html = html.replace(/(https:\/\/(?:www\.instagram\.com\/|ig\.me\/m\/))allyrich_\b/g,(_,prefix)=>prefix+handle);
  }
  if (path.basename(filePath)==='contact.html' && isValidEmail(settings.supportEmail || '')) {
    html = html.replace(/care@allyrich\.com/gi,()=>escapeHtml(settings.supportEmail));
  }
  if (path.basename(filePath) === 'checkout.html') {
    const config = getCashfreeConfig();
    const mode = !config ? 'disabled' : config.baseUrl.includes('sandbox.') ? 'sandbox' : 'production';
    html = html.replace('<head>', '<head><meta name="cashfree-mode" content="' + mode + '">');
    if (!config) html = html.replace(/<script[^>]+src="https:\/\/sdk\.cashfree\.com[^"]+"[^>]*><\/script>/,'');
  }
  if (path.basename(filePath) === 'index.html') {
    if (settings.storeName) html = html.replace(/(<title>\s*)ALLEYRICH/,(_,prefix)=>prefix+escapeHtml(settings.storeName));
    if (settings.tagline) html = html.replace(/<meta name="description" content="[^"]*">/,
      ()=>'<meta name="description" content="'+escapeHtml(settings.tagline)+'">');
    const end = Date.parse(String(settings.flashSaleDate || '')+'+05:30');
    if (settings.flashSaleTitle && Number.isFinite(end)) {
      html = html.replace('<div class="news-band">',()=>'<div class="sale-countdown" hidden data-end="'+end+'"><span>'+
        escapeHtml(settings.flashSaleTitle)+'</span><time></time></div><div class="news-band">');
    }
  }
  if (path.basename(filePath) === 'index.html' && Array.isArray(settings.homeTicker)) {
    const messages = settings.homeTicker.map(text => escapeHtml(String(text).trim())).filter(Boolean);
    if (!messages.length) html = html.replace(/<div class="news-band">[^\n]*/, '');
    if (messages.length) {
      const line = messages.map(text => '<span>' + text + '</span><i aria-hidden="true">✦</i>').join('');
      const group = '<div>' + line.repeat(Math.max(2, Math.ceil(15 / messages.length))) + '</div>';
      html = html.replace(/<div class="news-band">[^\n]*/, () =>
        '<div class="news-band"><div class="ar-ticker" aria-label="' + messages.join('. ') +
        '"><div class="ar-ticker-track" aria-hidden="true">' + group + group + '</div></div></div>');
    }
  }
  return Buffer.from(html);
}
const DEFAULT_SHIPPING_FEE_PAISE = DEFAULT_SHIPPING_FEE * 100;
const COD_FEE_PAISE = Math.max(0, parseInt(process.env.COD_FEE_PAISE || '0', 10));
const TAX_RATE_PERCENT = Math.max(0, parseFloat(process.env.TAX_RATE_PERCENT || '0'));

// High-speed in-memory cache for static HTML templates (sub-millisecond RAM delivery)
const staticHtmlCache = new Map();

// Limit the in-memory gzip cache to a fixed set of public startup assets.
// Concurrent cold requests share one asynchronous compression task per file.
const startupAssets = new Set([
  '/sd-garments-3d/index.html',
  '/sd-garments-3d/vendor/three/store-engine.min.js',
  '/sd-garments-3d/vendor/three/store-controls.min.js',
  '/sd-garments-3d/scene/buildStore.js',
  '/sd-garments-3d/scene/batch.js',
  '/sd-garments-3d/scene/stream.js',
  '/sd-garments-3d/scene/render.js',
  '/sd-garments-3d/assets/fonts/sd_main.json',
  '/sd-garments-3d/assets/fonts/sd_kids.json',
  '/assets/css/ai-support.css',
  '/assets/css/allyrich.css',
  '/assets/css/custom.css',
  '/assets/css/storefront.css',
  '/assets/js/ai-support.js',
  '/assets/js/alleyrich-motion.js',
  '/assets/js/allyrich-loader.js',
  '/assets/js/app.js',
  '/assets/js/auth.js',
  '/assets/js/bag-sync.js',
  '/assets/js/catalog-match.js',
  '/assets/js/chat-widget.js',
  '/assets/js/cookie-consent.js',
  '/assets/js/customer-reviews.js',
  '/assets/js/quick-buy.js',
  '/assets/js/review-photo.js',
  '/assets/js/size-guide-modal.js',
  '/assets/js/turnstile.js',
  '/assets/js/wishlist.js',
  '/assets/js/review-fisheye.js',
  '/assets/js/store-home.js'
]);
const startupCache = new Map();
const gzipAsset = require('node:util').promisify(zlib.gzip);

async function compressedStartupAsset(file, modified) {
  let cached = startupCache.get(file);
  if (cached?.modified !== modified) {
    cached = { modified, bytes: fs.promises.readFile(file).then(data => gzipAsset(data)) };
    startupCache.set(file, cached);
  }
  try {
    return await cached.bytes;
  } catch {
    if (startupCache.get(file) === cached) startupCache.delete(file);
    return null;
  }
}

function serveCachedHtml(req, res, filePath) {
  let cached = staticHtmlCache.get(filePath);
  const modified = [filePath, path.join(DATA_DIR,'settings.json')].map(f => fs.statSync(f,{throwIfNoEntry:false})?.mtimeMs).join(':');
  if (cached?.modified !== modified) cached = null;
  if (!cached) {
    if (fs.existsSync(filePath)) {
      const buffer = storefrontHtml(filePath);
      const gzipped = zlib.gzipSync(buffer);
      const etag = '"' + crypto.createHash('md5').update(buffer).digest('hex') + '"';
      cached = {
        modified, raw: buffer,
        gzipped: gzipped,
        etag: etag
      };
      staticHtmlCache.set(filePath, cached);
    }
  }
  if (!cached) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    return res.end('Page Not Found');
  }

  if (req && req.headers && req.headers['if-none-match'] === cached.etag) {
    res.writeHead(304, { 'ETag': cached.etag, 'Cache-Control': 'private, no-cache, must-revalidate' });
    return res.end();
  }

  const acceptEncoding = (req && req.headers) ? String(req.headers['accept-encoding'] || '') : '';
  if (acceptEncoding.includes('gzip')) {
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Encoding': 'gzip',
      'Content-Length': cached.gzipped.length,
      'Cache-Control': 'private, no-cache, must-revalidate',
      'Vary': 'Accept-Encoding',
      'ETag': cached.etag
    });
    return res.end(cached.gzipped);
  }

  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': cached.raw.length,
    'Cache-Control': 'private, no-cache, must-revalidate',
    'ETag': cached.etag
  });
  return res.end(cached.raw);
}

function getConfiguredOrigin(req) {
  const configured = String(process.env.APP_ORIGIN || 'https://alleyrich.com').replace(/\/$/, '');
  const allowed = new Set([configured, 'https://alleyrich.com', 'https://www.alleyrich.com']);
  if (process.env.NODE_ENV !== 'production') {
    allowed.add('http://localhost:3000');
    allowed.add('http://127.0.0.1:3000');
    allowed.add(`http://localhost:${PORT}`);
    allowed.add(`http://127.0.0.1:${PORT}`);
  }
  const origin = req.headers.origin;
  return origin && allowed.has(origin) ? origin : null;
}

function applyCors(req, res) {
  const origin = getConfiguredOrigin(req);
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
  }
}

function getBearerToken(req) {
  const header = String(req.headers.authorization || '');
  if (header) {
    const bearer = header.replace(/^Bearer\s+/i, '').trim();
    if (bearer) return bearer;
  }
  const xAuth = String(req.headers['x-auth-token'] || '').trim();
  if (xAuth) return xAuth;

  // Extract from Cookie header
  const cookies = security.parseCookies ? security.parseCookies(req) : {};
  if (cookies['__Host-alleyrich_session']) return cookies['__Host-alleyrich_session'];
  if (cookies['alleyrich_session']) return cookies['alleyrich_session'];

  return '';
}

function getLocalCustomerClaims(req) {
  return security.validateCustomerSession(getBearerToken(req));
}

async function getAuthenticatedIdentity(req) {
  const token = getBearerToken(req);
  if (!token) return null;

  if (typeof security.validateCustomerSessionAsync === 'function') {
    const localClaims = await security.validateCustomerSessionAsync(token, req);
    if (localClaims) {
      return {
        id: String(localClaims.sub || localClaims.userId),
        email: String(localClaims.email || '').toLowerCase(),
        token
      };
    }
  } else {
    const localClaims = security.validateCustomerSession(token);
    if (localClaims) {
      return {
        id: String(localClaims.sub),
        email: String(localClaims.email || '').toLowerCase(),
        token
      };
    }
  }

  if (token && supabase.isConfigured) {
    const user = await supabase.auth.getUser(token).catch(() => null);
    if (user?.id) return { id: String(user.id), email: String(user.email || '').toLowerCase(), token };
  }
  return null;
}

function cleanText(value, maxLength = 200) {
  return String(value ?? '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim().slice(0, maxLength);
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>'"]/g, character => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    "'": '&#39;',
    '"': '&quot;'
  }[character]));
}

function safeHttpUrl(value, fallback = 'https://alleyrich.com/collections.html') {
  try {
    const parsed = new URL(String(value || fallback));
    return ['http:', 'https:'].includes(parsed.protocol) ? parsed.toString() : fallback;
  } catch (_) {
    return fallback;
  }
}

function isValidEmail(email) {
  return /^[^\s@]{1,64}@[^\s@]{1,255}\.[^\s@]{2,63}$/.test(email);
}

function isValidIndianPhone(phone) {
  return /^[6-9]\d{9}$/.test(String(phone).replace(/\D/g, '').slice(-10));
}

function isValidIndianPincode(pin) {
  return /^[1-9]\d{5}$/.test(String(pin));
}

function generateOrderId() {
  return `AR-${crypto.randomBytes(10).toString('hex').toUpperCase()}`;
}

function extractAdminTokens(req) {
  const tokens = new Set();
  const add = (val) => {
    const clean = String(val || '').trim();
    if (clean) tokens.add(clean);
  };
  add(req?.headers?.['x-admin-token']);
  add(req?.headers?.['x-admin-key']);
  const authHeader = String(req?.headers?.authorization || '');
  if (authHeader.startsWith('Bearer ')) {
    add(authHeader.replace(/^Bearer\s+/i, ''));
  }
  const cookies = typeof security.parseCookies === 'function' ? security.parseCookies(req) : {};
  add(cookies['alleyrich_admin_session']);
  add(cookies['__Host-alleyrich_admin_session']);
  return Array.from(tokens);
}

async function isAdminAuthorizedAsync(req, parsedUrl) {
  const clientIp = security.getClientIp(req);
  if (!security.isAdminIpAllowed(clientIp)) {
    return false;
  }
  const cfCheck = typeof security.verifyCfAccessAsync === 'function'
    ? await security.verifyCfAccessAsync(req)
    : security.verifyCfAccess(req);
  if (!cfCheck.valid) {
    return false;
  }
  const adminKey = process.env.ADMIN_SECRET_KEY;
  if (!adminKey || adminKey.length < 32) return false;

  const tokens = extractAdminTokens(req);
  for (const token of tokens) {
    if (constantTimeStringEquals(token, adminKey)) return true;
    const valid = typeof security.validateAdminSessionAsync === 'function'
      ? await security.validateAdminSessionAsync(token)
      : security.validateAdminSession(token);
    if (valid) return true;
  }
  return false;
}

function constantTimeStringEquals(leftValue, rightValue) {
  const left = Buffer.from(String(leftValue || ''));
  const right = Buffer.from(String(rightValue || ''));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function orderBelongsToIdentity(order, identity) {
  if (!identity) return false;
  const email = String(order.customer?.email || order.email || order.guest_email || '').toLowerCase();
  const id = String(order.userId || order.user_id || order.customerId || '');
  return Boolean((identity.email && email === identity.email) || (identity.id && id === identity.id));
}

function hashSecret(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function publicCustomer(customer) {
  if (!customer || typeof customer !== 'object') return customer;
  const safe = { ...customer };
  delete safe.password;
  delete safe.passwordHash;
  delete safe.password_hash;
  return safe;
}

function customerOrderView(order) {
  if (!order || typeof order !== 'object') return order;
  const safe = { ...order, customer: publicCustomer(order.customer) };
  delete safe.checkoutTokenHash;
  delete safe.recoveryCart;
  delete safe.bagReference;
  delete safe.missingPaymentAt;
  delete safe.paymentResolution;
  delete safe.archivedAt;
  delete safe.raw_data;
  delete safe.checkoutToken;
  delete safe.paymentSessionId;
  delete safe.idempotency_key;
  delete safe.checkoutFingerprint;
  delete safe.cashfreeOrderId;
  delete safe.cashfreePaymentId;
  delete safe.paymentReview;
  delete safe.paymentReviews;
  delete safe.correctedPayments;
  delete safe.inventoryReservedAt;
  delete safe.inventoryReleasedAt;
  delete safe.cod_confirmation_code_hash;
  delete safe.cod_confirmation_token;
  return safe;
}

function isCheckoutTokenValid(order, token) {
  if (!order?.checkoutTokenHash || !token) return false;
  return constantTimeStringEquals(hashSecret(token), order.checkoutTokenHash);
}

function serializeOrderMutation(work) {
  const result = orderMutationQueue.then(work, work);
  orderMutationQueue = result.catch(() => {});
  return result;
}

async function reserveLocalInventory(items) {
  const data = readJsonFile('products.json', { products: [] });
  const products = Array.isArray(data) ? data : (data.products || []);
  const changed = [];
  for (const item of items) {
    const product = products.find(p => String(p.id) === String(item.id) || p.handle === item.handle);
    const variant = product?.variants?.find(v => String(v.id) === String(item.variantId)) || (!item.variantId && product?.variants?.length === 1 ? product.variants[0] : null);
    if (!variant || variant.available === false || Number(variant.inventory_quantity ?? 0) < item.quantity) {
      for (const change of changed) { change.variant.inventory_quantity += change.quantity; change.variant.available = true; }
      return false;
    }
    variant.inventory_quantity = Number(variant.inventory_quantity ?? 0) - item.quantity;
    if (variant.inventory_quantity <= 0) variant.available = false;
    changed.push({ variant, quantity: item.quantity });
  }
  if (!writeJsonFile('products.json', { products })) return false;
  memoryProducts = filterOutGiftCards(products);
  memoryProductsLastFetch = Date.now();
  return true;
}

async function releaseLocalInventory(items) {
  const data = readJsonFile('products.json', { products: [] });
  const products = Array.isArray(data) ? data : (data.products || []);
  for (const item of items || []) {
    const product = products.find(p => String(p.id) === String(item.id) || p.handle === item.handle);
    const variant = product?.variants?.find(v => String(v.id) === String(item.variantId)) || (!item.variantId && product?.variants?.length === 1 ? product.variants[0] : null);
    if (variant) {
      variant.inventory_quantity = Number(variant.inventory_quantity || 0) + Number(item.quantity || 0);
      variant.available = true;
    }
  }
  writeJsonFile('products.json', { products });
  memoryProducts = filterOutGiftCards(products);
  memoryProductsLastFetch = Date.now();
}

async function reserveInventory(items) {
  // Database-backed deployments should use the atomic SQL function. Local
  // development/fallback mode uses the serialized JSON reservation below.
  let success = false;
  const canUseCloudInventory = supabase.isConfigured && typeof supabase.rpc === 'function' &&
    items.every(item => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(item.variantId || '')));
  if (canUseCloudInventory) {
    const reserved = [];
    try {
      for (const item of items) {
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(item.variantId || ''))) continue;
        const result = await supabase.rpc('decrement_stock', { p_variant_id: item.variantId, p_quantity: item.quantity });
        const ok = result === true || (Array.isArray(result) && result[0] === true) || result?.[0]?.decrement_stock === true;
        if (!ok) throw new Error('Insufficient inventory');
        reserved.push(item);
      }
      success = true;
    } catch (_) {
      if (reserved.length && typeof supabase.rpc === 'function') {
        for (const item of reserved) await supabase.rpc('increment_stock', { p_variant_id: item.variantId, p_quantity: item.quantity }).catch(() => {});
      }
      return false;
    }
  } else {
    success = await reserveLocalInventory(items);
  }
  if (success) await refreshStockCaches();
  return success;
}

async function releaseInventory(items) {
  const canUseCloudInventory = supabase.isConfigured && typeof supabase.rpc === 'function' &&
    (items || []).every(item => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(item.variantId || '')));
  if (canUseCloudInventory) {
    for (const item of items || []) {
      if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(item.variantId || ''))) {
        await supabase.rpc('increment_stock', { p_variant_id: item.variantId, p_quantity: item.quantity }).catch(() => {});
      }
    }
  } else {
    let pgAttempted = false;
    let pgFailed = false;
    if (db && db.isConfigured && db.variants) {
      for (const item of items || []) {
        if (item.variantId) {
          pgAttempted = true;
          try {
            await db.variants.incrementStock(item.variantId, item.quantity);
          } catch (err) {
            pgFailed = true;
            console.warn('DB variant stock release warning:', err.message);
          }
        }
      }
      if (pgFailed && process.env.ALLOW_JSON_FALLBACK === 'false') {
        throw new Error('Failed to release inventory in PostgreSQL');
      }
    }
    if (process.env.ALLOW_JSON_FALLBACK !== 'false' && (!pgAttempted || pgFailed)) {
      await releaseLocalInventory(items);
    }
  }
  await refreshStockCaches();
}

async function refreshStockCaches() {
  catalogRevision++;
  memoryProducts = null;
  memoryProductsLastFetch = 0;
  await redis.cacheDel('alleyrich:catalog:products:*');
  if (cluster.isWorker && process.connected) process.send({type:'catalog-updated'});
}

function parseRawBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    let settled = false;
    const fail = (error) => {
      if (!settled) { settled = true; reject(error); }
    };
    if (Number(req.headers['content-length'] || 0) > maxBytes) {
      return fail(new Error('Payload too large'));
    }
    req.on('data', chunk => {
      if (settled) return;
      bytes += chunk.length;
      if (bytes > maxBytes) {
        req.destroy();
        return fail(new Error('Payload too large'));
      }
      chunks.push(Buffer.from(chunk));
    });
    req.on('end', () => {
      if (!settled) { settled = true; resolve(Buffer.concat(chunks)); }
    });
    req.on('error', fail);
  });
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.bin': 'application/octet-stream',
  '.splinecode': 'application/octet-stream',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.hdr': 'application/octet-stream',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.splinecode': 'application/octet-stream',
  '.mp3': 'audio/mpeg'
};

function serveVideoWithRange(req, res, filePath) {
  const stat = fs.statSync(filePath);
  const fileSize = stat.size;
  const range = req.headers.range;
  const contentType = MIME_TYPES[path.extname(filePath).toLowerCase()] || 'video/mp4';

  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
    if (!match || (!match[1] && !match[2])) {
      res.writeHead(416, { 'Content-Range': `bytes */${fileSize}` });
      return res.end();
    }
    let start = match[1] ? Number(match[1]) : Math.max(0, fileSize - Number(match[2]));
    let end = match[2] ? Number(match[2]) : fileSize - 1;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= fileSize || end < start) {
      res.writeHead(416, { 'Content-Range': `bytes */${fileSize}` });
      return res.end();
    }
    end = Math.min(end, fileSize - 1);
    const chunksize = (end - start) + 1;
    const file = fs.createReadStream(filePath, { start, end });

    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${fileSize}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': chunksize,
      'Content-Type': contentType
    });
    file.pipe(res);
  } else {
    res.writeHead(200, {
      'Content-Length': fileSize,
      'Content-Type': contentType,
      'Accept-Ranges': 'bytes'
    });
    fs.createReadStream(filePath).pipe(res);
  }
}

async function downloadFile(sourceUrl, destPath, redirectCount = 0) {
  if (redirectCount > 3 || !security.isSafeRemoteUrl(sourceUrl)) {
    throw new Error('Remote download URL is not allowed');
  }
  const parsed = new URL(sourceUrl);
  const resolvedAddresses = await dns.lookup(parsed.hostname, { all: true });
  if (!resolvedAddresses.length || resolvedAddresses.some(({ address }) => {
    const safeHost = address.includes(':') ? `[${address}]` : address;
    return !security.isSafeRemoteUrl(`${parsed.protocol}//${safeHost}`);
  })) {
    throw new Error('Remote download resolves to a restricted network address');
  }
  const pinnedAddress = resolvedAddresses[0];
  return new Promise((resolve, reject) => {
    const client = parsed.protocol === 'https:' ? https : http;
    const request = client.get(sourceUrl, {
      timeout: 10000,
      lookup: (_hostname, _options, callback) => callback(null, pinnedAddress.address, pinnedAddress.family)
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        const nextUrl = new URL(res.headers.location, sourceUrl).toString();
        res.resume();
        return downloadFile(nextUrl, destPath, redirectCount + 1).then(resolve).catch(reject);
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`Failed to download: HTTP ${res.statusCode}`));
      }
      const maxBytes = 50 * 1024 * 1024;
      if (Number(res.headers['content-length'] || 0) > maxBytes) {
        res.resume();
        return reject(new Error('Remote file exceeds the 50MB limit'));
      }
      const tempPath = `${destPath}.${process.pid}.download`;
      let received = 0;
      const fileStream = fs.createWriteStream(tempPath, { mode: 0o600 });
      res.on('data', chunk => {
        received += chunk.length;
        if (received > maxBytes) {
          request.destroy(new Error('Remote file exceeds the 50MB limit'));
        }
      });
      res.pipe(fileStream);
      fileStream.on('finish', () => {
        fileStream.close(() => {
          try { fs.renameSync(tempPath, destPath); resolve(); } catch (error) { reject(error); }
        });
      });
      fileStream.on('error', error => {
        try { if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath); } catch (_) {}
        reject(error);
      });
    });
    request.on('timeout', () => request.destroy(new Error('Remote download timed out')));
    request.on('error', reject);
  });
}

const SECTION_VIDEOS = [
  { name: 'hero_desktop.mp4', title: 'Hero Section Desktop Video', section: 'Homepage Hero Desktop', res: '2880 × 1080 (2.67:1 Ultra-wide)' },
  { name: 'hero_mobile.mp4', title: 'Hero Section Mobile Video', section: 'Homepage Hero Mobile', res: '810 × 1080 (0.75:1 Portrait)' },
  { name: 'lookbook1_desktop.mp4', title: 'Gothic "G" Lookbook Desktop', section: 'Artisan Lookbook Desktop', res: '2520 × 1080 (2.33:1 Cinematic)' },
  { name: 'lookbook1_mobile.mp4', title: 'Gothic "G" Lookbook Mobile', section: 'Artisan Lookbook Mobile', res: '1080 × 1080 (1:1 Square)' },
  { name: 'pants_feature.mp4', title: 'Streetwear Pants Feature Reel', section: 'Pants & Bottoms Showcase', res: '836 × 1080 (0.78:1 Portrait)' },
  { name: 'showcase2.mp4', title: '3D River & Streetwear Showcase', section: 'Art Direction 3D Reel', res: '1920 × 1080 (16:9 Full HD)' }
];

function readJsonFile(filename, fallback = []) {
  const p = path.join(DATA_DIR, filename);
  try {
    if (fs.existsSync(p)) {
      return JSON.parse(fs.readFileSync(p, 'utf8'));
    }
  } catch (err) {
    console.error(`Error reading ${filename}:`, err.message);
  }
  return fallback;
}

function writeJsonFile(filename, data) {
  const p = path.join(DATA_DIR, filename);
  const tempPath = `${p}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tempPath, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
    try {
      fs.renameSync(tempPath, p);
    } catch (renameErr) {
      fs.copyFileSync(tempPath, p);
      try { fs.unlinkSync(tempPath); } catch (_) {}
    }
    if (filename === 'products.json') {
      memoryProducts = null;
      memoryProductsLastFetch = 0;
    }
    if (filename === 'orders.json') {
      memoryOrders = Array.isArray(data) ? data : null;
      memoryOrdersLastFetch = Date.now();
    }
    return true;
  } catch (err) {
    try { if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath); } catch (_) {}
    console.error(`Error writing ${filename}:`, err.message);
    return false;
  }
}

async function getUnifiedSubscribers() {
  if (db?.isConfigured) {
    const rows = await db.subscribers.getAll();
    return rows.map(row=>({...row,email:row.email || '',subscribedAt:row.subscribed_at || row.subscribedAt}));
  }
  let localSubs = readJsonFile('subscribers.json', []);
  if (supabase.isConfigured && supabase.subscribers) {
    try {
      const cloudSubs = await supabase.subscribers.getAll();
      if (cloudSubs && cloudSubs.length > 0) {
        const seen = new Set();
        const merged = [];
        for (const s of cloudSubs) {
          const em = (s.email || '').toLowerCase().trim();
          if (em && !seen.has(em)) {
            seen.add(em);
            merged.push(s);
          }
        }
        for (const s of localSubs) {
          const em = (s.email || '').toLowerCase().trim();
          if (em && !seen.has(em)) {
            seen.add(em);
            merged.push(s);
          }
        }
        return merged;
      }
    } catch (e) {
      console.warn('Could not fetch cloud subscribers:', e.message);
    }
  }
  return localSubs;
}

function parseBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let receivedBytes = 0;
    let settled = false;
    // Allow up to 15MB for media uploads, 2MB max for standard JSON endpoints
    const isUpload = req.url && (
      req.url.includes('/media/upload') ||
      req.url.includes('/videos/upload') ||
      req.url.includes('/videos/update') ||
      req.url.includes('/api/admin/upload')
    );
    const maxBytes = isUpload ? 15 * 1024 * 1024 : 2 * 1024 * 1024;

    const declaredLength = Number(req.headers['content-length'] || 0);
    if (declaredLength > maxBytes) {
      return reject(new Error(`Payload too large (limit: ${Math.round(maxBytes / (1024 * 1024))}MB)`));
    }
    req.on('data', chunk => {
      if (settled) return;
      receivedBytes += Buffer.byteLength(chunk);
      if (receivedBytes > maxBytes) {
        settled = true;
        req.destroy();
        reject(new Error(`Payload too large (limit: ${Math.round(maxBytes / (1024 * 1024))}MB)`));
        return;
      }
      chunks.push(Buffer.from(chunk));
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      const body = Buffer.concat(chunks).toString('utf8');
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (e) {
        reject(new Error('Malformed JSON request body'));
      }
    });
    req.on('error', err => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
  });
}

function sendJson(res, statusCode, data, extraHeaders = {}, req = null) {
  if (res.headersSent) {
    try { res.end(typeof data === 'string' ? data : JSON.stringify(data)); } catch (e) {}
    return;
  }
  let jsonStr = typeof data === 'string' ? data : JSON.stringify(data);
  if (!res.req?.url?.startsWith('/api/admin/') && jsonStr?.includes('/images/photo_')) {
    jsonStr = jsonStr.replace(/"\/images\/photo_\d+\.webp"/gi, '"/assets/photo-pending.svg"');
  }
  const acceptEncoding = req ? String(req.headers['accept-encoding'] || '') : '';

  const queuedHeaders = (res && typeof res.getHeaders === 'function') ? res.getHeaders() : {};
  const headers = {
    ...queuedHeaders,
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-admin-key, x-admin-token, Idempotency-Key',
    ...extraHeaders
  };

  // Preserve any previously queued Set-Cookie headers
  const existingCookie = res.getHeader('Set-Cookie');
  if (existingCookie && !headers['Set-Cookie']) {
    headers['Set-Cookie'] = existingCookie;
  }

  if (jsonStr.length > 2048 && acceptEncoding.includes('gzip')) {
    zlib.gzip(Buffer.from(jsonStr), (err, gzipped) => {
      if (!err && gzipped) {
        headers['Content-Encoding'] = 'gzip';
        headers['Content-Length'] = gzipped.length;
        headers['Vary'] = 'Accept-Encoding';
        res.writeHead(statusCode, headers);
        return res.end(gzipped);
      }
        headers['Content-Length'] = Buffer.byteLength(jsonStr);
  res.writeHead(statusCode, headers);
  res.end(jsonStr);
});
    return;
  }

  headers['Content-Length'] = Buffer.byteLength(jsonStr);
  res.writeHead(statusCode, headers);
  res.end(jsonStr);
}

// =============================================================
// Memory Cache & Supabase Dual-Sync Engine
// =============================================================
let catalogRevision=0;
let memoryProducts = null;
let memoryProductsLastFetch = 0;
const PRODUCTS_CACHE_TTL_MS = 60000; // 60 seconds (sub-millisecond serving from RAM, invalidated on admin edit)
let inFlightProductsPromise = null;

let memoryOrders = null;
let orderRevision = 0;
function invalidateOrders() {
  orderRevision++;
  memoryOrders=null;
  inFlightOrdersPromise=null;
}
let memoryOrdersLastFetch = 0;
const ORDERS_CACHE_TTL_MS = 5000;
let inFlightOrdersPromise = null;
let lastAwsDbErrorTime = 0;
const AWS_DB_ERROR_COOLDOWN_MS = 30000;

function filterOutGiftCards(products) {
  if (!Array.isArray(products)) return [];
  return products.filter(p => {
    const handle = (p.handle || '').toLowerCase();
    const title = (p.title || '').toLowerCase();
    const cat = (p.category || p.product_type || '').toLowerCase();
    return !handle.includes('gift-card') && !handle.includes('giftcard') && !title.includes('gift card') && !cat.includes('gift');
  });
}

function getMemoryProducts() {
  if (!memoryProducts) {
    const pData = readJsonFile('products.json', { products: [] });
    const list = Array.isArray(pData) ? pData : (pData.products || []);
    memoryProducts = filterOutGiftCards(list);
    memoryProductsLastFetch = Date.now();
  }
  return memoryProducts;
}
// Warm up in-memory catalog cache on server boot
if (!db?.isConfigured && !supabase.isConfigured) getMemoryProducts();

function formatSupabaseProductToLocal(s) {
  const variants = Array.isArray(s.product_variants) && s.product_variants.length > 0
    ? s.product_variants.map((v, i) => ({
        id: v.id || Date.now() + i,
        title: v.title || 'Default Title',
        price: String((v.price_paise || 129900) / 100),
        compare_at_price: v.mrp_paise ? String(v.mrp_paise / 100) : null,
        sku: v.sku || `AR-${s.handle}`,
        available: v.available !== false,
        inventory_quantity: v.inventory_quantity ?? 0
      }))
    : [{
        id: Date.now(),
        title: 'Default Title',
        price: '1299.00',
        compare_at_price: '1999.00',
        sku: `AR-${s.handle}`,
        available: true,
        inventory_quantity: 0
      }];

  const images = Array.isArray(s.product_images) && s.product_images.length > 0
    ? s.product_images.sort((a, b) => (a.position || 0) - (b.position || 0)).map((img, idx) => ({
        id: img.id || idx + 1,
        src: img.src,
        position: img.position || idx + 1
      }))
    : [{ id: 1, src: '/assets/photo-pending.svg', position: 1 }];

  return {
    id: s.id,
    handle: s.handle,
    title: s.title,
    body_html: s.description || '',
    vendor: s.vendor || 'ALLEYRICH',
    category: s.category || 'Top Wear',
    product_type: s.product_type || s.category || 'Streetwear',
    homepage_section: s.homepage_section || 'none',
    tags: Array.isArray(s.tags) ? s.tags : [],
    published_at: s.published_at || s.created_at,
    created_at: s.created_at,
    updated_at: s.updated_at,
    variants,
    images
  };
}

async function getAllProducts() {
  const now = Date.now();
  if (memoryProducts && (now - memoryProductsLastFetch < PRODUCTS_CACHE_TTL_MS)) {
    return memoryProducts;
  }
  // Anti-stampede: coalesce concurrent cold fetches into one single in-flight promise
  if (inFlightProductsPromise) {
    return await inFlightProductsPromise;
  }

  const readRevision=catalogRevision;
  const request = Promise.resolve().then(async () => {
    try {
      if (db && db.isConfigured && (Date.now() - lastAwsDbErrorTime > AWS_DB_ERROR_COOLDOWN_MS)) {
        try {
          const awsProducts = await db.products.getAll();
          if (readRevision!==catalogRevision) {
            // Re-read after a sale or edit overtook this database read.
            inFlightProductsPromise=null;
            return getAllProducts();
          }
          if (Array.isArray(awsProducts)) {
            const filtered = filterOutGiftCards(awsProducts);
            memoryProducts = filtered;
            memoryProductsLastFetch = Date.now();
            return filtered;
          }
        } catch (err) {
          lastAwsDbErrorTime = Date.now();
          console.warn('AWS RDS products fetch warning (cooldown 30s):', err.message);
        }
      }

      if (db?.isConfigured && (process.env.NODE_ENV === 'production' || process.env.ALLOW_JSON_FALLBACK === 'false')) {
        throw Object.assign(Error('Catalog temporarily unavailable.'),{statusCode:503});
      }
      const localList = getMemoryProducts();
      memoryProducts = localList;
      memoryProductsLastFetch = Date.now();
      if (!supabase.isConfigured) return localList;

      try {
        const supaProducts = await supabase.from('products').select('*,product_variants(*),product_images(*)').execute();
        if (Array.isArray(supaProducts)) {
          const formatted = supaProducts.map(formatSupabaseProductToLocal);
          const filtered = filterOutGiftCards(formatted);
          memoryProducts = filtered;
          memoryProductsLastFetch = Date.now();
          return filtered;
        }
      } catch (err) {
        console.warn('Supabase products fetch warning:', err.message);
      }

      return localList;
    } finally {
      if (inFlightProductsPromise===request) inFlightProductsPromise = null;
    }
  });

  inFlightProductsPromise=request;
  return request;
}

function getMemoryOrders(forceReload = false) {
  if (!memoryOrders || forceReload) {
    memoryOrders = readJsonFile('orders.json', []);
    memoryOrdersLastFetch = Date.now();
  }
  return memoryOrders;
}
// Warm up in-memory orders cache on server boot
getMemoryOrders();

function formatSupabaseOrderToLocal(s) {
  const addr = s.shipping_address || {};
  return {
    id: s.order_no || s.id,
    supabaseId: s.id,
    customer: {
      name: addr.name || 'Storefront Customer',
      email: s.guest_email || addr.email || '',
      phone: s.guest_phone || addr.phone || '',
      city: addr.city || '',
      state: addr.state || '',
      address: addr.address || '',
      locality: addr.locality || '',
      pincode: addr.pincode || ''
    },
    items: Array.isArray(addr.items) && addr.items.length > 0 ? addr.items : [],
    subtotal: Math.round((s.subtotal_paise || s.total_paise || 0) / 100),
    discount: Math.round((s.discount_paise || 0) / 100),
    shipping: Math.round((s.shipping_paise || 0) / 100),
    total: Math.round((s.total_paise || 0) / 100),
    paymentMethod: s.payment_method || 'Prepaid UPI',
    paymentStatus: s.paid_at || s.status === 'paid' ? 'Paid' : (addr.paymentStatus || 'Pending'),
    shippingStatus: addr.shippingStatus,
    syntheticShipment: !!addr.syntheticShipment,
    lastCancelledShipment: addr.lastCancelledShipment,
    orderStatus: s.status ? (s.status.charAt(0).toUpperCase() + s.status.slice(1)) : 'Processing',
    trackingNumber: s.delhivery_waybill || '',
    delhiveryWaybill: s.delhivery_waybill || '',
    trackingUrl: s.tracking_url || '',
    createdAt: s.created_at || new Date().toISOString(),
    updatedAt: s.updated_at || new Date().toISOString()
  };
}

async function getAllOrders() {
  const now = Date.now();
  if (memoryOrders && (now - memoryOrdersLastFetch < ORDERS_CACHE_TTL_MS)) {
    return memoryOrders;
  }
  // Anti-stampede: coalesce concurrent order fetches into one single in-flight promise
  if (inFlightOrdersPromise) {
    return await inFlightOrdersPromise;
  }

  // Defer even a synchronous JSON read until the promise is assigned.
  // Otherwise finally clears it too early and later reads reuse stale orders.
  const revision=orderRevision;
  inFlightOrdersPromise = Promise.resolve().then(async () => {
    try {
      if (db?.isConfigured) {
        try {
          const awsOrders = await db.orders.getAll();
          if (revision!==orderRevision) return getAllOrders();
          if (Array.isArray(awsOrders)) {
            memoryOrders = awsOrders;
            memoryOrdersLastFetch = Date.now();
            return awsOrders;
          }
        } catch (err) {
          lastAwsDbErrorTime = Date.now();
          console.warn('AWS RDS orders fetch warning (cooldown 30s):', err.message);
        }
      }

      if (db?.isConfigured && (process.env.NODE_ENV === 'production' || process.env.ALLOW_JSON_FALLBACK === 'false')) {
        throw Error('Order database unavailable. Please retry shortly.');
      }
      const localOrders = getMemoryOrders(true);
      memoryOrders = localOrders;
      memoryOrdersLastFetch = Date.now();
      if (!supabase.isConfigured) return localOrders;

      try {
        const supaOrders = await supabase.from('orders').select('*').order('created_at', { ascending: false }).execute();
        if (revision!==orderRevision) return getAllOrders();
        if (Array.isArray(supaOrders)) {
          const formatted = supaOrders.map(formatSupabaseOrderToLocal);
          memoryOrders = formatted;
          memoryOrdersLastFetch = Date.now();
          return formatted;
        }
      } catch (err) {
        console.warn('Supabase orders fetch warning:', err.message);
      }

      return localOrders;
    } finally {
      if (revision===orderRevision) inFlightOrdersPromise = null;
    }
  });

  return await inFlightOrdersPromise;
}

async function syncOrderToSupabase(order, skipPrimary = false) {
  if (!skipPrimary && db && db.isConfigured) {
    try {
      await db.orders.create(order);
    } catch (e) {
      console.warn('AWS RDS order create warning:', e.message);
    }
  }
  if (!supabase.isConfigured) return;
  try {
    const orderNo = order.id;
    const subtotalPaise = Math.round((Number(order.subtotal) || Number(order.total) || 0) * 100);
    const discountPaise = Math.round((Number(order.discount) || 0) * 100);
    const totalPaise = Math.round((Number(order.total) || 0) * 100);
    const taxPaise = order.tax_paise ?? Math.round(Number(order.tax || 0) * 100);

    let status = (order.orderStatus || 'processing').toLowerCase();
    if (status === 'delivered') status = 'delivered';
    else if (status === 'shipped') status = 'shipped';
    else if (status === 'cancelled') status = 'cancelled';
    else if (status === 'paid') status = 'paid';
    else status = 'processing';

    const shippingAddress = {
      name: order.customer?.name || 'Customer',
      email: order.customer?.email || '',
      phone: order.customer?.phone || '',
      city: order.customer?.city || '',
      state: order.customer?.state || '',
      address: order.customer?.address || '',
      pincode: order.customer?.pincode || '',
      locality: order.customer?.locality || '',
      paymentStatus: order.paymentStatus,
      shippingStatus: order.shippingStatus,
      syntheticShipment: !!order.syntheticShipment,
      lastCancelledShipment: order.lastCancelledShipment,
      items: order.items || []
    };

    const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();

    const payload = {
      order_no: orderNo,
      guest_email: order.customer?.email || '',
      guest_phone: order.customer?.phone || '',
      subtotal_paise: subtotalPaise,
      discount_paise: discountPaise,
      shipping_paise: order.shipping_paise ?? Math.round(Number(order.shipping || 0)*100),
      tax_paise: taxPaise,
      total_paise: totalPaise,
      status: status,
      payment_method: order.paymentMethod || 'Prepaid UPI',
      cashfree_order_id: order.cashfreeOrderId || null,
      cashfree_payment_id: order.cashfreePaymentId || null,
      shipping_address: shippingAddress,
      delhivery_waybill: order.trackingNumber || order.delhiveryWaybill || null,
      tracking_url: order.trackingUrl || (order.trackingNumber ? `https://www.delhivery.com/track/package/${order.trackingNumber}` : null),
      expires_at: expiresAt,
      updated_at: new Date().toISOString()
    };

    const existing = await supabase.from('orders').select('id').eq('order_no', orderNo).execute().catch(() => []);
    if (existing && existing.length > 0) {
      await supabase.from('orders').eq('order_no', orderNo).update(payload).catch(e => console.warn('Supabase order update error:', e.message));
    } else {
      payload.created_at = order.createdAt || new Date().toISOString();
      await supabase.from('orders').insert(payload).catch(e => console.warn('Supabase order insert error:', e.message));
    }
  } catch (err) {
    console.warn('Supabase order sync warning:', err.message);
  }
}

async function deleteOrderFromSupabase(orderId) {
  if (!supabase.isConfigured) return;
  try {
    const str = String(orderId);
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(str);
    if (isUuid) {
      await supabase.from('orders').eq('id', str).delete().catch(() => {});
    } else {
      await supabase.from('orders').eq('order_no', str).delete().catch(() => {});
    }
  } catch (err) {
    console.warn('Supabase order delete warning:', err.message);
  }
}

async function syncProductToSupabase(product, { createOnly = false, stockVariantId, expectedStock = [], expectedUpdatedAt } = {}) {
  let storedId;
  if (db?.isConfigured) {
    storedId = await db.runInTransaction(async client => {
      if (!createOnly && expectedUpdatedAt) {
        const latest=await client.query('SELECT updated_at FROM products WHERE id=$1 FOR UPDATE',[String(product.id)]);
        if (new Date(latest.rows[0]?.updated_at).getTime()!==new Date(expectedUpdatedAt).getTime())
          throw Object.assign(Error('Product changed. Reload before editing.'),{statusCode:409});
      }
      for (const v of expectedStock) {
        const locked = await client.query('SELECT inventory_quantity,title FROM product_variants WHERE id=$1 FOR UPDATE',[String(v.id)]);
        const row = locked.rows[0];
        if (!row || Number(row.inventory_quantity)!==Number(v.inventory_quantity) || row.title!==v.title)
          throw Object.assign(Error('Stock changed. Reload before editing.'),{statusCode:409});
        if (product.variants.find(next=>String(next.id)===String(v.id))?.title !== v.title) {
          const holds=await client.query("SELECT raw_data FROM orders WHERE fulfillment_status NOT IN ('Delivered','Cancelled','Refunded')");
          if (holds.rows.some(r=>reservesVariant(r.raw_data,v.id)))
            throw Object.assign(Error('Finish active orders before converting this size.'),{statusCode:409});
        }
      }
      const saved = await db.products.upsert(product, client, { createOnly });
      if (!saved) return null;
      if (saved.updated_at) product.updated_at=saved.updated_at;
      const rows = await db.variants.syncFromProduct({ ...product, id: saved.id }, client, { forceStock: createOnly, stockVariantId });
      const quantities = new Map(rows.map(row => [String(row.id), row.inventory_quantity]));
      for (const variant of product.variants || []) {
        const quantity = quantities.get(String(variant.id));
        if (quantity == null) continue;
        variant.inventory_quantity = quantity;
        if (quantity === 0) variant.available = false;
      }
      return saved.id;
    });
    if (!storedId || !supabase.isConfigured) return storedId;
  }
  if (!supabase.isConfigured) return null;
  try {
    const prodPayload = {
      handle: product.handle,
      title: product.title,
      description: product.body_html || product.description || '',
      vendor: product.vendor || 'ALLEYRICH',
      category: product.category || 'Apparel',
      product_type: product.product_type || product.category || 'Streetwear',
      homepage_section: product.homepage_section || 'none',
      tags: product.tags || [],
      is_published: true,
      gst_rate_percent: 12
    };

    const existing = await supabase.from('products').select('id').eq('handle', product.handle).execute();
    let productId = null;
    if (existing && existing.length > 0) {
      productId = existing[0].id;
      await supabase.from('products').eq('handle', product.handle).update(prodPayload);
    } else {
      const ins = await supabase.from('products').insert(prodPayload);
      if (ins && ins[0]) productId = ins[0].id;
    }

    if (!productId) throw Error('Product was not saved');
    for (const v of product.variants || []) {
      const pricePaise = Math.round(Number(v.price || 1499) * 100);
      const mrpPaise = Math.round(Number(v.compare_at_price || v.price) * 100);
      const sku = v.sku || ('AR-' + crypto.randomUUID());

      const varPayload = {
        product_id: productId,
        title: v.title || 'Default Title',
        sku: sku,
        size: String(v.size || v.title || 'Free Size').slice(0,20),
        color: v.color || 'Black',
        price_paise: pricePaise,
        mrp_paise: mrpPaise,
        inventory_quantity: Number(v.inventory_quantity ?? 0),
        available: v.available !== false
      };
      const matches = await supabase.from('product_variants').select('id,sku').eq('product_id', productId).execute();
      const existing = matches.find(row => String(row.id) === String(v.id) || row.sku === sku);
      if (existing) {
        if (!createOnly && stockVariantId !== String(v.id) && !stockVariantId?.has?.(String(v.id))) {
          delete varPayload.inventory_quantity;
          delete varPayload.available;
        }
        await supabase.from('product_variants').eq('id', existing.id).update(varPayload);
        if (!storedId) v.id = existing.id;
      } else {
        const [added] = await supabase.from('product_variants').insert(varPayload);
        if (!storedId) v.id = added.id;
      }
    }

    if (Array.isArray(product.images)) {
      const prior = await supabase.from('product_images').select('id,src,position').eq('product_id', productId).order('position').execute();
      const imgPayloads = product.images.map((img, idx) => ({
        product_id: productId,
        src: typeof img === 'string' ? img : img.src,
        position: img.position || idx+1,
        is_model_view: (img.position || idx+1) === 2
      }));
      // Keep existing photos until their replacements have been saved.
      if (prior.length !== imgPayloads.length || prior.some((row,i) => row.src !== imgPayloads[i].src || row.position !== imgPayloads[i].position)) {
        if (imgPayloads.length) await supabase.from('product_images').insert(imgPayloads);
        for (const row of prior) await supabase.from('product_images').eq('id', row.id).delete();
      }
    }
    return storedId || productId;
  } catch (err) {
    console.warn('Supabase product sync warning:', err.message);
    if (!storedId) throw Error('Product sync failed. Reload before retrying.');
    return storedId;
  }
}

async function deleteProductFromSupabase(productIdOrHandle, fallbackHandle, skipPrimary=false) {
  if (db?.isConfigured && !skipPrimary) await db.products.delete(fallbackHandle || productIdOrHandle);
  if (!supabase.isConfigured) return;
  try {
    let targetId = null;
    let targetHandle = fallbackHandle || null;

    const str = String(productIdOrHandle);
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(str);
    if (isUuid) {
      targetId = str;
    } else {
      targetHandle = str;
    }

    if (!targetId && targetHandle) {
      const existing = await supabase.from('products').select('id,handle').eq('handle', targetHandle).execute().catch(() => []);
      if (existing && existing[0]) {
        targetId = existing[0].id;
      }
    }

    if (targetId) {
      await supabase.from('product_variants').eq('product_id', targetId).delete().catch(() => {});
      await supabase.from('product_images').eq('product_id', targetId).delete().catch(() => {});
      await supabase.from('wishlist_items').eq('product_id', targetId).delete().catch(() => {});
      await supabase.from('products').eq('id', targetId).delete().catch(() => {});
    }
    if (targetHandle) {
      await supabase.from('products').eq('handle', targetHandle).delete().catch(() => {});
    }
  } catch (err) {
    console.warn('Supabase product delete warning:', err.message);
  }
}

// ==============================================================================
// Unified Multi-Provider Transactional Email Service
// Primary: Brevo (Sendinblue v3 API) - 300 free emails/day forever to ANY recipient
// Secondary: Resend API - Fallback for custom domains / verified sender
// ==============================================================================
async function sendTransactionalEmail({ to, subject, htmlContent, textContent, tags }) {
  const cleanTo = (to || '').trim().toLowerCase();
  if (!cleanTo || !cleanTo.includes('@')) return false;

  // In testing environment with mock email keys, bypass external network requests
  if (process.env.NODE_ENV === 'test' && (process.env.BREVO_API_KEY?.startsWith('mock') || process.env.RESEND_API_KEY?.startsWith('mock'))) {
    return false;
  }

  // 1. Primary: Brevo (Sendinblue) API v3 (Permanent Free 300 emails/day)
  const brevoApiKey = process.env.BREVO_API_KEY;
  if (brevoApiKey && !brevoApiKey.startsWith('mock')) {
    try {
      const senderEmail = process.env.BREVO_SENDER_EMAIL || 'alleyrich11@gmail.com';
      const senderName = process.env.BREVO_SENDER_NAME || 'ALLEYRICH';
      const payload = {
        sender: { name: senderName, email: senderEmail },
        to: [{ email: cleanTo }],
        subject,
        htmlContent
      };
      if (textContent) payload.textContent = textContent;
      if (tags && Array.isArray(tags)) payload.tags = tags;

      const res = await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        headers: {
          'api-key': brevoApiKey,
          'Content-Type': 'application/json',
          'Accept': 'application/json'
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(5000)
      });

      if (res.ok) {
        console.log(`✅ [BREVO EMAIL DISPATCH] Successfully delivered email (${subject}) to ${cleanTo}`);
        return true;
      } else {
        const errText = await res.text();
        console.warn(`⚠️ [BREVO EMAIL ERROR]:`, errText);
      }
    } catch (err) {
      console.warn(`⚠️ [BREVO EXCEPTION]:`, err.message);
    }
  }

  // 2. Secondary Fallback: Resend API
  const resendApiKey = process.env.RESEND_API_KEY;
  if (resendApiKey && !resendApiKey.startsWith('mock')) {
    try {
      const fromEmail = process.env.RESEND_FROM_EMAIL || 'ALLEYRICH <onboarding@resend.dev>';
      const payload = {
        from: fromEmail,
        to: [cleanTo],
        subject,
        html: htmlContent
      };
      if (textContent) payload.text = textContent;

      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${resendApiKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(5000)
      });

      if (res.ok) {
        console.log(`✅ [RESEND EMAIL DISPATCH] Successfully delivered email (${subject}) to ${cleanTo}`);
        return true;
      } else {
        const errText = await res.text();
        console.warn(`⚠️ [RESEND EMAIL ERROR]:`, errText);
      }
    } catch (err) {
      console.warn(`⚠️ [RESEND EXCEPTION]:`, err.message);
    }
  }

  if (!brevoApiKey && !resendApiKey) {
    console.log(`ℹ️ [EMAIL NOTICE] No email API key configured (BREVO_API_KEY / RESEND_API_KEY). Delivery of "${subject}" to ${cleanTo} bypassed gracefully.`);
  }

  return false;
}

// Transactional Email Service for OTP Authentication
async function sendOtpEmail(email, otpCode) {
  let emailDispatched = false;
  const cleanEmail = (email || '').trim().toLowerCase();

  const otpSubject = `Your ALLEYRICH Atelier Access Code: ${otpCode}`;
  const otpHtml = `
    <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif; max-width:560px; margin:0 auto; background:#0a0a0a; color:#f5f5f5; border:1px solid #222222; border-radius:8px; overflow:hidden;">
      <div style="background:#000000; padding:28px 24px; text-align:center; border-bottom:1px solid #1a1a1a;">
        <h1 style="font-size:24px; font-weight:900; letter-spacing:0.25em; text-transform:uppercase; margin:0; color:#ffffff;">ALLEYRICH</h1>
        <p style="font-size:11px; letter-spacing:0.15em; color:#888888; margin:6px 0 0; text-transform:uppercase;">Architectural Streetwear &bull; Official Atelier</p>
      </div>
      <div style="padding:36px 24px; text-align:center;">
        <div style="display:inline-block; font-size:11px; font-weight:800; letter-spacing:0.12em; text-transform:uppercase; color:#4caf50; background:rgba(76,175,80,0.12); padding:6px 14px; border-radius:20px; border:1px solid rgba(76,175,80,0.3); margin-bottom:22px;">
          One-Time Verification Code
        </div>
        <p style="font-size:14px; color:#cccccc; margin:0 0 24px; line-height:1.5;">Enter the following 6-digit access key to verify your identity and access your ALLEYRICH account:</p>
        <div style="display:inline-block; font-size:38px; font-weight:900; letter-spacing:0.35em; color:#ffffff; background:#141414; padding:18px 32px 18px 40px; border-radius:6px; font-family:'Courier New',Courier,monospace; border:1px solid #333333; box-shadow:0 8px 24px rgba(0,0,0,0.6);">
          ${otpCode}
        </div>
        <p style="font-size:12px; color:#888888; margin:24px 0 0;">Valid for <strong>10 minutes</strong>. Never share this code with anyone.</p>
      </div>
      <div style="background:#000000; border-top:1px solid #1a1a1a; padding:20px 24px; text-align:center; font-size:11px; color:#666666; line-height:1.6;">
        If you did not request this access code, you can safely disregard this email.<br>
        &copy; ${new Date().getFullYear()} ALLEYRICH India. All rights reserved.
      </div>
    </div>
  `;

  // 1 & 2. Direct transactional delivery via Brevo / Resend
  emailDispatched = await sendTransactionalEmail({
    to: cleanEmail,
    subject: otpSubject,
    htmlContent: otpHtml,
    textContent: `Your ALLEYRICH verification code is: ${otpCode}. Valid for 10 minutes.`,
    tags: ['auth-otp']
  });

  // 3. Supabase OTP Magic Link Fallback
  if (!emailDispatched && supabase.isConfigured) {
    try {
      const supaRes = await supabase.auth.sendMagicLink({ email: cleanEmail });
      if (supaRes && supaRes.success) {
        emailDispatched = true;
        console.log(`✅ [SUPABASE EMAIL DISPATCH] Delivered magic link / OTP to ${cleanEmail}`);
      }
    } catch (e) {}
  }

  console.log(`[OTP DISPATCH] email=${cleanEmail} delivered=${emailDispatched}`);
  return emailDispatched;
}

// Transactional Email Service for Password Reset
async function sendPasswordResetEmail(email, resetCode) {
  const cleanEmail = (email || '').trim().toLowerCase();
  const resetSubject = `Reset Your ALLEYRICH Password - Verification Code: ${resetCode}`;
  const resetHtml = `
    <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif; max-width:560px; margin:0 auto; background:#0a0a0a; color:#f5f5f5; border:1px solid #222222; border-radius:8px; overflow:hidden;">
      <div style="background:#000000; padding:28px 24px; text-align:center; border-bottom:1px solid #1a1a1a;">
        <h1 style="font-size:24px; font-weight:900; letter-spacing:0.25em; text-transform:uppercase; margin:0; color:#ffffff;">ALLEYRICH</h1>
        <p style="font-size:11px; letter-spacing:0.15em; color:#888888; margin:6px 0 0; text-transform:uppercase;">Account Security &bull; Official Atelier</p>
      </div>
      <div style="padding:36px 24px; text-align:center;">
        <div style="display:inline-block; font-size:11px; font-weight:800; letter-spacing:0.12em; text-transform:uppercase; color:#ff9800; background:rgba(255,152,0,0.12); padding:6px 14px; border-radius:20px; border:1px solid rgba(255,152,0,0.3); margin-bottom:22px;">
          Password Reset Authorization
        </div>
        <p style="font-size:14px; color:#cccccc; margin:0 0 24px; line-height:1.5;">We received a request to reset the password for your ALLEYRICH account. Enter this 6-digit verification code to set your new password:</p>
        <div style="display:inline-block; font-size:38px; font-weight:900; letter-spacing:0.35em; color:#ffffff; background:#141414; padding:18px 32px 18px 40px; border-radius:6px; font-family:'Courier New',Courier,monospace; border:1px solid #333333; box-shadow:0 8px 24px rgba(0,0,0,0.6);">
          ${resetCode}
        </div>
        <p style="font-size:12px; color:#888888; margin:24px 0 0;">Valid for <strong>15 minutes</strong>. If you did not request a password reset, you can safely ignore this email; your account remains secure.</p>
      </div>
      <div style="background:#000000; border-top:1px solid #1a1a1a; padding:20px 24px; text-align:center; font-size:11px; color:#666666; line-height:1.6;">
        If you did not initiate this request, please contact atelier support immediately.<br>
        &copy; ${new Date().getFullYear()} ALLEYRICH India. All rights reserved.
      </div>
    </div>
  `;

  const dispatched = await sendTransactionalEmail({
    to: cleanEmail,
    subject: resetSubject,
    htmlContent: resetHtml,
    textContent: `Your ALLEYRICH password reset code is: ${resetCode}. Valid for 15 minutes.`,
    tags: ['password-reset']
  });

  console.log(`[PASSWORD RESET DISPATCH] email=${cleanEmail} delivered=${dispatched}`);
  return dispatched;
}



// Order Confirmation & Tax Invoice Email Service (Brevo + Resend)
const receipts=require('./lib/receipts')(db,sendOrderConfirmationEmail);
function queueConfirmation(order) {
  const delivery=db?.isConfigured ? receipts.deliver(order.id) : sendOrderConfirmationEmail(order);
  delivery.catch(()=>console.warn('Receipt pending for order',order.id));
}

function receiptImage(src,domain) {
  const fallback='https://'+domain+'/assets/photo-pending.svg';
  const value=String(src || '');
  return safeHttpUrl(value.startsWith('/assets/') ? 'https://'+domain+value : value,fallback);
}

async function sendOrderConfirmationEmail(order) {
  const email = (order.customer?.email || '').trim().toLowerCase();
  if (!email || !email.includes('@')) return false;

  const domain = process.env.APP_DOMAIN || 'alleyrich.com';
  const trackUrl = order.delhiveryWaybill
    ? `https://track.delhivery.com/p/${encodeURIComponent(order.delhiveryWaybill)}`
    : `https://${domain}/pages/track-order.html?order=${encodeURIComponent(order.id)}`;
  const whatsappUrl = `https://alleyrich.com/contact/whatsapp?text=${encodeURIComponent(`Hi ALLEYRICH, please send live WhatsApp delivery updates for my order #${order.id}.`)}`;

  const itemsHtml = (order.items || []).map(item => `
    <tr>
      <td style="padding: 12px 0; border-bottom: 1px solid #222222;">
        <table style="width: 100%; border-collapse: collapse;">
          <tr>
            <td style="width: 54px; vertical-align: top; padding-right: 12px;">
              <img src="${escapeHtml(receiptImage(item.image,domain))}" width="48" height="60" style="object-fit:cover;border-radius:4px;display:block" alt="">
            </td>
            <td style="vertical-align: top;">
              <div style="font-weight: 700; color: #ffffff; font-size: 14px;">${escapeHtml(item.title || item.name || 'ALLEYRICH Streetwear Item')}</div>
              <div style="font-size: 12px; color: #888888; margin-top: 4px;">Size: <span style="color:#ffffff;">${escapeHtml(item.size || 'L')}</span> &bull; Qty: <span style="color:#ffffff;">${Number(item.quantity || 1)}</span></div>
            </td>
            <td style="vertical-align: top; text-align: right; font-weight: 800; color: #ffffff; font-size: 14px;">
              ₹${((item.price || 0) * (item.quantity || 1)).toLocaleString('en-IN')}
            </td>
          </tr>
        </table>
      </td>
    </tr>
  `).join('');

  const htmlContent = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 600px; margin: 0 auto; background: #0a0a0a; color: #f5f5f5; border: 1px solid #222222; border-radius: 8px; overflow: hidden;">
      <div style="background: #000000; padding: 28px 24px; text-align: center; border-bottom: 1px solid #1a1a1a;">
        <h1 style="font-size: 24px; font-weight: 900; letter-spacing: 0.25em; text-transform: uppercase; margin: 0; color: #ffffff;">ALLEYRICH</h1>
        <p style="font-size: 11px; letter-spacing: 0.15em; color: #888888; margin: 6px 0 0; text-transform: uppercase;">Handcrafted In India &bull; Express Dispatch</p>
      </div>

      <div style="padding: 28px 24px;">
        <div style="background: rgba(46, 125, 50, 0.15); border: 1px solid rgba(46, 125, 50, 0.3); border-radius: 6px; padding: 14px 18px; margin-bottom: 24px; text-align: center;">
          <span style="color: #4caf50; font-size: 14px; font-weight: 800; letter-spacing: 0.05em; text-transform: uppercase;">✓ Order Confirmed #${escapeHtml(order.id)}</span>
          <p style="margin: 4px 0 0; color: #cccccc; font-size: 12px;">We're handcrafting and quality-checking your pieces at our atelier.</p>
        </div>

        <div style="margin-bottom: 24px;">
          <h3 style="font-size: 12px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.1em; color: #888888; margin: 0 0 12px;">Order Summary</h3>
          <table style="width: 100%; border-collapse: collapse;">
            ${itemsHtml}
          </table>
        </div>

        <div style="background: #141414; padding: 16px; border-radius: 6px; border: 1px solid #222222; margin-bottom: 24px;">
          <table style="width: 100%; border-collapse: collapse; font-size: 13px;">
            <tr>
              <td style="color: #888888; padding: 4px 0;">Subtotal</td>
              <td style="color: #ffffff; text-align: right; padding: 4px 0;">₹${(order.subtotal || 0).toLocaleString('en-IN')}</td>
            </tr>
            <tr>
              <td style="color: #888888; padding: 4px 0;">Shipping</td>
              <td style="color: #4caf50; text-align: right; padding: 4px 0; font-weight: 700;">${Number(order.shipping || 0) > 0 ? '₹' + Number(order.shipping).toLocaleString('en-IN') : 'FREE'}</td>
            </tr>
            ${Number(order.discount || 0) > 0 ? `
            <tr>
              <td style="color: #888888; padding: 4px 0;">Promo Discount${order.discountCode ? ` (${escapeHtml(order.discountCode)})` : ''}</td>
              <td style="color: #4caf50; text-align: right; padding: 4px 0; font-weight: 700;">-₹${Number(order.discount).toLocaleString('en-IN')}</td>
            </tr>
            ` : ''}
            <tr>
              <td style="color: #888888; padding: 4px 0;">Payment Method</td>
              <td style="color: #ffffff; text-align: right; padding: 4px 0;">${escapeHtml(order.paymentMethod || 'Cash on Delivery (COD)')}</td>
            </tr>
            <tr>
              <td style="color: #888888; padding: 4px 0;">Payment Status</td>
              <td style="color: ${order.paymentStatus === 'Paid' ? '#4caf50' : '#ffa726'}; text-align: right; padding: 4px 0; font-weight: 700;">${escapeHtml(order.paymentStatus || 'Pending')}</td>
            </tr>
            ${order.delhiveryWaybill ? `
            <tr>
              <td style="color: #888888; padding: 4px 0;">Delhivery AWB Tracking</td>
              <td style="color: #ffffff; text-align: right; padding: 4px 0; font-weight: 700;">${escapeHtml(order.delhiveryWaybill)}</td>
            </tr>
            ` : ''}
            ${[['COD fee',order.codFee],['Tax',order.tax]].filter(([,amount])=>Number(amount)>0).map(([name,amount])=>
              `<tr><td>${name}</td><td style="text-align:right">₹${Number(amount).toLocaleString('en-IN')}</td></tr>`).join('')}
            <tr style="border-top: 1px solid #262626;">
              <td style="color: #ffffff; font-weight: 800; font-size: 16px; padding: 12px 0 4px;">Order total</td>
              <td style="color: #ffffff; font-weight: 800; font-size: 16px; text-align: right; padding: 12px 0 4px;">₹${(order.total || 0).toLocaleString('en-IN')}</td>
            </tr>
          </table>
        </div>

        <div style="background: #141414; padding: 16px; border-radius: 6px; border: 1px solid #222222; margin-bottom: 28px; font-size: 13px; line-height: 1.6;">
          <div style="font-size: 11px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.1em; color: #888888; margin-bottom: 6px;">Delivery Destination</div>
          <div style="color: #ffffff; font-weight: 700;">${escapeHtml(order.customer?.name || 'Valued Client')}</div>
          <div style="color: #cccccc;">
            ${escapeHtml(order.customer?.address || '')}${order.customer?.locality ? ', ' + escapeHtml(order.customer.locality) : ''}<br>
            ${escapeHtml(order.customer?.city || '')}, ${escapeHtml(order.customer?.state || '')} ${escapeHtml(order.customer?.pincode || '')}<br>
            Phone: ${escapeHtml(order.customer?.phone || '+91 99999 99999')}
          </div>
        </div>

        <div style="text-align: center; margin-bottom: 12px;">
          <a href="${escapeHtml(safeHttpUrl(trackUrl))}" style="background: #ffffff; color: #000000; text-decoration: none; padding: 14px 28px; font-weight: 800; font-size: 13px; letter-spacing: 0.1em; text-transform: uppercase; border-radius: 4px; display: block; margin-bottom: 10px;">
            TRACK SHIPMENT IN REAL TIME ➔
          </a>
          <a href="${whatsappUrl}" style="background: #25D366; color: #000000; text-decoration: none; padding: 12px 24px; font-weight: 800; font-size: 12px; letter-spacing: 0.05em; text-transform: uppercase; border-radius: 4px; display: block;">
            💬 RECEIVE LIVE UPDATES ON WHATSAPP
          </a>
        </div>
      </div>

      <div style="background: #000000; border-top: 1px solid #1a1a1a; padding: 20px 24px; text-align: center; font-size: 11px; color: #666666; line-height: 1.6;">
        ALLEYRICH &bull; Order support<br>
        Need assistance? Reply directly to this email or chat with our 24/7 AI Concierge.<br>
        &copy; ${new Date().getFullYear()} ALLEYRICH India. All rights reserved.
      </div>
    </div>
  `;

  const dispatched = await sendTransactionalEmail({
    to: email,
    subject: `Order Confirmed: #${order.id} | ALLEYRICH Official Atelier`,
    htmlContent,
    textContent: `Order Confirmed #${order.id}! Total: ₹${order.total}. Track shipment at: ${trackUrl}`,
    tags: ['order-confirmation']
  });

  return dispatched;
}

// Order Tracking Public Handler
async function handleTrackOrder(req, res, parsedUrl) {
  const trackLimit = security.checkRateLimit(`public_tracking:${security.getClientIp(req)}`, 30, 60);
  if (!trackLimit.allowed) {
    return sendJson(res, 429, { success: false, message: 'Too many tracking attempts. Please try again later.' }, { 'Retry-After': String(trackLimit.resetAfterSeconds) });
  }
  const query = (
    parsedUrl.searchParams.get('id') ||
    parsedUrl.searchParams.get('order') ||
    parsedUrl.searchParams.get('orderId') ||
    parsedUrl.searchParams.get('query') ||
    parsedUrl.searchParams.get('phone') ||
    parsedUrl.searchParams.get('q') || ''
  ).trim();

  if (!query) {
    return sendJson(res, 400, {
      success: false,
      message: 'Please provide the exact Order ID or Delhivery AWB to track your shipment.'
    });
  }

  const cleanQuery = query.toLowerCase().replace(/^[#]/, '').trim();

  const orders = await getAllOrders();
  let matchedOrder = orders.find(o => {
    const oId = String(o.id || '').toLowerCase().replace(/^[#]/, '');
    if (oId === cleanQuery) return true;

    // Match AWB / tracking number
    const trk = String(o.trackingNumber || o.delhiveryWaybill || '').toLowerCase();
    if (trk && trk === cleanQuery) return true;

    return false;
  });

  if (!matchedOrder && supabase && supabase.isConfigured) {
    try {
      const supaOrders = await supabase.orders.getAll(100);
      matchedOrder = supaOrders.find(o => {
        const oId = String(o.id || '').toLowerCase().replace(/^[#]/, '');
        if (oId === cleanQuery) return true;
        const trk = String(o.trackingNumber || o.delhiveryWaybill || '').toLowerCase();
        if (trk && trk === cleanQuery) return true;
        return false;
      });
    } catch (e) {}
  }

  if (!matchedOrder) {
    return sendJson(res, 404, {
      success: false,
      message: `No shipment found for "${query}". Please check your Order ID or Delhivery AWB.`
    });
  }

  // Build visual timeline steps based on orderStatus
  const awaiting = ['Pending','Pending COD Confirmation'].includes(matchedOrder.paymentStatus);
  const status = matchedOrder.orderStatus || 'Processing';
  const isDelivered = status.toLowerCase() === 'delivered';
  const isOutForDelivery = status.toLowerCase().includes('out');
  const isShipped = status.toLowerCase() === 'shipped' || isOutForDelivery || isDelivered;

  const orderTimeStr = new Date(matchedOrder.createdAt || Date.now()).toLocaleDateString('en-IN', {
    month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'
  });

  const steps = [
    {
      title: 'Order Confirmed',
      status: 'completed',
      description: matchedOrder.paymentStatus === 'Paid' ? 'Order received and payment verified' : 'Order received',
      time: orderTimeStr
    },
    {
      title: 'Preparing your order',
      status: isShipped ? 'completed' : 'current',
      description: 'Packing and preparing for dispatch',
      time: isShipped ? 'Prepared' : 'In Progress'
    },
    {
      title: 'Carrier shipment',
      status: isOutForDelivery || isDelivered ? 'completed' : (isShipped ? 'current' : 'pending'),
      description: matchedOrder.manualTracking ? 'Tracking reference: '+matchedOrder.trackingNumber :
        matchedOrder.trackingNumber ? `Delhivery (AWB: ${matchedOrder.trackingNumber})` : 'Courier tracking',
      time: isShipped ? (matchedOrder.shippingStatus === 'Manifested' && !isOutForDelivery && !isDelivered ? 'Waybill assigned' : 'Dispatched') : 'Estimated Dispatch: 24-48h'
    },
    {
      title: 'Out for Delivery',
      status: isDelivered ? 'completed' : (isOutForDelivery ? 'current' : 'pending'),
      description: 'Courier partner out for doorstep delivery',
      time: isDelivered ? 'Completed' : isOutForDelivery ? 'Out for delivery' : 'Pending'
    },
    {
      title: 'Delivered',
      status: isDelivered ? 'completed' : 'pending',
      description: isDelivered ? 'Package successfully delivered' : 'Delivery to your address',
      time: isDelivered ? 'Delivered' : 'Estimated Delivery: 2-4 Days'
    }
  ];

  if (status==='Returned') steps.splice(1,steps.length-1,{
    title:'Returned to sender',status:'completed',description:'The store has received the parcel. Contact support for any payment questions.'
  });
  if (status==='Return to origin') steps.splice(1,steps.length-1,{
    title:status,status:'current',description:'The carrier is returning this parcel to the sender. Please contact support.'
  });
  return sendJson(res, 200, {
    success: true,
    order: {
      id: matchedOrder.id,
      createdAt: matchedOrder.createdAt,
      orderStatus: matchedOrder.orderStatus || 'Processing',
      paymentStatus: matchedOrder.paymentStatus || 'Pending',
      paymentMethod: matchedOrder.paymentMethod || '',
      total: matchedOrder.total,
      subtotal: matchedOrder.subtotal,
      shipping: matchedOrder.shipping,
      customer: {
        city: matchedOrder.customer?.city || '',
        state: matchedOrder.customer?.state || '',
        country: matchedOrder.customer?.country || 'India'
      },
      items: (matchedOrder.items || []).map(item => ({
        title: item.title,
        size: item.size,
        quantity: item.quantity,
        image: item.image
      })),
      trackingNumber: matchedOrder.trackingNumber || matchedOrder.delhiveryWaybill || '',
      manualTracking: !!matchedOrder.manualTracking,
      delhiveryWaybill: matchedOrder.manualTracking ? '' : matchedOrder.delhiveryWaybill || matchedOrder.trackingNumber || '',
      trackingUrl: matchedOrder.manualTracking ? '' : matchedOrder.trackingUrl ||
        (matchedOrder.trackingNumber ? 'https://www.delhivery.com/track/package/'+encodeURIComponent(matchedOrder.trackingNumber) : ''),
      carrier: matchedOrder.manualTracking ? 'Manual tracking' : matchedOrder.carrier || (matchedOrder.trackingNumber ? 'Delhivery' : ''),
      estimatedDelivery: isDelivered || awaiting || /cancelled|refunded/i.test(status) ? null : '2 - 4 Business Days',
      steps: /cancelled|refunded/i.test(status) ? [
        {title:status,status:'completed',description:'This order is closed.',time:''}
      ] : awaiting ? [{title:'Awaiting confirmation',status:'current',description:'Payment or order confirmation is still pending.',time:''}] : steps
    }
  });
}

// 24/7 AI Streetwear Support Concierge Handler
async function handleAiChat(req, res) {
  const clientIp = security.getClientIp(req);
  const chatLimit = security.checkRateLimit(`ai_chat:${clientIp}`, 30, 60);
  if (!chatLimit.allowed) return sendJson(res, 429, { success: false, reply: 'Please slow down and try again shortly.' }, { 'Retry-After': String(chatLimit.resetAfterSeconds) });
  const payload = await parseBody(req);
  const turnstileCheck = await security.verifyTurnstileToken(payload.turnstileToken || req.headers['cf-turnstile-response'], clientIp);
  if (!turnstileCheck.success) {
    return sendJson(res, 400, { success: false, message: turnstileCheck.message });
  }
  const userMsg = (payload.message || '').trim();
  const customerIdentity = await getAuthenticatedIdentity(req);
  const canAccessOrderData = Boolean(customerIdentity || (await isAdminAuthorizedAsync(req)));

  if (!userMsg) {
    return sendJson(res, 400, { success: false, reply: 'Please provide a question or message.' });
  }

  // 0. Optional: Google Gemini AI Model Integration (gemini-2.5-flash)
  const geminiApiKey = process.env.GEMINI_API_KEY;
  if (geminiApiKey) {
    try {
      const orders = await getAllOrders();
      let orderContext = '';
      const orderIdMatch = userMsg.match(/\b(?:gr|ar)-[0-9a-z]{4,32}\b/i) || userMsg.match(/\b[0-9]{4,6}\b/);
      const phoneMatch = userMsg.match(/\b[6-9]\d{9}\b/);
      if (canAccessOrderData && (orderIdMatch || phoneMatch)) {
        const query = orderIdMatch ? (orderIdMatch[0].toUpperCase()) : (phoneMatch ? phoneMatch[0] : '');
        const cleanQ = query.replace(/\D/g, '');
        const isAdminChat = await isAdminAuthorizedAsync(req);
        const match = orders.find(o => {
          if (!isAdminChat && !orderBelongsToIdentity(o, customerIdentity)) return false;
          const oId = String(o.id || '').toUpperCase();
          if (oId.includes(query.toUpperCase())) return true;
          const oPhone = String(o.customer?.phone || '').replace(/\D/g, '');
          if (cleanQ.length >= 7 && oPhone.includes(cleanQ)) return true;
          return false;
        });
        if (match) {
          orderContext = `\nMatched Order in Atelier Database:\n- Order ID: ${match.id}\n- Status: ${match.orderStatus || 'Processing'}\n- Total: ₹${match.total}\n- Items: ${(match.items || []).map(i => i.title).join(', ')}\n- Tracking AWB: ${match.trackingNumber || 'Pending'}\n- Live Tracking URL: /pages/track-order.html?order=${match.id}\n`;
        }
      }

      const prompt = `You are the official luxury AI Help Assistant for ALLEYRICH, an avant-garde D2C streetwear fashion label based in Mumbai, India.
Brand Tone: High-fashion, modern, courteous, concise, minimalist.
Key Brand Rules:
1. Silhouettes: Boxy, architectural, oversized streetwear drape with dropped shoulders. Heavyweight 240-380 GSM French Terry cotton.
2. Logistics: Pan-India express door-to-door shipping via Delhivery Express Air (2-4 business days).
3. Exchange: 7-day doorstep exchange for size or style swaps with tags intact.
4. Human Escalation: Direct WhatsApp support at https://alleyrich.com/contact/whatsapp (care@allyrich.com).
${orderContext}
Customer Message: "${userMsg}"

Provide an elegant, helpful, and concise response in markdown.`;

      for (const m of ['gemini-3.5-flash', 'gemini-3.8-flash']) {
        const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent?key=${geminiApiKey}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: AbortSignal.timeout(10000),
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: {
              maxOutputTokens: 2048,
              temperature: 0.7,
              thinkingConfig: { thinkingBudget: 0 }
            }
          })
        });

        if (response.ok) {
          const data = await response.json();
          const geminiReply = data?.candidates?.[0]?.content?.parts?.[0]?.text;
          if (geminiReply) {
            return sendJson(res, 200, { success: true, reply: geminiReply, engine: m });
          }
        }
      }
    } catch (gErr) {
      console.warn('Gemini API error, falling back to local intent engine:', gErr.message);
    }
  }

  const lower = userMsg.toLowerCase();

  // 1. Order Tracking Intent
  const orderIdMatch = userMsg.match(/\b(?:gr|ar)-[0-9a-z]{4,32}\b/i) || userMsg.match(/\b[0-9]{4,6}\b/);
  const phoneMatch = userMsg.match(/\b[6-9]\d{9}\b/);

    if (canAccessOrderData && (orderIdMatch || phoneMatch || lower.includes('track') || lower.includes('where is my order') || lower.includes('status'))) {
    const query = orderIdMatch ? (orderIdMatch[0].toUpperCase()) : (phoneMatch ? phoneMatch[0] : '');
    if (query) {
      const orders = await getAllOrders();
      const cleanQ = query.replace(/\D/g, '');
      const isAdminChat = await isAdminAuthorizedAsync(req);
      const match = orders.find(o => {
        if (!isAdminChat && !orderBelongsToIdentity(o, customerIdentity)) return false;
        const oId = String(o.id || '').toUpperCase();
        if (oId.includes(query.toUpperCase())) return true;
        const oPhone = String(o.customer?.phone || '').replace(/\D/g, '');
        if (cleanQ.length >= 7 && oPhone.includes(cleanQ)) return true;
        return false;
      });

      if (match) {
        const itemsSummary = (match.items || []).map(it => `${it.title} (${it.size || 'L'} x${it.quantity || 1})`).join(', ');
        const reply = `📦 **Order #${match.id}** is currently **${match.orderStatus || 'Processing'}**!\n\n` +
          `• **Items**: ${itemsSummary}\n` +
          `• **Destination**: ${match.customer?.city || 'Mumbai'}, ${match.customer?.state || 'India'}\n` +
          `• **Carrier**: Delhivery Express Air ${match.trackingNumber ? `(AWB: ${match.trackingNumber})` : ''}\n` +
          `• **Payment**: ${match.paymentMethod || 'COD'} (Total: ₹${(match.total || 0).toLocaleString('en-IN')})\n\n` +
          `🔗 [Click here to view live tracking timeline](/pages/track-order.html?order=${encodeURIComponent(match.id)})`;
        return sendJson(res, 200, { success: true, reply });
      }
    }

    if (lower.includes('track') || lower.includes('order')) {
      return sendJson(res, 200, {
        success: true,
        reply: "To track your shipment, please type your **Order ID** or your 10-digit mobile number, or visit our [Shipment Tracker](/pages/track-order.html)."
      });
    }
  }

  // 2. Sizing & Fit Advisor Intent
  if (lower.includes('size') || lower.includes('fit') || lower.includes('height') || lower.includes('weight') || lower.includes('chest') || lower.includes('should i buy') || lower.includes('small') || lower.includes('large') || lower.includes('medium')) {
    let rec = "Our silhouettes are engineered with an **authentic architectural boxy streetwear fit** with pronounced dropped shoulders and a heavy 240+ GSM drape.\n\n";
    if (lower.includes('tall') || lower.includes('ft') || lower.includes('feet') || lower.includes('kg')) {
      rec += "• **Over 5'10\" or 75kg+**: We recommend **Size XL** for the signature exaggerated streetwear drape, or **Size L** for a clean relaxed fit.\n" +
             "• **5'6\" to 5'10\" or 60–75kg**: We recommend **Size L** for an oversized look, or **Size M** for a structured fit.\n" +
             "• **Under 5'6\" or under 60kg**: We recommend **Size S** or **M**.\n\n" +
             "View our full measurements on the [Size Guide](/pages/size-guide.html).";
    } else {
      rec += "• **Standard Streetwear Fit**: Take your normal size.\n" +
             "• **Dramatic Statement Drop**: Size up one size.\n\n" +
             "You can check precise chest and length measurements on our [Size Guide](/pages/size-guide.html).";
    }
    return sendJson(res, 200, { success: true, reply: rec });
  }

  // 3. Return & Exchange Policy Intent
  if (lower.includes('return') || lower.includes('exchange') || lower.includes('refund') || lower.includes('cancel')) {
    const reply = "🔄 **ALLEYRICH 7-Day Doorstep Exchange Policy**:\n\n" +
      "• We offer hassle-free exchanges within **7 days** of delivery for size or style swaps.\n" +
      "• Garments must be unworn with original tags and luxury packaging intact.\n" +
      "• Reverse pickup is arranged by Delhivery across 19,000+ PIN codes in India.\n\n" +
      "Read full details on our [Refund & Exchange Policy](/pages/refund-policy.html).";
    return sendJson(res, 200, { success: true, reply });
  }

  // 4. Fabric & Garment Specifications Intent
  if (lower.includes('fabric') || lower.includes('material') || lower.includes('wash') || lower.includes('quality') || lower.includes('gsm') || lower.includes('cotton')) {
    const reply = "🧵 **Atelier Fabric Specifications**:\n\n" +
      "• **Cotton**: 100% Super-Combed French Terry Cotton (240–380 GSM).\n" +
      "• **Finish**: Pre-shrunk, bio-washed, luxury silicon softened hand-feel.\n" +
      "• **Care Instructions**: Machine wash cold inside-out, hang dry in shade, do not iron directly on graphics.";
    return sendJson(res, 200, { success: true, reply });
  }

  // 5. Human Support / WhatsApp Intent
  if (lower.includes('human') || lower.includes('agent') || lower.includes('talk') || lower.includes('whatsapp') || lower.includes('call') || lower.includes('phone') || lower.includes('support') || lower.includes('help')) {
    const reply = "💬 You can speak directly with our atelier human care team:\n\n" +
      "• **WhatsApp Direct**: [Chat with ALLEYRICH Support](https://alleyrich.com/contact/whatsapp?text=Hi%20ALLEYRICH%20Support,%20I%20need%20assistance)\n" +
      "• **Email**: care@allyrich.com\n" +
      "• **Hours**: Mon – Sat, 10:00 AM – 7:00 PM IST";
    return sendJson(res, 200, { success: true, reply });
  }

  // Fallback / General Welcome
  const reply = "Welcome to **ALLEYRICH**. I can assist you with:\n\n" +
    "1. 📦 **Live Order Tracking** (Type your Order ID or phone)\n" +
    "2. 📏 **Size & Fit Recommendations** (Tell me your height & weight)\n" +
    "3. 🔄 **7-Day Exchange Policy**\n" +
    "4. 💬 **Chat with Human Support on WhatsApp**\n\n" +
    "How can I help you today?";

  return sendJson(res, 200, { success: true, reply });
}

function displayProduct(product) {
  if (!Array.isArray(product.images)) return product;
  const images = product.images.filter(img => !/^\/images\/photo_\d+\.webp$/i.test(img?.src || img));
  if (images.length === product.images.length) return product;
  const display = images.length ? images : [{src:'/assets/photo-pending.svg',position:1}];
  const src = image => image?.src || image;
  return {...product, images:display, image:src(display[0]), hoverImage:src(display[1] || display[0])};
}

async function handleGetSingleProduct(req, res, idOrHandle) {
  const queryStr = decodeURIComponent(idOrHandle).trim().toLowerCase();
  const cacheKey = `alleyrich:catalog:products:public2:handle:${queryStr}`;
  const version=catalogRevision;
  const cached = await redis.cacheGet(cacheKey);
  if (cached && version===catalogRevision) return sendJson(res, 200, cached);

  const products = await getAllProducts();
  const product = products.find(p =>
    String(p.id).toLowerCase() === queryStr ||
    (p.handle && p.handle.toLowerCase() === queryStr)
  );

  if (!product) {
    return sendJson(res, 404, { success: false, message: `Product '${idOrHandle}' not found` });
  }

  const responseData = { success: true, product:displayProduct(product) };
  if (version===catalogRevision) await redis.cacheSet(cacheKey, responseData, 300);
  return sendJson(res, 200, responseData);
}

async function handleGetSingleOrder(req, res, orderId) {
  let orders = await getAllOrders();
  const queryStr = decodeURIComponent(orderId).trim().toLowerCase();
  let order = orders.find(o =>
    String(o.id).toLowerCase() === queryStr ||
    (o.supabaseId && String(o.supabaseId).toLowerCase() === queryStr) ||
    (o.trackingNumber && o.trackingNumber.toLowerCase() === queryStr) ||
    (o.delhiveryWaybill && o.delhiveryWaybill.toLowerCase() === queryStr)
  );

  if (!db?.isConfigured && !order) {
    const freshOrders = readJsonFile('orders.json', []);
    order = freshOrders.find(o =>
      String(o.id).toLowerCase() === queryStr ||
      (o.supabaseId && String(o.supabaseId).toLowerCase() === queryStr) ||
      (o.trackingNumber && o.trackingNumber.toLowerCase() === queryStr) ||
      (o.delhiveryWaybill && o.delhiveryWaybill.toLowerCase() === queryStr)
    );
    if (order) {
      orders = freshOrders;
      memoryOrders = freshOrders;
      memoryOrdersLastFetch = Date.now();
    }
  }

  if (!order) {
    return sendJson(res, 404, { success: false, message: `Order '${orderId}' not found` });
  }

  const isAdmin = await isAdminAuthorizedAsync(req);
  if (!isAdmin) {
    const identity = await getAuthenticatedIdentity(req);
    const ownerEmail = String(order.customer?.email || order.email || order.guest_email || '').toLowerCase();
    const ownerId = String(order.userId || order.user_id || order.customerId || '');
    const matchesEmail = Boolean(identity?.email && ownerEmail && identity.email === ownerEmail);
    const matchesId = Boolean(identity?.id && ownerId && identity.id === ownerId);
    if (!identity || (!matchesEmail && !matchesId)) {
      return sendJson(res, 404, { success: false, message: 'Order not found' });
    }
  }

  return sendJson(res, 200, { success: true, order: isAdmin ? order : customerOrderView(order) });
}

async function handleGetProducts(req, res, parsedUrl) {
  const clientIp = security.getClientIp(req);
  const searchLimit = await redis.checkRateLimit(`product_search:${clientIp}`, 600, 60);
  if (!searchLimit.allowed) {
    return sendJson(res, 429, { success: false, message: 'Too many catalog requests. Please wait a moment.' }, { 'Retry-After': String(searchLimit.resetAfterSeconds) });
  }

  const rawQuery = parsedUrl.searchParams.get('search') || parsedUrl.searchParams.get('q') || '';
  const query = rawQuery.slice(0, 80).toLowerCase().trim();
  const collection = parsedUrl.searchParams.get('collection');
  const category = parsedUrl.searchParams.get('category');
  const stock = parsedUrl.searchParams.get('stock');
  const homepage_section = parsedUrl.searchParams.get('homepage_section');
  const sort = parsedUrl.searchParams.get('sort');

  const adminCatalog = req.url.startsWith('/api/admin/');
  const minimalFields = !adminCatalog && parsedUrl.searchParams.get('fields') === 'id,title';
  const isDefaultQuery = !adminCatalog && !minimalFields && !query && !collection && !category && !stock && !homepage_section && !sort;
  const version=catalogRevision;
  if (isDefaultQuery) {
    const cached = await redis.cacheGet('alleyrich:catalog:products:public2:all');
    if (cached && version===catalogRevision) return sendJson(res, 200, cached);
  }

  const products = await getAllProducts();

  let filtered = sort ? products.slice() : products;
  if (query) {
    const terms = query.split(/\s+/).filter(Boolean);
    filtered = filtered.filter(p => {
      const targetText = `${p.title || ''} ${p.handle || ''} ${p.category || ''} ${p.product_type || ''} ${Array.isArray(p.tags) ? p.tags.join(' ') : (p.tags || '')} ${p.body_html || ''}`.toLowerCase();
      return terms.every(t => targetText.includes(t));
    });
  }
  if (category && category !== 'all') {
    filtered = filtered.filter(p =>
      (p.category && p.category.toLowerCase() === category.toLowerCase()) ||
      (p.product_type && p.product_type.toLowerCase() === category.toLowerCase())
    );
  }
  if (homepage_section && homepage_section !== 'all') {
    filtered = filtered.filter(p => (p.homepage_section || 'none') === homepage_section);
  }
  if (collection && collection !== 'all') {
    const matchesCategory = require('./assets/js/catalog-match');
    filtered = filtered.filter(p => matchesCategory(p, collection));
  }
  if (stock) {
    if (stock === 'in_stock') filtered = filtered.filter(p => ((p.variants || []).reduce((sum,v) => sum + (v.available === false ? 0 : Number(v.inventory_quantity || 0)), 0)) > 10);
    else if (stock === 'low_stock') filtered = filtered.filter(p => { const q = (p.variants || []).reduce((sum,v) => sum + (v.available === false ? 0 : Number(v.inventory_quantity || 0)), 0); return q > 0 && q <= 10; });
    else if (stock === 'out_of_stock') filtered = filtered.filter(p => ((p.variants || []).reduce((sum,v) => sum + (v.available === false ? 0 : Number(v.inventory_quantity || 0)), 0)) <= 0);
  }
  if (sort) {
    if (sort === 'price_asc') filtered.sort((a, b) => Number(a.variants?.[0]?.price || 0) - Number(b.variants?.[0]?.price || 0));
    else if (sort === 'price_desc') filtered.sort((a, b) => Number(b.variants?.[0]?.price || 0) - Number(a.variants?.[0]?.price || 0));
    else if (sort === 'title_asc') filtered.sort((a, b) => a.title.localeCompare(b.title));
    else if (sort === 'newest') filtered.sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0));
  }

  const responseData = {
    success: true,
    count: filtered.length,
    products: adminCatalog ? filtered : (minimalFields ? filtered.map(({id, title}) => ({id, title})) : filtered.map(displayProduct))
  };
  if (isDefaultQuery && version===catalogRevision) {
    await redis.cacheSet('alleyrich:catalog:products:public2:all', responseData, 300);
  }

  return sendJson(res, 200, responseData);
}

function reservesVariant(order,id) {
  return order?.inventoryReservedAt && !order.inventoryReleasedAt &&
    !['Delivered','Cancelled','Refunded'].includes(order.orderStatus) &&
    order.items?.some(item=>String(item.variantId)===String(id));
}

function validSellingPrice(value) {
  const raw=String(value).trim();
  const paise=Math.round(Number(raw)*100);
  return /^\d+(?:\.\d{1,2})?$/.test(raw) && Number.isSafeInteger(paise) && paise>0;
}

// Serialize catalog writes within a worker so overlapping requests keep both changes.
let pendingCatalogWrite = Promise.resolve();
async function changeProduct(req, res, operation, id) {
  const payload = req.method === 'DELETE' ? {} : await parseBody(req);
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) ||
      (payload.variants !== undefined && (!Array.isArray(payload.variants) || payload.variants.some(v => !v || typeof v !== 'object')))) {
    return sendJson(res, 400, { success: false, message: 'Invalid product data.' });
  }
  const quantities = [payload.stock];
  const prices = [payload.price, payload.selling_price, payload.sellingPrice];
  if (Array.isArray(payload.variants)) {
    for (const variant of payload.variants) {
      quantities.push(variant?.inventory_quantity);
      prices.push(variant?.price);
    }
  }
  if (quantities.some(q => q !== undefined && (!/^\d+$/.test(String(q)) || Number(q) > 2147483647))) {
    return sendJson(res, 400, { success: false, message: 'Enter a whole stock quantity of zero or more.' });
  }
  if (prices.some(price => price != null && !validSellingPrice(price))) {
    return sendJson(res,400,{success:false,message:'Enter a positive selling price with up to two decimal places.'});
  }
  const task = pendingCatalogWrite.then(() => operation(payload, res, id));
  pendingCatalogWrite = task.catch(() => {});
  return task;
}

async function publishCatalog(products) {
  if (db?.isConfigured) {
    // The admin form was opened before intervening reservations. Never
    // publish that whole snapshot to another worker or a customer.
    await refreshStockCaches();
    await redis.cacheDel('alleyrich:catalog:collections:all');
    try { writeJsonFile('products.json',{products:await db.products.getAll()}); }
    catch { console.warn('Catalog mirror refresh deferred'); }
    return;
  }
  if (!writeJsonFile('products.json', { products }) && !supabase.isConfigured) {
    throw new Error('Catalog write failed');
  }
  memoryProducts = products;
  memoryProductsLastFetch = Date.now();
  await redis.cacheDel('alleyrich:catalog:products:*');
  await redis.cacheDel('alleyrich:catalog:collections:all');
  if (cluster.isWorker && process.connected) process.send({ type: 'catalog-updated' });
}

function departmentFor(category, title) {
  if (/boys?|girls?|new\s*born|kids?|baby/i.test(category)) return 'Kids Wear';
  if (/^(top wear|bottom wear|co-ord sets)$/i.test(category)) return "Men's Wear";
  if (/jewel|\bbags?\b|accessor/i.test(category)) return 'Accessories';
  if (/party|jodhpuri|blazer|three-piece|indo-western|kurta|nehru/i.test(category)) return 'Party Wear';
  if (/\b(boys?|girls?|kids?|baby|romper|frock|newborn)\b/i.test(title)) return 'Kids Wear';
  return "Men's Wear";
}

function validProductPrices(product) {
  return product.variants.every(variant=>{
    const price=variant.price ?? product.price;
    const compare=variant.compare_at_price ?? product.compare_at_price;
    return validSellingPrice(price) && (!compare || (validSellingPrice(compare) && Number(compare)>Number(price)));
  });
}

async function handleCreateProduct(payload, res) {
  const products = await getAllProducts();
  const prodCategory = payload.category || payload.product_type || 'Top Wear';
  const prodDepartment = payload.department || departmentFor(prodCategory, payload.title);
  const primaryImage = payload.image || (payload.images && payload.images[0]?.src) || '/assets/photo-pending.svg';
  const hoverImage = payload.hoverImage ?? payload.images?.[1]?.src ?? null;

  let productImages = [];
  if (payload.images && Array.isArray(payload.images) && payload.images.length > 0) {
    productImages = payload.images.map((img, i) => ({
      id: img.id || (Date.now() + i + 2),
      src: typeof img === 'string' ? img : img.src,
      position: i+1+(i>0 && (payload.hoverImage==='' || payload.images[1]?.position>2 && !payload.hoverImage) ? 1 : 0)
    }));
  } else {
    productImages.push({ id: Date.now() + 2, src: primaryImage, position: 1 });
    if (hoverImage) {
      productImages.push({ id: Date.now() + 3, src: hoverImage, position: 2 });
    }
  }

  const sellingPrice = String(
    payload.price ??
    payload.selling_price ??
    payload.sellingPrice ??
    (payload.variants?.[0]?.price) ??
    ''
  ).trim();
  const rawRealPrice = payload.compare_at_price ??
    payload.comparePrice ??
    payload.compare_price ??
    payload.real_price ??
    payload.realPrice ??
    payload.mrp ??
    (payload.variants?.[0]?.compare_at_price);
  const realPrice = (rawRealPrice !== undefined && rawRealPrice !== null) ? String(rawRealPrice).trim() : '';

  const title = String(payload.title || '').trim();
  if (!title) return sendJson(res, 400, { success: false, message: 'Enter a product title.' });
  const handle = String(payload.handle || title).trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'prod-' + crypto.randomUUID();
  const conflict = () => sendJson(res, 409, { success: false, message: 'This product handle already exists. Edit the existing product or choose a different name.' });
  if (products.some(p => p.handle?.toLowerCase() === handle)) return conflict();
  if (payload.variants?.length) {
    const sizes = payload.variants.map(v => String(v.title || v.size || 'Default').trim().toLowerCase());
    if (sizes.some(size => !size || size.length > 30) || new Set(sizes).size !== sizes.length)
      return sendJson(res,400,{success:false,message:'Enter unique size names.'});
  }
  const productId = Date.now();
  const newProduct = {
    id: productId,
    title,
    handle,
    body_html: payload.description || payload.body_html || '',
    vendor: payload.vendor || 'ALLEYRICH',
    department: prodDepartment,
    category: prodCategory,
    sub_category: payload.sub_category || '',
    fit: payload.fit || '',
    product_type: payload.product_type || prodCategory,
    homepage_section: payload.homepage_section || 'none',
    tags: Array.isArray(payload.tags) ? payload.tags : (payload.tags ? payload.tags.split(',').map(s => s.trim()) : ['Shop']),
    published_at: new Date().toISOString(),
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    price: sellingPrice,
    compare_at_price: realPrice,
    variants: (Array.isArray(payload.variants) && payload.variants.length > 0)
      ? payload.variants.map((v, i) => ({
          id: v.id || productId + i + 1,
          title: String(v.title || v.size || payload.size || 'Default').trim(),
          price: String(v.price ?? sellingPrice).trim(),
          compare_at_price: String(v.compare_at_price ?? realPrice).trim(),
          sku: v.sku || payload.sku || ('AR-' + crypto.randomUUID()),
          available: v.available !== false && Number(v.inventory_quantity ?? payload.stock ?? 0) > 0,
          inventory_quantity: Number(v.inventory_quantity ?? payload.stock ?? 0)
        }))
      : [
          {
            id: Date.now() + 1,
            title: payload.size || 'Default',
            price: sellingPrice,
            compare_at_price: realPrice,
            sku: payload.sku || ('AR-' + crypto.randomUUID()),
            available: payload.available !== false && Number(payload.stock ?? 0) > 0,
            inventory_quantity: Number(payload.stock ?? 0)
          }
        ],
    images: productImages
  };

  if (new Set(newProduct.variants.map(v => String(v.id))).size !== newProduct.variants.length) {
    return sendJson(res, 400, { success: false, message: 'Each variant must have a unique ID.' });
  }
  if (!validProductPrices(newProduct))
    return sendJson(res,400,{success:false,message:'Enter a selling price and leave comparison blank or higher for every size.'});
  const savedId = await syncProductToSupabase(newProduct, { createOnly: true });
  if (db?.isConfigured && !savedId) return conflict();
  if (savedId) newProduct.id = savedId;
  await publishCatalog([newProduct, ...products]);

  return sendJson(res, 201, { success: true, product: newProduct });
}

async function handleUpdateProduct(payload, res, id) {
  const products = await getAllProducts();
  const queryStr = decodeURIComponent(id).trim().toLowerCase();
  const index = products.findIndex(p =>
    String(p.id).toLowerCase() === queryStr ||
    (p.handle && p.handle.toLowerCase() === queryStr)
  );

  if (index === -1) {
    return sendJson(res, 404, { success: false, message: 'Product not found' });
  }

  const current = structuredClone(products[index]);
  if ((payload.expectedUpdatedAt && new Date(current.updated_at).getTime()!==new Date(payload.expectedUpdatedAt).getTime()) ||
      (!payload.expectedUpdatedAt && payload.sizeChanges?.length && payload.title && payload.title!==current.title && payload.images))
    return sendJson(res,409,{success:false,message:'Product changed. Reload before editing stock and product details together.'});
  if (payload.title) current.title = payload.title;
  if (payload.category) {
    if (!payload.department && current.category !== payload.category) current.department = departmentFor(payload.category, current.title);
    current.category = payload.category;
  }
  if (payload.body_html !== undefined) current.body_html = String(payload.body_html);
  if (payload.department) current.department = payload.department;
  if (payload.sub_category !== undefined) current.sub_category = payload.sub_category;
  if (payload.fit !== undefined) current.fit = payload.fit;
  if (payload.product_type) current.product_type = payload.product_type;
  if (payload.homepage_section !== undefined) current.homepage_section = payload.homepage_section;

  const sellingPrice = payload.price !== undefined ? payload.price : (payload.selling_price !== undefined ? payload.selling_price : (payload.sellingPrice !== undefined ? payload.sellingPrice : (payload.variants?.[0]?.price)));
  const realPrice = payload.compare_at_price !== undefined ? payload.compare_at_price : (payload.comparePrice !== undefined ? payload.comparePrice : (payload.compare_price !== undefined ? payload.compare_price : (payload.real_price !== undefined ? payload.real_price : (payload.realPrice !== undefined ? payload.realPrice : (payload.mrp !== undefined ? payload.mrp : (payload.variants?.[0]?.compare_at_price))))));

  if (sellingPrice !== undefined && sellingPrice !== null && sellingPrice !== '') {
    const cleanSelling = String(sellingPrice).trim();
    current.price = cleanSelling;
    if (!current.variants || current.variants.length === 0) {
      current.variants = [{ id: Date.now() + 1, title: 'Default', price: cleanSelling, compare_at_price: current.compare_at_price || '' }];
    } else {
      current.variants.forEach(v => { v.price = cleanSelling; });
    }
  }
  if (realPrice !== undefined && realPrice !== null) {
    const cleanReal = String(realPrice).trim();
    current.compare_at_price = cleanReal;
    if (!current.variants || current.variants.length === 0) {
      current.variants = [{ id: Date.now() + 1, title: 'Default', price: current.price || '1000', compare_at_price: cleanReal }];
    } else {
      current.variants.forEach(v => { v.compare_at_price = cleanReal; });
    }
  }
  const changedSizes = new Set();
  if (payload.sizeChanges !== undefined) {
    if (!Array.isArray(payload.sizeChanges) || payload.stock !== undefined || !current.variants?.length)
      return sendJson(res, 400, {success:false, message:'Invalid size update.'});
    for (const change of payload.sizeChanges) {
      const title = String(change?.title || '').trim();
      if (!title || title.length > 30 || !/^\d+$/.test(String(change?.inventory_quantity)) || Number(change.inventory_quantity) > 2147483647)
        return sendJson(res,400,{success:false,message:'Invalid size or stock.'});
      let variant = current.variants.find(v => String(v.id) === String(change.id));
      if (change.id) {
        if (!variant || variant.title !== title || Number(change.original) !== Number(variant.inventory_quantity ?? 0))
          return sendJson(res,409,{success:false,message:'Stock changed. Reload before editing.'});
      } else {
        if (current.variants.some(v => v.title.toLowerCase() === title.toLowerCase()))
          return sendJson(res,409,{success:false,message:'Size already exists.'});
        if (current.variants.length === 1 && /^default( title)?$/i.test(current.variants[0].title)) {
          variant = current.variants[0];
          if (String(change.convertFrom || '')!==String(variant.id) ||
              Number(change.original)!==Number(variant.inventory_quantity ?? 0) ||
              (!db?.isConfigured && (await getAllOrders()).some(row=>reservesVariant(row,variant.id))))
            return sendJson(res,409,{success:false,message:'Reload stock and finish active orders before converting to sizes.'});
          variant.title = variant.size = title;
        } else {
          variant = {id:crypto.randomUUID(), sku:'AR-'+crypto.randomUUID(), title, size:title,
            price:current.price ?? current.variants[0].price, compare_at_price:current.compare_at_price};
          current.variants.push(variant);
        }
      }
      variant.inventory_quantity = Number(change.inventory_quantity);
      variant.available = variant.inventory_quantity > 0;
      changedSizes.add(String(variant.id));
    }
  }
  if (payload.stock !== undefined && current.variants?.[0]) {
    if (payload.originalStock !== undefined && Number(payload.originalStock) !== Number(current.variants[0].inventory_quantity ?? 0))
      return sendJson(res,409,{success:false,message:'Stock changed. Reload before editing.'});
    current.variants[0].inventory_quantity = Number(payload.stock);
    current.variants[0].available = Number(payload.stock) > 0;
  }
  if (payload.available !== undefined && current.variants?.[0]) current.variants[0].available = Boolean(payload.available);
  if (payload.tags !== undefined) current.tags = Array.isArray(payload.tags) ? payload.tags : String(payload.tags || '').split(',').map(s => s.trim()).filter(Boolean);
  
  if (Array.isArray(payload.images)) {
    current.images = payload.images.map((img, i) => ({
      id: img.id || (Date.now() + i + 2),
      src: typeof img === 'string' ? img : img.src,
      position: i+1+(i>0 && (payload.hoverImage==='' || payload.images[1]?.position>2 && !payload.hoverImage) ? 1 : 0)
    }));
  } else {
    if (payload.image) {
      if (!current.images || current.images.length === 0) {
        current.images = [{ id: Date.now() + 2, src: payload.image, position: 1 }];
      } else {
        current.images[0].src = payload.image;
      }
    }
    if (payload.hoverImage) {
      if (!current.images) current.images = [];
      if (current.images.length > 1) {
        if (current.images[1].position>2) current.images.splice(1,0,{id:Date.now()+3,src:payload.hoverImage,position:2});
        else current.images[1].src = payload.hoverImage;
      } else {
        current.images.push({ id: Date.now() + 3, src: payload.hoverImage, position: 2 });
      }
    } else if (payload.hoverImage === '') {
      if (current.images && current.images.length > 1) {
        if (!(current.images[1].position>2)) current.images.splice(1,1);
      }
    }
  }
  if (Array.isArray(payload.images)) {
    current.image = current.images[0]?.src || '';
    current.hoverImage = current.images[1]?.position>2 ? '' : current.images[1]?.src || '';
  }
  current.updated_at = new Date().toISOString();

  if ((realPrice!==undefined || sellingPrice!==undefined || payload.variants) && !validProductPrices(current))
    return sendJson(res,400,{success:false,message:'Check selling and comparison prices for each size.'});
  const stockChanged = payload.stock !== undefined || payload.available !== undefined;
  let savedId;
  try {
    savedId = await syncProductToSupabase(current, {
    expectedUpdatedAt: products[index].updated_at,
      expectedStock: products[index].variants.filter((v,i)=>changedSizes.has(String(v.id)) || (stockChanged && !i)).sort((a,b)=>String(a.id).localeCompare(String(b.id))),
    stockVariantId: changedSizes.size ? changedSizes : stockChanged ? String(current.variants?.[0]?.id) : undefined
  });
  } catch (error) {
    if (error.statusCode===409) return sendJson(res,409,{success:false,message:error.message});
    throw error;
  }
  if (savedId) current.id = savedId;
  await publishCatalog(products.map((product, i) => i === index ? current : product));

  return sendJson(res, 200, { success: true, product: current });
}

async function handleDeleteProduct(payload, res, id) {
  const products = await getAllProducts();
  const queryStr = decodeURIComponent(id).trim().toLowerCase();
  const toDelete = products.find(p =>
    String(p.id).toLowerCase() === queryStr ||
    (p.handle && p.handle.toLowerCase() === queryStr)
  );

  if (!toDelete) {
    return sendJson(res, 404, { success: false, message: 'Product not found' });
  }

  const filtered = products.filter(p => p !== toDelete);
  const active = order => !!order.inventoryReservedAt && !order.inventoryReleasedAt &&
    !['Delivered','Cancelled','Refunded'].includes(order.orderStatus) &&
    order.items?.some(item=>String(item.id)===String(toDelete.id));
  const deleted = db?.isConfigured ? await db.runInTransaction(async client=>{
    await client.query('SELECT id FROM product_variants WHERE product_id=$1 ORDER BY id FOR UPDATE',[String(toDelete.id)]);
    const holds = await client.query("SELECT raw_data FROM orders WHERE fulfillment_status NOT IN ('Delivered','Cancelled','Refunded')");
    if (holds.rows.some(row=>row.raw_data && active(row.raw_data))) return false;
    await client.query('DELETE FROM products WHERE id=$1',[String(toDelete.id)]);
    return true;
  }) : !(await getAllOrders()).some(active);
  if (!deleted) return sendJson(res,409,{success:false,message:'This product has active orders. Finish those orders before deleting it.'});
  await deleteProductFromSupabase(toDelete.id, toDelete.handle,true);
  await publishCatalog(filtered);

  return sendJson(res, 200, { success: true, message: 'Product deleted' });
}

// An order can exist and reserve stock before the store receives any money.
function paidOrderPaise(order) {
  if (order.paymentStatus !== 'Paid' ||
      [order.status,order.orderStatus].some(value=>/^(cancelled|canceled|refunded|returned|failed)$/i.test(value))) return null;
  const amount = Math.round(Number(order.total) * 100);
  return Number.isSafeInteger(amount) && amount >= 0 ? amount : null;
}

function customerOrderTotals(orders) {
  const totals = new Map();
  for (const order of orders) {
    const email = String(order.customer?.email || order.customer_email || '').trim().toLowerCase();
    if (!email) continue;
    const row = totals.get(email) || {ordersCount:0,spentPaise:0};
    row.ordersCount++;
    row.spentPaise += paidOrderPaise(order) ?? 0;
    totals.set(email,row);
  }
  return totals;
}

async function handleGetOrders(req, res, parsedUrl) {
  const status = parsedUrl.searchParams.get('status');
  const requestedEmail = parsedUrl.searchParams.get('email')?.toLowerCase();
  const requestedPhone = parsedUrl.searchParams.get('phone');
  const requestedUserId = parsedUrl.searchParams.get('userId');
  const isAdmin = await isAdminAuthorizedAsync(req, parsedUrl);
  const identity = isAdmin ? null : await getAuthenticatedIdentity(req);

  if (!isAdmin && !identity) {
    return sendJson(res, 401, {
      success: false,
      message: 'Authentication required to view orders.'
    });
  }

  // Customer queries are always bound to the authenticated identity. Query
  // parameters cannot be used to select another customer's records.
  const email = isAdmin ? requestedEmail : identity.email;
  const phone = isAdmin ? requestedPhone : null;
  const userId = isAdmin ? requestedUserId : identity.id;

  // Rate limit customer order lookups (30 req/min)
  const clientIp = security.getClientIp(req);
  const lookupLimit = await redis.checkRateLimit(`order_lookup:${clientIp}`, 30, 60);
  if (!lookupLimit.allowed) {
    return sendJson(res, 429, { success: false, message: 'Too many order lookups. Please wait a minute.' }, { 'Retry-After': String(lookupLimit.resetAfterSeconds) });
  }

  const orders = await getAllOrders();
  let filtered = orders;
  if (status && status !== 'all') {
    filtered = filtered.filter(o => o.orderStatus?.toLowerCase() === status.toLowerCase());
  }
  if (email || phone || userId) {
    filtered = filtered.filter(o => {
      const cEmail = (o.customer?.email || '').toLowerCase();
      const cPhone = (o.customer?.phone || '').replace(/\D+/g, '');
      const searchPhone = phone ? phone.replace(/\D+/g, '') : null;
      const phoneMatch = Boolean(
        searchPhone && cPhone && (
          cPhone === searchPhone ||
          cPhone.slice(-10) === searchPhone.slice(-10)
        )
      );
       return (email && cEmail === email) ||
             phoneMatch ||
             (userId && (o.userId === userId || o.supabaseId === userId));
    });
  }

  return sendJson(res, 200, {
    success: true,
    count: filtered.length,
    orders: filtered.map(order => isAdmin ? {...order,paidAmountPaise:paidOrderPaise(order)} : customerOrderView(order))
  });
}

function getCashfreeConfig() {
  const appId = process.env.CASHFREE_APP_ID?.trim();
  const secret = process.env.CASHFREE_SECRET_KEY?.trim();
  if (!appId || !secret || (process.env.NODE_ENV === 'production' && !db?.isConfigured)) return null;
  const environment = String(process.env.CASHFREE_ENV || 'TEST').trim().toUpperCase();
  if (!['TEST','SANDBOX','PROD','PRODUCTION'].includes(environment)) return null;
  return {
    appId,
    secret,
    baseUrl: environment === 'PROD' || environment === 'PRODUCTION'
      ? 'https://api.cashfree.com/pg'
      : 'https://sandbox.cashfree.com/pg'
  };
}

async function cashfreeFetch(config, endpoint, options = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    return await fetch(`${config.baseUrl}${endpoint}`, {
      ...options,
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        'x-client-id': config.appId,
        'x-client-secret': config.secret,
        'x-api-version': CASHFREE_API_VERSION,
        ...(options.headers || {})
      }
    });
  } finally {
    clearTimeout(timeout);
  }
}

async function createCashfreeOrder(req, order) {
  const config = getCashfreeConfig();
  if (!config) return { configured: false };
  const origin = getConfiguredOrigin(req) || `https://${process.env.APP_DOMAIN || 'alleyrich.com'}`;
  const response = await cashfreeFetch(config, '/orders', {
    method: 'POST',
    body: JSON.stringify({
      order_id: order.id,
      order_amount: order.total,
      order_currency: 'INR',
      order_expiry_time: new Date(Date.now()+30*60*1000).toISOString(),
      customer_details: {
        customer_id: String(order.customer.email || order.customer.phone).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 50),
        customer_name: order.customer.name,
        customer_email: order.customer.email,
        customer_phone: order.customer.phone
      },
      order_meta: {
        return_url: `${origin}/order-success?orderId={order_id}&cashfree=return`
      }
    })
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || !body.payment_session_id) {
    const error = new Error('Cashfree order creation failed');
    error.statusCode = response.status >= 400 && response.status < 500 ? 400 : 502;
    // Timeouts, duplicate references and upstream failures can mean "accepted".
    error.definitive = [400,401,403,422].includes(response.status);
    throw error;
  }
  return {
    configured: true,
    cashfreeOrderId: body.cf_order_id || order.id,
    paymentSessionId: body.payment_session_id
  };
}

// Bind recovery to both the original request key and this order. Never put the
// session or the plaintext token into order exports, backups or notifications.
const recoverySecret = process.env.AUTH_SESSION_SECRET || crypto.randomBytes(32);
function checkoutCredential(id,key) {
  return crypto.createHmac('sha256',recoverySecret).update(JSON.stringify(['checkout',id,key])).digest('base64url');
}

async function recoverPaymentSession(order,key) {
  const config = getCashfreeConfig();
  const token = checkoutCredential(order.id,key);
  if (!config || !isCheckoutTokenValid(order,token)) return null;
  try {
    const response = await cashfreeFetch(config,'/orders/'+encodeURIComponent(order.id));
    if (!response.ok) return null;
    const remote = await response.json();
    if (remote.order_id !== order.id || remote.order_currency !== 'INR' ||
        Math.round(Number(remote.order_amount)*100) !== Math.round(Number(order.total)*100) ||
        remote.order_status !== 'ACTIVE' || !remote.payment_session_id) return null;
    const history=await cashfreeFetch(config,'/orders/'+encodeURIComponent(order.id)+'/payments');
    if (!history.ok) return null;
    const attempts=await history.json();
    if (!Array.isArray(attempts)) return null;
    const captured=attempts.find(p=>paymentMatches(order,p));
    if (captured) {
      await settleCashfree(null,order.id,captured,false,attempts);
      return null;
    }
    if (attempts.some(p=>!['FAILED','USER_DROPPED','CANCELLED','VOID'].includes(p.payment_status))) return null;
    return {id:order.id,checkoutToken:token,paymentSessionId:remote.payment_session_id};
  } catch { return null; }
}

// The browser, admin and signed webhook all settle against the same locked order.
function paymentMatches(order, payment) {
  const amount = Number(payment?.payment_amount);
  return String(payment?.payment_status).toUpperCase() === 'SUCCESS' &&
    !!payment.cf_payment_id && (!payment.order_id || String(payment.order_id) === String(order.id)) &&
    payment.payment_currency === 'INR' && Number.isFinite(amount) && amount > 0 &&
    Math.round(amount * 100) === Number(order.total_paise ?? Math.round(Number(order.total) * 100));
}

function closedForPayment(order) {
  return order.inventoryReleasedAt || [order.status,order.orderStatus,order.paymentStatus].some(status =>
    /^(cancelled|canceled|refunded|returned|failed)$/i.test(status));
}

async function loadPaymentOrder(id, client) {
  if (db?.isConfigured) return db.orders.getById(id,client);
  return readJsonFile('orders.json',[]).find(o => String(o.id) === String(id));
}

// Only trust provider history or authenticated callbacks. Never turn a discrepancy into a sale.
async function checkDispatchPayment(order, client) {
  if (!order || order.paymentStatus!=='Paid' || !/cashfree/i.test(order.paymentMethod) ||
      order.trackingNumber || order.paymentReview) return true;
  try {
    const config=getCashfreeConfig();
    if (!config) return false;
    const response=await cashfreeFetch(config,'/orders/'+encodeURIComponent(order.id)+'/payments');
    if (!response.ok) return false;
    const attempts=await response.json();
    if (!Array.isArray(attempts)) return false;
    const successes=attempts.filter(p=>p?.payment_status==='SUCCESS');
    const primary=successes.find(p=>paymentMatches(order,p) && String(p.cf_payment_id)===String(order.cashfreePaymentId));
    if (successes.some(p=>!paymentMatches(order,p) || String(p.cf_payment_id)!==String(order.cashfreePaymentId))) {
      await settleCashfree(null,order.id,primary || successes[0],false,attempts,client);
      return false;
    }
    return !!primary;
  } catch { return false; }
}

async function settleCashfree(res, id, payment, webhook, history = [payment], lockedClient = null) {
  const save = async client => {
    const order = await loadPaymentOrder(id,client);
    if (!order) return {error:webhook ? 500 : 404,message:'Order unavailable.'};
    const matches=paymentMatches(order,payment);
    if (!/cashfree/i.test(order.paymentMethod) || payment?.payment_status!=='SUCCESS' || !payment.cf_payment_id)
      return {error:400,message:'Payment does not match this order.'};
    // Check all distinct receipts under the same order lock as settlement.
    const closed = closedForPayment(order);
    const alreadyPaid = order.paymentStatus==='Paid';
    const primary = String(alreadyPaid ? order.cashfreePaymentId : payment.cf_payment_id);
    const reviews = Array.isArray(order.paymentReviews) ? [...order.paymentReviews] :
      order.paymentReview ? [order.paymentReview] : [];
    const prior = reviews.length;
    // A fresh provider lookup can correct the same reference. Never clear a
    // different receipt, a late settlement or a dispute on callback alone.
    const corrected=[];
    if (!webhook && matches && !closed && history.every(a=>a?.payment_status!=='SUCCESS' || paymentMatches(order,a))) {
      for (let i=reviews.length-1;i>=0;i--) {
        if (reviews[i].reason==='Payment mismatch' && reviews[i].reference===primary)
          corrected.push({...reviews.splice(i,1)[0],resolvedAt:new Date().toISOString()});
      }
    }
    let exception = false;
    for (const attempt of history) {
      if (attempt?.payment_status!=='SUCCESS' || !attempt.cf_payment_id) continue;
      const mismatch=!paymentMatches(order,attempt);
      const reference=String(attempt.cf_payment_id);
      if (!mismatch && !closed && reference===primary) continue;
      exception=true;
      if (!reviews.some(r=>r.reference===reference))
        reviews.push({reference,reason:mismatch?'Payment mismatch':'Additional or late payment',currency:attempt.payment_currency,amount:Number(attempt.payment_amount),receivedAt:new Date().toISOString(),state:'open'});
    }
    if (reviews.length>prior || corrected.length) {
      const flags={paymentReview:reviews.at(-1) || null,paymentReviews:reviews};
      if (corrected.length) flags.correctedPayments=[...(order.correctedPayments || []),...corrected];
      if (client) {
        await client.query("UPDATE orders SET raw_data=COALESCE(raw_data,'{}'::jsonb)||$1::jsonb,updated_at=NOW() WHERE id=$2",[JSON.stringify(flags),id]);
      } else {
        const rows=readJsonFile('orders.json',[]);
        const target=rows.find(row=>row.id===id);
        if (!target) throw Error('Missing order');
        Object.assign(target,flags);
        if (!writeJsonFile('orders.json',rows)) throw Error('Payment review unavailable');
      }
      Object.assign(order,flags);
    }
    if (!matches) return {error:400,reviewed:true,message:'Payment does not match this order.'};
    if (closed || (alreadyPaid && exception && webhook))
      return {error:409,message:'Payment requires manual reconciliation.'};
    if (order.paymentStatus === 'Paid') {
      if (exception || corrected.length) return {order,duplicate:true,reviewed:true};
      if (String(order.cashfreePaymentId) !== String(payment.cf_payment_id)) {
        console.warn('Payment reconciliation required for order',id);
        return {error:409,message:'A different payment is already recorded.'};
      }
      return {order,duplicate:true};
    }
    const paidAt = new Date().toISOString();
    const patch = {paymentStatus:'Paid',status:'paid',cashfreePaymentId:String(payment.cf_payment_id),paidAt,updatedAt:paidAt};
    if (client) {
      const result = await client.query(
        "UPDATE orders SET payment_status='Paid', status='paid', raw_data=COALESCE(raw_data,'{}'::jsonb) || $1::jsonb, updated_at=NOW() WHERE id=$2 RETURNING id",
        [JSON.stringify(patch),id]);
      if (!result.rowCount) throw Error('Missing order');
      await db.payments.create({orderId:id,provider:'cashfree',providerOrderId:order.cashfreeOrderId || id,
        providerPaymentId:patch.cashfreePaymentId,amountPaise:Math.round(Number(order.total)*100),status:'paid'},client);
      await receipts.enqueue(client,id);
    } else {
      const orders = readJsonFile('orders.json',[]);
      const target = orders.find(o => String(o.id) === String(id));
      if (!target) throw Error('Missing order');
      Object.assign(target,patch);
      if (!writeJsonFile('orders.json',orders)) throw Error('Failed payment save');
    }
    return {order:{...order,...patch},duplicate:false};
  };
  const result = lockedClient ? await save(lockedClient) : db?.isConfigured ? await db.runInTransaction(save) : await serializeOrderMutation(()=>save(null));
  if (result.error===409 || result.reviewed) {
    invalidateOrders();
    if (cluster.isWorker && process.connected) process.send({type:'orders-updated'});
  }
  if (result.error) {
    if (!res && result.reviewed) return;
    if (!res) throw Error(result.message);
    if (webhook && result.error === 409) {
      console.warn('Late payment requires reconciliation for order',id);
      return sendJson(res,200,{success:true,processed:false,reason:result.message});
    }
    return sendJson(res,result.error,{success:false,message:result.message});
  }
  const {order,duplicate} = result;
  if (!duplicate) {
    invalidateOrders();
    memoryOrdersLastFetch = 0;
    if (cluster.isWorker && process.connected) process.send({type:'orders-updated'});
    if (order.idempotency_key) await redis.cacheSet('idempotency:'+order.idempotency_key,{id:order.id},86400).catch(()=>{});
    if (supabase.isConfigured) await syncOrderToSupabase(order,true);
    queueConfirmation(order);
  }
  if (!res) return;
  return sendJson(res,200,webhook ? {success:true,processed:!duplicate,duplicate} :
    {success:true,message:'Payment confirmed.',order:customerOrderView(order)});
}

function releaseLocalCoupon(order) {
  if (!order.discountCode) return;
  const discounts = readJsonFile('discounts.json',[]);
  const coupon = discounts.find(d=>String(d.code).toUpperCase()===String(order.discountCode).toUpperCase());
  if (coupon) {
    coupon.usageCount = Math.max(0,Number(coupon.usageCount || 0)-1);
    writeJsonFile('discounts.json',discounts);
  }
}

function byVariant(items) {
  return [...items].sort((a,b)=>String(a.variantId).localeCompare(String(b.variantId)));
}

async function restoreReservedStock(order, client) {
  for (const item of byVariant(order.items)) {
    if (!item.variantId || !await db.variants.incrementStock(item.variantId,item.quantity,client))
      throw Error('Unable to restore reserved stock');
  }
}

async function cancelUnpaidReservation(order, resolution = null) {
  const changed = await db.runInTransaction(async client=>{
    const current = await db.orders.getById(order.id,client);
    if (!current || current.status !== 'payment_pending' || current.paymentStatus !== 'Pending' ||
        current.inventoryReleasedAt || current.trackingNumber || current.paymentReview ||
        (resolution && (current.cashfreeOrderId || current.missingPaymentAt!==order.missingPaymentAt))) return false;
    await restoreReservedStock(current,client);
    if (current.discountCode) {
      await client.query(`WITH removed AS (DELETE FROM coupon_usages WHERE order_id=$1 RETURNING coupon_code)
        UPDATE coupons SET usage_count=GREATEST(0,usage_count-1) WHERE code IN (SELECT coupon_code FROM removed)`,[current.id]);
    }
    const patch = {status:'cancelled',orderStatus:'Cancelled',paymentStatus:'Failed',inventoryReleasedAt:new Date().toISOString()};
    if (resolution) patch.paymentResolution=resolution;
    await client.query("UPDATE orders SET status='cancelled', fulfillment_status='Cancelled', payment_status='Failed', raw_data=COALESCE(raw_data,'{}'::jsonb) || $1::jsonb, updated_at=NOW() WHERE id=$2",
      [JSON.stringify(patch),current.id]);
    return true;
  });
  if (changed) {
    invalidateOrders();
    memoryOrdersLastFetch = 0;
    if (cluster.isWorker && process.connected) process.send({type:'orders-updated'});
    await refreshStockCaches();
  }
  return changed;
}

// Only expire a hold after checking the gateway. An active session can still be paid.
async function mayReleasePaymentHold(order) {
  if (!/cashfree/i.test(order.paymentMethod)) return true;
  const config = getCashfreeConfig();
  if (!config) return false;
  const path = '/orders/'+encodeURIComponent(order.id);
  const response = await cashfreeFetch(config,path);
  if (response.status===404 && db?.isConfigured && !order.cashfreeOrderId && !order.missingPaymentAt &&
      Date.now()-Date.parse(order.createdAt)>=30*60000) {
    const saved=await db.query(`UPDATE orders SET raw_data=raw_data||$1::jsonb, updated_at=NOW()
      WHERE id=$2 AND status='payment_pending' AND raw_data->>'missingPaymentAt' IS NULL
      AND COALESCE(raw_data->>'cashfreeOrderId','')=''`,
      [JSON.stringify({missingPaymentAt:new Date().toISOString()}),order.id]);
    if (saved.rowCount) invalidateOrders();
  }
  if (!response.ok) return false;
  const remote = await response.json();
  if (String(remote.order_id) !== String(order.id)) return false;
  const history = await cashfreeFetch(config,path+'/payments');
  if (!history.ok) return false;
  const attempts = await history.json();
  if (!Array.isArray(attempts)) return false;
  const paid = attempts.find(p => paymentMatches(order,p));
  if (paid) {
    await settleCashfree(null,order.id,paid,false,attempts);
    return false;
  }
  const disputed=attempts.find(p=>p?.payment_status==='SUCCESS');
  if (disputed) {
    await settleCashfree(null,order.id,disputed,false,attempts);
    return false;
  }
  return ['EXPIRED','TERMINATED'].includes(remote.order_status) &&
    attempts.every(p=>['FAILED','USER_DROPPED','CANCELLED','VOID'].includes(p.payment_status));
}

// An operator must independently confirm non-creation. Never release on a timeout alone.
async function resolveMissingPayment(req,res,id) {
  const order=await loadPaymentOrder(id);
  const reference=cleanText((await parseBody(req)).reference || '',120);
  if (!db?.isConfigured || !order?.missingPaymentAt || order.cashfreeOrderId ||
      order.paymentStatus!=='Pending' || order.paymentReview || reference.length<6 ||
      !(Date.now()-Date.parse(order.missingPaymentAt)>=15*60000))
    return sendJson(res,409,{success:false,message:'Wait 15 minutes after the first missing record and confirm non-creation with the provider.'});
  const auth=await security.verifyAdminTotpReauth(req,{},'resolve_missing:'+id,true);
  if (!auth.authorized) return sendJson(res,403,{success:false,reauthRequired:true,message:auth.message});
  const config=getCashfreeConfig();
  if (!config) return sendJson(res,503,{success:false,message:'Payment provider unavailable.'});
  const url='/orders/'+encodeURIComponent(id);
  const remote=await cashfreeFetch(config,url);
  const history=await cashfreeFetch(config,url+'/payments');
  if (remote.status!==404 || !(history.status===404 || (history.ok && JSON.stringify(await history.json())==='[]')))
    return sendJson(res,409,{success:false,message:'Provider data changed. Recheck payment before proceeding.'});
  const resolution={reference,confirmedAt:new Date().toISOString(),reason:'provider-confirmed-noncreation'};
  const released=await cancelUnpaidReservation(order,resolution);
  if (released) await security.logAuditAsync({adminUsername:'admin',ipAddress:security.getClientIp(req),
    action:'resolve_missing_payment',targetType:'order',targetId:id,details:resolution}).catch(()=>{});
  return sendJson(res,released?200:409,{success:released,message:released?'Reservation cancelled.':'Order changed. Refresh before continuing.'});
}

async function handleCashfreeVerify(req,res,id,checkoutToken = null) {
  try {
    const order = await loadPaymentOrder(id);
    if (!order) return sendJson(res,404,{success:false,message:'Order not found.'});
    if (checkoutToken !== null && !isCheckoutTokenValid(order,checkoutToken))
      return sendJson(res,401,{success:false,message:'Invalid checkout verification credential.'});
    if (!/cashfree/i.test(order.paymentMethod)) return sendJson(res,400,{success:false,message:'This is not a Cashfree order.'});
    if (closedForPayment(order)) return sendJson(res,409,{success:false,message:'Order closed. Check with support.'});
    const confirmed = order.paymentStatus === 'Paid';
    const config = getCashfreeConfig();
    if (!config) return sendJson(res,503,{success:false,message:'Online payments are not configured.'});
    let response, attempts;
    try {
      response = await cashfreeFetch(config,'/orders/'+encodeURIComponent(order.id)+'/payments');
      attempts = await response.json();
    } catch (error) {
      if (!confirmed) throw error;
      const current=await loadPaymentOrder(id);
      if (current?.paymentStatus!=='Paid' || closedForPayment(current)) throw error;
      return sendJson(res,200,{success:true,order:customerOrderView(current)});
    }
    if (!response.ok || !Array.isArray(attempts)) {
      if (confirmed) return sendJson(res,200,{success:true,order:customerOrderView(order)});
      throw Error('Payment lookup failed');
    }
    const payment = attempts.find(attempt => paymentMatches(order,attempt));
    const disputed=attempts.find(p=>p?.payment_status==='SUCCESS');
    if (!payment && disputed) return await settleCashfree(res,order.id,disputed,false,attempts);
    if (!payment && confirmed) return sendJson(res,200,{success:true,order:customerOrderView(order)});
    if (!payment) return sendJson(res,400,{success:false,message:'Payment has not been confirmed yet.'});
    return await settleCashfree(res,order.id,payment,false,attempts);
  } catch (err) {
    console.warn('Payment verification unavailable for order',id,err.name);
    return sendJson(res,502,{success:false,message:'Payment verification unavailable. Check the same order again before paying.'});
  }
}


function productDropLimit(product) {
  const tagged=String(product.tags||'').split(',').some(tag=>tag.trim().toLowerCase()==='drop');
  const variants=product.variants || [];
  if (!tagged && !variants.some(v=>v.is_drop_item)) return 0;
  const limits=variants.map(v=>Number(v.max_qty_per_customer)).filter(n=>Number.isInteger(n)&&n>0);
  return limits.length ? Math.min(...limits) : DROP_ITEM_MAX_QTY;
}

/**
 * Phase 1: Authoritative Cart Calculation Engine
 * Computes subtotal, discount, shipping, COD fee, tax strictly in integer paise.
 * Ignores any client-supplied price, total, discount, or currency.
 */
async function persistDiscount(rule, discounts) {
  if (!db?.isConfigured || !db.coupons) return writeJsonFile('discounts.json',discounts);
  const previous=readJsonFile('discounts.json',[]);
  let written=false;
  try {
    await db.runInTransaction(async client=>{
      await db.coupons.upsert(rule,client);
      written=writeJsonFile('discounts.json',discounts);
      if (!written) throw Error('Cannot save discount mirror');
    });
    return true;
  } catch (error) {
    if (written) writeJsonFile('discounts.json',previous);
    throw error;
  }
}

async function hasPriorPurchase(email, client) {
  const address=String(email || '').trim().toLowerCase();
  if (!address) return false;
  if (db?.isConfigured) {
    const result=await (client || db).query(
      "SELECT 1 FROM orders WHERE lower(customer_email)=$1 AND status NOT IN ('cancelled','failed','refunded') LIMIT 1",[address]);
    return result.rows.length>0;
  }
  return (await getAllOrders()).some(o=>String(o.customer?.email || '').toLowerCase()===address &&
    !/^(cancelled|failed|refunded)$/i.test(o.orderStatus));
}

async function calculateAuthoritativeCart(cartData, client = null) {
  const rawItems = Array.isArray(cartData.items) ? cartData.items : [];
  if (rawItems.length === 0) {
    throw { statusCode: 400, message: 'Cart is empty. Cannot place an empty order.' };
  }
  if (rawItems.length > MAX_CART_ITEMS) {
    throw { statusCode: 400, message: `Cart exceeds maximum limit of ${MAX_CART_ITEMS} items.` };
  }

  const allProducts = await getAllProducts();
  const aggregatedMap = new Map();

  for (const rawItem of rawItems) {
    if (!rawItem || typeof rawItem !== 'object') throw {statusCode:400,message:'Please check your bag items.'};
    const qty = Number(rawItem.quantity ?? rawItem.qty);
    if (!Number.isInteger(qty) || qty <= 0 || qty > MAX_QTY_PER_ITEM) {
      throw { statusCode: 400, message: `Each item quantity must be between 1 and ${MAX_QTY_PER_ITEM}.` };
    }

    // A display name is not a stable identifier. Older bags may only have a title.
    let prod;
    if (rawItem.id != null && rawItem.id !== '') {
      prod = allProducts.find(p => String(p.id) === String(rawItem.id));
      if (prod && rawItem.handle && prod.handle !== rawItem.handle) {
        throw {statusCode:409, message:'An item has changed. Please add it to your bag again.'};
      }
    } else if (rawItem.handle) {
      prod = allProducts.find(p => p.handle === rawItem.handle);
    } else if (rawItem.title) {
      const name = String(rawItem.title).trim().toLowerCase();
      const matches = allProducts.filter(p => String(p.title).trim().toLowerCase() === name);
      if (matches.length > 1) throw {statusCode:409, message:'Please reselect this style from the catalog.'};
      prod = matches[0];
    }
    if (!prod) {
      throw { statusCode: 400, message: 'One or more cart items are no longer available.' };
    }

    // Match variant
    let variant = null;
    const reqSize = cleanText(rawItem.size || '', 30);
    const reqVariantId = rawItem.variantId || rawItem.variant_id || rawItem.sku_id;

    if (Array.isArray(prod.variants) && prod.variants.length > 0) {
      if (reqVariantId) {
        variant = prod.variants.find(v => String(v.id) === String(reqVariantId) || String(v.sku) === String(reqVariantId));
      }
      if (!reqVariantId && reqSize) {
        variant = prod.variants.find(v => String(v.title || '').trim().toLowerCase() === reqSize.toLowerCase());
      }
      if (!variant) {
        if (reqVariantId || reqSize || prod.variants.length !== 1)
          throw {statusCode:409,message:'Please select an available size again.'};
        variant = prod.variants[0];
      }
    }

    // Determine unit price strictly from server catalog in integer paise
    let unitPricePaise = 0;
    if (variant && variant.price !== undefined) {
      unitPricePaise = Math.round(Number(variant.price) * 100);
    } else if (prod.price !== undefined) {
      unitPricePaise = Math.round(Number(prod.price) * 100);
    }

    if (!validSellingPrice(variant?.price ?? prod.price) || !Number.isSafeInteger(unitPricePaise) || unitPricePaise <= 0) {
      throw { statusCode: 400, message: 'A cart item has an invalid catalog price.' };
    }

    if (reqSize && variant && reqSize.toLowerCase() !== String(variant.title).trim().toLowerCase())
      throw {statusCode:409,message:'This size has changed. Select your size again.'};
    const dropLimit=productDropLimit(prod);
    const isDrop=!!dropLimit;
    const resolvedSize = variant?.title || reqSize || 'Default';
    const aggKey = variant?.id ? `v:${String(variant.id)}` : `p:${String(prod.id)}:${resolvedSize.toLowerCase()}`;

    if (aggregatedMap.has(aggKey)) {
      aggregatedMap.get(aggKey).qty += qty;
    } else {
      aggregatedMap.set(aggKey, {
        prod,
        variant,
        unitPricePaise,
        isDrop,
        dropLimit,
        resolvedSize,
        qty
      });
    }
  }

  const processedItems = [];
  let subtotalPaise = 0;

  for (const entry of aggregatedMap.values()) {
    const { prod, variant, unitPricePaise, isDrop, dropLimit, resolvedSize, qty } = entry;

    if (qty > MAX_QTY_PER_ITEM) {
      throw { statusCode: 400, message: `Maximum combined quantity for "${prod.title}" is ${MAX_QTY_PER_ITEM}.` };
    }

    // Check drop item limits on aggregated quantity
    if (isDrop && [...aggregatedMap.values()].filter(line=>line.prod===prod).reduce((sum,line)=>sum+line.qty,0) > dropLimit) {
      throw { statusCode: 400, message: `Drop item "${prod.title}" is strictly limited to ${dropLimit} per bag.` };
    }

    // Check available inventory on aggregated quantity
    const inStock = (variant?.available !== false) && Number(variant?.inventory_quantity ?? 0) >= qty;
    if (!inStock) {
      throw { statusCode: 409, message: `${prod.title} is out of stock.` };
    }

    const itemSubtotalPaise = unitPricePaise * qty;
    subtotalPaise += itemSubtotalPaise;
    if (!Number.isSafeInteger(subtotalPaise)) throw {statusCode:400,message:'Invalid order amount.'};

    processedItems.push({
      id: prod.id,
      handle: prod.handle,
      variantId: variant?.id || null,
      title: prod.title,
      size: resolvedSize,
      price: unitPricePaise / 100,
      price_paise: unitPricePaise,
      quantity: qty,
      subtotal_paise: itemSubtotalPaise,
      image: prod.images?.[0]?.src || '',
      is_drop_item: isDrop
    });
  }

  // Authoritative Coupon Rule Engine
  let discountPaise = 0;
  let shippingFreeByCoupon = false;
  let appliedCoupon = null;
  const couponCode = cleanText(cartData.couponCode || cartData.discountCode || cartData.coupon || '', 50).toUpperCase();

  if (couponCode) {
    let rule = null;
    if (db && db.isConfigured && db.coupons) {
      try {
        rule = await db.coupons.get(couponCode, client);
      } catch (dbErr) {
        console.warn('DB coupon lookup warning:', dbErr.message);
        throw { statusCode: 503, message: 'Unable to validate coupon right now. Please try again.' };
      }
    }

    if (!rule && !db?.isConfigured) {
      const discounts = readJsonFile('discounts.json', []);
      const localRule = discounts.find(d => d.isActive !== false && String(d.code || '').toUpperCase() === couponCode);
      if (localRule) {
        rule = {
          code: localRule.code,
          type: localRule.type || 'percentage',
          value: Number(localRule.value || 0),
          min_order_paise: Math.round(Number(localRule.minOrderValue || 0) * 100),
          max_discount_paise: Math.round(Number(localRule.maxDiscount || 0) * 100),
          global_usage_limit: localRule.usageLimit || null,
          per_user_limit: localRule.perUserLimit || 1,
          usage_count: Number(localRule.usageCount || 0),
          is_active: localRule.isActive !== false,
          expires_at: localRule.expiresAt || null
        };
      }
    }

    if (rule) {
      const isExpired = rule.expires_at && (new Date() > new Date(rule.expires_at));
      const minPaise = Number(rule.min_order_paise || 0);
      const isGlobalLimitReached = rule.global_usage_limit && (Number(rule.usage_count || 0) >= Number(rule.global_usage_limit));

      let perUserLimitReached = couponCode==='WELCOME' && await hasPriorPurchase(cartData.customerEmail,client);
      if (cartData.customerEmail && db && db.isConfigured && db.coupons) {
        try {
          const userUsage = await db.coupons.getUserUsageCount(couponCode, cartData.customerEmail, client);
          if (userUsage >= (rule.per_user_limit || 1)) {
            perUserLimitReached = true;
          }
        } catch (usageErr) {
          console.warn('DB coupon per-user usage check failed (failing closed):', usageErr.message);
          if (process.env.ALLOW_JSON_FALLBACK === 'false') {
            throw { statusCode: 503, message: 'Unable to verify coupon eligibility right now. Please try again.' };
          }
          perUserLimitReached = true;
        }
      }

      if (rule.is_active !== false && !isExpired && !isGlobalLimitReached && !perUserLimitReached && subtotalPaise >= minPaise) {
        if (rule.type === 'shipping') {
          shippingFreeByCoupon=true;
          discountPaise = 0;
        } else if (rule.type === 'fixed') {
          discountPaise = Math.round(Number(rule.value || 0) * 100);
        } else {
          discountPaise = Math.round((subtotalPaise * Number(rule.value || 0)) / 100);
        }

        const maxDiscPaise = Number(rule.max_discount_paise || 0);
        if (maxDiscPaise > 0 && rule.type !== 'shipping') {
          discountPaise = Math.min(discountPaise, maxDiscPaise);
        }
        discountPaise = Math.max(0, Math.min(subtotalPaise, discountPaise));
        if (shippingFreeByCoupon || discountPaise>0) appliedCoupon = {
          code: rule.code,
          type: rule.type,
          value: rule.value,
          freeShipping: shippingFreeByCoupon,
          discount_paise: discountPaise,
          discount: discountPaise / 100
        };
      }
    }
  }

  // Authoritative Shipping & Fees in integer paise
  const thresholdMet = subtotalPaise >= Math.round(shippingThreshold()*100);
  if (shippingFreeByCoupon && (thresholdMet || !DEFAULT_SHIPPING_FEE_PAISE)) {
    appliedCoupon=null;
    shippingFreeByCoupon=false;
  }
  const shippingPaise = shippingFreeByCoupon || thresholdMet ? 0 : DEFAULT_SHIPPING_FEE_PAISE;
  const isCod = !String(cartData.paymentMethod || '').toLowerCase().includes('cashfree') &&
                !String(cartData.paymentMethod || '').toLowerCase().includes('razorpay');
  const codFeePaise = (isCod && COD_FEE_PAISE > 0) ? COD_FEE_PAISE : 0;
  if (appliedCoupon && discountPaise===subtotalPaise && !shippingPaise && !isCod) {
    throw {statusCode:409,message:'This code leaves no online payment balance. Remove the code or contact support.'};
  }
  const taxPaise = TAX_RATE_PERCENT > 0 ? Math.round(((subtotalPaise - discountPaise) * TAX_RATE_PERCENT) / 100) : 0;
  const totalPaise = Math.max(0, subtotalPaise - discountPaise + shippingPaise + codFeePaise + taxPaise);

  return {
    items: processedItems,
    subtotal_paise: subtotalPaise,
    discount_paise: discountPaise,
    shipping_paise: shippingPaise,
    cod_fee_paise: codFeePaise,
    tax_paise: taxPaise,
    total_paise: totalPaise,
    subtotal: subtotalPaise / 100,
    discount: discountPaise / 100,
    shipping: shippingPaise / 100,
    cod_fee: codFeePaise / 100,
    tax: taxPaise / 100,
    total: totalPaise / 100,
    currency: 'INR',
    coupon: appliedCoupon
  };
}

const checkoutWrites = new Set();
async function handleCreateOrder(req,res,isCheckout = false,manual = false) {
  const key = cleanText(req.headers['idempotency-key'] || req.headers['x-idempotency-key'] || '',128);
  if (key && checkoutWrites.has(key)) return sendJson(res,409,{success:false,retrySameKey:true,message:'Your order is being saved. Retry shortly.'});
  if (key) checkoutWrites.add(key);
  try {
    return await createOrderOnce(req,res,isCheckout,manual,key);
  } finally {
    if (key) checkoutWrites.delete(key);
  }
}

async function createOrderOnce(req,res,isCheckout,manual,idempotencyKey) {
  const clientIp = security.getClientIp(req);
  const turnstileCheck = await security.verifyTurnstileToken(req.headers['cf-turnstile-response'] || '', clientIp);
  if (!turnstileCheck.success) {
    return sendJson(res, 400, { success: false, retrySameKey: true, message: turnstileCheck.message });
  }
  const createLimit = await redis.checkRateLimit(`order_create:${clientIp}`, 10, 300);
  if (!createLimit.allowed) {
    return sendJson(res, 429, { success: false, message: 'Too many order submissions. Please wait a few minutes before trying again.' }, { 'Retry-After': String(createLimit.resetAfterSeconds) });
  }

  // Idempotency check
  if (IDEMPOTENCY_REQUIRED && !idempotencyKey && isCheckout) {
    return sendJson(res, 400, { success: false, message: 'Idempotency-Key header is required for checkout.' });
  }

  const payload = await parseBody(req);
  const {bagReference: browserReference, ...requestDetails}=payload;
  const checkoutFingerprint = hashSecret(JSON.stringify([manual,isCheckout,requestDetails]));
  async function replayOrder() {
    const cached = await redis.cacheGet('idempotency:'+idempotencyKey).catch(()=>null);
    let record = typeof cached === 'string' ? JSON.parse(cached) : cached;
    const found = db?.isConfigured ? await db.orders.getByIdempotencyKey(idempotencyKey)
      : readJsonFile('orders.json',[]).find(row=>row.idempotency_key===idempotencyKey);
    if (!found && !record) return false;
    const order = found && db?.isConfigured ? await db.orders.getById(found.id) : found;
    if (order && !closedForPayment(order) && order.checkoutFingerprint !== checkoutFingerprint) {
      if (/cashfree/i.test(order.paymentMethod) && order.paymentStatus==='Pending' && db?.isConfigured) {
        const expired = await mayReleasePaymentHold(order).catch(()=>false);
        if (expired && await cancelUnpaidReservation(order)) {
          sendJson(res,409,{success:false,restartCheckout:true,message:'The previous payment expired. Review the current order and try again.'});
          return true;
        }
      }
      sendJson(res,409,{success:false,retrySameKey:true,message:'A previous order is still on file. Check its status before changing the payment method or delivery details.'});
      return true;
    }
    if (!order || closedForPayment(order)) {
      sendJson(res,409,{success:false,message:'This checkout has changed or closed. Review your order before trying again.'});
      return true;
    }
    const view = customerOrderView(order);
    if (order.paymentStatus === 'Pending' && /cashfree/i.test(order.paymentMethod)) {
      // Redis can outlive the provider session. Never reopen a cached payment window.
      record = await recoverPaymentSession(order,idempotencyKey);
      if (!record) {
        if (await mayReleasePaymentHold(order).catch(()=>false) && db?.isConfigured && await cancelUnpaidReservation(order)) {
          sendJson(res,409,{success:false,restartCheckout:true,message:'Payment expired. Review your bag and try again.'});
          return true;
        }
        const current=await loadPaymentOrder(order.id);
        if (current?.paymentStatus==='Paid') {
          sendJson(res,200,{success:true,idempotentReplay:true,orderId:order.id,order:customerOrderView(current)});
          return true;
        }
        sendJson(res,409,{success:false,retrySameKey:true,message:'Payment session unavailable for '+order.id+'. Check its status before placing another order.'});
        return true;
      }
      view.paymentSessionId = record.paymentSessionId;
      view.checkoutToken = record.checkoutToken;
    }
    sendJson(res,200,{success:true,idempotentReplay:true,orderId:order.id,order:view});
    return true;
  }
  if (idempotencyKey && await replayOrder()) return;
  const rawCustomer = payload.customer && typeof payload.customer === 'object' ? payload.customer : {};
  const customer = {
    name: cleanText(rawCustomer.name, 120),
    email: cleanText(rawCustomer.email, 255).toLowerCase(),
    phone: cleanText(rawCustomer.phone, 30).replace(/\D/g, '').slice(-10),
    city: cleanText(rawCustomer.city, 100),
    state: cleanText(rawCustomer.state, 100),
    address: cleanText(rawCustomer.address, 300),
    locality: cleanText(rawCustomer.locality, 150),
    pincode: cleanText(rawCustomer.pincode, 6),
    country: 'India'
  };
  if (!customer.name || !isValidEmail(customer.email) || !isValidIndianPhone(customer.phone) || !customer.address || !isValidIndianPincode(customer.pincode)) {
    return sendJson(res, 400, { success: false, message: 'Valid name, email, Indian phone, address and 6-digit pincode are required.' });
  }

  const wantsPrepaid = /cashfree/i.test(payload.paymentMethod);
  if (!customer.city || !customer.state) return sendJson(res,400,{success:false,message:'Enter delivery city and state.'});
  if (delhivery.getConfig().isConfigured || process.env.NODE_ENV==='production') {
    const pin = await delhivery.checkPincodeServiceability(customer.pincode);
    if (!pin.serviceable || !(wantsPrepaid ? pin.prepaidAvailable : pin.codAvailable)) {
      return sendJson(res,pin.mode==='api_error'?503:422,{success:false,message:!pin.serviceable ?
        pin.message : 'This payment method is unavailable for your delivery PIN. Choose another method.'});
    }
  }

  // Authoritative Calculation (integer paise, server prices, validated inventory)
  let cart;
  try {
    cart = await calculateAuthoritativeCart({
      items: payload.items,
      couponCode: payload.discountCode || payload.couponCode || payload.coupon,
      customerEmail: customer.email,
      paymentMethod: payload.paymentMethod
    });
  } catch (err) {
    return sendJson(res, err.statusCode || 400, {
      success: false,
      message: err.message || 'Cart validation failed.',
      error: err.message || 'Cart validation failed.'
    });
  }

  if (manual) {
    if (!customer.state || !customer.city) return sendJson(res,400,{success:false,message:'Enter delivery city and state.'});
    if (!/^(cod|cash on delivery( \(cod\))?)$/i.test(payload.paymentMethod) ||
        (payload.paymentStatus && !['Pending','Pending COD'].includes(payload.paymentStatus)) ||
        (payload.orderStatus && payload.orderStatus !== 'Processing')) {
      return sendJson(res,400,{success:false,message:'Manual orders start as pending COD. Use storefront checkout for online payments.'});
    }
  }
  const isCashfree = String(payload.paymentMethod || '').toLowerCase().includes('cashfree');
  if (isCashfree && (!customer.state || !customer.city)) return sendJson(res,400,{success:false,message:'Enter delivery city and state.'});
  if (isCashfree && cart.total_paise===0) return sendJson(res,409,{success:false,message:'Online checkout requires a positive balance. Remove the code or contact support.'});
  if (isCashfree && !idempotencyKey) return sendJson(res,400,{success:false,message:'Missing checkout reference. Please refresh and try again.'});
  if (isCashfree && !getCashfreeConfig()) {
    return sendJson(res,503,{success:false,message:'Online payments are not available yet. Please choose COD.'});
  }
  if ((isCheckout || isCashfree) && payload.total != null && Math.round(Number(payload.total)*100) !== cart.total_paise + Number(payload.confirmedFeePaise||0))
    return sendJson(res,409,{success:false,message:'Your total changed. Review it before continuing.'});
  const orderId = generateOrderId();
  const checkoutToken = checkoutCredential(orderId,idempotencyKey);
  const recoveryCart=hashSecret(JSON.stringify([customer.email,customer.phone,
    byVariant(cart.items).map(line=>[String(line.variantId),line.quantity])]));
  const bagReference = !manual && typeof browserReference==='string' && /^[a-f0-9-]{36}$/i.test(browserReference)
    ? hashSecret(browserReference) : null;
  const identity = await getAuthenticatedIdentity(req);

  const newOrder = {
    id: orderId,
    userId: identity?.id || null,
    customer: { ...customer },
    items: cart.items,
    subtotal: cart.subtotal,
    discount: cart.discount,
    shipping: cart.shipping,
    codFee: cart.cod_fee,
    tax: cart.tax,
    total: cart.total,
    subtotal_paise: cart.subtotal_paise,
    discount_paise: cart.discount_paise,
    shipping_paise: cart.shipping_paise,
    cod_fee_paise: cart.cod_fee_paise,
    tax_paise: cart.tax_paise,
    total_paise: cart.total_paise,
    idempotency_key: idempotencyKey || null,
    checkoutFingerprint,
    ...(isCashfree ? {recoveryCart} : {}),
    ...(bagReference ? {bagReference} : {}),
    discountCode: cart.coupon?.code || null,
    paymentMethod: isCashfree ? 'Cashfree Online Payment' : 'Cash on Delivery (COD)',
    paymentStatus: isCashfree ? 'Pending' : 'Pending COD',
    orderStatus: 'Processing',
    status: isCashfree ? 'payment_pending' : 'created',
    trackingNumber: '',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    cashfreeOrderId: null,
    cashfreePaymentId: null,
    checkoutTokenHash: hashSecret(checkoutToken),
    inventoryReservedAt: new Date().toISOString(),
    inventoryReleasedAt: null
  };

  // Phase 5: COD Risk Evaluation (Shadow vs Enforce Mode)
  if (!isCashfree) {
    const pastOrders = await getAllOrders();
    const riskAssessment = codRisk.evaluateCodRisk({
      customer,
      total: cart.total,
      totalPaise: cart.total_paise,
      ip: clientIp,
      pastOrders
    });

    newOrder.cod_risk_score = riskAssessment.score;
    newOrder.cod_risk_reasons = riskAssessment.reasons;
    newOrder.cod_risk_mode = riskAssessment.mode;
    newOrder.cod_risk_action = riskAssessment.action;
    newOrder.cod_confirmed = false;
    newOrder.cod_confirmed_at = null;

    if (riskAssessment.isEnforce) {
      const maxCodLimit = Number(process.env.MAX_COD_VALUE_INR || 50000);
      if (cart.total > maxCodLimit || (riskAssessment.score >= 80 && riskAssessment.action === 'BLOCK_COD')) {
        return sendJson(res, 400, {
          success: false,
          message: 'Cash on Delivery is unavailable for this order due to risk limits. Please checkout using online payment.'
        });
      }

      if (riskAssessment.action === 'ADD_COD_FEE' && riskAssessment.appliedFeePaise > 0) {
        if (Number(payload.confirmedFeePaise)!==riskAssessment.appliedFeePaise)
          return sendJson(res,409,{success:false,feePaise:riskAssessment.appliedFeePaise,message:'Extra COD fee requires your confirmation.'});
        const surcharge = riskAssessment.appliedFeePaise / 100;
        newOrder.codFee = (newOrder.codFee || 0) + surcharge;
        newOrder.cod_fee_paise = (newOrder.cod_fee_paise || 0) + riskAssessment.appliedFeePaise;
        newOrder.total = newOrder.total + surcharge;
        newOrder.total_paise = newOrder.total_paise + riskAssessment.appliedFeePaise;
      }

      if (riskAssessment.action === 'REQUIRE_CONFIRMATION' || process.env.COD_CONFIRMATION_ENABLED === 'true') {
        return sendJson(res,409,{success:false,message:'Phone confirmation is unavailable. Choose online payment or contact support.'});
      }
    }
  }

  if ((manual || isCheckout || newOrder.codFee > cart.cod_fee) && payload.total != null && Math.round(Number(payload.total)*100) !== newOrder.total_paise) {
    return sendJson(res,409,{success:false,message:'Total changed. Reselect the item and verify shipping and COD fees before ordering.'});
  }
  let paymentSessionId = null;
  let dbTxSucceeded = false;

  // DB Transaction for Atomic Stock Decrement & Coupon Ledger
  if (db && db.isConfigured && typeof db.runInTransaction === 'function') {
    try {
      await db.runInTransaction(async (client) => {
        // Lock shared sizes in a stable order, even when two bags list them in reverse.
        for (const item of byVariant(cart.items)) {
          const reserved = item.variantId && await db.variants.decrementStock(item.variantId, item.quantity, client);
          if (!reserved) {
            throw { statusCode: 409, message: `Stock unavailable for ${item.title} (${item.size}).` };
          }
          if (String(reserved.product_id) !== String(item.id) || Number(reserved.price_paise) !== item.price_paise) {
            throw {statusCode:409,message:'This size or price has changed. Please refresh your bag.'};
          }
        }
        // Even a different client key must not duplicate an uncertain gateway
        // creation. The variant locks serialize competing reservations.
        const unresolved=await client.query(`SELECT id FROM orders
          WHERE (status='payment_pending' AND raw_data->>'recoveryCart'=$1)
             OR ($2::text IS NOT NULL AND raw_data->>'bagReference'=$2
                 AND status NOT IN ('cancelled','refunded','failed'))
          LIMIT 1`,[recoveryCart,bagReference]);
        if (unresolved.rows?.length)
          throw {statusCode:409,message:'A payment is still being confirmed. Check the previous order before retrying.'};
        // Serialize first purchases across different product sizes for one buyer.
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',[customer.email.trim().toLowerCase()]);
        if (cart.coupon?.code==='WELCOME' && await hasPriorPurchase(customer.email,client))
          throw {statusCode:409,message:'WELCOME is for first orders only. Refresh checkout.'};
        // Record coupon usage in ledger
        if (cart.coupon) {
          await db.coupons.recordUsage({
            coupon_code: cart.coupon.code,
            order_id: orderId,
            customer_id: newOrder.userId,
            customer_email: customer.email,
            discount_paise: cart.discount_paise
          }, client);
        }
        // Insert order inside transaction
        await db.orders.create(newOrder, client);
        if (!isCashfree) await receipts.enqueue(client,orderId);
      });
      dbTxSucceeded = true;
    } catch (txErr) {
      if (txErr && txErr.statusCode === 409) {
        return sendJson(res, 409, { success: false, message: txErr.message });
      }
      const isUniqueViolation = txErr && (
        txErr.code === '23505' ||
        String(txErr.message || '').toLowerCase().includes('duplicate key') ||
        String(txErr.constraint || '').toLowerCase().includes('idempotency')
      );
      if (isUniqueViolation) {
        if (idempotencyKey && await replayOrder()) return;
        return sendJson(res, 409, { success: false, message: 'Duplicate order submission detected. Please refresh your orders.' });
      }
      console.warn('DB transactional order creation error:', txErr.name);
      // Never reserve an alternative inventory after a failed database transaction.
      return sendJson(res,503,{success:false,message:'Could not save this order. Please retry shortly.'});
    }
  } else {
    // Fallback / Local mode
    if (db && db.isConfigured && process.env.ALLOW_JSON_FALLBACK === 'false') {
      return sendJson(res, 503, { success: false, message: 'Authoritative database transaction handler is unavailable.' });
    }
    const existing = readJsonFile('orders.json',[]);
    if (existing.some(row=>(row.status==='payment_pending' && row.recoveryCart===recoveryCart) ||
        (bagReference && row.bagReference===bagReference && !closedForPayment(row))))
      return sendJson(res,409,{success:false,retrySameKey:true,message:'Check the previous order before retrying.'});
    const inventoryReserved = await reserveInventory(cart.items);
    if (!inventoryReserved) {
      return sendJson(res, 409, { success: false, message: 'One or more items became unavailable. Please refresh your bag and try again.' });
    }
    // Update local discount count
    if (cart.coupon) {
      const discounts = readJsonFile('discounts.json', []);
      const d = discounts.find(x => String(x.code).toUpperCase() === cart.coupon.code);
      if (d) {
        d.usageCount = (Number(d.usageCount) || 0) + 1;
        writeJsonFile('discounts.json', discounts);
      }
    }
    if (db?.isConfigured && db.orders && typeof db.orders.create === 'function') {
      try {
        await db.orders.create(newOrder);
      } catch (e) {
        console.warn('AWS RDS order create warning:', e.message);
      }
    }
  }

  if (dbTxSucceeded) await refreshStockCaches();

  // Handle gateway if online payment
  if (isCashfree) {
    let gatewayOrder;
    try {
      gatewayOrder = await createCashfreeOrder(req, newOrder);
      if (!gatewayOrder.configured) throw Error('Payment unavailable');
    } catch (error) {
      if (!error.definitive && dbTxSucceeded) {
        invalidateOrders();
        if (cluster.isWorker && process.connected) process.send({type:'orders-updated'});
        const recovered = await recoverPaymentSession(newOrder,idempotencyKey);
        if (!recovered)
          return sendJson(res,503,{success:false,retrySameKey:true,orderId,
            message:'Payment is unconfirmed for '+orderId+'. Retry this checkout or check the order status.'});
        gatewayOrder={paymentSessionId:recovered.paymentSessionId,cashfreeOrderId:null};
      } else {
        if (dbTxSucceeded) await cancelUnpaidReservation(newOrder);
        else {
          await releaseInventory(cart.items);
          releaseLocalCoupon(newOrder);
        }
        return sendJson(res,error.statusCode || 502,{success:false,restartCheckout:true,message:'Unable to initialise the payment gateway. Please try again.'});
      }
    }
    newOrder.cashfreeOrderId = gatewayOrder.cashfreeOrderId;
    paymentSessionId = gatewayOrder.paymentSessionId;
    if (dbTxSucceeded && db && db.isConfigured && db.orders) {
      // A webhook may have settled the order while the provider call was in flight.
      await db.query("UPDATE orders SET raw_data=COALESCE(raw_data,'{}'::jsonb)||$1::jsonb WHERE id=$2",
        [JSON.stringify({cashfreeOrderId:newOrder.cashfreeOrderId}),orderId])
        .catch(()=>console.warn('Provider reference pending reconciliation',orderId));
    }
  }

  // A committed order must not depend on a second database read or a local mirror.
  if (dbTxSucceeded) {
    invalidateOrders();
    memoryOrdersLastFetch = 0;
  } else {
    const orders = (await getAllOrders()).filter(o => String(o.id) !== String(newOrder.id));
    orders.unshift(newOrder);
    memoryOrders = orders;
    memoryOrdersLastFetch = Date.now();
    if (!writeJsonFile('orders.json', orders)) {
      invalidateOrders();
      await releaseInventory(cart.items);
      releaseLocalCoupon(newOrder);
      return sendJson(res,503,{success:false,message:'Order could not be saved. No payment was taken.'});
    }
  }
  if (cluster.isWorker && process.connected) process.send({type:'orders-updated'});
  await syncOrderToSupabase(newOrder,dbTxSucceeded);

  if (idempotencyKey) {
    const idempRecord = paymentSessionId ? {id:orderId,paymentSessionId,checkoutToken} : {id:orderId};
    await redis.cacheSet(`idempotency:${idempotencyKey}`, idempRecord, 86400).catch(() => {});
  }

  // Customer sync
  try {
    const custEmail = customer.email;
    if (custEmail) {
      let customers = readJsonFile('customers.json', []);
      let cust = customers.find(c => (c.email || '').toLowerCase().trim() === custEmail);
      let newCust = null;
      if (cust) {
        // An order address belongs to the order. Only profile edits change the saved address.
        cust.ordersCount = (Number(cust.ordersCount ?? cust.totalOrders) || 0) + 1;
        cust.totalSpent = Number(cust.totalSpent || 0) + (paidOrderPaise(newOrder) ?? 0) / 100;
      } else {
        newCust = {
          id: `cust_${Date.now()}`,
          name: payload.customer?.name || 'Customer',
          email: custEmail,
          phone: payload.customer?.phone || '',
          city: payload.customer?.city || 'Mumbai',
          state: payload.customer?.state || 'Maharashtra',
          address: payload.customer?.address || '',
          locality: payload.customer?.locality || '',
          pincode: payload.customer?.pincode || '',
          country: payload.customer?.country || 'India',
          ordersCount: 1,
          totalSpent: (paidOrderPaise(newOrder) ?? 0) / 100,
          status: 'Active',
          tags: ['Storefront Buyer'],
          wishlist: [],
          cart: []
        };
        customers.unshift(newCust);
      }
      writeJsonFile('customers.json', customers);
      if (db && db.isConfigured && db.customers) {
        try {
          if (newCust && !await db.customers.getByEmail(custEmail)) await db.customers.upsert(newCust,{insertOnly:true});
        } catch (_) {}
      }
    }
  } catch (_) {}

  // Online orders receive their confirmation only after durable settlement.
  if (!isCashfree) queueConfirmation(newOrder);

  return sendJson(res, 201, {
    success: true,
    order: paymentSessionId
      ? { ...customerOrderView(newOrder), paymentSessionId, checkoutToken }
      : customerOrderView(newOrder),
    orderId: newOrder.id,
    cashfreeOrderId: newOrder.cashfreeOrderId
  });
}

async function handleUpdateOrder(req, res, id) {
  const payload = await parseBody(req);
  // Never change the shared cache until the write succeeds.
  const orders = [...await getAllOrders()];
  const index = orders.findIndex(o => String(o.id) === String(id));
  const original = orders[index];
  const order = original && {...original};
  if (!order) {
    return sendJson(res, 404, { success: false, message: 'Order not found' });
  }

  if (shipmentWrites.has(String(id))) return sendJson(res,409,{success:false,message:'A shipment update is in progress.'});
  const receipt=order.orderStatus==='Return to origin' && payload.orderStatus==='Returned' &&
    payload.returnConfirmed===true && !order.paymentReview && !payload.customer && !payload.paymentStatus &&
    (!payload.trackingNumber || payload.trackingNumber===order.trackingNumber);
  if (order.orderStatus==='Returned' || (order.orderStatus==='Return to origin' && !receipt))
    return sendJson(res,409,{success:false,message:'Return in progress. Confirm receipt with the carrier.'});
  if (receipt) {
    order.returnReceivedAt=new Date().toISOString();
    order.shippingStatus='Returned';
  }
  if (order.manualTracking && order.orderStatus==='Shipped') {
    if (payload.orderStatus==='Cancelled' && payload.returnConfirmed===true) {
      order.manualReturn={reference:order.trackingNumber,confirmedAt:new Date().toISOString()};
    } else if (['Cancelled','Processing','Pending'].includes(payload.orderStatus) ||
        (payload.trackingNumber!==undefined && payload.trackingNumber!==order.trackingNumber)) {
      return sendJson(res,409,{success:false,message:'Confirm the parcel was returned or never handed over before restocking.'});
    }
  }
  if ((payload.trackingNumber || ['Shipped','Delivered'].includes(payload.orderStatus)) &&
      !await checkDispatchPayment(order))
    return sendJson(res,409,{success:false,message:'Verify the latest Cashfree receipts before dispatch.'});
  const activeAwb = !order.manualTracking && (order.delhiveryWaybill || order.awb);
  if (shipmentConflict(order) || (activeAwb && payload.customer) ||
      (order.paymentReview && (payload.trackingNumber || ['Shipped','Delivered'].includes(payload.orderStatus))))
    return sendJson(res,409,{success:false,message:'Resolve the payment or shipment before updating this order.'});
  if (activeAwb && ((payload.trackingNumber !== undefined && String(payload.trackingNumber) !== String(activeAwb)) ||
      ['Processing','Pending','Cancelled'].includes(payload.orderStatus))) {
    return sendJson(res,409,{success:false,message:'Cancel the active Delhivery shipment before changing its waybill or resetting the order.'});
  }

  if (['cancelled','refunded'].includes(String(order.status).toLowerCase()) &&
      ((payload.orderStatus && payload.orderStatus !== order.orderStatus) ||
       (payload.paymentStatus && payload.paymentStatus !== order.paymentStatus) || payload.trackingNumber)) {
    return sendJson(res,409,{success:false,message:'This order is closed. Create a new order to reserve stock.'});
  }

  if (/cashfree/i.test(order.paymentMethod) && order.paymentStatus === 'Pending' && payload.orderStatus === 'Cancelled') {
    // A browser closing the checkout does not invalidate a live payment session.
    let expired = false;
    try { expired = await mayReleasePaymentHold(order); } catch { /* keep the hold */ }
    if (!expired) return sendJson(res,409,{success:false,message:'Payment may still complete. Refresh the order and check Cashfree before cancellation.'});
    if (db?.isConfigured) {
      if (!await cancelUnpaidReservation(order))
        return sendJson(res,409,{success:false,message:'Order changed. Refresh before continuing.'});
      const updated = await db.orders.getById(id);
      return sendJson(res,200,{success:true,order:updated});
    }
    order.paymentStatus = 'Failed';
  }

  if (/cashfree/i.test(order.paymentMethod) && (payload.paymentMethod ||
      (payload.trackingNumber && order.paymentStatus !== 'Paid') ||
      (payload.paymentStatus && payload.paymentStatus !== order.paymentStatus && payload.paymentStatus !== 'Refunded') ||
      (['Shipped','Delivered'].includes(payload.orderStatus) && order.paymentStatus !== 'Paid'))) {
    return sendJson(res,409,{success:false,message:'Verify payment through Cashfree before fulfillment.'});
  }

  // Phase 3: Sensitive Action Re-Authentication for Refunds
  const isRefund = payload.orderStatus === 'Refunded' || payload.paymentStatus === 'Refunded';
  if (isRefund) return sendJson(res,409,{success:false,message:'A refund cannot be recorded without a verified refund from the provider.'});
  if ((payload.orderStatus || order.orderStatus) === 'Shipped' && !String(payload.trackingNumber ?? order.trackingNumber ?? '').trim())
    return sendJson(res,409,{success:false,message:'Book a shipment or enter a tracking number first.'});
  if (order.orderStatus==='Delivered' && payload.orderStatus && payload.orderStatus!=='Delivered')
    return sendJson(res,409,{success:false,message:'Delivered orders cannot be reopened.'});
  if (order.orderStatus==='Delivered' && (payload.customer ||
      (payload.trackingNumber!==undefined && String(payload.trackingNumber)!==String(order.trackingNumber || ''))))
    return sendJson(res,409,{success:false,message:'Delivered order details are final.'});
  const collecting = order.orderStatus==='Delivered' && order.paymentStatus==='Pending COD' &&
    payload.paymentStatus==='Paid' && /cod|cash on delivery/i.test(order.paymentMethod);
  if (payload.paymentStatus && payload.paymentStatus!==order.paymentStatus && !collecting)
    return sendJson(res,409,{success:false,message:'Payment status requires verified settlement.'});
  if (collecting) {
    const reauth = await security.verifyAdminTotpReauth(req, payload, `cod_collection:${order.id}`, true);
    if (!reauth.authorized) {
      return sendJson(res, 403, {
        success: false,
        reauthRequired: true,
        message: reauth.message || 'Enter your authenticator code to record COD remittance.'
      });
    }
  }

  const allowedOrderStatuses = new Set(['Processing', 'Pending', 'Shipped', 'Delivered', 'Cancelled', 'Refunded']);
  const allowedPaymentStatuses = new Set(['Paid', 'Pending', 'Pending COD', 'Failed', 'Refunded']);
  const currentCanonical = String(
    order.status ||
    (order.orderStatus === 'Cancelled' ? 'cancelled'
      : order.orderStatus === 'Refunded' || order.paymentStatus === 'Refunded' ? 'refunded'
      : order.orderStatus === 'Delivered' ? 'fulfilled'
      : order.paymentStatus === 'Paid' ? 'paid'
      : order.paymentStatus === 'Pending' ? 'payment_pending'
      : 'created')
  ).toLowerCase();

  let nextCanonical = null;
  if (payload.orderStatus) {
    if (!receipt && !allowedOrderStatuses.has(String(payload.orderStatus))) return sendJson(res, 400, { success: false, message: 'Invalid order status.' });
    const reqOrderStatus = String(payload.orderStatus);
    if (reqOrderStatus === 'Cancelled') nextCanonical = 'cancelled';
    else if (reqOrderStatus === 'Refunded') nextCanonical = 'refunded';
    else if (reqOrderStatus === 'Delivered') nextCanonical = 'fulfilled';
  }
  if (payload.paymentStatus) {
    if (!allowedPaymentStatuses.has(String(payload.paymentStatus))) return sendJson(res, 400, { success: false, message: 'Payment status can only be changed by the payment verification flow.' });
    const reqPaymentStatus = String(payload.paymentStatus);
    if (reqPaymentStatus === 'Refunded') nextCanonical = 'refunded';
    else if (reqPaymentStatus === 'Paid' && !collecting && !nextCanonical) nextCanonical = 'paid';
  }
  if (nextCanonical && nextCanonical !== currentCanonical && !orderStateMachine.canTransition(currentCanonical, nextCanonical)) {
    return sendJson(res, 400, {
      success: false,
      message: `Illegal order state transition: cannot move order from '${currentCanonical}' to '${nextCanonical}'.`
    });
  }

  if (payload.orderStatus) {
    order.orderStatus = String(payload.orderStatus);
  }
  if (payload.paymentStatus) {
    order.paymentStatus = String(payload.paymentStatus);
  }
  if (nextCanonical) {
    order.status = nextCanonical;
  }
  if (payload.paymentMethod && payload.paymentMethod !== order.paymentMethod) return sendJson(res,409,{success:false,message:'The payment method cannot be changed after checkout.'});
  if (payload.trackingNumber !== undefined && !activeAwb) {
    order.trackingNumber = cleanText(payload.trackingNumber,80);
    order.manualTracking = !!order.trackingNumber;
    order.awb = order.delhiveryWaybill = '';
  }
  if (payload.customer && typeof payload.customer === 'object') {
    const allowedCustomerFields = ['name', 'phone', 'email', 'city', 'state', 'address', 'locality', 'pincode', 'country'];
    const customerPatch = {};
    for (const field of allowedCustomerFields) {
      if (payload.customer[field] !== undefined) customerPatch[field] = cleanText(payload.customer[field], field === 'address' ? 300 : 120);
    }
    order.customer = { ...order.customer, ...customerPatch };
    const c=order.customer;
    if (!c.name || !c.address || !c.city || !c.state || !isValidEmail(c.email) ||
        !isValidIndianPhone(c.phone) || !isValidIndianPincode(c.pincode))
      return sendJson(res,400,{success:false,message:'Complete the address, email, phone and PIN before saving.'});
  }
  order.updatedAt = new Date().toISOString();
  if (original.paymentStatus !== 'Paid' && order.paymentStatus === 'Paid') order.paidAt = order.updatedAt;
  const release = (receipt || ['Cancelled','Refunded'].includes(order.orderStatus)) && order.inventoryReservedAt && !order.inventoryReleasedAt;
  if (db?.isConfigured) {
    try {
      const saved = await db.runInTransaction(async client => {
        const current = await db.orders.getById(id,client);
        if (!current || shipmentConflict(current) || current.paymentReview && !original.paymentReview || new Date(current.updatedAt || 0).getTime() !== new Date(original.updatedAt || 0).getTime() ||
            ['status','paymentStatus','orderStatus','trackingNumber','inventoryReleasedAt']
              .some(field => (current[field] || '') !== (original[field] || ''))) return false;
        if (release) {
          await restoreReservedStock(current,client);
          if(current.discountCode && current.paymentStatus!=='Paid') await client.query(
            'WITH removed AS (DELETE FROM coupon_usages WHERE order_id=$1 RETURNING coupon_code) UPDATE coupons SET usage_count=GREATEST(0,usage_count-1) WHERE code IN (SELECT coupon_code FROM removed)',[id]);
          order.inventoryReleasedAt = order.updatedAt;
        }
        await db.orders.create(order,client);
        return true;
      });
      if (!saved) return sendJson(res,409,{success:false,message:'Order changed. Refresh before continuing.'});
    } catch (error) {
      console.warn('Order update rolled back:',error.name);
      return sendJson(res,503,{success:false,message:'Unable to save order changes. Please refresh and retry.'});
    }
    invalidateOrders();
    memoryOrdersLastFetch = 0;
    if (release) await refreshStockCaches();
  } else {
    if (release) {
      await releaseInventory(order.items);
      if (original.paymentStatus !== 'Paid') releaseLocalCoupon(order);
      order.inventoryReleasedAt = order.updatedAt;
    }
    orders[index] = order;
    if (!writeJsonFile('orders.json', orders)) return sendJson(res, 500, { success:false,message:'Unable to save order changes.' });
    memoryOrders = orders;
    memoryOrdersLastFetch = Date.now();
  }
  if (cluster.isWorker && process.connected) process.send({type:'orders-updated'});
  await syncOrderToSupabase(order,!!db?.isConfigured);

  if (typeof security.logAuditAsync === 'function') {
    security.logAuditAsync({
      adminUsername: 'admin',
      ipAddress: security.getClientIp(req),
      action: collecting ? 'cod_collection' : 'order_status_update',
      targetType: 'order',
      targetId: order.id,
      details: {
        orderStatus: order.orderStatus,
        paymentStatus: order.paymentStatus,
        trackingNumber: order.trackingNumber
      }
    }).catch(() => {});
  }
  return sendJson(res, 200, { success: true, order: (await isAdminAuthorizedAsync(req)) ? order : customerOrderView(order) });
}

const fulfillment = require('./lib/fulfillment');
const shipmentWrites = new Set();

function shipmentFile(id) { return 'booking-'+hashSecret(String(id))+'.json'; }
function shipmentJournal(id) {
  const key=shipmentFile(id);
  if (!fs.existsSync(path.join(DATA_DIR,key))) return null;
  return readJsonFile(key,null) || {unreadable:true};
}
// The carrier can accept a request before the local database commits. Consult
// the shared journal under the same order lock as stock releases and deletes.
function shipmentConflict(order) {
  const entry=shipmentJournal(order.id);
  if (!entry || entry.declined || entry.waybill && entry.waybill===order.lastCancelledShipment?.awb) return false;
  return !!(entry.booking || entry.unreadable || entry.cancelling || entry.cancelAccepted ||
    entry.waybill !== (order.delhiveryWaybill || order.awb || order.trackingNumber));
}

async function handleShipment(res, id, action) {
  const changing = action !== 'track';
  if (shipmentWrites.has(id)) return sendJson(res,409,{success:false,message:'Shipment update in progress. Refresh shortly.'});
  if (changing) shipmentWrites.add(id);
  let accepted, mirror;
  try {
    const execute = async client => {
      let order;
      if (db?.isConfigured) {
        order = await db.orders.getById(id, client);
      } else if (supabase.isConfigured) {
        const [row] = await supabase.from('orders').select('*').eq('order_no',id).execute();
        if (row) {
          mirror = row;
          order = formatSupabaseOrderToLocal(row);
        }
      } else {
        const orders = readJsonFile('orders.json',[]);
        order = orders.find(o => String(o.id) === id);
      }
      if (['Return to origin','Returned'].includes(order?.orderStatus) && action!=='track') return sendConflict('A return is in progress.');
      if (order?.manualTracking)
        return sendConflict('Manual tracking is recorded. Verify or clear it before using Delhivery.');
      const journal = shipmentJournal(id);
      const readingKnownWaybill=action==='track' && journal?.cancelling &&
        journal.waybill===(order?.delhiveryWaybill || order?.awb);
      if (journal?.booking || journal?.unreadable || (!readingKnownWaybill && order && shipmentConflict(order) &&
          (journal?.cancelAccepted || journal?.cancelling ? action!=='cancel' : action!=='book')))
        return sendConflict('Reconcile the previous carrier operation before continuing.');
      if (order?.paymentReview && action==='book') return sendConflict('Review the payment before dispatch.');
      if (action==='book' && !await checkDispatchPayment(order,client))
        return sendConflict('Verify the latest Cashfree receipts before dispatch.');
      function sendConflict(message) { return {status:409,body:{success:false,message}}; }
      const result = await fulfillment.run(order, action, {
        ...delhivery,
        async createShipment(parcel) {
          const key = shipmentFile(parcel.id);
          const previous = readJsonFile(key,null);
          if (previous?.waybill && previous.waybill!==parcel.lastCancelledShipment?.awb) return previous;
          // Record intent before contacting the carrier, so a process crash
          // between acceptance and the waybill write cannot release stock.
          if (!writeJsonFile(key,{booking:true,startedAt:new Date().toISOString()}))
            throw Error('Cannot record booking intent');
          const booked = await delhivery.createShipment(parcel);
          if (!booked?.success && !booked?.uncertain && !writeJsonFile(key,{declined:true}))
            throw Error('Cannot record booking rejection');
          if (booked?.success && booked.waybill) {
            accepted = booked.waybill;
            if (!writeJsonFile(key,booked)) throw Error('Unable to journal shipment');
          }
          return booked;
        },
        async cancelShipment(waybill) {
          const key=shipmentFile(id);
          if (journal?.cancelAccepted && journal.waybill===waybill) return {success:true};
          if (!writeJsonFile(key,{waybill,cancelling:true})) throw Error('Cannot record cancellation');
          const response=await delhivery.cancelShipment(waybill);
          if (response?.rejected && !writeJsonFile(key,{waybill,cancelRejected:true}))
            throw Error('Cannot journal rejection');
          if (response?.success) {
            accepted=waybill;
            if (!writeJsonFile(key,{waybill,cancelAccepted:true})) throw Error('Cannot journal cancellation');
          }
          return response;
        }
      });
      const scan=result.body?.tracking;
      if (action==='track' && scan && (/^(RT|RTO)$/i.test(scan.type) || /^(RTO|return to origin)/i.test(scan.status)) &&
          order.orderStatus==='Shipped' && db?.isConfigured) {
        const state='Return to origin';
        const updated=await db.query("UPDATE orders SET fulfillment_status=$1,updated_at=NOW(),raw_data=COALESCE(raw_data,'{}'::jsonb)||$2::jsonb WHERE id=$3 AND awb=$4 AND fulfillment_status='Shipped' RETURNING id",
          [state,JSON.stringify({orderStatus:state,returnScan:scan}),id,scan.awb]);
        if (updated.rowCount) {
          invalidateOrders();
          if (cluster.isWorker && process.connected) process.send({type:'orders-updated'});
          result.body.returning=true;
        }
      } else if (action==='track' && result.body?.tracking?.status==='Delivered' && order.orderStatus==='Shipped' && db?.isConfigured) {
        const updated = await db.query("UPDATE orders SET fulfillment_status='Delivered',status='fulfilled',updated_at=NOW(),raw_data=raw_data||$1::jsonb WHERE id=$2 AND awb=$3 AND fulfillment_status='Shipped' RETURNING id",
          [JSON.stringify({orderStatus:'Delivered',status:'fulfilled'}),id,result.body.tracking.awb]);
        if (updated.rowCount) {invalidateOrders();result.body.delivered=true;}
      }
      if (!result.patch) return result;
      accepted = result.body.awb || order.trackingNumber || order.delhiveryWaybill || order.awb;
      const patch = result.patch;
      if (client) {
        // Update only logistics fields, including an explicit clear of the old AWB.
        const saved = await client.query(
          "UPDATE orders SET awb=$1, fulfillment_status=$2, raw_data=COALESCE(raw_data,'{}'::jsonb) || $3::jsonb, updated_at=NOW() WHERE id=$4 RETURNING id",
          [patch.awb,patch.orderStatus,JSON.stringify(patch),id]);
        if (!saved.rowCount) throw Error('Order unavailable');
      } else if (!supabase.isConfigured) {
        // Other orders may have changed during the carrier round trip.
        const latest = readJsonFile('orders.json',[]);
        const target = latest.find(o => String(o.id) === id);
        if (!target || target.updatedAt !== order.updatedAt || target.orderStatus !== order.orderStatus ||
            target.trackingNumber !== order.trackingNumber) throw Error('Order changed');
        Object.assign(target,patch);
        if (!writeJsonFile('orders.json',latest)) throw Error('Failed to persist shipment');
      }
      return result;
    };
    const result = db?.isConfigured && changing ? await db.runInTransaction(execute) : await execute(null);
    // Retain the cancellation journal. lastCancelledShipment makes it inert
    // after commit. A new booking replaces it under the same database lock.
    if (result.patch) {
      invalidateOrders();
      memoryOrdersLastFetch = 0;
      if (supabase.isConfigured) {
        const patch = result.patch;
        if (mirror == null) [mirror] = await supabase.from('orders').select('shipping_address,updated_at').eq('order_no',id).execute();
        if (!mirror) throw Error('Shipment mirror missing');
        const update = supabase.from('orders').eq('order_no',id);
        if (mirror.updated_at) update.eq('updated_at',mirror.updated_at);
        const rows = await update.update({
          shipping_address: {...mirror.shipping_address,shippingStatus:patch.shippingStatus,
            syntheticShipment:patch.syntheticShipment,lastCancelledShipment:result.body.order.lastCancelledShipment},
          delhivery_waybill:patch.awb || null, tracking_url:patch.trackingUrl || null,
          status:patch.orderStatus.toLowerCase(), updated_at:patch.updatedAt
        });
        if (!rows?.length) throw Error('Shipment mirror unavailable');
      }
    }
    return sendJson(res,result.status,result.body);
  } catch (error) {
    console.warn('Shipment operation failed:',action,error.name,accepted ? 'Reconcile order ' + id + ' and waybill ' + accepted : '');
    return sendJson(res,502,{success:false,message:accepted
      ? 'Carrier accepted the request for AWB ' + accepted + ' but saving failed. Reconcile with Delhivery before retrying.'
      : 'Could not confirm the shipment. Check Delhivery before retrying.'});
  } finally {
    if (accepted) {
      invalidateOrders();
      memoryOrdersLastFetch = 0;
      if (cluster.isWorker && process.connected) process.send({type:'orders-updated'});
    }
    if (changing) shipmentWrites.delete(id);
  }
}

/**
 * Generates an official high-resolution printable Delhivery thermal barcode packing sticker
 */
function generatePrintablePackingSlip(order, waybill) {
  const cust = order.customer || {};
  const items = Array.isArray(order.items) ? order.items : [];
  const isCod = /\bcod\b|cash on delivery/i.test(order.paymentMethod) && order.paymentStatus !== 'Paid';
  const paymentMode = isCod ? 'COD' : 'PREPAID';
  const codAmount = isCod ? (order.total || 0) : 0;
  const pin = cust.pincode || '—';
  const orderDate = new Date(order.createdAt || Date.now()).toLocaleDateString('en-IN', {
    day: '2-digit', month: 'short', year: 'numeric'
  });

  // Generate high-contrast SVG barcode for thermal sticker printing
  const cleanWbn = String(waybill).replace(/\D/g, '');
  const bars = cleanWbn.split('').map((digit, i) => {
    const w = (parseInt(digit, 10) % 3) + 1;
    const gap = ((parseInt(digit, 10) + 1) % 2) + 1;
    return `<rect x="${i * 18 + 10}" y="0" width="${w * 3}" height="48" fill="#000" /><rect x="${i * 18 + 10 + w * 3}" y="0" width="${gap * 2}" height="48" fill="#fff" />`;
  }).join('');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Delhivery Express Shipping Label - ${escapeHtml(waybill)}</title>
  <style>
    @page { size: 100mm 150mm; margin: 0; }
    * { box-sizing: border-box; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;
      margin: 0;
      padding: 12px;
      color: #000;
      background: #fff;
      font-size: 11px;
      line-height: 1.25;
    }
    .label-box {
      width: 380px;
      max-width: 100%;
      margin: 0 auto;
      border: 2px solid #000;
      padding: 10px;
      background: #fff;
    }
    .header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      border-bottom: 2px solid #000;
      padding-bottom: 8px;
    }
    .brand-title {
      font-size: 18px;
      font-weight: 900;
      letter-spacing: 0.15em;
      text-transform: uppercase;
      margin: 0;
    }
    .carrier-title {
      font-size: 13px;
      font-weight: 800;
      color: #000;
      text-transform: uppercase;
    }
    .barcode-section {
      text-align: center;
      padding: 8px 0;
      border-bottom: 2px solid #000;
    }
    .awb-text {
      font-family: monospace;
      font-size: 15px;
      font-weight: 900;
      letter-spacing: 0.25em;
      margin-top: 4px;
    }
    .routing-banner {
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding: 8px 4px;
      border-bottom: 2px solid #000;
      background: #000;
      color: #fff;
    }
    .routing-pin {
      font-size: 22px;
      font-weight: 900;
      letter-spacing: 0.1em;
    }
    .routing-mode {
      font-size: 14px;
      font-weight: 900;
      padding: 2px 8px;
      background: #fff;
      color: #000;
      border-radius: 2px;
    }
    .address-section {
      padding: 8px 0;
      border-bottom: 1px solid #000;
    }
    .items-table {
      width: 100%;
      border-collapse: collapse;
      margin: 6px 0;
      font-size: 10px;
    }
    .items-table th, .items-table td {
      border: 1px solid #000;
      padding: 4px 6px;
      text-align: left;
    }
    .seller-section {
      font-size: 9px;
      padding-top: 6px;
      color: #333;
    }
    .no-print {
      text-align: center;
      margin-bottom: 12px;
    }
    .btn-print {
      background: #000;
      color: #fff;
      border: none;
      padding: 8px 16px;
      font-weight: 700;
      cursor: pointer;
      border-radius: 4px;
    }
    @media print {
      .no-print { display: none; }
      body { padding: 0; }
      .label-box { border: 2px solid #000; width: 100%; }
    }
  </style>
</head>
<body>
  <div class="no-print">
    <button class="btn-print" onclick="window.print()">🖨️ Print Delhivery Shipping Sticker</button>
  </div>
  <div class="label-box">
    <strong>TEST ONLY · NOT FOR DISPATCH</strong>
    <div class="header">
      <div>
        <div class="brand-title">ALLEYRICH</div>
        <div style="font-size: 9px; letter-spacing: 0.05em; text-transform: uppercase;">SD GARMENTS &bull; LUXURY STREETWEAR</div>
      </div>
      <div style="text-align: right;">
        <div class="carrier-title">DELHIVERY</div>
        <div style="font-size: 9px; font-weight: 700;">EXPRESS AIR B2C</div>
      </div>
    </div>

    <div class="barcode-section">
      <svg width="260" height="48" style="margin: 0 auto; display: block;">
        ${bars}
      </svg>
      <div class="awb-text">AWB: ${escapeHtml(waybill)}</div>
    </div>

    <div class="routing-banner">
      <div>
        <div style="font-size: 9px; text-transform: uppercase; opacity: 0.8;">DESTINATION PIN</div>
        <div class="routing-pin">${escapeHtml(pin)}</div>
      </div>
      <div class="routing-mode">${paymentMode} ${isCod ? '₹' + codAmount : 'PAID'}</div>
    </div>

    <div class="address-section">
      <div style="font-weight: 800; font-size: 12px; margin-bottom: 3px;">SHIP TO:</div>
      <div style="font-weight: 700; font-size: 13px;">${escapeHtml(cust.name || 'Valued Client')}</div>
      <div>${escapeHtml(cust.address || '')} ${escapeHtml(cust.locality || '')}</div>
      <div>${escapeHtml(cust.city || '')}, ${escapeHtml(cust.state || '')} - <strong>${escapeHtml(pin)}</strong></div>
      <div style="margin-top: 4px; font-weight: 700;">Phone: ${escapeHtml(cust.phone || 'N/A')}</div>
    </div>

    <table class="items-table">
      <thead>
        <tr>
          <th>Item / SKU</th>
          <th style="width: 40px; text-align: center;">Size</th>
          <th style="width: 30px; text-align: center;">Qty</th>
        </tr>
      </thead>
      <tbody>
        ${items.map(it => `
          <tr>
            <td>${escapeHtml(it.title || 'ALLEYRICH Apparel')}</td>
            <td style="text-align: center; font-weight: 700;">${escapeHtml(it.size || '—')}</td>
            <td style="text-align: center; font-weight: 700;">${Number(it.quantity || 1)}</td>
          </tr>
        `).join('')}
      </tbody>
    </table>

    <div style="display: flex; justify-content: space-between; border-top: 1px solid #000; padding: 4px 0; font-weight: 700;">
      <span>Order: #${escapeHtml(order.id)} (${escapeHtml(orderDate)})</span>
      <span>Total: ₹${Number(order.total || 0).toLocaleString('en-IN')}</span>
    </div>

    <div class="seller-section">
      <strong>RETURN & SHIPPED BY:</strong> ${escapeHtml(process.env.DELHIVERY_WAREHOUSE_ADDRESS || 'SD Garments, Chhibramau, Kannauj, Uttar Pradesh')} - ${escapeHtml(process.env.DELHIVERY_WAREHOUSE_PINCODE || '209721')}
    </div>
  </div>
</body>
</html>`;
}

async function handleShippingLabel(req, res, id) {
  const cleanId = String(decodeURIComponent(id || '')).replace(/\/shipping-label\/?$/, '').replace(/^\/+|\/+$/g, '').trim();
  let orders = await getAllOrders();
  let order = orders.find(o => String(o.id) === cleanId);

  if (!db?.isConfigured && !order) {
    const freshOrders = readJsonFile('orders.json', []);
    order = freshOrders.find(o => String(o.id) === cleanId);
    if (order) {
      memoryOrders = freshOrders;
      memoryOrdersLastFetch = Date.now();
      orders = freshOrders;
    }
  }

  // If id is awb-XXXX, lookup by waybill
  if (!order && cleanId.startsWith('awb-')) {
    const rawAwb = cleanId.replace('awb-', '').trim();
    order = orders.find(o => o.trackingNumber === rawAwb || o.delhiveryWaybill === rawAwb);
    if (!db?.isConfigured && !order) {
      const freshOrders = readJsonFile('orders.json', []);
      order = freshOrders.find(o => o.trackingNumber === rawAwb || o.delhiveryWaybill === rawAwb);
      if (order) {
        memoryOrders = freshOrders;
        memoryOrdersLastFetch = Date.now();
        orders = freshOrders;
      }
    }
  }

  // If still not found, check if id is a waybill directly
  if (!order) {
    order = orders.find(o => o.trackingNumber === cleanId || o.delhiveryWaybill === cleanId);
    if (!db?.isConfigured && !order) {
      const freshOrders = readJsonFile('orders.json', []);
      order = freshOrders.find(o => o.trackingNumber === cleanId || o.delhiveryWaybill === cleanId);
      if (order) {
        memoryOrders = freshOrders;
        memoryOrdersLastFetch = Date.now();
        orders = freshOrders;
      }
    }
  }

  if (order && (order.manualTracking || shipmentConflict(order) || order.paymentReview))
    return sendJson(res,409,{success:false,message:'Resolve the shipment and payment before printing a carrier label.'});
  let waybill = (order && (order.trackingNumber || order.delhiveryWaybill))
    ? String(order.trackingNumber || order.delhiveryWaybill).trim()
    : (cleanId.startsWith('awb-') ? cleanId.replace('awb-', '').trim() : (/^\d{10,}$/.test(cleanId) ? cleanId : ''));

  if (!waybill) {
    return sendJson(res, 404, { success: false, message: 'AWB tracking number not generated for this order yet' });
  }

  if (process.env.NODE_ENV === 'production' || process.env.ALLOW_SYNTHETIC_AWB !== 'true') {
    try {
      const slip = await delhivery.fetchPackingSlipBuffer(waybill);
      if (slip?.ok && Buffer.isBuffer(slip.buffer) && slip.buffer.subarray(0,5).toString() === '%PDF-') {
        const safeWaybill = String(waybill).replace(/[^a-zA-Z0-9_-]/g, '');
        res.writeHead(200, {
          'Content-Type': 'application/pdf',
          'Content-Disposition': `inline; filename="delhivery-label-${safeWaybill}.pdf"`,
          'Cache-Control': 'no-cache, no-store, must-revalidate'
        });
        return res.end(slip.buffer);
      }
      if (slip && slip.error) {
        console.warn(`Delhivery live packing slip note for ${waybill}:`, slip.error);
      }
    } catch (err) {
      console.warn(`Delhivery live packing slip note for ${waybill}:`, err.message);
    }
  }

  if (!order) {
    return sendJson(res, 404, { success: false, message: 'Delhivery packing slip not found for waybill ' + waybill });
  }

  if (process.env.NODE_ENV === 'production') {
    return sendJson(res,502,{success:false,message:'Official label unavailable. Recheck Delhivery before dispatch.'});
  }
  // A test printout must never be mistaken for a carrier label.
  const htmlSlip = generatePrintablePackingSlip(order, waybill);
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-cache, no-store, must-revalidate'
  });
  return res.end(htmlSlip);
}

async function handleCashfreeWebhook(req, res) {
  const config = getCashfreeConfig();
  if (!config) return sendJson(res, 503, { success: false, message: 'Payment webhook is not configured.' });

  let rawBody;
  try {
    rawBody = await parseRawBody(req, 1024 * 1024);
  } catch (error) {
    return sendJson(res, error.message === 'Payload too large' ? 413 : 400, { success: false, message: 'Invalid webhook payload.' });
  }

  const timestamp = String(req.headers['x-webhook-timestamp'] || '');
  const suppliedSignature = String(req.headers['x-webhook-signature'] || '');
  const timestampNumber = Number(timestamp);
  if (!/^\d+$/.test(timestamp) || !Number.isSafeInteger(timestampNumber) || Math.abs(Date.now() - timestampNumber) > 5 * 60 * 1000 || !suppliedSignature) {
    return sendJson(res, 401, { success: false, message: 'Invalid webhook signature.' });
  }

  const expectedSignature = crypto.createHmac('sha256', config.secret).update(`${timestamp}${rawBody.toString('utf8')}`).digest('base64');
  if (!constantTimeStringEquals(suppliedSignature, expectedSignature)) {
    return sendJson(res, 401, { success: false, message: 'Invalid webhook signature.' });
  }

  let event;
  try {
    event = JSON.parse(rawBody.toString('utf8'));
  } catch (_) {
    return sendJson(res, 400, { success: false, message: 'Invalid webhook JSON.' });
  }

  const {order,payment} = event?.data || {};
  if (!order?.order_id || payment?.payment_status !== 'SUCCESS')
    return sendJson(res,200,{success:true,processed:false});
  try {
    return await settleCashfree(res,String(order.order_id),payment,true);
  } catch (err) {
    console.warn('Webhook persistence failed for order',order.order_id,err.name);
    return sendJson(res,500,{success:false,message:'Payment could not be saved. Retry delivery.'});
  }
}

async function handleGenericWebhook(req, res, providerName = 'razorpay') {
  // Phase 4: Safe No-Op when Online Payments are Disabled
  if (!payments.isOnlinePaymentsEnabled()) {
    return sendJson(res, 200, {
      success: true,
      noop: true,
      message: 'Online payments are currently disabled. Webhook ignored safely.'
    });
  }

  let rawBody;
  try {
    rawBody = await parseRawBody(req, 1024 * 1024);
  } catch (error) {
    return sendJson(res, error.message === 'Payload too large' ? 413 : 400, {
      success: false,
      message: 'Invalid webhook payload.'
    });
  }

  const provider = payments.getProvider(providerName);
  const secret = process.env[`${providerName.toUpperCase()}_WEBHOOK_SECRET`] ||
                 process.env.PAYMENT_WEBHOOK_SECRET ||
                 '';
  if (!secret) {
    return sendJson(res, 503, {
      success: false,
      message: 'Payment webhook secret is not configured.'
    });
  }

  const verification = provider.verifyWebhook({
    rawBody,
    headers: req.headers,
    secret
  });

  if (!verification.valid) {
    return sendJson(res, 401, {
      success: false,
      message: verification.reason || 'Invalid webhook signature.'
    });
  }

  const evt = verification.event;
  const eventId = String(evt.eventId || hashSecret(rawBody.toString('utf8')));

  // Look up order directly from authoritative DB first before locking eventId
  const orderId = evt.orderId;
  let order = null;
  let orders = [];
  if (db && db.isConfigured && db.orders && typeof db.orders.getById === 'function') {
    try {
      order = await db.orders.getById(orderId);
    } catch (dbErr) {
      console.error('[GENERIC WEBHOOK] DB lookup failed:', dbErr.message);
      return sendJson(res, 500, { success: false, message: 'Temporary database error.' });
    }
  }
  if (!order && process.env.ALLOW_JSON_FALLBACK !== 'false') {
    const freshOrders = readJsonFile('orders.json', []);
    orders = freshOrders;
    order = freshOrders.find(o => String(o.id) === String(orderId)) || null;
  }

  if (!order) {
    return sendJson(res, 500, { success: false, message: 'Order not yet available for webhook processing.' });
  }

  if (/cashfree/i.test(order.paymentMethod)) return sendJson(res,409,{success:false,message:'This order requires Cashfree verification.'});
  // Check amount and currency against the order
  const orderTotalPaise = order.total_paise !== undefined ? Number(order.total_paise) : Math.round((Number(order.total) || 0) * 100);
  const webhookAmountPaise = Number(evt.amountPaise || 0);

  if (Math.abs(webhookAmountPaise - orderTotalPaise) > 0 || String(evt.currency || 'INR').toUpperCase() !== 'INR') {
    return sendJson(res, 400, {
      success: false,
      message: 'Webhook amount or currency does not match the order.'
    });
  }

  // Enforce Order State Machine Transition strictly (do not swallow errors or regress terminal orders)
  const currentStatus = String(order.status || (order.paymentStatus === 'Pending' ? 'payment_pending' : 'created')).toLowerCase();
  if (currentStatus === 'paid' && order.paymentStatus === 'Paid') {
    return sendJson(res, 200, { success: true, duplicate: true, orderId: order.id });
  }
  if (!orderStateMachine.canTransition(currentStatus, orderStateMachine.ORDER_STATUSES.PAID)) {
    return sendJson(res, 409, {
      success: false,
      message: `Cannot transition order ${order.id} from '${currentStatus}' to 'paid'.`
    });
  }

  // Deduplicate by event_id across Redis and memory now that order & transition are validated
  const isNew = await redis.checkWebhookIdempotency(`${providerName}:${eventId}`, 86400);
  if (!isNew) {
    return sendJson(res, 200, { success: true, duplicate: true });
  }

  try {
    await orderStateMachine.transitionOrder(order.id, currentStatus, orderStateMachine.ORDER_STATUSES.PAID, {
      readJsonFile,
      writeJsonFile
    });
  } catch (transErr) {
    await redis.cacheDel(`webhook_idempotency:${providerName}:${eventId}`).catch(() => {});
    console.error('[WEBHOOK STATE MACHINE ERROR]:', transErr.message);
    return sendJson(res, transErr.statusCode || 500, {
      success: false,
      message: transErr.message || 'Order state transition failed.'
    });
  }

  order.paymentId = evt.paymentId;
  order.paymentStatus = 'Paid';
  order.status = orderStateMachine.ORDER_STATUSES.PAID;
  order.updatedAt = new Date().toISOString();

  // Persist order & payment record in PostgreSQL (propagate failure)
  if (db && db.isConfigured) {
    try {
      if (db.orders && typeof db.orders.create === 'function') {
        await db.orders.create(order);
      }
      if (db.payments && typeof db.payments.create === 'function') {
        await db.payments.create({
          orderId: order.id,
          provider: providerName,
          providerOrderId: evt.providerOrderId || null,
          providerPaymentId: evt.paymentId || null,
          amountPaise: webhookAmountPaise,
          currency: evt.currency || 'INR',
          status: 'captured',
          rawResponse: evt.raw
        });
      }
    } catch (pErr) {
      await redis.cacheDel(`webhook_idempotency:${providerName}:${eventId}`).catch(() => {});
      console.error('[WEBHOOK DB PERSIST ERROR]:', pErr.message);
      return sendJson(res, 500, { success: false, message: 'Failed to persist payment event.' });
    }
  }

  if (process.env.ALLOW_JSON_FALLBACK !== 'false') {
    if (!orders.length) orders = readJsonFile('orders.json', []);
    const idx = orders.findIndex(o => String(o.id) === String(order.id));
    if (idx >= 0) orders[idx] = order;
    else orders.unshift(order);
    writeJsonFile('orders.json', orders);
    memoryOrders = orders;
    memoryOrdersLastFetch = Date.now();
  } else {
    invalidateOrders();
    memoryOrdersLastFetch = 0;
  }

  sendOrderConfirmationEmail(order).catch(() => {});

  return sendJson(res, 200, {
    success: true,
    processed: true,
    orderId: order.id,
    paymentId: evt.paymentId
  });
}

async function handleConfirmCodOrder(req, res) {
  const clientIp = security.getClientIp(req);
  const payload = await parseBody(req);
  const orderId = cleanText(payload.orderId || '', 60);
  const codConfirmLimit = await redis.checkRateLimit(`cod_confirm:${clientIp}:${orderId}`, 8, 600);
  if (!codConfirmLimit.allowed) {
    return sendJson(res, 429, { success: false, message: 'Too many confirmation attempts. Please try again later.' }, { 'Retry-After': String(codConfirmLimit.resetAfterSeconds) });
  }
  const code = String(payload.confirmationCode || payload.code || '').trim();
  const token = String(payload.token || '').trim();

  if (!orderId || (!code && !token)) {
    return sendJson(res, 400, { success: false, message: 'Order ID and confirmation code/token are required.' });
  }

  let orders = await getAllOrders();
  let order = orders.find(o => String(o.id) === String(orderId));
  if (!order) {
    const fresh = readJsonFile('orders.json', []);
    order = fresh.find(o => String(o.id) === String(orderId));
    if (order) orders = fresh;
  }

  if (!order) {
    return sendJson(res, 404, { success: false, message: 'Order not found.' });
  }

  if (order.cod_confirmed) {
    return sendJson(res, 200, { success: true, message: 'Order is already confirmed.', order: customerOrderView(order) });
  }

  if (order.cod_confirmation_expires_at && new Date() > new Date(order.cod_confirmation_expires_at)) {
    return sendJson(res, 410, { success: false, message: 'Confirmation code has expired. Please contact support.' });
  }

  let isValid = false;
  if (code && order.cod_confirmation_code_hash) {
    const hash = crypto.createHash('sha256').update(code).digest('hex');
    isValid = constantTimeStringEquals(hash, order.cod_confirmation_code_hash);
  } else if (token && order.cod_confirmation_token) {
    isValid = constantTimeStringEquals(token, order.cod_confirmation_token);
  }

  if (!isValid) {
    return sendJson(res, 400, { success: false, message: 'Invalid confirmation code.' });
  }

  order.cod_confirmed = true;
  order.cod_confirmed_at = new Date().toISOString();
  order.paymentStatus = 'Pending COD';
  order.updatedAt = new Date().toISOString();

  writeJsonFile('orders.json', orders);
  memoryOrders = orders;
  memoryOrdersLastFetch = Date.now();

  if (db && db.orders && typeof db.orders.create === 'function') {
    try { await db.orders.create(order); } catch (_) {}
  }

  return sendJson(res, 200, {
    success: true,
    message: 'Cash on Delivery order confirmed successfully.',
    order: customerOrderView(order)
  });
}



async function handleDeleteOrder(req, res, id) {
  const orders = await getAllOrders();
  const order = orders.find(o => String(o.id) === String(id));
  if (!order) {
    return sendJson(res, 404, { success: false, message: 'Order not found' });
  }
  if (order.paymentReview || shipmentConflict(order))
    return sendJson(res,409,{success:false,message:'Unresolved payment or carrier event. Keep this order for reconciliation.'});
  if (shipmentWrites.has(String(id)) || order.delhiveryWaybill || order.trackingNumber || order.awb) {
    return sendJson(res,409,{success:false,message:'Resolve the active shipment before deleting this order.'});
  }
  if (/cashfree/i.test(order.paymentMethod) && order.paymentStatus === 'Pending') {
    return sendJson(res,409,{success:false,message:'Resolve the payment and cancel the order before deletion.'});
  }
  if (order.inventoryReservedAt && !order.inventoryReleasedAt)
    return sendJson(res,409,{success:false,message:'Cancel the order before deleting it to return stock safely.'});
  const reauth = await security.verifyAdminTotpReauth(req, {}, `order_delete:${order.id}`, true);
  if (!reauth.authorized) {
    return sendJson(res, 403, {
      success: false,
      reauthRequired: true,
      message: reauth.message || 'TOTP re-authentication required to delete orders.'
    });
  }
  const canonicalStatus = String(order.status || '').toLowerCase();
  if (order.paymentStatus === 'Paid' || ['paid', 'fulfilled'].includes(canonicalStatus)) {
    return sendJson(res, 409, {
      success: false,
      message: 'Cannot delete a Paid or Fulfilled order. Please refund or cancel it first.'
    });
  }
  const filtered = orders.filter(o => String(o.id) !== String(id));
  if (db?.isConfigured) {
    try {
      const deleted=await db.runInTransaction(async client=>{
        const row=await db.orders.getById(id,client);
        if (!row || row.archivedAt || row.paymentReview || shipmentConflict(row) ||
            row.trackingNumber || row.delhiveryWaybill || row.awb || row.paymentStatus==='Paid' ||
            ['paid','fulfilled'].includes(row.status) || row.inventoryReservedAt && !row.inventoryReleasedAt) return false;
        // Keep the merchant reference reachable by late webhooks. A new
        // payment exception makes an archived order visible to staff again.
        if (/cashfree/i.test(row.paymentMethod)) {
          if (row.paymentStatus==='Pending') return false;
          const result=await client.query("UPDATE orders SET raw_data=COALESCE(raw_data,'{}'::jsonb)||$2::jsonb,updated_at=NOW() WHERE id=$1",
            [id,JSON.stringify({archivedAt:new Date().toISOString()})]);
          return result.rowCount===1;
        }
        return db.orders.delete(id,client);
      });
      if (!deleted) return sendJson(res,409,{success:false,message:'Order changed. Refresh before deleting.'});
    } catch {
      return sendJson(res,503,{success:false,message:'Order deletion failed. Refresh and retry.'});
    }
    invalidateOrders();
    memoryOrdersLastFetch=0;
    if (cluster.isWorker && process.connected) process.send({type:'orders-updated'});
  } else if (!writeJsonFile('orders.json',filtered)) {
    return sendJson(res,500,{success:false,message:'Unable to delete order.'});
  }
  await deleteOrderFromSupabase(id);

  if (typeof security.logAuditAsync === 'function') {
    security.logAuditAsync({
      adminUsername: 'admin',
      ipAddress: security.getClientIp(req),
      action: 'order_delete',
      targetType: 'order',
      targetId: order.id,
      details: {
        previousStatus: order.status || order.orderStatus,
        paymentStatus: order.paymentStatus,
        total: order.total
      }
    }).catch(() => {});
  }

  return sendJson(res, 200, { success: true, message: 'Order deleted' });
}

async function appHandler(req, res) {
  try {
    const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    let pathname = '/';
    try {
      pathname = decodeURIComponent(parsedUrl.pathname);
    } catch (_) {
      return sendJson(res, 400, { success: false, message: 'Malformed URL encoding.' });
    }
    applyCors(req, res);

  // Inject Global Defense-in-Depth HTTP Security Headers
  const isStore3dViewer = pathname.startsWith('/sd-garments-3d/');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', isStore3dViewer ? 'SAMEORIGIN' : 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(self)');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
  if (process.env.NODE_ENV === 'production' || req.headers['x-forwarded-proto'] === 'https') {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains; preload');
  }

  // Phase 3: Content-Security-Policy (CSP)
  const cspDirectives = [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://prod.spline.design https://unpkg.com https://cdn.jsdelivr.net https://checkout.razorpay.com https://sdk.cashfree.com https://challenges.cloudflare.com https://static.cloudflareinsights.com",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com data:",
    "img-src 'self' data: blob: https:",
    "media-src 'self' blob: data: https:",
    "connect-src 'self' https://prod.spline.design https://*.spline.design https://api.razorpay.com https://checkout.razorpay.com https://api.cashfree.com https://sandbox.cashfree.com https://payments.cashfree.com https://sdk.cashfree.com https://challenges.cloudflare.com https://cloudflareinsights.com https://*.supabase.co https://*.delhivery.com",
    "worker-src 'self' blob:",
    "child-src 'self' blob:",
    "frame-src 'self' https://api.razorpay.com https://checkout.razorpay.com https://api.cashfree.com https://sandbox.cashfree.com https://payments.cashfree.com https://sdk.cashfree.com https://challenges.cloudflare.com",
    isStore3dViewer ? "frame-ancestors 'self'" : "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self' https://checkout.razorpay.com https://api.cashfree.com https://sandbox.cashfree.com https://payments.cashfree.com",
    "report-uri /csp-report"
  ].join('; ');

  const cspHeaderName = process.env.CSP_ENFORCE === 'false' ? 'Content-Security-Policy-Report-Only' : 'Content-Security-Policy';
  res.setHeader(cspHeaderName, cspDirectives);

  // Administrative Route Protection Header
  if (/^\/(admin|account|checkout|order-success|login)(\.html)?(\/|$)|^\/(api|data)(\/|$)/i.test(pathname)) {
    res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive, nosnippet');
  }

    // Handle OPTIONS for CORS
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-admin-key, x-admin-token, Idempotency-Key'
    });
    return res.end();
  }

  // Phase 2 CSRF Protection Guard for State-Changing Requests (POST, PUT, DELETE, PATCH)
  const csrfCheck = security.verifyCsrf(req);
  if (!csrfCheck.valid) {
    return sendJson(res, 403, { success: false, message: csrfCheck.message });
  }

  // Phase 3: Content-Security-Policy Violation Reporting Endpoint
  if (pathname === '/csp-report' && req.method === 'POST') {
    const cspLimit = await redis.checkRateLimit(`csp_report:${security.getClientIp(req)}`, 30, 60);
    if (!cspLimit.allowed) {
      res.writeHead(429, { 'Retry-After': String(cspLimit.resetAfterSeconds || 60) });
      return res.end();
    }
    const reportBody = await parseBody(req).catch(() => ({}));
    if (process.env.DEBUG_CSP === 'true' || (process.env.NODE_ENV !== 'production' && reportBody['csp-report'])) {
      console.warn('[CSP REPORT VIOLATION]:', JSON.stringify(reportBody));
    }
    res.writeHead(204);
    return res.end();
  }

  // -------------------------------------------------------------
  // Shield Hidden Files, Root Source Files & Private Data Archives
  // -------------------------------------------------------------
  const normalizedPath = path.normalize(pathname).replace(/\\/g, '/');
  
  // Retire imported portfolio media, including links from older saved bags.
  if (/^\/images\/photo_\d+\.webp$/i.test(normalizedPath)) {
    res.writeHead(302, {Location:'/assets/photo-pending.svg','Cache-Control':'no-store'});
    return res.end();
  }
  if (/^\/images\/projects\.json$/i.test(normalizedPath)) {
    res.writeHead(404);
    return res.end();
  }

  // Public RFC 9116 security contact file
  if (normalizedPath === '/.well-known/security.txt' && (req.method === 'GET' || req.method === 'HEAD')) {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=86400' });
    if (req.method === 'HEAD') return res.end();
    return res.end('Contact: https://alleyrich.com/contact\nCanonical: https://alleyrich.com/.well-known/security.txt\nPreferred-Languages: en\nExpires: 2027-12-30T00:00:00.000Z\n');
  }

  // 1. Block dotfiles (.env, .git, .system_generated, etc.) and directory traversal
  if (pathname.includes('\\') || pathname.includes(':') || pathname.includes('\0') || pathname.split('/').some(part => part.startsWith('.'))) {
    return sendJson(res, 403, { success: false, message: 'Forbidden: Access to hidden system files is prohibited.' });
  }

  // Never expose server-side modules, migration scripts, dependency trees or
  // database schema files through the static-file fallback.
  const privateStaticPrefixes = ['/lib/', '/scripts/', '/supabase/', '/node_modules/', '/.git/', '/migrations/', '/tests/', '/artifacts/', '/tmp/'];
  if (privateStaticPrefixes.some(prefix => normalizedPath.toLowerCase().startsWith(prefix))) {
    return sendJson(res, 404, { success: false, message: 'Not found' });
  }

  // 2. Block direct root server source files (.js, .json, .lock, .md, .yml, .sql, Dockerfile, etc.)
  const isDirectRootFile = normalizedPath.lastIndexOf('/') === 0;
  const blockedRootExtensions = ['.js', '.json', '.lock', '.yml', '.yaml', '.md', '.sh', '.bat', '.ps1', '.sql', '.env'];
  const blockedRootBasenames = ['dockerfile', '.dockerignore', '.gitignore', 'caddyfile'];
  const rootBase = path.basename(normalizedPath).toLowerCase();
  if (isDirectRootFile && (blockedRootBasenames.includes(rootBase) || blockedRootExtensions.includes(path.extname(normalizedPath).toLowerCase()))) {
    if (normalizedPath !== '/cart.js' && normalizedPath !== '/cart.json') {
      return sendJson(res, 403, { success: false, message: 'Forbidden: Direct access to server source files is prohibited.' });
    }
  }

  // 3. Block unauthorized direct access to /data/ directory (except public products & collections catalog)
  if (normalizedPath.startsWith('/data/')) {
    if (normalizedPath !== '/data/products.json' && normalizedPath !== '/data/collections.json') {
      if (!await isAdminAuthorizedAsync(req, parsedUrl)) {
        return sendJson(res, 401, { success: false, message: 'Unauthorized: Administrator privileges required to access internal data archives.' });
      }
    }
  }

  // -------------------------------------------------------------
  // SEO Routes: robots.txt & dynamic sitemap.xml
  // -------------------------------------------------------------
  if (pathname === '/contact/whatsapp' && (req.method === 'GET' || req.method === 'HEAD')) {
    const settings = readJsonFile('settings.json', {});
    const number = String(settings.supportWhatsApp || settings.supportPhone || '').replace(/[\s()+-]/g, '');
    if (!/^[1-9]\d{7,14}$/.test(number)) {
      return sendJson(res, 503, { success: false, message: 'WhatsApp support is currently unavailable.' });
    }
    const destination = new URL('https://wa.me/' + number);
    const message = parsedUrl.searchParams.get('text');
    if (message) destination.searchParams.set('text', message.slice(0, 2000));
    res.writeHead(302, { Location: destination.href, 'Cache-Control': 'no-store' });
    return res.end();
  }

  if (pathname === '/robots.txt') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end(`User-agent: *\nAllow: /\nAllow: /collections/\nAllow: /products/\nAllow: /pages/\n\nSitemap: https://alleyrich.com/sitemap.xml\n`);
  }

  if (pathname === '/sitemap.xml') {
    const sitemapPath = path.join(PUBLIC_DIR, 'sitemap.xml');
    if (fs.existsSync(sitemapPath)) {
      res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8' });
      return fs.createReadStream(sitemapPath).pipe(res);
    }
  }

  // -------------------------------------------------------------
  // Keep-Alive & Health Check (Vercel + Supabase Never-Sleep)
  // -------------------------------------------------------------
  if (pathname === '/api/health' || pathname === '/api/ping' || pathname === '/health') {
    if (db?.isConfigured && db.schemaReady===false) return sendJson(res,503,{success:false,message:'Database schema is not ready.'});
    const healthLimit = await redis.checkRateLimit(`health:${security.getClientIp(req)}`, 30, 60);
    if (!healthLimit.allowed) return sendJson(res, 429, { success: false, message: 'Too many health checks.' }, { 'Retry-After': String(healthLimit.resetAfterSeconds) });
    let supabaseStatus = 'disconnected';
    if (supabase.isConfigured) {
      try {
        const response = await fetch(`${supabase.SUPABASE_URL}/rest/v1/products?select=id&limit=1`, {
          signal: AbortSignal.timeout(2000),
          headers: {
            apikey: supabase.SUPABASE_SERVICE_KEY || supabase.SUPABASE_ANON_KEY,
            Authorization: `Bearer ${supabase.SUPABASE_SERVICE_KEY || supabase.SUPABASE_ANON_KEY}`
          }
        });
        supabaseStatus = response.ok ? 'active' : 'error';
      } catch (e) {
        supabaseStatus = 'error';
      }
    }
    let postgresStatus = 'disconnected';
    if (db && db.isConfigured && db.pool) {
      try {
        await Promise.race([
          db.query('SELECT 1 AS ok;'),
          new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 2000))
        ]);
        postgresStatus = 'connected';
      } catch (e) {
        postgresStatus = 'error';
      }
    }
    const redisConnected = redis.isRedisAvailable();
    const redisExpected = Boolean(process.env.REDIS_URL || process.env.REDIS_HOST);
    const healthy = postgresStatus !== 'error' && supabaseStatus !== 'error' && (!redisExpected || redisConnected);
    res.setHeader('Cache-Control', 'no-store');
    return sendJson(res, healthy ? 200 : 503, {
      status: healthy ? 'ok' : 'degraded',
      service: 'SD-garments',
      postgres: postgresStatus,
      supabase: supabaseStatus,
      redis: redisConnected ? 'connected' : 'fallback',
      uptimeSeconds: Math.floor(process.uptime()),
      timestamp: new Date().toISOString()
    });
  }

  // -------------------------------------------------------------
  // Admin Portal Page Route (/admin, /admin/*, /allyrich-hq, /admin-panel, etc.)
  // -------------------------------------------------------------
  const normAdminPath = normalizedPath.toLowerCase();
  if ((normAdminPath.startsWith('/admin') && !normAdminPath.startsWith('/api/admin')) ||
      (normAdminPath.startsWith('/allyrich-hq') && !normAdminPath.startsWith('/api/allyrich-hq')) ||
      normAdminPath === '/admin.html' || normAdminPath === '/admin-panel' || normAdminPath === '/admin-login' || normAdminPath === '/admin-portal') {
    const clientIp = security.getClientIp(req);
    if (!security.isAdminIpAllowed(clientIp)) {
      return sendJson(res, 403, { success: false, message: 'Access denied: IP address not authorized in administrator allowlist.' });
    }
    const cfCheck = typeof security.verifyCfAccessAsync === 'function'
    ? await security.verifyCfAccessAsync(req)
    : security.verifyCfAccess(req);
    if (!cfCheck.valid) {
      return sendJson(res, 403, { success: false, message: `Access denied: ${cfCheck.message}` });
    }
    res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive, nosnippet');
    return serveCachedHtml(req, res, path.join(PUBLIC_DIR, 'admin.html'));
  }

  // -------------------------------------------------------------
  // Data JSON Endpoints (Intercepted to serve live in-memory & Supabase state)
  // -------------------------------------------------------------
  // -------------------------------------------------------------
  if (pathname === '/data/products.json') {
    const products = await getAllProducts();
    return sendJson(res, 200, { products:products.map(displayProduct) }, {}, req);
  }

  if (pathname === '/data/orders.json') {
    if (!await isAdminAuthorizedAsync(req, parsedUrl)) {
      return sendJson(res, 401, { success: false, message: 'Unauthorized: Administrator authentication required to view raw orders archive.' });
    }
    const ords = await getAllOrders();
    return sendJson(res, 200, ords);
  }

  // -------------------------------------------------------------
  // Delhivery Live Pincode Serviceability Check
  if (pathname === '/api/shipping/pincode-check' && req.method === 'GET') {
    const pincodeLimit = security.checkRateLimit(`pincode:${security.getClientIp(req)}`, 30, 60);
    if (!pincodeLimit.allowed) return sendJson(res, 429, { success: false, message: 'Too many pincode checks.' }, { 'Retry-After': String(pincodeLimit.resetAfterSeconds) });
    const pin = parsedUrl.searchParams?.get('pin') || parsedUrl.searchParams?.get('pincode') || (parsedUrl.query && parsedUrl.query.pin);
    const result = await delhivery.checkPincodeServiceability(pin);
    const pinStatus = result.serviceable ? 200 : (result.mode === 'api_error' ? 503 : 400);
    return sendJson(res, pinStatus, { success: Boolean(result.serviceable), ...result });
  }

  // Storefront & Public REST APIs for Products & Orders
  // -------------------------------------------------------------
  if (pathname === '/api/reviews' && req.method === 'POST') {
    const identity = await getAuthenticatedIdentity(req);
    if (!identity) return sendJson(res,401,{message:'Please sign in before posting a review.'});
    const limit = await redis.checkRateLimit('review:'+identity.id, 6, 3600);
    if (!limit.allowed) return sendJson(res,429,{message:'Please wait before posting another review.'});
    return await createReview(req,res,identity);
  }
  if (pathname.startsWith('/api/published-reviews/') && req.method === 'GET') {
    const key = pathname.slice('/api/published-reviews/'.length);
    return reviewPhotos.serve(res,readJsonFile('reviews.json',[]).find(r => r.photoKey === key && reviewPhotos.published(r)));
  }
  if (pathname === '/api/published-reviews' && req.method === 'GET') {
    const id = parsedUrl.searchParams.get('productId');
    const currentTitles=new Map((await getAllProducts()).map(p=>[String(p.id),p.title]));
    const reviews = readJsonFile('reviews.json', []).filter(r =>
      reviewPhotos.published(r) && (!id || String(r.productId) === id)
    ).map(({id,rating,comment,productId,productTitle,photoKey}) => ({
      id,rating,comment,productTitle:currentTitles.get(String(productId)) || (productTitle+' (archived)'),photo:photoKey ? '/api/published-reviews/'+photoKey : null
    }));
    return sendJson(res,200,{reviews},{'Cache-Control':'no-store'});
  }
  if (pathname === '/api/products' || pathname.startsWith('/api/products/')) {
    const prodId = pathname.replace('/api/products', '').replace(/^\//, '');
    if (req.method === 'GET' && !prodId) {
      return await handleGetProducts(req, res, parsedUrl);
    }
    if (req.method === 'GET' && prodId) {
      return await handleGetSingleProduct(req, res, prodId);
    }
  // Catalog mutation requires admin authorization
    if ((req.method === 'POST' || req.method === 'PUT' || req.method === 'DELETE')) {
      if (!await isAdminAuthorizedAsync(req, parsedUrl)) {
        return sendJson(res, 401, { success: false, message: 'Unauthorized: Administrator privileges required to modify catalog products.' });
      }
    }
    if (req.method === 'POST' && !prodId) {
      return await changeProduct(req, res, handleCreateProduct);
    }
    if (req.method === 'PUT' && prodId) {
      return await changeProduct(req, res, handleUpdateProduct, prodId);
    }
    if (req.method === 'DELETE' && prodId) {
      return await changeProduct(req, res, handleDeleteProduct, prodId);
    }
  }

  // Live Public Collections & Seasonal Drops API
  if (pathname === '/api/collections' || pathname.startsWith('/api/collections/')) {
    if (req.method === 'GET') {
      const collLimit = await redis.checkRateLimit(`colls:${security.getClientIp(req)}`, 240, 60);
      if (!collLimit.allowed) return sendJson(res, 429, { success: false, message: 'Too many collection requests.' }, { 'Retry-After': String(collLimit.resetAfterSeconds) });

      const query = parsedUrl.searchParams.get('search')?.toLowerCase();
      const handle=pathname.slice('/api/collections/'.length).replace(/\/$/,'');
      if (!query && !handle) {
        const cachedColls = await redis.cacheGet('alleyrich:catalog:collections:all');
        if (cachedColls) return sendJson(res, 200, cachedColls);
      }

      const cData = readJsonFile('collections.json', { collections: [] });
      const collections = cData.collections || [];
      let filtered = collections;
      if (query) {
        filtered = filtered.filter(c =>
          (c.title && c.title.toLowerCase().includes(query)) ||
          (c.handle && c.handle.toLowerCase().includes(query))
        );
      }
      const matches = require('./assets/js/catalog-match');
      const products = await getAllProducts();
      if (handle) {
        filtered=filtered.filter(c=>c.handle===handle);
        if (!filtered.length) return sendJson(res,404,{success:false,message:'Collection not found.'});
      }
      const responseData = { success: true, count: filtered.length, collections: filtered.map(c => ({
        ...c, products_count: products.filter(p => matches(p, c.handle)).length
      })) };
      if (!query && !handle) {
        await redis.cacheSet('alleyrich:catalog:collections:all', responseData, 300);
      }
      return sendJson(res, 200, responseData);
    }
  }

    // Live Public Delhivery Pincode Serviceability API
  if (pathname.startsWith('/api/shipping/pincode') || pathname === '/api/shipping/serviceability') {
    if (req.method === 'GET') {
      const pincodeLimit = await redis.checkRateLimit(`pincode:${security.getClientIp(req)}`, 30, 60);
      if (!pincodeLimit.allowed) return sendJson(res, 429, { success: false, message: 'Too many pincode checks.' }, { 'Retry-After': String(pincodeLimit.resetAfterSeconds) });
      const pinParam = pathname.startsWith('/api/shipping/pincode/') 
        ? pathname.replace('/api/shipping/pincode/', '').trim()
        : (parsedUrl.searchParams.get('pincode') || parsedUrl.searchParams.get('code') || '').trim();
      
      const result = await delhivery.checkPincodeServiceability(pinParam);
      const pinStatus = result.serviceable ? 200 : (result.mode === 'api_error' ? 503 : 400);
      return sendJson(res, pinStatus, {
        success: result.serviceable,
        ...result
      });
    }
  }

  // 1. Live Public Order Tracking API
  if (pathname === '/api/orders/track' || pathname === '/api/track-order') {
    if (req.method === 'GET') {
      return await handleTrackOrder(req, res, parsedUrl);
    }
  }

  // 2. 24/7 AI Help Assistant Chat API
  if (pathname === '/api/ai/chat' || pathname === '/api/chat') {
    if (req.method === 'POST') {
      return await handleAiChat(req, res);
    }
  }

  if (pathname === '/api/orders/confirm-cod' && req.method === 'POST') {
    return await handleConfirmCodOrder(req, res);
  }

  if (pathname === '/api/orders' || pathname.startsWith('/api/orders/')) {
    if (pathname.includes('/shipping-label') && req.method === 'GET') {
      if (!await isAdminAuthorizedAsync(req, parsedUrl)) {
        return sendJson(res, 401, { success: false, message: 'Administrator authentication required.' });
      }
      const id = pathname.replace('/api/orders/', '').replace(/\/shipping-label\/?$/, '');
      return await handleShippingLabel(req, res, id);
    }
    const orderId = pathname.replace('/api/orders', '').replace(/^\//, '');
    if (req.method === 'GET' && !orderId) {
      return await handleGetOrders(req, res, parsedUrl);
    }
    if (req.method === 'GET' && orderId) {
      return await handleGetSingleOrder(req, res, orderId);
    }
    if (req.method === 'POST' && !orderId) {
      return await handleCreateOrder(req, res, false);
    }
    // Order mutation/deletion requires admin authorization
    if (req.method === 'PUT' || req.method === 'PATCH' || req.method === 'DELETE') {
      if (!await isAdminAuthorizedAsync(req, parsedUrl)) {
        return sendJson(res, 401, { success: false, message: 'Unauthorized: Administrator privileges required to modify or delete orders.' });
      }
    }
    if ((req.method === 'PUT' || req.method === 'PATCH') && orderId) {
      return await handleUpdateOrder(req, res, orderId);
    }
    if (req.method === 'DELETE' && orderId) {
      return await handleDeleteOrder(req, res, orderId);
    }
  }

  // -------------------------------------------------------------
  // REST API Endpoints for Admin Management Portal
  // -------------------------------------------------------------
  // -------------------------------------------------------------
  // Public Admin 2FA Authentication Endpoints (Pre-auth barrier)
  // -------------------------------------------------------------
  if (pathname === '/api/admin/login' && req.method === 'POST') {
    // Fail-Closed Guard if Redis is unavailable and REDIS_AUTH_FAIL_CLOSED=true
    if (process.env.REDIS_AUTH_FAIL_CLOSED === 'true' && redis && !redis.isRedisAvailable()) {
      return sendJson(res, 503, {
        success: false,
        message: 'Administrative authentication is temporarily unavailable. Distributed state store unreachable.'
      });
    }
    const clientIp = security.getClientIp(req);

    // Phase 3: IP Allowlist Guard
    if (!security.isAdminIpAllowed(clientIp)) {
      return sendJson(res, 403, {
        success: false,
        message: 'Access denied: IP address not authorized in administrator allowlist.'
      });
    }

    // Phase 3: Cloudflare Access Verification
    const cfCheck = typeof security.verifyCfAccessAsync === 'function'
    ? await security.verifyCfAccessAsync(req)
    : security.verifyCfAccess(req);
    if (!cfCheck.valid) {
      return sendJson(res, 403, {
        success: false,
        message: `Access denied: ${cfCheck.message}`
      });
    }

    const payload = await parseBody(req);
    const username = (payload.username || '').trim();
    const password = (payload.password || '').trim();
    const totpCode = (payload.totpCode || '').trim();

    // Phase 3: Exponential Backoff Lockout Check
    if (redis && typeof redis.isAdminLockedOut === 'function') {
      const lockCheck = await redis.isAdminLockedOut(username, clientIp);
      if (lockCheck.lockedOut) {
        return sendJson(res, 429, {
          success: false,
          message: `Security Lockout: Repeated failed administrative attempts. Try again in ${lockCheck.retryAfterSeconds} seconds.`
        }, { 'Retry-After': String(lockCheck.retryAfterSeconds) });
      }
    }

    const expectedUser = process.env.ADMIN_USERNAME;
    const expectedPass = process.env.ADMIN_PASSWORD;
    const totpSecret = process.env.ADMIN_2FA_SECRET;

    if (!expectedUser || !expectedPass || !totpSecret || !process.env.ADMIN_SECRET_KEY) {
      return sendJson(res, 503, { success: false, message: 'Administrative authentication is not configured.' });
    }

    if (!constantTimeStringEquals(username, expectedUser) || !constantTimeStringEquals(password, expectedPass)) {
      if (redis && typeof redis.recordAdminLoginFailure === 'function') {
        await redis.recordAdminLoginFailure(username, clientIp);
      }
      if (typeof security.logAuditAsync === 'function') {
        security.logAuditAsync({
          adminUsername: username || 'unknown',
          ipAddress: clientIp,
          action: 'admin_login_failure',
          details: { reason: 'invalid_credentials' }
        }).catch(() => {});
      }
      return sendJson(res, 401, {
        success: false,
        message: 'Invalid administrative username or master password.'
      });
    }

    if (!totpCode) {
      return sendJson(res, 200, {
        success: false,
        require2fa: true,
        message: 'Credentials accepted. Enter your 6-digit authenticator code.'
      });
    }

    const isValidTotp = totp.verifyTotp(totpSecret, totpCode);
    if (isValidTotp) {
      const totpCodeHash = crypto.createHash('sha256').update(totpCode).digest('hex');
      const isNewTotp = await redis.recordUsedTotp(username, totpCodeHash, 90);
      if (!isNewTotp) {
        return sendJson(res, 400, {
          success: false,
          require2fa: true,
          message: 'This authenticator code has already been used. Please wait for the next 30-second token in your app.'
        });
      }
    }
    if (!isValidTotp) {
      if (redis && typeof redis.recordAdminLoginFailure === 'function') {
        await redis.recordAdminLoginFailure(username, clientIp);
      }
      if (typeof security.logAuditAsync === 'function') {
        security.logAuditAsync({
          adminUsername: username,
          ipAddress: clientIp,
          action: 'admin_login_failure',
          details: { reason: 'invalid_totp' }
        }).catch(() => {});
      }
      return sendJson(res, 400, {
        success: false,
        require2fa: true,
        message: 'Invalid or expired 6-digit code. Please check your Google Authenticator app.'
      });
    }

    // Both password and 2FA verified! Clear failure counters
    if (redis && typeof redis.clearAdminLoginFailures === 'function') {
      await redis.clearAdminLoginFailures(username, clientIp);
    }
    const session = security.createAdminSession(username);
    security.setSessionCookie(res, 'alleyrich_admin_session', session.token, 1800, true, req);

    if (typeof security.logAuditAsync === 'function') {
      security.logAuditAsync({
        adminUsername: username,
        ipAddress: clientIp,
        action: 'admin_login_success',
        details: { auth_mode: 'totp_verified' }
      }).catch(() => {});
    }

    return sendJson(res, 200, {
      success: true,
      token: session.token,
      expiresAt: session.expiresAt,
      message: 'Admin authorization successful. Vault unlocked.'
    });
  }

  if (pathname === '/api/admin/logout' && req.method === 'POST') {
    const tokens = extractAdminTokens(req);
    for (const token of tokens) {
      security.revokeAdminSession(token);
      if (redis && typeof redis.delAdminSession === 'function') {
        await redis.delAdminSession(token).catch(() => {});
      }
    }
    if (typeof security.clearSessionCookie === 'function') {
      security.clearSessionCookie(res, 'alleyrich_admin_session', req);
    }
    return sendJson(res, 200, { success: true, message: 'Logged out successfully.' });
  }

  // General Admin API Router
  if (pathname.startsWith('/api/admin/')) {
    const adminIp = security.getClientIp(req);

    // Phase 3: IP Allowlist Guard
    if (!security.isAdminIpAllowed(adminIp)) {
      return sendJson(res, 403, {
        success: false,
        message: 'Access denied: IP address not authorized in administrator allowlist.'
      });
    }

    // Phase 3: Cloudflare Access Verification
    const cfCheck = typeof security.verifyCfAccessAsync === 'function'
    ? await security.verifyCfAccessAsync(req)
    : security.verifyCfAccess(req);
    if (!cfCheck.valid) {
      return sendJson(res, 403, {
        success: false,
        message: `Access denied: ${cfCheck.message}`
      });
    }

    // 1. Enforce strict Admin Authorization across all /api/admin/* endpoints
    if (!await isAdminAuthorizedAsync(req, parsedUrl)) {
      return sendJson(res, 401, {
        success: false,
        message: 'Unauthorized: Administrator authentication required. Please pass valid x-admin-key header.'
      });
    }

    // 2. Enforce Admin API Rate Limit (120 req/min)
    const adminLimit = await redis.checkRateLimit(`admin_api:${adminIp}`, 120, 60);
    if (!adminLimit.allowed) {
      return sendJson(res, 429, {
        success: false,
        message: 'Too many administrative requests. Please slow down.'
      }, { 'Retry-After': String(adminLimit.resetAfterSeconds) });
    }

    const apiRoute = pathname.replace('/api/admin/', '');

    // Phase 3: Bulk Export Endpoint (Sensitive Action - Requires TOTP Re-Auth)
    if (apiRoute === 'orders/export' && req.method === 'GET') {
      const reauth = await security.verifyAdminTotpReauth(req, {}, 'orders_export', true);
      if (!reauth.authorized) {
        return sendJson(res, 403, {
          success: false,
          reauthRequired: true,
          message: reauth.message || 'TOTP re-authentication required for bulk order export.'
        });
      }
      const allOrders = await getAllOrders();
      const exportList = allOrders.map(o => ({
        id: o.id,
        createdAt: o.createdAt,
        total: o.total,
        total_paise: o.total_paise,
        orderStatus: o.orderStatus,
        paymentStatus: o.paymentStatus,
        paymentMethod: o.paymentMethod,
        itemsCount: (o.items || []).length
      }));
      if (typeof security.logAuditAsync === 'function') {
        security.logAuditAsync({
          adminUsername: 'admin',
          ipAddress: adminIp,
          action: 'bulk_export',
          targetType: 'orders',
          details: { record_count: exportList.length }
        }).catch(() => {});
      }
      return sendJson(res, 200, { success: true, count: exportList.length, orders: exportList });
    }

    // Phase 4: Order Reconciliation Endpoint
    if (apiRoute === 'reconciliation/run' && req.method === 'POST') {
      const payload = await parseBody(req);
      const maxAgeMinutes = Math.max(1, Math.min(1440, Number(payload.maxAgeMinutes) || 30));
      const result = await reconciliation.reconcileStuckOrders({
        mayReleasePaymentHold, cancelUnpaidReservation, releaseLocalCoupon,
        maxAgeMinutes,
        releaseInventoryFn: releaseInventory,
        getAllOrdersFn: getAllOrders,
        readJsonFileFn: readJsonFile,
        writeJsonFileFn: writeJsonFile
      });
      return sendJson(res, 200, {
        success: true,
        ...result
      });
    }

    // Phase 3: Audit Logs Query Endpoint
    if (apiRoute === 'audit-logs' && req.method === 'GET') {
      const limit = parseInt(parsedUrl.searchParams?.get('limit') || '50', 10);
      const offset = parseInt(parsedUrl.searchParams?.get('offset') || '0', 10);
      let logs = [];
      if (db && db.isConfigured && db.auditLog) {
        try {
          logs = await db.auditLog.query({ limit, offset });
        } catch (_) {}
      }
      if (logs.length === 0 && typeof security.getMemoryAuditLogs === 'function') {
        logs = security.getMemoryAuditLogs({ limit, offset });
      }
      return sendJson(res, 200, { success: true, logs });
    }

    // 1. Executive Dashboard Stats
    if (apiRoute === 'stats' && req.method === 'GET') {
      const products = await getAllProducts();
      const cData = readJsonFile('collections.json', { collections: [] });
      const orders = await getAllOrders();
      let discounts = readJsonFile('discounts.json', []);
      let customers = readJsonFile('customers.json', []);
      const reviews = readJsonFile('reviews.json', []);

      if (db && db.isConfigured) {
        try {
          const rdsCusts = await db.customers.getAll();
          if (Array.isArray(rdsCusts) && rdsCusts.length > 0) customers = rdsCusts;
        } catch (_) {}
        try {
          if (db.coupons) {
            const rdsCoupons = await db.coupons.getAll();
            if (Array.isArray(rdsCoupons)) {
              discounts = rdsCoupons.map(c => ({ ...c, isActive: c.is_active !== false }));
            }
          }
        } catch (_) {}
      }

      const collections = cData.collections || [];

      const paid = orders.map(paidOrderPaise).filter(amount => amount !== null);
      const revenuePaise = paid.reduce((sum, amount) => sum + amount, 0);
      const deliveredCount = orders.filter(o => o.orderStatus === 'Delivered').length;
      const processingCount = orders.filter(o => o.orderStatus === 'Processing' || o.orderStatus === 'Pending').length;

      const categoryCounts = {};
      products.forEach(p => {
        const cat = p.category || p.product_type || 'Streetwear';
        categoryCounts[cat] = (categoryCounts[cat] || 0) + 1;
      });

      return sendJson(res, 200, {
        success: true,
        stats: {
          totalProducts: products.length,
          totalCollections: collections.length,
          totalOrders: orders.length,
          totalCustomers: customers.length,
          totalReviews: reviews.length,
          deliveredOrders: deliveredCount,
          processingOrders: processingCount,
          paidOrders: paid.length,
          totalRevenue: revenuePaise / 100,
          averageOrderValue: paid.length ? Math.round(revenuePaise / paid.length) / 100 : 0,
          activeDiscounts: discounts.filter(d => d.isActive).length,
          categoryBreakdown: categoryCounts
        },
        recentOrders: orders.slice(0, 5)
      });
    }

    // 2. Products CRUD
    if (apiRoute.startsWith('products')) {
      const prodId = apiRoute.replace('products', '').replace(/^\//, '');
      if (req.method === 'GET' && !prodId) {
        return await handleGetProducts(req, res, parsedUrl);
      }
      if (req.method === 'GET' && prodId) {
        return await handleGetSingleProduct(req, res, prodId);
      }
      if (req.method === 'POST' && !prodId) {
        return await changeProduct(req, res, handleCreateProduct);
      }
      if (req.method === 'PUT' && prodId) {
        return await changeProduct(req, res, handleUpdateProduct, prodId);
      }
      if (req.method === 'DELETE' && prodId) {
        return await changeProduct(req, res, handleDeleteProduct, prodId);
      }
    }

    // 3. Collections API (Full CRUD)
    if (apiRoute.startsWith('collections')) {
      let cData = readJsonFile('collections.json', { collections: [] });
      let collections = cData.collections || [];

      // GET /api/admin/collections
      if (req.method === 'GET' && apiRoute === 'collections') {
        const query = parsedUrl.searchParams.get('search')?.toLowerCase();
        let filtered = collections;
        if (query) {
          filtered = filtered.filter(c =>
            c.title.toLowerCase().includes(query) ||
            c.handle.toLowerCase().includes(query)
          );
        }
        const matches = require('./assets/js/catalog-match');
        const products = await getAllProducts();
        return sendJson(res, 200, { success:true, count:filtered.length, collections:filtered.map(c => ({
          ...c, products_count:products.filter(p => matches(p,c.handle)).length
        })) });
      }

      if (!['POST','PUT','DELETE'].includes(req.method)) return sendJson(res,405,{success:false});
      const payload=req.method==='DELETE' ? {} : await parseBody(req);
      return withFileWriter('collections',res,async()=>{
        const {collections=[]}=readJsonFile('collections.json',{collections:[]});
        if (req.method === 'POST' && apiRoute === 'collections') {
          const handle = String(payload.handle || payload.title || '').trim().toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'');
          if (!handle || !String(payload.title || '').trim()) return sendJson(res,400,{success:false,message:'Enter a title and URL handle.'});
          if (Object.hasOwn(require('./assets/js/catalog-match').labels,handle) || collections.some(c => c.handle.toLowerCase() === handle))
            return sendJson(res,409,{success:false,message:'This collection URL already exists.'});
          const newCollection = {
            id: Date.now(),
            title: payload.title || 'New Streetwear Drop',
            handle,
            description: payload.description || '',
            published_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
            image: payload.image ? { src: payload.image } : { src: '/assets/photo-pending.svg' },
            products_count: Number(payload.products_count) || 0
          };
          collections.unshift(newCollection);
          if (!writeJsonFile('collections.json', { collections })) return sendJson(res,503,{success:false,message:'Storage unavailable. Changes were not saved.'});
          await redis.cacheDel('alleyrich:catalog:collections:*');
          return sendJson(res, 201, { success: true, collection: newCollection });
        }

        // PUT /api/admin/collections/:id (Update Collection)
        if (req.method === 'PUT') {
          const id = apiRoute.replace('collections/', '');
          const col = collections.find(c => String(c.id) === String(id) || c.handle === id);
          if (!col) return sendJson(res, 404, { success: false, message: 'Collection not found' });

          if (payload.title) col.title = payload.title;
          if (payload.handle !== undefined) {
            const handle=String(payload.handle || '').trim().toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'');
            if (!handle) return sendJson(res,400,{success:false,message:'Enter a URL handle.'});
            if (handle!==col.handle && (Object.hasOwn(require('./assets/js/catalog-match').labels,handle) ||
                collections.some(c=>c!==col && c.handle.toLowerCase()===handle)))
              return sendJson(res,409,{success:false,message:'This collection URL already exists.'});
            col.handle=handle;
          }
          if (payload.description !== undefined) col.description = payload.description;
          if (payload.image) col.image = { src: payload.image };
          if (payload.products_count !== undefined) col.products_count = Number(payload.products_count);
          col.updated_at = new Date().toISOString();

          if (!writeJsonFile('collections.json', { collections })) return sendJson(res,503,{success:false,message:'Storage unavailable. Changes were not saved.'});
          await redis.cacheDel('alleyrich:catalog:collections:*');
          return sendJson(res, 200, { success: true, collection: col });
        }

        // DELETE /api/admin/collections/:id (Delete Collection)
        if (req.method === 'DELETE') {
          const id = apiRoute.replace('collections/', '');
          const filtered = collections.filter(c => String(c.id) !== String(id) && c.handle !== id);
          if (filtered.length === collections.length) {
            return sendJson(res, 404, { success: false, message: 'Collection not found' });
          }
          if (!writeJsonFile('collections.json', { collections: filtered })) return sendJson(res,503,{success:false,message:'Storage unavailable. Changes were not saved.'});
          await redis.cacheDel('alleyrich:catalog:collections:*');
          return sendJson(res, 200, { success: true, message: 'Collection deleted' });
        }
      });
    }

    // 4. Orders CRUD
    if (apiRoute.startsWith('orders')) {
      if (req.method === 'GET' && /^orders\/[^/]+\/delhivery-status$/.test(apiRoute)) {
        return await handleShipment(res,apiRoute.split('/')[1],'track');
      }
      // Delhivery AWB
      if (req.method === 'POST' && apiRoute.includes('/delhivery-awb')) {
        const id = apiRoute.replace('orders/', '').replace('/delhivery-awb', '');
        return await handleShipment(res,id,'book');
      }
      // Delhivery Shipping Label PDF (Internal Authenticated Proxy)
      if (req.method === 'GET' && apiRoute.includes('/shipping-label')) {
        const id = apiRoute.replace('orders/', '').replace(/\/shipping-label\/?$/, '');
        return await handleShippingLabel(req, res, id);
      }
      // Delhivery Courier Cancellation (1-Click in Admin)
      if (req.method === 'POST' && apiRoute.includes('/delhivery-cancel')) {
        const id = apiRoute.replace('orders/', '').replace(/\/delhivery-cancel\/?$/, '');
        return await handleShipment(res,id,'cancel');
      }
      if (req.method==='POST' && /^orders\/[^/]+\/retry-receipt$/.test(apiRoute) && db?.isConfigured) {
        const id=apiRoute.split('/')[1];
        const sent=await receipts.deliver(id,true);
        return sendJson(res,sent?200:409,{success:sent,message:sent?'Confirmation sent.':'No unsent receipt available or delivery is pending.'});
      }
      if (req.method==='POST' && /^orders\/[^/]+\/resolve-missing-payment$/.test(apiRoute))
        return await resolveMissingPayment(req,res,apiRoute.split('/')[1]);
      // Cashfree verify
      if (req.method === 'POST' && apiRoute.includes('/cashfree-verify')) {
        const id = apiRoute.replace('orders/', '').replace('/cashfree-verify', '');
        return await handleCashfreeVerify(req, res, id);
      }

      const orderId = apiRoute.replace('orders', '').replace(/^\//, '');
      if (req.method === 'GET' && !orderId) {
        return await handleGetOrders(req, res, parsedUrl);
      }
      if (req.method === 'GET' && orderId) {
        return await handleGetSingleOrder(req, res, orderId);
      }
      if (req.method === 'POST' && !orderId) {
        return await handleCreateOrder(req, res, false, true);
      }
      if (req.method === 'PUT' && orderId) {
        return await handleUpdateOrder(req, res, orderId);
      }
      if (req.method === 'DELETE' && orderId) {
        return await handleDeleteOrder(req, res, orderId);
      }
    }

    // 5. Discounts CRUD
    if (apiRoute.startsWith('discounts')) {
      let discounts = readJsonFile('discounts.json', []);

      // Use the same rule set for listing, editing and checkout, including DB-only codes.
      if (db && db.isConfigured && db.coupons) {
          try {
            const rdsCoupons = await db.coupons.getAll();
            if (Array.isArray(rdsCoupons)) {
              const jsonByCode = new Map(discounts.map(d => [String(d.code || '').toUpperCase(), d]));
              discounts = rdsCoupons.map(c => {
                const match = jsonByCode.get(String(c.code || '').toUpperCase()) || {};
                return {
                  id: match.id || `dsc_${String(c.code).toLowerCase()}`,
                  code: c.code,
                  type: c.type || match.type || 'percentage',
                  value: Number(c.value ?? match.value ?? 0),
                  minOrderValue: c.min_order_paise !== undefined ? Number(c.min_order_paise) / 100 : Number(match.minOrderValue || 0),
                  maxDiscount: c.max_discount_paise !== undefined ? Number(c.max_discount_paise) / 100 : Number(match.maxDiscount || 0),
                  usageCount: Number(c.usage_count ?? match.usageCount ?? 0),
                  usageLimit: c.global_usage_limit === undefined ? (match.usageLimit ?? null) : c.global_usage_limit,
                  perUserLimit: Number(c.per_user_limit ?? match.perUserLimit ?? 1),
                  isActive: c.is_active !== false,
                  expiresAt: c.expires_at || match.expiresAt || null,
                  description: match.description || (c.type === 'shipping' ? 'Free shipping' : `${c.value}${c.type === 'fixed' ? ' off' : '% off'}`),
                  createdAt: c.created_at || match.createdAt
                };
              });
            }
          } catch {
            return sendJson(res,503,{success:false,message:'Discounts are temporarily unavailable.'});
          }
      }
      if (req.method === 'GET' && apiRoute === 'discounts') {
        return sendJson(res, 200, { success: true, discounts });
      }

      if (req.method === 'POST' && apiRoute === 'discounts') {
        const payload = await parseBody(req);
        const code = String(payload.code || '').trim().toUpperCase();
        if (payload.type === 'shipping') { payload.value = 0; payload.maxDiscount = 0; }
        if ((payload.type==='fixed' && !validSellingPrice(payload.value)) || !/^[A-Z0-9_-]{1,50}$/.test(code) || !['percentage','fixed','shipping'].includes(payload.type) ||
            !Number.isFinite(Number(payload.value)) || (payload.type !== 'shipping' && Number(payload.value) <= 0) ||
            [payload.usageLimit,payload.perUserLimit].some(n=>n!=null && (!Number.isSafeInteger(Number(n)) || Number(n)<1)) ||
            (payload.expiresAt && !Number.isFinite(Date.parse(payload.expiresAt))) ||
            (payload.type === 'percentage' && Number(payload.value) > 100) ||
            [payload.minOrderValue,payload.maxDiscount].some(n => n != null && (!Number.isFinite(Number(n)) || Number(n)<0)))
          return sendJson(res,400,{success:false,message:'Check the code, discount and order limits.'});
        if (discounts.some(d => String(d.code).trim().toUpperCase() === code) ||
            (db?.isConfigured && db.coupons && await db.coupons.get(code)))
          return sendJson(res,409,{success:false,message:'This discount code already exists.'});
        const newDiscount = {
          id: `dsc_${Date.now()}`,
          code,
          type: payload.type || 'percentage',
          value: Number(payload.value),
          minOrderValue: payload.minOrderValue !== undefined ? Number(payload.minOrderValue) : 999,
          maxDiscount: payload.maxDiscount !== undefined ? Number(payload.maxDiscount) : 500,
          usageCount: 0,
          usageLimit: payload.usageLimit ? Number(payload.usageLimit) : null,
          perUserLimit: payload.perUserLimit ? Number(payload.perUserLimit) : 1,
          isActive: payload.isActive !== false,
          expiresAt: payload.expiresAt || null,
          description: payload.description || 'Special promo discount',
          createdAt: new Date().toISOString()
        };
        discounts.unshift(newDiscount);
        if (!await persistDiscount(newDiscount,discounts))
          return sendJson(res,503,{success:false,message:'Discount storage unavailable. Refresh before retrying.'});
        return sendJson(res, 201, { success: true, discount: newDiscount });
      }

      if (req.method === 'PUT') {
        const id = apiRoute.replace('discounts/', '');
        const payload = await parseBody(req);
        const discount = discounts.find(d => String(d.id) === String(id) || String(d.code || '').toUpperCase() === id.toUpperCase());
        if (!discount) return sendJson(res, 404, { success: false, message: 'Discount not found' });

        if ((discount.type==='fixed' && payload.value!==undefined && !validSellingPrice(payload.value)) || (payload.code && String(payload.code).toUpperCase() !== discount.code) ||
            (payload.isActive !== undefined && typeof payload.isActive !== 'boolean') ||
            (payload.value !== undefined && (!Number.isFinite(Number(payload.value)) || Number(payload.value)<=0 ||
             (discount.type==='percentage' && Number(payload.value)>100))) ||
            [payload.minOrderValue,payload.maxDiscount].some(n=>n!=null && (!Number.isFinite(Number(n)) || Number(n)<0)) ||
            (payload.expiresAt && !Number.isFinite(Date.parse(payload.expiresAt))))
          return sendJson(res,400,{success:false,message:'Invalid discount update.'});
        for (const field of ['usageLimit','perUserLimit']) {
          if (!Object.hasOwn(payload,field)) continue;
          const limit=payload[field];
          if (limit===null && field==='usageLimit') {discount[field]=null;continue;}
          if (!Number.isSafeInteger(Number(limit)) || Number(limit)<1 || Number(limit)>2147483647)
            return sendJson(res,400,{success:false,message:'Enter a positive whole usage limit.'});
          discount[field]=Number(limit);
        }
        if (payload.isActive !== undefined) discount.isActive = payload.isActive;
        if (payload.value !== undefined) discount.value = Number(payload.value);
        if (payload.minOrderValue !== undefined) discount.minOrderValue = Number(payload.minOrderValue);
        if (payload.maxDiscount !== undefined) discount.maxDiscount = Number(payload.maxDiscount);
        if (payload.expiresAt !== undefined) discount.expiresAt = payload.expiresAt || null;
        if (payload.code) discount.code = payload.code.toUpperCase();
        if (!await persistDiscount(discount,discounts))
          return sendJson(res,503,{success:false,message:'Discount storage unavailable. Refresh before retrying.'});
        return sendJson(res, 200, { success: true, discount });
      }

      if (req.method === 'DELETE') {
        const id = apiRoute.replace('discounts/', '');
        const target = discounts.find(d => String(d.id) === String(id) || String(d.code || '').toUpperCase() === id.toUpperCase());
        if (!target) return sendJson(res,404,{success:false,message:'Discount not found.'});
        if (Number(target.usageCount)>0) return sendJson(res,409,{success:false,message:'This code has order history. Disable it to preserve that history.'});
        const filtered = discounts.filter(d => d !== target);
        if (db && db.isConfigured && db.coupons) {
          // A redemption may have committed since the list was read. The DELETE checks usage under lock.
          const removed = await db.coupons.delete(target.code);
          if (!removed) return sendJson(res,409,{success:false,message:'The discount changed. Refresh before trying again.'});
        }
        if (!writeJsonFile('discounts.json', filtered)) return sendJson(res,503,{success:false,message:'Discount file sync failed. Refresh to check the current status.'});
        return sendJson(res, 200, { success: true, message: 'Discount deleted' });
      }
    }

    // 6. Settings
    if (apiRoute === 'settings') {
      let settings = readJsonFile('settings.json', {});
      settings = {...settings, shippingThreshold:shippingThreshold(settings),
        tagline: settings.tagline ?? settings.brandTagline,
        supportPhone: settings.supportPhone || settings.supportWhatsApp || '',
        instagram: settings.instagram ?? settings.instagramHandle,
        announcements: settings.homeTicker ?? ['SHIPS UNDER 48 HOURS','LIMITED QUANTITIES','NO RESTOCKS']};

      if (req.method === 'GET') {
        return sendJson(res, 200, { success: true, settings });
      }

      if (req.method === 'POST') {
        const payload = await parseBody(req);
        if (payload.shippingThreshold != null && (!String(payload.shippingThreshold).trim() || !Number.isFinite(Number(payload.shippingThreshold)) || Number(payload.shippingThreshold)<0)) return sendJson(res,400,{success:false,message:'Invalid shipping threshold.'});
        if (payload.announcements !== undefined && (!Array.isArray(payload.announcements) || payload.announcements.length > 20 ||
            payload.announcements.some(v => typeof v !== 'string' || v.length > 180)))
          return sendJson(res,400,{success:false,message:'Use up to 20 announcement lines of 180 characters each.'});
        const original = readJsonFile('settings.json', {});
        const phone = String(payload.supportPhone || '').replace(/[\s()+-]/g,'');
        if (payload.supportPhone && !/^(?:91)?[6-9]\d{9}$/.test(phone))
          return sendJson(res,400,{success:false,message:'Check the Indian support phone number.'});
        if (payload.supportEmail && !isValidEmail(payload.supportEmail))
          return sendJson(res,400,{success:false,message:'Check the support email.'});
        if (payload.instagram && !/^@?[a-zA-Z0-9_.]{1,30}$/.test(payload.instagram))
          return sendJson(res,400,{success:false,message:'Enter an Instagram handle, not a URL.'});
        if (payload.flashSaleDate && (!payload.flashSaleTitle?.trim() ||
            !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(payload.flashSaleDate) ||
            !Number.isFinite(Date.parse(payload.flashSaleDate+'+05:30'))))
          return sendJson(res,400,{success:false,message:'Check the countdown title and date.'});
        settings = { ...original, ...payload };
        const normalizedPhone = value=>String(value || '').replace(/\D/g,'').slice(-10);
        if (phone && (!original.supportWhatsApp || normalizedPhone(original.supportPhone)===normalizedPhone(original.supportWhatsApp)))
          settings.supportWhatsApp = '91'+phone.slice(-10);
        if (payload.announcements) settings.homeTicker = payload.announcements;
        if (payload.shippingThreshold != null) settings.shippingThreshold = settings.freeShippingThreshold = shippingThreshold(settings);
        if (payload.tagline !== undefined) settings.brandTagline = payload.tagline;
        if (payload.instagram !== undefined) settings.instagramHandle = payload.instagram;
        if (!writeJsonFile('settings.json', settings)) return sendJson(res,503,{success:false,message:'Storage unavailable. Changes were not saved.'});
        return sendJson(res, 200, { success: true, settings });
      }
    }

    // 7. Customers API
    if (apiRoute.startsWith('customers')) {
      let customers = readJsonFile('customers.json', []);
      if (db && db.isConfigured && db.customers) {
        try {
          const rdsCusts = await db.customers.getAll();
          if (Array.isArray(rdsCusts) && rdsCusts.length > 0) {
            const byEmail = new Map();
            customers.forEach(c => { if (c.email) byEmail.set(c.email.toLowerCase(), c); });
            rdsCusts.forEach(rc => {
              if (!rc.email) return;
              const existing = byEmail.get(rc.email.toLowerCase()) || {};
              byEmail.set(rc.email.toLowerCase(), { ...existing, ...rc });
            });
            customers = Array.from(byEmail.values());
          }
        } catch (_) {}
      }

      if (req.method === 'GET' && apiRoute === 'customers') {
        const query = parsedUrl.searchParams.get('search')?.toLowerCase();
        const totals = customerOrderTotals(await getAllOrders());
        let filtered = customers.map(customer=>{
          const row = totals.get(String(customer.email || '').trim().toLowerCase());
          return {...customer,ordersCount:row?.ordersCount ?? 0,totalSpent:(row?.spentPaise ?? 0)/100};
        });
        if (query) {
          filtered = filtered.filter(c =>
            String(c.name || '').toLowerCase().includes(query) ||
            String(c.email || '').toLowerCase().includes(query) ||
            String(c.phone || '').toLowerCase().includes(query) ||
            String(c.city || '').toLowerCase().includes(query)
          );
        }
        return sendJson(res, 200, { success: true, count: filtered.length, customers: filtered.map(c => { const s = { ...c }; delete s.password; delete s.passwordHash; delete s.password_hash; return s; }) });
      }

      if (req.method === 'POST' && apiRoute === 'customers') {
        const payload = await parseBody(req);
        const email = String(payload.email || '').trim().toLowerCase();
        const name = cleanText(payload.name || '',100);
        if (!name || !isValidEmail(email))
          return sendJson(res,400,{success:false,message:'Enter the customer name and a valid email address.'});
        if (customers.some(c=>String(c.email || '').trim().toLowerCase() === email))
          return sendJson(res,409,{success:false,message:'A customer with this email already exists.'});
        const newCustomer = {
          id: 'CUST-'+crypto.randomUUID(),
          name, email,
          phone: cleanText(payload.phone || '',25),
          city: cleanText(payload.city || '',80),
          state: cleanText(payload.state || '',80),
          ordersCount: 0,
          totalSpent: 0,
          lastOrderDate: null,
          tags: Array.isArray(payload.tags) ? payload.tags : (payload.tags ? payload.tags.split(',').map(s => s.trim()) : []),
          status: payload.status || 'Active',
          wishlist: Array.isArray(payload.wishlist) ? payload.wishlist : [],
          cart: Array.isArray(payload.cart) ? payload.cart : []
        };
        if (db?.isConfigured) {
          const saved = await db.customers.upsert(newCustomer,{insertOnly:true});
          if (!saved) return sendJson(res,409,{success:false,message:'This customer already exists.'});
        }
        const local = readJsonFile('customers.json',[]);
        local.unshift(newCustomer);
        if (!writeJsonFile('customers.json',local) && !db?.isConfigured)
          return sendJson(res,503,{success:false,message:'Unable to save this customer.'});
        return sendJson(res, 201, { success: true, customer: newCustomer });
      }

      if (req.method === 'PUT') {
        const id = apiRoute.replace('customers/', '');
        const payload = await parseBody(req);
        let jsonCustomers = readJsonFile('customers.json', []);
        let customer = jsonCustomers.find(c => String(c.id) === String(id)) || customers.find(c => String(c.id) === String(id));
        if (!customer) return sendJson(res, 404, { success: false, message: 'Customer not found' });

        if (payload.name) customer.name = payload.name;
        if (payload.email && String(payload.email).trim().toLowerCase() !== String(customer.email).toLowerCase())
          return sendJson(res,409,{success:false,message:'Account email changes require verification.'});
        for (const field of ['phone','city','state']) if (typeof payload[field]==='string') customer[field]=payload[field];
        if (payload.status) customer.status = payload.status;
        if (payload.tags) customer.tags = Array.isArray(payload.tags) ? payload.tags : payload.tags.split(',').map(s => s.trim());
        if (payload.wishlist !== undefined) customer.wishlist = payload.wishlist;
        if (payload.address !== undefined) customer.address = payload.address;
        if (payload.pincode !== undefined) customer.pincode = payload.pincode;

        const idx = jsonCustomers.findIndex(c => String(c.id) === String(customer.id));
        if (idx >= 0) jsonCustomers[idx] = customer; else jsonCustomers.unshift(customer);
        if (db?.isConfigured) {
          // Directory edits must not write stale copies of credentials, bag or saved items.
          const {cart,wishlist,password_hash,passwordHash,password,...profile} = customer;
          await db.customers.upsert(profile);
          if (payload.wishlist !== undefined && customer.email) await db.customers.updateWishlist(customer.email,customer.wishlist);
          for (const field of ['phone','city','state','address','pincode','status']) {
            if (typeof payload[field]==='string') await db.query('UPDATE customers SET '+field+'=$1 WHERE id=$2',[customer[field],customer.id]);
          }
        }
        if (!writeJsonFile('customers.json',jsonCustomers)) return sendJson(res,503,{success:false,message:'Customer changes could not be saved.'});
        const view = {...customer};
        delete view.password; delete view.passwordHash; delete view.password_hash;
        return sendJson(res, 200, { success: true, customer:view });
      }

      if (req.method === 'DELETE') {
        const id = apiRoute.replace('customers/', '');
        const target = customers.find(c=>String(c.id)===id);
        if (!target) return sendJson(res,404,{success:false,message:'Customer not found.'});
        const filtered = readJsonFile('customers.json', []).filter(c=>String(c.id)!==id &&
          !(target.email && c.email?.toLowerCase()===target.email.toLowerCase()));
        if (db?.isConfigured) await db.query('DELETE FROM customers WHERE id = $1',[id]);
        if (!writeJsonFile('customers.json',filtered)) return sendJson(res,503,{success:false,message:'Customer storage unavailable.'});
        return sendJson(res, 200, { success: true, message: 'Customer deleted' });
      }
    }

    // 8. Reviews API
    if (apiRoute.startsWith('reviews')) {
      let reviews = readJsonFile('reviews.json', []);

      if (req.method === 'GET' && apiRoute === 'reviews') {
        const status = parsedUrl.searchParams.get('status');
        let filtered = reviews;
        if (status && status !== 'all') {
          filtered = filtered.filter(r => r.status.toLowerCase() === status.toLowerCase());
        }
        return sendJson(res, 200, { success: true, count: filtered.length, reviews: filtered });
      }

      if (req.method === 'POST' && apiRoute === 'reviews') return await createReview(req,res);
      if (req.method === 'GET' && apiRoute.startsWith('reviews/photo/')) {
        const key = apiRoute.slice('reviews/photo/'.length);
        return reviewPhotos.serve(res,reviews.find(r=>r.photoKey === key));
      }
      if (req.method === 'PUT' || req.method === 'DELETE') {
        const id = apiRoute.replace('reviews/', '');
        const payload = req.method === 'PUT' ? await parseBody(req) : {};
        return await withReviewWriter(res, () => {
          reviews = readJsonFile('reviews.json', []);
          const review = reviews.find(r => String(r.id) === id);
          if (!review) return sendJson(res,404,{success:false,message:'Review not found'});
          const oldKey = review.photoKey;
          const previousStatus = review.status;
          if (req.method === 'DELETE') {
            reviews = reviews.filter(r=>r!==review);
          } else {
            if (payload.status !== undefined) {
              if (!['Pending','Approved'].includes(payload.status)) return sendJson(res,400,{success:false,message:'Invalid review status'});
              review.status = payload.status;
            }
            if (payload.rating !== undefined) {
              const rating = Number(payload.rating);
              if (![1,2,3,4,5].includes(rating)) return sendJson(res,400,{success:false,message:'Invalid rating'});
              review.rating = rating;
            }
            if (payload.comment) review.comment = cleanText(payload.comment,2000);
            if (payload.photo === null) delete review.photoKey;
            else if (payload.photo !== undefined) {
              const bytes = reviewPhotos.decode(payload.photo);
              if (!bytes) return sendJson(res,400,{success:false,message:'Please choose another photo.'});
              review.photoKey = reviewPhotos.save(bytes);
            }
            // A new photo on an older review belongs at the front of the homepage reel.
            if (review.photoKey && review.status === 'Approved' &&
                (oldKey !== review.photoKey || previousStatus !== review.status)) {
              reviews.splice(reviews.indexOf(review), 1);
              reviews.unshift(review);
            }
          }
          if (!writeJsonFile('reviews.json', reviews)) {
            if (oldKey !== review.photoKey) reviewPhotos.remove(review.photoKey);
            return sendJson(res,503,{success:false,message:'Could not save the review.'});
          }
          if (req.method === 'DELETE' || oldKey !== review.photoKey) reviewPhotos.remove(oldKey);
          return sendJson(res,200,req.method === 'DELETE' ? {success:true,message:'Review deleted'} : {success:true,review});
        });
      }
    }

    // 9. Media & Upload API
    if (apiRoute === 'upload' && req.method === 'POST') {
      const payload = await parseBody(req);
      if (!payload.data) {
        return sendJson(res, 400, { success: false, message: 'No image data provided' });
      }

      let buffer;
      let extension = '.png';
      const matches = String(payload.data).match(/^data:([A-Za-z0-9-+\/]+);base64,(.+)$/);

      if (matches) {
        const mime = matches[1].toLowerCase();
        const allowedImageMimes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
        if (!allowedImageMimes.has(mime)) {
          return sendJson(res, 400, { success: false, message: 'Only PNG, JPEG, WebP and GIF images are allowed.' });
        }
        if (mime.includes('jpeg') || mime.includes('jpg')) extension = '.jpg';
        else if (mime.includes('webp')) extension = '.webp';
        else if (mime.includes('gif')) extension = '.gif';
        buffer = Buffer.from(matches[2], 'base64');
      } else {
        return sendJson(res, 400, { success: false, message: 'Image data must be a valid data URL.' });
      }
      if (!buffer.length || buffer.length > 5 * 1024 * 1024) {
        return sendJson(res, 413, { success: false, message: 'Image must be between 1 byte and 5MB.' });
      }
      // Verify actual binary magic bytes match declared image format (blocks HTML/SVG/script polyglots)
      const isPng = buffer.length >= 4 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4E && buffer[3] === 0x47;
      const isJpeg = buffer.length >= 3 && buffer[0] === 0xFF && buffer[1] === 0xD8 && buffer[2] === 0xFF;
      const isGif = buffer.length >= 4 && buffer.subarray(0, 4).toString('ascii') === 'GIF8';
      const isWebp = buffer.length >= 12 && buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP';
      if (
        (extension === '.png' && !isPng) ||
        (extension === '.jpg' && !isJpeg) ||
        (extension === '.gif' && !isGif) ||
        (extension === '.webp' && !isWebp)
      ) {
        return sendJson(res, 400, { success: false, message: 'Uploaded file contents do not match an authentic PNG, JPEG, GIF, or WebP image.' });
      }

      const rawName = (payload.filename || 'photo').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 30);
      const filename = `alleyrich_${Date.now()}_${crypto.randomBytes(5).toString("hex")}_${rawName}${extension}`;
      const uploadDir = path.join(PUBLIC_DIR, 'assets', 'uploads');
      if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });

      const savePath = path.join(uploadDir, filename);
      fs.writeFileSync(savePath, buffer);

      const fileUrl = `/assets/uploads/${filename}`;
      let cdnUrl = null;

      // If Supabase Storage is configured and it is an image, upload to product-images bucket
      if (supabase.isConfigured && !extension.includes('mp4')) {
        try {
          const mimeType = extension === '.webp' ? 'image/webp' : (extension === '.jpg' || extension === '.jpeg' ? 'image/jpeg' : (extension === '.gif' ? 'image/gif' : 'image/png'));
          const supaRes = await supabase.storage.uploadImage(buffer, filename, mimeType);
          if (supaRes.success && supaRes.publicUrl) {
            cdnUrl = supaRes.publicUrl;
          }
        } catch (supaErr) {
          console.warn('Supabase storage upload background warning:', supaErr.message);
        }
      }

      return sendJson(res, 200, {
        success: true,
        url: cdnUrl || fileUrl,
        localUrl: fileUrl,
        cdnUrl,
        filename,
        size: buffer.length
      });
    }

    // 10. Video Streaming Management API
    if (apiRoute === 'videos' && req.method === 'GET') {
      const videoDir = path.join(PUBLIC_DIR, 'assets', 'videos');
      const list = SECTION_VIDEOS.map(v => {
        const filePath = path.join(videoDir, v.name);
        let exists = false;
        let size = 0;
        let mtime = null;
        if (fs.existsSync(filePath)) {
          exists = true;
          const stat = fs.statSync(filePath);
          size = stat.size;
          mtime = stat.mtime;
        }
        return {
          name: v.name,
          title: v.title,
          section: v.section,
          res: v.res,
          path: `/assets/videos/${v.name}`,
          sizeBytes: size,
          sizeFormatted: (size / (1024 * 1024)).toFixed(2) + ' MB',
          lastModified: mtime,
          exists,
          status: exists ? 'HTTP 206 Ready' : 'File Missing'
        };
      });
      return sendJson(res, 200, { success: true, count: list.length, videos: list });
    }

    if ((apiRoute === 'videos/update' || apiRoute === 'videos/upload') && req.method === 'POST') {
      const payload = await parseBody(req);
      const rawName = payload.videoName || payload.filename;
      if (!rawName) {
        return sendJson(res, 400, { success: false, message: 'No target videoName provided' });
      }

      const cleanName = path.basename(rawName).replace(/[^a-zA-Z0-9_\.-]/g, '_');
      if (!/\.(mp4|webm)$/i.test(cleanName)) {
        return sendJson(res, 400, { success: false, message: 'Only MP4 and WebM video files are allowed.' });
      }
      const videoDir = path.join(PUBLIC_DIR, 'assets', 'videos');
      if (!fs.existsSync(videoDir)) fs.mkdirSync(videoDir, { recursive: true });

      const destPath = path.join(videoDir, cleanName);

      if (payload.data) {
        // Base64 data provided
        let buffer;
        const matches = String(payload.data).match(/^data:video\/(mp4|webm);base64,(.+)$/i);
        if (matches) {
          buffer = Buffer.from(matches[2], 'base64');
        } else {
          buffer = Buffer.from(String(payload.data), 'base64');
        }
        if (!buffer.length || buffer.length > 15 * 1024 * 1024) {
          return sendJson(res, 413, { success: false, message: 'Video file must be between 1 byte and 15MB.' });
        }
        const isMp4 = buffer.length >= 12 && buffer.subarray(4, 8).toString('ascii') === 'ftyp';
        const isWebm = buffer.length >= 4 && buffer[0] === 0x1A && buffer[1] === 0x45 && buffer[2] === 0xDF && buffer[3] === 0xA3;
        if (!isMp4 && !isWebm) {
          return sendJson(res, 400, { success: false, message: 'Uploaded binary is not a valid MP4 or WebM video.' });
        }
        fs.writeFileSync(destPath, buffer);
      } else if (payload.url) {
        const rawUrl = String(payload.url).trim();
        if (rawUrl.startsWith('http://') || rawUrl.startsWith('https://')) {
          if (!security.isSafeRemoteUrl(rawUrl)) {
            return sendJson(res, 400, {
              success: false,
              message: 'Invalid or restricted video URL. Private addresses and cloud metadata services are prohibited.'
            });
          }
          try {
            await downloadFile(rawUrl, destPath);
          } catch (dlErr) {
            return sendJson(res, 500, { success: false, message: 'Failed to download video from URL: ' + dlErr.message });
          }
          } else {
            // Local path strictly restricted to public/assets/uploads with allowed extension & magic bytes
            const uploadsDir = path.resolve(PUBLIC_DIR, 'assets', 'uploads');
            const localSrc = path.resolve(PUBLIC_DIR, `.${rawUrl.startsWith('/') ? rawUrl : `/${rawUrl}`}`);
            if (!localSrc.startsWith(uploadsDir + path.sep)) {
              return sendJson(res, 400, { success: false, message: 'Local source path must reside inside /assets/uploads/.' });
            }
            if (!/\.(mp4|webm)$/i.test(localSrc)) {
              return sendJson(res, 400, { success: false, message: 'Only .mp4 and .webm local video files are allowed.' });
            }
          if (fs.existsSync(localSrc) && fs.statSync(localSrc).isFile()) {
            const fd = fs.openSync(localSrc, 'r');
            const headerBuf = Buffer.alloc(12);
            let bytesRead = 0;
            try {
              bytesRead = fs.readSync(fd, headerBuf, 0, 12, 0);
            } finally {
              fs.closeSync(fd);
            }
            const isMp4 = bytesRead >= 12 && headerBuf.subarray(4, 8).toString('ascii') === 'ftyp';
            const isWebm = bytesRead >= 4 && headerBuf[0] === 0x1A && headerBuf[1] === 0x45 && headerBuf[2] === 0xDF && headerBuf[3] === 0xA3;
            if (!isMp4 && !isWebm) {
              return sendJson(res, 400, { success: false, message: 'Local source file is not a valid MP4 or WebM video.' });
            }
            fs.copyFileSync(localSrc, destPath);
          } else {
            return sendJson(res, 404, { success: false, message: 'Local source video not found: ' + rawUrl });
          }
        }
      } else {
        return sendJson(res, 400, { success: false, message: 'Neither video data (base64) nor video URL was provided' });
      }

      const stat = fs.statSync(destPath);
      return sendJson(res, 200, {
        success: true,
        message: `Video ${cleanName} successfully updated and replaced!`,
        video: {
          name: cleanName,
          path: `/assets/videos/${cleanName}`,
          streamUrl: `/assets/videos/${cleanName}?t=${Date.now()}`,
          sizeBytes: stat.size,
          sizeFormatted: (stat.size / (1024 * 1024)).toFixed(2) + ' MB',
          lastModified: stat.mtime
        }
      });
    }

    // 11. Admin Subscribers API
    if (apiRoute.startsWith('subscribers')) {
      // POST /api/admin/subscribers/broadcast
      if ((apiRoute === 'subscribers/broadcast' || apiRoute === 'subscribers/campaign') && req.method === 'POST') {
        const payload = await parseBody(req);
        const subject = (payload.subject || '').trim();
        const headline = (payload.headline || '').trim();
        const message = (payload.message || '').trim();
        const safeHeadline = escapeHtml(headline);
        const safeMessage = escapeHtml(message).replace(/\r?\n/g, '<br>');

        if (!subject || !message) {
          return sendJson(res, 400, { success: false, message: 'Subject and message are required for broadcast' });
        }

        const isConfirmed = payload.confirmed === true;

        // Enforce 60s cooldown on execution before consuming TOTP
        if (isConfirmed) {
          const broadcastLimit = await redis.checkRateLimit('subscribers_broadcast_cooldown', 1, 60);
          if (!broadcastLimit.allowed) {
            return sendJson(res, 429, {
              success: false,
              message: `Broadcast send-rate limit: Please wait ${broadcastLimit.resetAfterSeconds}s before sending another campaign.`
            }, { 'Retry-After': String(broadcastLimit.resetAfterSeconds) });
          }
        }

        // Enforce TOTP re-authentication
        const reauth = await security.verifyAdminTotpReauth(req, payload, 'subscribers_broadcast', isConfirmed);
        if (!reauth.authorized) {
          return sendJson(res, 403, {
            success: false,
            reauthRequired: true,
            message: reauth.message || 'TOTP re-authentication required for subscriber broadcast.'
          });
        }

        const subs = await getUnifiedSubscribers();
        const eligibleSubs = subs.filter(s =>
          s &&
          (!s.status || s.status.toLowerCase()==='active') && s.marketing_consent !== false &&
          s.subscribed !== false &&
          String(s.status || '').toLowerCase() !== 'unsubscribed'
        );
        const uniqueEmails = Array.from(new Set(
          eligibleSubs.map(s => (s.email || '').toLowerCase().trim()).filter(e => e && e.includes('@'))
        ));

        if (!isConfirmed) {
          return sendJson(res, 200, {
            success: false,
            requireConfirmation: true,
            eligibleRecipientsCount: uniqueEmails.length,
            message: `Confirmation required: This broadcast will be sent to ${uniqueEmails.length} consented subscriber(s). Pass confirmed: true to dispatch.`
          });
        }

        const hasEmailEngine = Boolean(process.env.BREVO_API_KEY || process.env.RESEND_API_KEY);
        let sentCount = 0;
        let simulatedCount = 0;
        let failedCount = 0;

        for (const email of uniqueEmails) {
          if (hasEmailEngine) {
            const delivered = await sendTransactionalEmail({
              to: email,
              subject: subject,
              htmlContent: `
                <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,sans-serif; max-width:580px; margin:0 auto; padding:32px 24px; background:#0d0d0d; color:#ffffff; border:1px solid #222222; border-radius:6px;">
                  <div style="text-align:center; padding-bottom:24px; border-bottom:1px solid #1f1f1f;">
                    <h1 style="font-size:24px; font-weight:900; letter-spacing:0.25em; text-transform:uppercase; margin:0; color:#ffffff;">ALLEYRICH</h1>
                    <p style="font-size:11px; letter-spacing:0.12em; color:#888888; margin:6px 0 0; text-transform:uppercase;">Architectural Streetwear &bull; Homegrown in India</p>
                  </div>
                  <div style="padding:28px 0;">
                    ${headline ? `<h2 style="font-size:18px; font-weight:800; color:#ffffff; letter-spacing:0.08em; text-transform:uppercase; margin:0 0 16px;">${safeHeadline}</h2>` : ''}
                    <div style="font-size:14px; line-height:1.7; color:#cccccc; margin-bottom:28px;">
                      ${safeMessage}
                    </div>
                    <div style="text-align:center; margin:30px 0;">
                      <a href="https://alleyrich.com/collections.html" style="display:inline-block; background:#ffffff; color:#000000; text-decoration:none; padding:14px 28px; font-weight:800; font-size:12px; letter-spacing:0.1em; text-transform:uppercase; border-radius:2px;">EXPLORE COLLECTION</a>
                    </div>
                  </div>
                  <div style="border-top:1px solid #1f1f1f; padding-top:20px; font-size:11px; color:#666666; text-align:center; line-height:1.6;">
                    You are receiving this communication as an exclusive member of the ALLEYRICH Inner Circle.<br>
                    &copy; ${new Date().getFullYear()} ALLEYRICH. All rights reserved.
                  </div>
                </div>
              `,
              tags: ['broadcast']
            });
            if (delivered) sentCount++;
            else failedCount++;
          } else {
            simulatedCount++;
          }
        }

        if (typeof security.logAuditAsync === 'function') {
          security.logAuditAsync({
            adminUsername: 'admin',
            ipAddress: security.getClientIp(req),
            action: 'subscribers_broadcast_send',
            targetType: 'subscriber_campaign',
            details: {
              sentCount,
              simulatedCount,
              failedCount,
              total: uniqueEmails.length,
              subject: cleanText(subject, 100)
            }
          }).catch(() => {});
        }

        console.log(`📢 [BROADCAST CAMPAIGN] Sent: ${sentCount}, Simulated: ${simulatedCount}, Failed: ${failedCount} (total ${uniqueEmails.length}).`);
        return sendJson(res, hasEmailEngine ? 200 : 200, {
          success: hasEmailEngine ? (failedCount < uniqueEmails.length || uniqueEmails.length === 0) : false,
          count: sentCount,
          sentCount,
          simulatedCount,
          failedCount,
          simulated: !hasEmailEngine,
          total: uniqueEmails.length,
          message: hasEmailEngine
            ? `Broadcast finished: ${sentCount} delivered, ${failedCount} failed out of ${uniqueEmails.length} subscriber${uniqueEmails.length === 1 ? '' : 's'}.`
            : `No email provider configured. ${simulatedCount} subscriber email(s) simulated (0 delivered).`
        });
      }

      if (req.method === 'GET') {
        const subscribers = await getUnifiedSubscribers();
        return sendJson(res, 200, { success: true, count: subscribers.length, subscribers });
      }

      if (req.method === 'DELETE') {
        const subId = apiRoute.slice('subscribers/'.length).trim();
        const current = (await getUnifiedSubscribers()).find(s=>String(s.id)===subId || (s.email && s.email.toLowerCase()===subId.toLowerCase()));
        if (!current) return sendJson(res,404,{success:false,message:'Subscriber not found.'});
        const keep = s => String(s.id)!==String(current.id) &&
          !(current.email && s.email?.toLowerCase()===current.email.toLowerCase()) && !(current.phone && s.phone===current.phone);
        const local = readJsonFile('subscribers.json',[]);
        const filtered = local.filter(keep);
        if (filtered.length !== local.length && !writeJsonFile('subscribers.json',filtered))
          return sendJson(res,503,{success:false,message:'Could not update the subscriber list.'});
        if (supabase.isConfigured && supabase.subscribers) await supabase.subscribers.delete(current.email || current.id);
        if (db?.isConfigured && !await db.subscribers.delete(current.id || subId))
          return sendJson(res,409,{success:false,message:'Subscriber list changed. Refresh and retry.'});
        return sendJson(res, 200, { success: true, message: 'Subscriber removed' });
      }
    }

    // 12. Admin Omnichannel Marketing & WhatsApp APIs
    if (apiRoute.startsWith('marketing')) {
      // GET /api/admin/marketing/recipients
      if (apiRoute === 'marketing/recipients' && req.method === 'GET') {
        const subs = await getUnifiedSubscribers();
        const customers = readJsonFile('customers.json', []);
        const orders = await getAllOrders();
        const aggregated = whatsapp.aggregateMarketingRecipients(subs, customers, orders);
        return sendJson(res, 200, {
          success: true,
          totalEmails: aggregated.totalEmails,
          totalPhones: aggregated.totalPhones,
          emails: aggregated.emails,
          phoneContacts: aggregated.phoneContacts
        });
      }

      // POST /api/admin/marketing/broadcast
      if (apiRoute === 'marketing/broadcast' && req.method === 'POST') {
        const payload = await parseBody(req);
        const channel = payload.channel || 'all'; // 'all', 'email', 'whatsapp'
        const subject = (payload.subject || '').trim();
        const headline = (payload.headline || '').trim();
        const message = (payload.message || '').trim();
        const code = (payload.code || '').trim();
        const link = (payload.link || '').trim();
        const safeHeadline = escapeHtml(headline);
        const safeMessage = escapeHtml(message).replace(/\r?\n/g, '<br>');
        const safeCode = escapeHtml(code.toUpperCase());
        const safeLink = escapeHtml(safeHttpUrl(link));

        if (!message && !subject) {
          return sendJson(res, 400, { success: false, message: 'Message content is required for campaign broadcast' });
        }

        const isConfirmed = payload.confirmed === true;

        // Phase 3: Broadcast Send-Rate Limit (Enforced on execution before consuming TOTP)
        if (isConfirmed) {
          const broadcastLimit = await redis.checkRateLimit('marketing_broadcast_cooldown', 1, 60);
          if (!broadcastLimit.allowed) {
            return sendJson(res, 429, {
              success: false,
              message: `Broadcast send-rate limit: Please wait ${broadcastLimit.resetAfterSeconds}s before sending another campaign.`
            }, { 'Retry-After': String(broadcastLimit.resetAfterSeconds) });
          }
        }

        // Phase 3: Sensitive Action TOTP Re-Auth Check
        const reauth = await security.verifyAdminTotpReauth(req, payload, 'marketing_broadcast', isConfirmed);
        if (!reauth.authorized) {
          return sendJson(res, 403, {
            success: false,
            reauthRequired: true,
            message: reauth.message || 'TOTP re-authentication required for marketing campaign broadcast.'
          });
        }

        const subs = await getUnifiedSubscribers();
        const customers = readJsonFile('customers.json', []);
        const orders = await getAllOrders();
        // Uses explicit consent per recipient & channel
        const aggregated = whatsapp.aggregateMarketingRecipients(subs, customers, orders);

        const targetCount = channel === 'email' ? aggregated.totalEmails : (channel === 'whatsapp' ? aggregated.totalPhones : (aggregated.totalEmails + aggregated.totalPhones));

        // Phase 3: Confirmation Step with Recipient Count (Preview does not consume rate limit)
        if (payload.confirmed !== true) {
          return sendJson(res, 200, {
            success: false,
            requireConfirmation: true,
            channel,
            eligibleRecipientsCount: targetCount,
            totalEmails: aggregated.totalEmails,
            totalPhones: aggregated.totalPhones,
            message: `Confirmation required: This broadcast will be delivered to ${targetCount} consented recipients. Pass confirmed: true to dispatch.`
          });
        }

        let emailSentCount = 0;
        let emailSimulatedCount = 0;
        let emailFailedCount = 0;
        let whatsappSentCount = 0;
        let whatsappSimulatedCount = 0;
        let whatsappFailedCount = 0;
        const waDispatchQueue = [];

        // 1. Dispatch Emails if channel is 'all' or 'email'
        if (channel === 'all' || channel === 'email') {
          const hasEmailEngine = Boolean(process.env.BREVO_API_KEY || process.env.RESEND_API_KEY);
          const emailSubject = subject || headline || 'New Streetwear Drop: ALLEYRICH Exclusive Access';

          for (const email of aggregated.emails) {
            if (hasEmailEngine) {
              const delivered = await sendTransactionalEmail({
                to: email,
                subject: emailSubject,
                htmlContent: `
                  <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,sans-serif; max-width:580px; margin:0 auto; padding:32px 24px; background:#0d0d0d; color:#ffffff; border:1px solid #222222; border-radius:6px;">
                    <div style="text-align:center; padding-bottom:24px; border-bottom:1px solid #1f1f1f;">
                      <h1 style="font-size:24px; font-weight:900; letter-spacing:0.25em; text-transform:uppercase; margin:0; color:#ffffff;">ALLEYRICH</h1>
                      <p style="font-size:11px; letter-spacing:0.12em; color:#888888; margin:6px 0 0; text-transform:uppercase;">Architectural Streetwear &bull; Homegrown in India</p>
                    </div>
                    <div style="padding:28px 0;">
                      ${headline ? `<h2 style="font-size:18px; font-weight:800; color:#ffffff; letter-spacing:0.08em; text-transform:uppercase; margin:0 0 16px;">${safeHeadline}</h2>` : ''}
                      <div style="font-size:14px; line-height:1.7; color:#cccccc; margin-bottom:28px;">
                      ${safeMessage}
                      </div>
                      ${code ? `<div style="background:#1a1a1a;border:1px dashed #444;padding:12px;text-align:center;font-weight:800;letter-spacing:0.1em;margin-bottom:24px;color:#fff;">USE CODE: ${safeCode}</div>` : ''}
                      <div style="text-align:center; margin:30px 0;">
                        <a href="${safeLink}" style="display:inline-block; background:#ffffff; color:#000000; text-decoration:none; padding:14px 28px; font-weight:800; font-size:12px; letter-spacing:0.1em; text-transform:uppercase; border-radius:2px;">EXPLORE COLLECTION</a>
                      </div>
                    </div>
                    <div style="border-top:1px solid #1f1f1f; padding-top:20px; font-size:11px; color:#666666; text-align:center; line-height:1.6;">
                      You are receiving this communication as an exclusive member of the ALLEYRICH Inner Circle.<br>
                      &copy; ${new Date().getFullYear()} ALLEYRICH. All rights reserved.
                    </div>
                  </div>
                `,
                tags: ['marketing-drop']
              });
              if (delivered) emailSentCount++;
              else emailFailedCount++;
            } else {
              emailSimulatedCount++;
            }
          }
        }
        // 2. Dispatch WhatsApp if channel is 'all' or 'whatsapp'
        if (channel === 'all' || channel === 'whatsapp') {
          const promoText = whatsapp.buildWhatsAppPromoMessage({
            headline: headline || subject,
            subject: subject || headline,
            message: message,
            code: code,
            link: link || 'https://alleyrich.com/collections.html',
            brandName: 'ALLEYRICH'
          });

          for (const contact of aggregated.phoneContacts) {
            const dispatchRes = await whatsapp.dispatchWhatsAppMessage(contact.phone, promoText);
            if (dispatchRes && dispatchRes.success && !dispatchRes.simulated) {
              whatsappSentCount++;
              waDispatchQueue.push({
                phone: contact.phone,
                rawPhone: contact.rawPhone,
                name: contact.name,
                source: contact.source,
                mode: dispatchRes.mode,
                waLink: dispatchRes.waLink
              });
            } else if (dispatchRes && dispatchRes.simulated) {
              whatsappSimulatedCount++;
              waDispatchQueue.push({
                phone: contact.phone,
                rawPhone: contact.rawPhone,
                name: contact.name,
                source: contact.source,
                mode: dispatchRes.mode || 'simulated',
                waLink: dispatchRes.waLink
              });
            } else {
              whatsappFailedCount++;
            }
          }
        }

        console.log(`📢 [OMNICHANNEL BROADCAST] Channel: ${channel} (Emails: ${emailSentCount} sent / ${emailSimulatedCount} simulated / ${emailFailedCount} failed; WhatsApp: ${whatsappSentCount} sent / ${whatsappSimulatedCount} simulated / ${whatsappFailedCount} failed)`);

        if (typeof security.logAuditAsync === 'function') {
          security.logAuditAsync({
            adminUsername: 'admin',
            ipAddress: security.getClientIp(req),
            action: 'broadcast_send',
            targetType: 'marketing_campaign',
            details: {
              channel,
              emailSentCount,
              emailSimulatedCount,
              emailFailedCount,
              whatsappSentCount,
              whatsappSimulatedCount,
              whatsappFailedCount,
              subject: cleanText(subject || headline, 100)
            }
          }).catch(() => {});
        }

        return sendJson(res, 200, {
          success: true,
          channel,
          emailSentCount,
          emailSimulatedCount,
          emailFailedCount,
          totalEmails: aggregated.totalEmails,
          whatsappSentCount,
          whatsappSimulatedCount,
          whatsappFailedCount,
          simulatedCount: emailSimulatedCount + whatsappSimulatedCount,
          failedCount: emailFailedCount + whatsappFailedCount,
          totalPhones: aggregated.totalPhones,
          waDispatchQueue: waDispatchQueue.slice(0, 50),
          message: `Campaign processed: ${emailSentCount} email(s) sent (${emailSimulatedCount} simulated, ${emailFailedCount} failed), ${whatsappSentCount} WhatsApp sent (${whatsappSimulatedCount} simulated, ${whatsappFailedCount} failed).`
        });
      }
    }

    return sendJson(res, 404, { success: false, message: 'API route not found' });
  }

  // -------------------------------------------------------------
  // Storefront Customer Auth & Profile APIs (Supabase + Local Dual Engine)
  // -------------------------------------------------------------
  if (pathname.startsWith('/api/auth/')) {
    const authRoute = pathname.replace('/api/auth/', '');
    let customers = readJsonFile('customers.json', []);

    // POST /api/auth/signup
    if (authRoute === 'signup' && req.method === 'POST') {
      const clientIp = security.getClientIp(req);
      const signupLimit = await redis.checkRateLimit(`signup:${clientIp}`, 5, 3600);
      if (!signupLimit.allowed) return sendJson(res, 429, { success: false, message: 'Too many registration attempts. Please try again later.' }, { 'Retry-After': String(signupLimit.resetAfterSeconds) });
      const payload = await parseBody(req);
      const turnstileCheck = await security.verifyTurnstileToken(payload.turnstileToken || req.headers['cf-turnstile-response'] || '', clientIp);
      if (!turnstileCheck.success) {
        return sendJson(res, 400, { success: false, message: turnstileCheck.message });
      }
      const email = (payload.email || '').toLowerCase().trim();
      const password = String(payload.password || '');
      const name = payload.name || 'Storefront Member';
      const phone = payload.phone || '+91 99999 00000';

      if (!email) {
        return sendJson(res, 400, { success: false, message: 'Email is required' });
      }
      if (!isValidEmail(email) || password.length < 8 || password.length > 128) {
        return sendJson(res, 400, { success: false, message: 'A valid email and password of 8-128 characters are required.' });
      }
      const passwordHash = await security.hashPassword(password);

      // Check whether email exists in local customers.json OR in Supabase
      const existing = customers.find(c => (c.email || '').toLowerCase() === email);
      let rdsUser = null;
      if (db && db.isConfigured) {
        try { rdsUser = await db.customers.getByEmail(email); } catch (e) {}
      }
      let cloudUser = null;
      if (supabase.isConfigured) {
        try {
          cloudUser = await supabase.profiles.getByEmail(email);
        } catch (e) {}
      }

      if (existing || rdsUser || cloudUser) {
        return sendJson(res, 400, {
          success: false,
          error: 'An account with this email address already exists. Please sign in with your password or Instant OTP.',
          message: 'An account with this email address already exists. Please sign in with your password or Instant OTP.'
        });
      }

      let userId = `CUST-${crypto.randomUUID()}`;
      let supabaseProfile = null;

      // 1. Supabase Auth Registration
      if (supabase.isConfigured) {
        try {
          const supaRes = await supabase.auth.signUp({
            email,
            password,
            full_name: name,
            phone
          });

          if (!supaRes.success && supaRes.message && supaRes.message.toLowerCase().includes('already')) {
            return sendJson(res, 400, { success: false, message: 'An account with this email address already exists. Please sign in with your password or Instant OTP.' });
          }

          if (supaRes.success && supaRes.user) {
            userId = supaRes.user.id;
            supabaseProfile = supaRes.user;
          }
        } catch (supaErr) {
          console.warn('Supabase auth signup notice:', supaErr.message);
        }
      }

      // 2. Local customer record sync
      let customerRecord = {
        id: userId,
        name: name,
        email: email,
        phone: phone,
        passwordHash,
        password_hash: passwordHash,
        city: payload.city || '',
        state: payload.state || '',
        address: payload.address || '',
        locality: payload.locality || '',
        pincode: payload.pincode || '',
        country: payload.country || 'India',
        ordersCount: 0,
        totalSpent: 0,
        lastOrderDate: null,
        tags: ['Storefront Member'],
        status: 'Active',
        wishlist: Array.isArray(payload.wishlist) ? payload.wishlist : [],
        cart: Array.isArray(payload.cart) ? payload.cart : []
      };
      customers.unshift(customerRecord);
      writeJsonFile('customers.json', customers);

      // Sync customer to AWS RDS PostgreSQL
      if (db && db.isConfigured) {
        try {
          await db.customers.upsert(customerRecord);
        } catch (dbErr) {
          console.warn('AWS RDS customer signup error:', dbErr.message);
        }
      }

      const safeUser = { ...customerRecord };
      delete safeUser.password;
      delete safeUser.passwordHash;
      delete safeUser.password_hash;

      const sess = await security.createCustomerSessionAsync(customerRecord.id, customerRecord.email || email, req);
      security.setSessionCookie(res, 'alleyrich_session', sess.token, 7 * 24 * 3600, false, req);
      return sendJson(res, 201, { success: true, user: safeUser, token: sess.token });
    }

    // POST /api/auth/login
    if (authRoute === 'login' && req.method === 'POST') {
      const clientIp = security.getClientIp(req);
      const loginLimit = await redis.checkRateLimit(`login_ip:${clientIp}`, 10, 300);
      if (!loginLimit.allowed) {
        return sendJson(res, 429, {
          success: false,
          message: `Too many login attempts. Please wait ${Math.ceil(loginLimit.resetAfterSeconds / 60)} minutes before trying again.`
        }, { 'Retry-After': String(loginLimit.resetAfterSeconds) });
      }

      const payload = await parseBody(req);
      const turnstileCheck = await security.verifyTurnstileToken(payload.turnstileToken || req.headers['cf-turnstile-response'] || '', clientIp);
      if (!turnstileCheck.success) {
        return sendJson(res, 400, { success: false, message: turnstileCheck.message });
      }
      const email = (payload.email || '').toLowerCase().trim();
      const password = payload.password || '';

      if (!isValidEmail(email) || String(password).length < 1 || String(password).length > 128) {
        return sendJson(res, 400, { success: false, message: 'A valid email address and password are required' });
      }

      let authedUser = null;
      let authToken = null;

      // 1. Try Supabase Auth First (if configured)
      if (supabase.isConfigured && password) {
        try {
          const supaLogin = await supabase.auth.signInWithPassword({ email, password });
          if (supaLogin.success && supaLogin.user) {
            authedUser = supaLogin.user;
            authToken = supaLogin.token;
          }
        } catch (supaErr) {
          console.warn('Supabase auth login notice:', supaErr.message);
        }
      }

      // 2. Authoritative Customer Lookup across AWS RDS PostgreSQL, customers.json, and Supabase
      let rdsCustomer = null;
      if (db && db.isConfigured) {
        try {
          rdsCustomer = await db.customers.getByEmail(email);
        } catch (e) {
          console.warn('RDS customer lookup warning:', e.message);
        }
      }

      let localCustomer = customers.find(c => (c.email || '').toLowerCase() === email);

      let cloudProfile = null;
      if (supabase.isConfigured) {
        try {
          cloudProfile = await supabase.profiles.getByEmail(email);
        } catch (e) {}
      }

      const existingAccount = rdsCustomer || localCustomer || cloudProfile;

      if (!existingAccount && !authedUser) {
        return sendJson(res, 401, {
          success: false,
          message: 'No account found with this email address. Please register or sign in with Instant OTP.'
        });
      }

      if (!authedUser) {
        const candidateHash = rdsCustomer?.password_hash || rdsCustomer?.passwordHash ||
                              localCustomer?.passwordHash || localCustomer?.password_hash ||
                              cloudProfile?.passwordHash || cloudProfile?.password_hash;
        const legacyPassword = localCustomer?.password;

        if (!candidateHash && !legacyPassword) {
          return sendJson(res, 400, {
            success: false,
            noPasswordSet: true,
            message: 'This account was created via Instant OTP and does not have a password set yet. Please sign in using Instant OTP or click "Forgot password?" to set one.'
          });
        }

        const passwordValid = candidateHash
          ? await security.verifyPassword(password, candidateHash)
          : (process.env.NODE_ENV !== 'production' && Boolean(legacyPassword && legacyPassword === password));

        if (!passwordValid) {
          return sendJson(res, 401, {
            success: false,
            message: 'Incorrect password. Please verify your credentials or click "Forgot password?" to reset it.'
          });
        }

        // Customer verified! Construct authoritative user profile
        authedUser = {
          id: rdsCustomer?.id || localCustomer?.id || cloudProfile?.id || `CUST-${Date.now()}`,
          name: rdsCustomer?.name || localCustomer?.name || cloudProfile?.name || email.split('@')[0],
          email: email,
          phone: rdsCustomer?.phone || localCustomer?.phone || cloudProfile?.phone || '',
          address: rdsCustomer?.address || localCustomer?.address || '',
          locality: rdsCustomer?.locality || localCustomer?.locality || '',
          city: rdsCustomer?.city || localCustomer?.city || 'Mumbai',
          state: rdsCustomer?.state || localCustomer?.state || 'Maharashtra',
          pincode: rdsCustomer?.pincode || localCustomer?.pincode || '',
          country: rdsCustomer?.country || localCustomer?.country || 'India',
          ordersCount: rdsCustomer?.ordersCount || localCustomer?.ordersCount || 0,
          totalSpent: rdsCustomer?.totalSpent || localCustomer?.totalSpent || 0,
          status: 'Active',
          wishlist: rdsCustomer?.wishlist || localCustomer?.wishlist || cloudProfile?.wishlist || [],
          cart: rdsCustomer?.cart || localCustomer?.cart || cloudProfile?.cart || []
        };
      } else {
        // Sync authed user with local customer
        if (!localCustomer) {
          localCustomer = {
            id: authedUser.id,
            name: authedUser.name || authedUser.full_name || 'Storefront Member',
            email: email,
            phone: authedUser.phone || '',
            passwordHash: await security.hashPassword(password),
            ordersCount: 0,
            totalSpent: 0,
            tags: ['Storefront Member', 'Supabase Verified'],
            status: 'Active',
            wishlist: [],
            cart: []
          };
          customers.unshift(localCustomer);
          writeJsonFile('customers.json', customers);
        }
        authedUser = { ...localCustomer, ...authedUser };
      }

      // Merge profile from AWS RDS PostgreSQL
      if (db && db.isConfigured && (authedUser.email || authedUser.id)) {
        try {
          const rdsProfile = await db.customers.getByEmail(email) || await db.customers.getById(authedUser.id);
          if (rdsProfile) {
            if (rdsProfile.name) authedUser.name = rdsProfile.name;
            if (rdsProfile.phone != null) authedUser.phone = rdsProfile.phone;
            if (rdsProfile.address != null) authedUser.address = rdsProfile.address;
            if (rdsProfile.locality != null) authedUser.locality = rdsProfile.locality;
            if (rdsProfile.city != null) authedUser.city = rdsProfile.city;
            if (rdsProfile.state != null) authedUser.state = rdsProfile.state;
            if (rdsProfile.pincode != null) authedUser.pincode = rdsProfile.pincode;
            if (rdsProfile.country != null) authedUser.country = rdsProfile.country;
            if (Array.isArray(rdsProfile.wishlist)) authedUser.wishlist = rdsProfile.wishlist;
            if (Array.isArray(rdsProfile.cart)) authedUser.cart = rdsProfile.cart;
          }
        } catch (e) {}
      }

      if (localCustomer) {
        Object.assign(localCustomer, authedUser);
        writeJsonFile('customers.json', customers);
      }

      const safeUser = { ...authedUser };
      delete safeUser.password;
      delete safeUser.passwordHash;
      delete safeUser.password_hash;

      const sess = await security.createCustomerSessionAsync(authedUser.id, authedUser.email || email, req);
      security.setSessionCookie(res, 'alleyrich_session', sess.token, 7 * 24 * 3600, false, req);
      return sendJson(res, 200, { success: true, user: safeUser, token: sess.token });
    }

    // POST /api/auth/send-otp and /api/auth/magic-link
    if ((authRoute === 'send-otp' || authRoute === 'magic-link') && req.method === 'POST') {
      const clientIp = security.getClientIp(req);

      // Fail-Closed Check if Redis is unavailable
      if (process.env.REDIS_AUTH_FAIL_CLOSED === 'true' && redis && !redis.isRedisAvailable()) {
        return sendJson(res, 503, {
          success: false,
          message: 'Authentication service is temporarily unavailable. Distributed state store unreachable.'
        });
      }

      const payload = await parseBody(req);
      const email = (payload.email || '').toLowerCase().trim();
      if (!isValidEmail(email)) {
        return sendJson(res, 400, { success: false, message: 'A valid email address is required' });
      }

      // Turnstile verification
      const turnstileCheck = await security.verifyTurnstileToken(payload.turnstileToken || req.headers['cf-turnstile-response'], clientIp);
      if (!turnstileCheck.success) {
        return sendJson(res, 400, { success: false, message: turnstileCheck.message });
      }

      // Enforce strict OTP dispatch cooldown & rate limits
      const cooldownCheck = await security.checkOtpSendCooldownAsync(email, clientIp);
      if (!cooldownCheck.allowed) {
        return sendJson(res, 429, { success: false, message: cooldownCheck.message }, { 'Retry-After': String(cooldownCheck.retryAfterSeconds || 60) });
      }

      // Generate secure 6-digit numeric OTP & hash at rest
      const otpCode = crypto.randomInt(100000, 1000000).toString();
      const codeHash = security.hashOtpCode(otpCode);
      const expiresAt = Date.now() + 10 * 60 * 1000;

      otpCache.set(email, {
        codeHash,
        expiresAt,
        attempts: 0
      });
      await redis.cacheSet(`otp:${email}`, { codeHash, expiresAt, attempts: 0 }, 600);
      security.recordOtpDisk(email, codeHash, expiresAt);
      security.recordOtpSent(email);

      if (db && db.events && typeof db.events.setOtp === 'function') {
        try {
          await db.events.setOtp(email, codeHash, 10 * 60 * 1000);
        } catch (_) {}
      }

      const dispatched = await sendOtpEmail(email, otpCode);

      if (!dispatched && process.env.NODE_ENV === 'production') {
        otpCache.delete(email);
        await redis.cacheDel(`otp:${email}`);
        security.deleteOtpDisk(email);
        if (db && db.events && typeof db.events.deleteOtp === 'function') await db.events.deleteOtp(email).catch(() => {});
        return sendJson(res, 503, { success: false, message: 'Verification email service is temporarily unavailable. Please try again later.' });
      }

      // Uniform response prevents email enumeration
      return sendJson(res, 200, {
        success: true,
        emailSent: dispatched,
        ...(process.env.NODE_ENV !== 'production' ? { devCode: otpCode } : {}),
        message: 'A 6-digit verification code has been dispatched to your email address.'
      });
    }

    // POST /api/auth/verify-otp
    if (authRoute === 'verify-otp' && req.method === 'POST') {
      const clientIp = security.getClientIp(req);
      const payload = await parseBody(req);
      const email = (payload.email || '').toLowerCase().trim();
      const token = String(payload.token || payload.otp || payload.code || '').replace(/\D/g, '').trim();

      if (!email || !token) {
        return sendJson(res, 400, { success: false, message: 'Email and 6-digit verification code are required' });
      }

      let verified = false;
      const now = Date.now();

      // 1. In-memory check (hash-only constant-time compare)
      const cached = otpCache.get(email);
      if (cached && now <= cached.expiresAt) {
        if (security.compareOtpCode(token, cached.codeHash)) {
          verified = true;
        }
      }

      // 2. Redis check (hash-only constant-time compare)
      if (!verified && redis) {
        try {
          const redisOtp = await redis.cacheGet(`otp:${email}`);
          if (redisOtp && now <= redisOtp.expiresAt) {
            if (security.compareOtpCode(token, redisOtp.codeHash)) {
              verified = true;
            }
          }
        } catch (_) {}
      }

      // 3. PostgreSQL RDS check (hash-only constant-time compare)
      if (!verified && db && db.events && typeof db.events.getOtp === 'function') {
        try {
          const dbOtp = await db.events.getOtp(email);
          if (dbOtp && now <= dbOtp.expiresAt) {
            if (security.compareOtpCode(token, dbOtp.codeHash || dbOtp.code)) {
              verified = true;
            }
          }
        } catch (e) {}
      }

      // 4. Shared cross-worker disk check
      if (!verified) {
        const diskOtp = security.getOtpDisk(email);
        if (diskOtp && now <= diskOtp.expiresAt) {
          if (security.compareOtpCode(token, diskOtp.codeHash)) {
            verified = true;
          }
        }
      }

      // 5. Supabase OTP check fallback
      if (!verified && supabase.isConfigured && supabase.otp) {
        try {
          const cloudOtp = await supabase.otp.get(email);
          if (cloudOtp && now <= cloudOtp.expiresAt && security.compareOtpCode(token, cloudOtp.codeHash || cloudOtp.code)) {
            verified = true;
          }
        } catch (e) {}
      }

      if (!verified && supabase.isConfigured && supabase.auth) {
        try {
          const verifyRes = await supabase.auth.verifyOtp({ email, token });
          if (verifyRes.success && verifyRes.user) {
            verified = true;
          }
        } catch (e) {}
      }

      if (verified) {
        // Record successful verification to clear failure counters
        security.recordOtpVerifyAttempt(email, clientIp, true);

        // Cleanup verified OTP across all stores so it cannot be reused
        otpCache.delete(email);
        await redis.cacheDel(`otp:${email}`).catch(() => {});
        security.deleteOtpDisk(email);
        if (db && db.events && typeof db.events.deleteOtp === 'function') {
          await db.events.deleteOtp(email).catch(() => {});
        }
        if (supabase.isConfigured && supabase.otp) {
          await supabase.otp.delete(email).catch(() => {});
        }

        let localCust = customers.find(c => (c.email || '').toLowerCase() === email);
        if (!localCust && db && db.isConfigured) {
          try {
            localCust = await db.customers.getByEmail(email);
            if (localCust) {
              customers.unshift(localCust);
              writeJsonFile('customers.json', customers);
            }
          } catch (e) {}
        }

        if (!localCust) {
          let orderName = email.split('@')[0].replace(/[._]/g, ' ');
          let orderPhone = '';
          let orderAddress = '';
          let orderLocality = '';
          let orderCity = '';
          let orderState = '';
          let orderPincode = '';
          let userOrdersCount = 0;
          let userTotalSpent = 0;
          try {
            const pastOrders = await getAllOrders();
            const matchingOrder = pastOrders.find(o => (o.customer?.email || o.email || o.guest_email || '').toLowerCase() === email);
            if (matchingOrder && matchingOrder.customer) {
              orderName = matchingOrder.customer.name || orderName;
              orderPhone = matchingOrder.customer.phone || '';
              orderAddress = matchingOrder.customer.address || '';
              orderLocality = matchingOrder.customer.locality || '';
              orderCity = matchingOrder.customer.city || '';
              orderState = matchingOrder.customer.state || '';
              orderPincode = matchingOrder.customer.pincode || '';
              userOrdersCount = 1;
              userTotalSpent = (paidOrderPaise(matchingOrder) ?? 0) / 100;
            }
          } catch (oe) {}

          localCust = {
            id: `CUST-${Date.now()}`,
            name: orderName,
            email: email,
            phone: orderPhone,
            city: orderCity,
            state: orderState,
            address: orderAddress,
            locality: orderLocality,
            pincode: orderPincode,
            country: 'India',
            ordersCount: userOrdersCount,
            totalSpent: userTotalSpent,
            tags: ['Storefront Member', '6-Digit OTP Verified'],
            status: 'Active',
            wishlist: [],
            cart: []
          };
          customers.unshift(localCust);
          writeJsonFile('customers.json', customers);
          if (db && db.isConfigured) {
            try { await db.customers.upsert(localCust); } catch (e) {}
          }
        } else if (!localCust.address || !localCust.phone) {
          try {
            const pastOrders = await getAllOrders();
            const matchingOrder = pastOrders.find(o => (o.customer?.email || o.email || o.guest_email || '').toLowerCase() === email);
            if (matchingOrder && matchingOrder.customer) {
              if (!localCust.name || localCust.name === 'Storefront Member') localCust.name = matchingOrder.customer.name || localCust.name;
              if (!localCust.phone) localCust.phone = matchingOrder.customer.phone || localCust.phone;
              if (!localCust.address) localCust.address = matchingOrder.customer.address || localCust.address;
              if (!localCust.locality) localCust.locality = matchingOrder.customer.locality || localCust.locality;
              if (!localCust.city) localCust.city = matchingOrder.customer.city || localCust.city;
              if (!localCust.state) localCust.state = matchingOrder.customer.state || localCust.state;
              if (!localCust.pincode) localCust.pincode = matchingOrder.customer.pincode || localCust.pincode;
              writeJsonFile('customers.json', customers);
              if (db && db.isConfigured) {
                try { await db.customers.upsert(localCust); } catch (e) {}
              }
            }
          } catch (oe) {}
        }

        // Full profile, wishlist, and cart hydration from AWS RDS PostgreSQL
        if (db && db.isConfigured) {
          try {
            const rdsProfile = await db.customers.getByEmail(email) || await db.customers.getById(localCust.id);
            if (rdsProfile) {
              if (rdsProfile.name && (localCust.name === 'Storefront Member' || !localCust.name)) localCust.name = rdsProfile.name;
              if (rdsProfile.phone != null) localCust.phone = rdsProfile.phone;
              if (rdsProfile.address != null) localCust.address = rdsProfile.address;
              if (rdsProfile.locality != null) localCust.locality = rdsProfile.locality;
              if (rdsProfile.city != null) localCust.city = rdsProfile.city;
              if (rdsProfile.state != null) localCust.state = rdsProfile.state;
              if (rdsProfile.pincode != null) localCust.pincode = rdsProfile.pincode;
              if (rdsProfile.country != null) localCust.country = rdsProfile.country;
              if (Array.isArray(rdsProfile.wishlist)) {
                localCust.wishlist = rdsProfile.wishlist;
              }
              if (Array.isArray(rdsProfile.cart)) {
                localCust.cart = rdsProfile.cart;
              }
            }
          } catch (e) {}
        }

        // Hydrate cart from Redis distributed cache if available
        if (!db?.isConfigured) try {
          let redisCart = await redis.getUserCart(email);
          if (redisCart === null) redisCart = await redis.getUserCart(localCust.id);
          if (redisCart !== null && Array.isArray(redisCart)) {
            localCust.cart = redisCart;
          }
        } catch (e) {}

        // Full profile hydration from Supabase PostgreSQL
        if (!db?.isConfigured && supabase.isConfigured) {
          try {
            const supaProfile = await supabase.profiles.getByEmail(email) || await supabase.profiles.get(localCust.id, email);
            if (supaProfile) {
              if (supaProfile.id && supaProfile.id.includes('-')) localCust.id = supaProfile.id;
              if (supaProfile.name) localCust.name = supaProfile.name;
              if (supaProfile.phone) localCust.phone = supaProfile.phone;
              if (supaProfile.address) localCust.address = supaProfile.address;
              if (supaProfile.locality) localCust.locality = supaProfile.locality;
              if (supaProfile.city) localCust.city = supaProfile.city;
              if (supaProfile.state) localCust.state = supaProfile.state;
              if (supaProfile.pincode) localCust.pincode = supaProfile.pincode;
              if (supaProfile.country) localCust.country = supaProfile.country;
              localCust.wishlist = Array.from(new Set([...(localCust.wishlist || []), ...(supaProfile.wishlist || [])]));
              if (Array.isArray(supaProfile.cart)) localCust.cart = supaProfile.cart;
            }
          } catch (e) {}
        }

        writeJsonFile('customers.json', customers);
        const safeUser = { ...localCust };
        delete safeUser.password;
        delete safeUser.passwordHash;
        delete safeUser.password_hash;
        const sess = await security.createCustomerSessionAsync(localCust.id, localCust.email, req);
        security.setSessionCookie(res, 'alleyrich_session', sess.token, 7 * 24 * 3600, false, req);
        return sendJson(res, 200, {
          success: true,
          message: 'Successfully verified & logged in!',
          user: safeUser,
          token: sess.token
        });
      }

      // Verification failed: increment attempts (both in-memory and shared Redis), enforce max 5 attempts lockout
      const attemptRes = security.recordOtpVerifyAttempt(email, clientIp, false);
      let redisFailLocked = false;
      try {
        const distFail = await redis.checkRateLimit(`otp_verify_fail:${email}`, 4, 900);
        if (!distFail.allowed) redisFailLocked = true;
      } catch (_) {}

      if (attemptRes.lockedOut || redisFailLocked) {
        otpCache.delete(email);
        await redis.cacheDel(`otp:${email}`);
        security.deleteOtpDisk(email);
        await redis.cacheSet(`otp_fail:${email}`, 5, 900);
        if (db && db.events && typeof db.events.deleteOtp === 'function') {
          await db.events.deleteOtp(email).catch(() => {});
        }
        if (supabase.isConfigured && supabase.otp) {
          await supabase.otp.delete(email).catch(() => {});
        }
        return sendJson(res, 429, {
          success: false,
          message: attemptRes.lockedOut ? attemptRes.message : 'Too many failed verification attempts. Code deactivated. Please request a new code.'
        }, { 'Retry-After': '900' });
      }

      return sendJson(res, 400, { success: false, message: attemptRes.message });
    }

    // POST /api/auth/forgot-password or /api/auth/send-reset-otp
    if ((authRoute === 'forgot-password' || authRoute === 'send-reset-otp') && req.method === 'POST') {
      const clientIp = security.getClientIp(req);
      const payload = await parseBody(req);
      const turnstileCheck = await security.verifyTurnstileToken(payload.turnstileToken || req.headers['cf-turnstile-response'] || '', clientIp);
      if (!turnstileCheck.success) {
        return sendJson(res, 400, { success: false, message: turnstileCheck.message });
      }
      const email = (payload.email || '').toLowerCase().trim();

      if (!isValidEmail(email)) {
        return sendJson(res, 400, { success: false, message: 'A valid email address is required' });
      }

      const resetLimit = await redis.checkRateLimit(`reset_pwd:${clientIp}`, 5, 3600);
      if (!resetLimit.allowed) {
        return sendJson(res, 429, {
          success: false,
          message: 'Too many password reset requests. Please wait a few minutes before trying again.'
        }, { 'Retry-After': String(resetLimit.resetAfterSeconds || 60) });
      }

      // Check if user exists across PostgreSQL, customers.json, or Supabase
      let userFound = false;
      if (db && db.isConfigured) {
        try {
          const rdsCust = await db.customers.getByEmail(email);
          if (rdsCust) userFound = true;
        } catch (_) {}
      }
      if (!userFound) {
        const localCust = customers.find(c => (c.email || '').toLowerCase() === email);
        if (localCust) userFound = true;
      }
      if (!userFound && supabase.isConfigured) {
        try {
          const cloudCust = await supabase.profiles.getByEmail(email);
          if (cloudCust) userFound = true;
        } catch (_) {}
      }

      if (!userFound) {
        return sendJson(res, 404, {
          success: false,
          message: 'No account found with this email address. Please verify your email or sign up.'
        });
      }

      // Generate secure 6-digit numeric reset code
      const resetCode = crypto.randomInt(100000, 1000000).toString();
      const codeHash = security.hashOtpCode(resetCode);
      const expiresAt = Date.now() + 15 * 60 * 1000; // 15 min TTL
      const resetKey = `reset:${email}`;

      otpCache.set(resetKey, { codeHash, expiresAt, attempts: 0 });
      await redis.cacheSet(`otp:${resetKey}`, { codeHash, expiresAt, attempts: 0 }, 900);
      security.recordOtpDisk(resetKey, codeHash, expiresAt);

      if (db && db.events && typeof db.events.setOtp === 'function') {
        try {
          await db.events.setOtp(resetKey, codeHash, 15 * 60 * 1000);
        } catch (_) {}
      }

      const dispatched = await sendPasswordResetEmail(email, resetCode);

      if (!dispatched && process.env.NODE_ENV === 'production') {
        otpCache.delete(resetKey);
        await redis.cacheDel(`otp:${resetKey}`).catch(() => {});
        security.deleteOtpDisk(resetKey);
        if (db && db.events && typeof db.events.deleteOtp === 'function') {
          await db.events.deleteOtp(resetKey).catch(() => {});
        }
        return sendJson(res, 503, {
          success: false,
          message: 'Password reset email service is temporarily unavailable. Please try again shortly.'
        });
      }

      return sendJson(res, 200, {
        success: true,
        emailSent: dispatched,
        ...(process.env.NODE_ENV !== 'production' ? { devCode: resetCode } : {}),
        message: 'A 6-digit password reset code has been dispatched to your email address.'
      });
    }

    // POST /api/auth/reset-password
    if (authRoute === 'reset-password' && req.method === 'POST') {
      const clientIp = security.getClientIp(req);
      const payload = await parseBody(req);
      const email = (payload.email || '').toLowerCase().trim();
      const token = String(payload.token || payload.otp || payload.code || '').replace(/\D/g, '').trim();
      const newPassword = String(payload.newPassword || payload.password || '');

      if (!isValidEmail(email) || !token) {
        return sendJson(res, 400, { success: false, message: 'Email and 6-digit verification code are required' });
      }

      if (newPassword.length < 8 || newPassword.length > 128) {
        return sendJson(res, 400, { success: false, message: 'Password must be between 8 and 128 characters' });
      }

      const resetKey = `reset:${email}`;
      let resetLocked = false;
      try {
        if (redis && await redis.cacheGet(`reset_locked:${email}`)) {
          resetLocked = true;
        }
      } catch (_) {}

      if (resetLocked) {
        return sendJson(res, 429, {
          success: false,
          message: 'Too many failed reset attempts. Code invalidated for security. Please request a new reset code.'
        }, { 'Retry-After': '900' });
      }

      let verified = false;
      const now = Date.now();

      // 1. In-memory check (strictly resetKey, hash-only constant-time compare)
      const cached = otpCache.get(resetKey);
      if (cached && now <= cached.expiresAt) {
        if (security.compareOtpCode(token, cached.codeHash)) {
          verified = true;
        }
      }

      // 2. Redis check (hash-only constant-time compare)
      if (!verified && redis) {
        try {
          const redisOtp = await redis.cacheGet(`otp:${resetKey}`);
          if (redisOtp && now <= redisOtp.expiresAt) {
            if (security.compareOtpCode(token, redisOtp.codeHash)) {
              verified = true;
            }
          }
        } catch (_) {}
      }

      // 3. PostgreSQL RDS check (hash-only constant-time compare)
      if (!verified && db && db.events && typeof db.events.getOtp === 'function') {
        try {
          const dbOtp = await db.events.getOtp(resetKey);
          if (dbOtp && now <= dbOtp.expiresAt) {
            if (security.compareOtpCode(token, dbOtp.codeHash || dbOtp.code)) {
              verified = true;
            }
          }
        } catch (_) {}
      }

      // 4. Disk check
      if (!verified) {
        const diskOtp = security.getOtpDisk(resetKey);
        if (diskOtp && now <= diskOtp.expiresAt) {
          if (security.compareOtpCode(token, diskOtp.codeHash)) {
            verified = true;
          }
        }
      }

      if (!verified) {
        const attemptRes = security.recordOtpVerifyAttempt(resetKey, clientIp, false);
        let redisResetLocked = false;
        try {
          const distResetFail = await redis.checkRateLimit(`reset_verify_fail:${email}`, 4, 900);
          if (!distResetFail.allowed) redisResetLocked = true;
        } catch (_) {}

        if (attemptRes.lockedOut || redisResetLocked) {
          otpCache.delete(resetKey);
          await redis.cacheDel(`otp:${resetKey}`).catch(() => {});
          security.deleteOtpDisk(resetKey);
          if (db && db.events && typeof db.events.deleteOtp === 'function') {
            await db.events.deleteOtp(resetKey).catch(() => {});
          }
          try { await redis.cacheSet(`reset_locked:${email}`, 1, 900); } catch (_) {}
          return sendJson(res, 429, {
            success: false,
            message: 'Too many failed reset attempts. Code invalidated for security. Please request a new reset code.'
          }, { 'Retry-After': '900' });
        }

        return sendJson(res, 400, {
          success: false,
          message: 'Invalid or expired password reset code. Please request a new code.'
        });
      }

      // Clear failed counter & cleanup reset code across all stores
      security.recordOtpVerifyAttempt(resetKey, clientIp, true);
      otpCache.delete(resetKey);
      otpCache.delete(email);
      await redis.cacheDel(`otp:${resetKey}`).catch(() => {});
      await redis.cacheDel(`otp:${email}`).catch(() => {});
      security.deleteOtpDisk(resetKey);
      security.deleteOtpDisk(email);
      if (db && db.events && typeof db.events.deleteOtp === 'function') {
        await db.events.deleteOtp(resetKey).catch(() => {});
        await db.events.deleteOtp(email).catch(() => {});
      }

      // Hash the new password
      const newHash = await security.hashPassword(newPassword);

      // Update in PostgreSQL RDS
      let targetUser = null;
      if (db && db.isConfigured) {
        try {
          if (typeof db.customers.updatePassword === 'function') {
            targetUser = await db.customers.updatePassword(email, newHash);
          } else {
            const existing = await db.customers.getByEmail(email);
            if (existing) {
              existing.password_hash = newHash;
              targetUser = await db.customers.upsert(existing);
            }
          }
        } catch (dbErr) {
          console.warn('RDS password reset warning:', dbErr.message);
        }
      }

      // Update in local customers.json
      let localCust = customers.find(c => (c.email || '').toLowerCase() === email);
      if (localCust) {
        localCust.passwordHash = newHash;
        localCust.password_hash = newHash;
        delete localCust.password;
        writeJsonFile('customers.json', customers);
        if (!targetUser) targetUser = { ...localCust };
      }

      if (!targetUser) {
        targetUser = {
          id: `CUST-${Date.now()}`,
          name: email.split('@')[0],
          email: email,
          phone: '',
          status: 'Active',
          wishlist: [],
          cart: []
        };
      }

      const safeUser = { ...targetUser };
      delete safeUser.password;
      delete safeUser.passwordHash;
      delete safeUser.password_hash;

      // Revoke all existing sessions for this customer on password reset
      if (targetUser.id && typeof security.revokeAllCustomerSessions === 'function') {
        await security.revokeAllCustomerSessions(targetUser.id).catch(() => {});
      }

      // Automatically log the customer in with a fresh session
      const sess = await security.createCustomerSessionAsync(targetUser.id, targetUser.email || email, req);
      security.setSessionCookie(res, 'alleyrich_session', sess.token, 7 * 24 * 3600, false, req);

      return sendJson(res, 200, {
        success: true,
        message: 'Your password has been reset successfully. You are now logged in.',
        user: safeUser,
        token: sess.token
      });
    }

    // POST /api/auth/change-password (Authenticated endpoint for /account)
    if (authRoute === 'change-password' && req.method === 'POST') {
      let session = await security.validateCustomerSessionAsync(req);
      if (!session) {
        const id = await getAuthenticatedIdentity(req);
        if (id) {
          session = { userId: id.id, email: id.email };
        }
      }
      if (!session) {
        return sendJson(res, 401, { success: false, message: 'Unauthorized. Please sign in to update your password.' });
      }

      const payload = await parseBody(req);
      const email = (session.email || '').toLowerCase().trim();
      const currentPassword = String(payload.currentPassword || '');
      const newPassword = String(payload.newPassword || '');

      if (!newPassword || newPassword.length < 8 || newPassword.length > 128) {
        return sendJson(res, 400, { success: false, message: 'New password must be between 8 and 128 characters' });
      }

      // Check current customer in RDS / customers.json
      let rdsUser = null;
      if (db && db.isConfigured) {
        try { rdsUser = await db.customers.getByEmail(email) || await db.customers.getById(session.userId); } catch (_) {}
      }
      let localCust = customers.find(c => (c.email || '').toLowerCase() === email || String(c.id) === String(session.userId));

      const existingHash = rdsUser?.password_hash || localCust?.passwordHash || localCust?.password_hash;

      // If existing password was set, verify current password
      if (existingHash) {
        if (!currentPassword) {
          return sendJson(res, 400, { success: false, message: 'Current password is required to change password' });
        }
        const isValid = await security.verifyPassword(currentPassword, existingHash);
        if (!isValid) {
          return sendJson(res, 401, { success: false, message: 'Current password is incorrect' });
        }
      }

      const newHash = await security.hashPassword(newPassword);

      if (db && db.isConfigured) {
        try {
          if (typeof db.customers.updatePassword === 'function') {
            await db.customers.updatePassword(email, newHash);
          } else if (rdsUser) {
            rdsUser.password_hash = newHash;
            await db.customers.upsert(rdsUser);
          }
        } catch (_) {}
      }

      if (localCust) {
        localCust.passwordHash = newHash;
        localCust.password_hash = newHash;
        delete localCust.password;
        writeJsonFile('customers.json', customers);
      }

      // Revoke all existing sessions for this customer on password change
      const revokeUserId = rdsUser?.id || localCust?.id || session.userId;
      if (revokeUserId && typeof security.revokeAllCustomerSessions === 'function') {
        await security.revokeAllCustomerSessions(revokeUserId).catch(() => {});
      }

      return sendJson(res, 200, {
        success: true,
        message: 'Password updated successfully'
      });
    }

    // GET /api/auth/me
    if (authRoute === 'me' && req.method === 'GET') {
      const identity = await getAuthenticatedIdentity(req);
      if (!identity) return sendJson(res, 401, { success: false, message: 'Not authenticated' });
      const userId = identity.id;
      const emailQuery = identity.email;

      let customer = null;
      if (userId) {
        customer = customers.find(c => String(c.id) === String(userId) || (c.email && c.email.toLowerCase() === String(userId).toLowerCase()));
      }
      if (!customer && emailQuery) {
        customer = customers.find(c => c.email && c.email.toLowerCase() === emailQuery);
      }
      if (!customer && db && db.isConfigured) {
        try {
          if (userId) customer = await db.customers.getById(userId) || await db.customers.getByEmail(userId);
          if (!customer && emailQuery) customer = await db.customers.getByEmail(emailQuery);
        } catch (e) {}
      }

      // If customer is found but has missing address, auto-populate from latest order
      if (customer && (!customer.address || !customer.phone)) {
        try {
          const userOrders = await getAllOrders();
          const cEmail = (customer.email || '').toLowerCase();
          const latestOrder = userOrders.find(o => {
            const oEmail = (o.customer?.email || o.email || o.guest_email || '').toLowerCase();
            return cEmail && oEmail === cEmail;
          });
          if (latestOrder && latestOrder.customer) {
            if (!customer.name || customer.name === 'Storefront Member') customer.name = latestOrder.customer.name || customer.name;
            if (!customer.phone) customer.phone = latestOrder.customer.phone || customer.phone;
            if (!customer.address) customer.address = latestOrder.customer.address || customer.address;
            if (!customer.locality) customer.locality = latestOrder.customer.locality || customer.locality;
            if (!customer.city) customer.city = latestOrder.customer.city || customer.city;
            if (!customer.state) customer.state = latestOrder.customer.state || customer.state;
            if (!customer.pincode) customer.pincode = latestOrder.customer.pincode || customer.pincode;
            if (!customer.country) customer.country = latestOrder.customer.country || 'India';
          }
        } catch (oe) {}
      }

            if (!customer && (userId || emailQuery)) {
        customer = {
          id: userId || `CUST-${Date.now()}`,
          name: emailQuery ? emailQuery.split('@')[0] : 'Storefront Member',
          email: emailQuery || '',
          phone: '',
          city: '',
          state: '',
          address: '',
          locality: '',
          pincode: '',
          country: 'India',
          ordersCount: 0,
          totalSpent: 0,
          tags: ['Storefront Member'],
          status: 'Active',
          wishlist: [],
          cart: []
        };
      }

      if (!customer) {
        return sendJson(res, 401, { success: false, message: 'Not authenticated' });
      }

      // Merge latest cloud wishlist, address, locality, country & cart from AWS RDS PostgreSQL
      if (db && db.isConfigured && (customer.email || customer.id)) {
        try {
          const rdsProfile = await db.customers.getByEmail(customer.email) || (customer.id ? await db.customers.getById(customer.id) : null);
          if (rdsProfile) {
            if (rdsProfile.name && (customer.name === 'Storefront Member' || !customer.name)) customer.name = rdsProfile.name;
            if (rdsProfile.phone != null) customer.phone = rdsProfile.phone;
            if (rdsProfile.address != null) customer.address = rdsProfile.address;
            if (rdsProfile.locality != null) customer.locality = rdsProfile.locality;
            if (rdsProfile.city != null) customer.city = rdsProfile.city;
            if (rdsProfile.state != null) customer.state = rdsProfile.state;
            if (rdsProfile.pincode != null) customer.pincode = rdsProfile.pincode;
            if (rdsProfile.country != null) customer.country = rdsProfile.country;
            if (Array.isArray(rdsProfile.wishlist)) {
              customer.wishlist = rdsProfile.wishlist;
            }
            if (Array.isArray(rdsProfile.cart)) {
              customer.cart = rdsProfile.cart;
            }
          }
        } catch (e) {}
      }

      // Merge latest cart from Redis cache
      if (!db?.isConfigured) try {
        let redisCart = await redis.getUserCart(customer.email);
        if (redisCart === null && customer.id) redisCart = await redis.getUserCart(customer.id);
        if (redisCart !== null && Array.isArray(redisCart)) {
          customer.cart = redisCart;
        }
      } catch (e) {}

      // Merge latest cloud wishlist, address, locality, country & cart from Supabase
      if (!db?.isConfigured && supabase.isConfigured) {
        try {
          const supaProfile = await supabase.profiles.getByEmail(customer.email) || (customer.id ? await supabase.profiles.get(customer.id, customer.email) : null);
          if (supaProfile) {
            if (supaProfile.name) customer.name = supaProfile.name;
            if (supaProfile.phone) customer.phone = supaProfile.phone;
            customer.wishlist = Array.from(new Set([...(customer.wishlist || []), ...(supaProfile.wishlist || [])]));
            if (supaProfile.address) customer.address = supaProfile.address;
            if (supaProfile.locality) customer.locality = supaProfile.locality;
            if (supaProfile.city) customer.city = supaProfile.city;
            if (supaProfile.state) customer.state = supaProfile.state;
            if (supaProfile.pincode) customer.pincode = supaProfile.pincode;
            if (supaProfile.country) customer.country = supaProfile.country;
            if (Array.isArray(supaProfile.cart)) customer.cart = supaProfile.cart;
          }
        } catch (e) {}
      }

      const safeUser = { ...customer };
      delete safeUser.password;
      delete safeUser.passwordHash;
      delete safeUser.password_hash;
      return sendJson(res, 200, { success: true, user: safeUser });
    }

    // PUT /api/auth/profile
    if (authRoute === 'profile' && req.method === 'PUT') {
      const payload = await parseBody(req);
      const identity = await getAuthenticatedIdentity(req);
      if (!identity) return sendJson(res, 401, { success: false, message: 'Not authenticated' });
      let customer = customers.find(c => String(c.id) === identity.id || (c.email && c.email.toLowerCase() === identity.email));
      if (!customer && db && db.isConfigured) {
        try { customer = await db.customers.getById(identity.id) || await db.customers.getByEmail(identity.email); } catch (e) {}
      }
      if (!customer && supabase.isConfigured) {
        try { customer = await supabase.profiles.get(identity.id, identity.email); } catch (e) {}
      }
      if (!customer) {
        customer = {
          id: identity.id || `CUST-${Date.now()}`,
          email: identity.email || '',
          name: payload.name || 'Storefront Member',
          phone: payload.phone || '',
          city: payload.city || '',
          state: payload.state || '',
          address: payload.address || '',
          locality: payload.locality || '',
          pincode: payload.pincode || '',
          country: payload.country || 'India',
          ordersCount: 0,
          totalSpent: 0,
          tags: ['Storefront Member'],
          status: 'Active',
          wishlist: [],
          cart: []
        };
        customers.unshift(customer);
      }

      if (payload.name) customer.name = payload.name;
      if (payload.phone !== undefined) customer.phone = payload.phone;
      if (payload.city !== undefined) customer.city = payload.city;
      if (payload.state !== undefined) customer.state = payload.state;
      if (payload.address !== undefined) customer.address = payload.address;
      if (payload.locality !== undefined) customer.locality = payload.locality;
      if (payload.pincode !== undefined) customer.pincode = payload.pincode;
      if (payload.country !== undefined) customer.country = payload.country || 'India';
      if (payload.wishlist !== undefined) customer.wishlist = Array.isArray(payload.wishlist) ? payload.wishlist.slice(0, 500) : customer.wishlist;

      const existingCustIdx = customers.findIndex(c => String(c.id) === String(customer.id) || (customer.email && c.email && c.email.toLowerCase() === customer.email.toLowerCase()));
      if (existingCustIdx >= 0) {
        customers[existingCustIdx] = customer;
      } else {
        customers.unshift(customer);
      }
      // Editing an address must not overwrite a newer bag or password.
      if (db?.isConfigured) {
        try {
          const saved = await db.customers.upsert({...customer, cart:undefined, password_hash:undefined,
            wishlist:Array.isArray(payload.wishlist) ? payload.wishlist : undefined},{profileFields:Object.keys(payload)});
          if (!saved) throw Error('Profile not saved');
          customer.id = saved.id;
          if (Array.isArray(payload.wishlist) && customer.email)
            await db.customers.updateWishlist(customer.email, customer.wishlist);
        } catch {
          return sendJson(res,503,{success:false,message:'Profile could not be saved. Please retry.'});
        }
      }

      // Also sync to Supabase PostgreSQL profiles and wishlists
      if (supabase.isConfigured) {
        try {
          await supabase.profiles.update(customer.id, {
            email: customer.email,
            name: customer.name,
            phone: customer.phone,
            address: customer.address,
            locality: customer.locality,
            city: customer.city,
            state: customer.state,
            pincode: customer.pincode,
            country: customer.country,
            ...(Array.isArray(payload.wishlist) ? {wishlist:customer.wishlist} : {})
          });
          if (payload.wishlist !== undefined) {
            await supabase.wishlists.sync(customer.id, customer.wishlist, customer.email);
          }
        } catch (syncErr) {
          if (!db?.isConfigured) return sendJson(res,503,{success:false,message:'Profile could not be saved. Please retry.'});
        }
      }

      const latestCustomers = readJsonFile('customers.json', []);
      const latestIndex = latestCustomers.findIndex(c => c.id === customer.id || (customer.email && c.email === customer.email));
      if (latestIndex < 0) latestCustomers.unshift(customer);
      else {
        const latest = latestCustomers[latestIndex];
        for (const field of ['name','phone','city','state','address','locality','pincode','country','wishlist']) {
          if (payload[field] !== undefined) latest[field] = customer[field];
        }
        customer = latest;
      }
      writeJsonFile('customers.json', latestCustomers);
      const safeUser = { ...customer };
      delete safeUser.password;
      delete safeUser.passwordHash;
      delete safeUser.password_hash;
      return sendJson(res, 200, { success: true, message: 'Profile updated successfully', user: safeUser });
    }

    // GET /api/auth/wishlist
    if (authRoute === 'wishlist' && req.method === 'GET') {
      const identity = await getAuthenticatedIdentity(req);
      if (!identity) return sendJson(res, 401, { success: false, message: 'Not authenticated' });
      const userId = identity.id;

      let list = [];
      const customer = customers.find(c => String(c.id) === String(userId) || (identity.email && c.email && c.email.toLowerCase() === identity.email));
      if (customer && Array.isArray(customer.wishlist)) list = customer.wishlist;

      if (db && db.isConfigured) {
        try {
          const rdsCust = (identity.email ? await db.customers.getByEmail(identity.email) : null) || await db.customers.getById(userId);
          if (rdsCust && Array.isArray(rdsCust.wishlist)) {
            list = rdsCust.wishlist;
          }
        } catch (e) {}
      }

      if (supabase.isConfigured && userId.includes('-')) {
        try {
          const supaList = await supabase.wishlists.getByUserId(userId);
          if (supaList && supaList.length > 0) {
            list = Array.from(new Set([...list, ...supaList]));
          }
        } catch (e) {}
      }

      return sendJson(res, 200, { success: true, wishlist: list });
    }

    // GET /api/auth/orders
    if (authRoute === 'orders' && req.method === 'GET') {
      return await handleGetOrders(req, res, parsedUrl);
    }

    // POST /api/auth/logout
    if (authRoute === 'logout' && req.method === 'POST') {
      const tok = getBearerToken(req);
      if (tok) {
        await security.revokeCustomerSession(tok).catch(() => {});
      }
      security.clearSessionCookie(res, 'alleyrich_session', req);
      return sendJson(res, 200, { success: true, message: 'Logged out successfully' });
    }

    return sendJson(res, 404, { success: false, message: 'Auth route not found' });
  }

  async function evaluateCouponValidation(payload) {
    const code = cleanText(payload.code || payload.discountCode || payload.couponCode || '', 50).toUpperCase();
    const subtotal = Math.max(0, Number(payload.subtotal ?? payload.cartTotal ?? payload.total ?? payload.amount) || 0);
    if (!code) {
      return { status: 400, body: { success: false, valid: false, message: 'Please enter a discount code.' } };
    }

    let rule = null;
    if (db && db.isConfigured && db.coupons) {
      try {
        const dbRule = await db.coupons.get(code);
        if (dbRule) {
          rule = {
            code: dbRule.code,
            type: dbRule.type || 'percentage',
            value: Number(dbRule.value || 0),
            minOrderValue: dbRule.min_order_paise !== undefined ? Number(dbRule.min_order_paise) / 100 : 0,
            maxDiscount: dbRule.max_discount_paise !== undefined ? Number(dbRule.max_discount_paise) / 100 : 0,
            usageCount: Number(dbRule.usage_count || 0),
            usageLimit: dbRule.global_usage_limit || null,
            perUserLimit: Number(dbRule.per_user_limit || 1),
            isActive: dbRule.is_active !== false,
            expiresAt: dbRule.expires_at || null
          };
        }
      } catch (_) {}
    }
    if (!rule && !db?.isConfigured) {
      const discounts = readJsonFile('discounts.json', []);
      rule = discounts.find(d => String(d.code || '').toUpperCase() === code) || null;
    }

    if (code==='WELCOME' && await hasPriorPurchase(payload.customer?.email || payload.email))
      return {status:400,body:{success:false,valid:false,message:'WELCOME is for first orders only.'}};
    if (!rule || rule.isActive === false) {
      return { status: 404, body: { success: false, valid: false, message: `Coupon code '${code}' is invalid or expired.` } };
    }
    if (rule.expiresAt && new Date() > new Date(rule.expiresAt)) {
      return { status: 400, body: { success: false, valid: false, message: `Coupon code '${code}' has expired.` } };
    }
    if (rule.usageLimit && Number(rule.usageCount || 0) >= Number(rule.usageLimit)) {
      return { status: 400, body: { success: false, valid: false, message: `Coupon '${code}' has reached its maximum usage limit.` } };
    }
    const minVal = Number(rule.minOrderValue || 0);
    if (subtotal < minVal) {
      return {
        status: 400,
        body: {
          success: false,
          valid: false,
          message: `Coupon '${code}' requires a minimum order subtotal of ₹${minVal.toLocaleString('en-IN')}.`
        }
      };
    }

    const freeShipping = rule.type === 'shipping';
    let discountAmount = 0;
    if (freeShipping) {
      discountAmount = 0;
    } else if (rule.type === 'fixed') {
      discountAmount = Number(rule.value || 0);
    } else {
      discountAmount = subtotal * (Number(rule.value || 0) / 100);
    }
    if (!freeShipping && rule.maxDiscount) {
      discountAmount = Math.min(discountAmount, Number(rule.maxDiscount));
    }
    discountAmount = Math.max(0, Math.min(subtotal, Math.round(discountAmount)));

    return {
      status: 200,
      body: {
        success: true,
        valid: true,
        freeShipping,
        discountAmount,
        discountRule: {
          code: rule.code,
          type: rule.type,
          value: rule.value,
          freeShipping,
          description: rule.description || (freeShipping ? 'Complimentary express doorstep delivery' : `${rule.value}${rule.type === 'fixed' ? ' off' : '% off'}`)
        }
      }
    };
  }

  // -------------------------------------------------------------
  // Storefront Checkout & Payment APIs (Cashfree strictly here)
  // -------------------------------------------------------------
  if ((pathname === '/api/discounts/validate' || pathname === '/api/coupons/validate') && req.method === 'POST') {
    const payload = await parseBody(req);
    const out = await evaluateCouponValidation(payload);
    return sendJson(res, out.status, out.body);
  }

  // Phase 4: Generic Provider Webhook Router (/api/webhooks/:provider or /webhooks/:provider)
  const webhookMatch = pathname.match(/^\/(?:api\/)?webhooks\/([a-zA-Z0-9_-]+)$/);
  if (webhookMatch && req.method === 'POST') {
    const providerName = webhookMatch[1].toLowerCase();
    if (providerName === 'cashfree') {
      return await handleCashfreeWebhook(req, res);
    }
    return await handleGenericWebhook(req, res, providerName);
  }

  if (pathname.startsWith('/api/checkout/')) {
    const checkoutRoute = pathname.replace('/api/checkout/', '');

    // POST /api/checkout/create-payment (Phase 4: Gateway Scaffolding - Authoritative DB Amount)
    if (checkoutRoute === 'create-payment' && req.method === 'POST') {
      if (!payments.isOnlinePaymentsEnabled()) {
        return sendJson(res, 200, {
          disabled: true,
          success: false,
          message: 'Online payments are currently disabled. Please checkout using Cash on Delivery (COD).'
        });
      }
      const payload = await parseBody(req);
      const orderId = cleanText(payload.orderId || '', 80);
      if (!orderId) {
        return sendJson(res, 400, { success: false, message: 'Order ID is required.' });
      }
      let order = null;
      if (db && db.isConfigured && db.orders && typeof db.orders.getById === 'function') {
        try {
          order = await db.orders.getById(orderId);
        } catch (dbErr) {
          console.error('[CREATE-PAYMENT] DB lookup error:', dbErr.message);
          return sendJson(res, 500, { success: false, message: 'Temporary database error.' });
        }
      }
      if (!order && process.env.ALLOW_JSON_FALLBACK !== 'false') {
        const localOrders = readJsonFile('orders.json', []);
        order = localOrders.find(o => String(o.id) === orderId) || null;
      }
      if (!order) {
        return sendJson(res, 404, { success: false, message: 'Order not found.' });
      }
      const isAdmin = await isAdminAuthorizedAsync(req, parsedUrl);
      const identity = isAdmin ? null : await getAuthenticatedIdentity(req);
      const hasValidToken = isCheckoutTokenValid(order, String(payload.checkoutToken || ''));
      if (!isAdmin && !hasValidToken && !orderBelongsToIdentity(order, identity)) {
        return sendJson(res, 401, { success: false, message: 'Unauthorized to initiate payment for this order.' });
      }
      const orderStatus = String(order.status || '').toLowerCase();
      if (['paid', 'fulfilled', 'cancelled', 'refunded'].includes(orderStatus) || order.paymentStatus === 'Paid') {
        return sendJson(res, 409, { success: false, message: `Order is already in '${orderStatus || order.paymentStatus}' state.` });
      }
      if (/cashfree/i.test(order.paymentMethod)) return sendJson(res,409,{success:false,message:'Use the existing Cashfree session.'});
      // Strictly ignore client-supplied amountPaise / currency
      const authoritativeAmountPaise = Number.isSafeInteger(Number(order.total_paise)) && Number(order.total_paise) > 0
        ? Number(order.total_paise)
        : Math.round(Number(order.total || 0) * 100);
      if (!Number.isSafeInteger(authoritativeAmountPaise) || authoritativeAmountPaise <= 0) {
        return sendJson(res, 400, { success: false, message: 'Order total is invalid for online payment.' });
      }
      const provider = payments.getProvider(payload.provider || 'razorpay');
      try {
        const orderResult = await provider.createOrder({
          orderId: order.id,
          amountPaise: authoritativeAmountPaise,
          currency: 'INR',
          customer: order.customer || {}
        });
        return sendJson(res, 200, { success: true, ...orderResult });
      } catch (err) {
        return sendJson(res, 400, { success: false, message: err.message });
      }
    }

    // POST /api/checkout/calculate
    if (checkoutRoute === 'calculate' && req.method === 'POST') {
      const payload = await parseBody(req);
      try {
        const calc = await calculateAuthoritativeCart({
          items: payload.items,
          couponCode: payload.discountCode || payload.couponCode || payload.code,
          customerEmail: payload.customer?.email || payload.email,
          paymentMethod: payload.paymentMethod
        });
        if (payload.includeOffers===true) {
          calc.offers=[];
          for (const code of ['WELCOME','ALLEYRICH10']) {
            try {
              const offer=await calculateAuthoritativeCart({items:payload.items,couponCode:code,
                customerEmail:payload.customer?.email || payload.email,paymentMethod:payload.paymentMethod});
              if (offer.coupon) calc.offers.push(offer.coupon);
            } catch { /* An unavailable promotion must not prevent checkout. */ }
          }
        }
        return sendJson(res, 200, { success: true, ...calc });
      } catch (err) {
        return sendJson(res, err.statusCode || 400, { success: false, message: err.message || 'Cart calculation failed.' });
      }
    }

    // POST /api/checkout/validate-discount or /api/discounts/validate
    if ((checkoutRoute === 'validate-discount' || checkoutRoute === 'validate-coupon') && req.method === 'POST') {
      const payload = await parseBody(req);
      const out = await evaluateCouponValidation(payload);
      return sendJson(res, out.status, out.body);
    }

    // POST /api/checkout/create-order
    if (checkoutRoute === 'create-order' && req.method === 'POST') {
      return await handleCreateOrder(req, res, true);
    }

    // POST /api/checkout/verify-payment
    if (checkoutRoute === 'verify-payment' && req.method === 'POST') {
      const clientIp = security.getClientIp(req);
      const payVerifyLimit = await redis.checkRateLimit(`pay_verify:${clientIp}`, 10, 600);
      if (!payVerifyLimit.allowed) {
        return sendJson(res, 429, { success: false, message: 'Too many payment verification requests. Please wait.' }, { 'Retry-After': String(payVerifyLimit.resetAfterSeconds) });
      }

      const payload = await parseBody(req);
      const orderId = payload.orderId;
      const checkoutToken = String(payload.checkoutToken || '');
      if (!orderId) {
        return sendJson(res, 400, { success: false, message: 'Order ID is required' });
      }

      return await handleCashfreeVerify(req,res,orderId,checkoutToken);
    }

    return sendJson(res, 404, { success: false, message: 'Checkout API route not found' });
  }

  // -------------------------------------------------------------
  // Newsletter & Subscribers APIs (Cloud Supabase Database Storage)
  // -------------------------------------------------------------
  if (pathname === '/api/newsletter' || pathname === '/api/subscribers') {
    if (req.method === 'POST') {
      const clientIp = security.getClientIp(req);
      const nlLimit = await redis.checkRateLimit(`newsletter:${clientIp}`, 5, 600);
      if (!nlLimit.allowed) {
        return sendJson(res, 429, {
          success: false,
          message: 'Too many subscription attempts from this device. Please wait a few minutes before trying again.'
        }, { 'Retry-After': String(nlLimit.resetAfterSeconds) });
      }

      const payload = await parseBody(req);
      const email = String(payload.email || '').toLowerCase().trim();
      const rawPhone = String(payload.phone || payload.whatsapp || '').trim();
      const phone = rawPhone ? whatsapp.normalizeIndianPhoneNumber(rawPhone) : null;
      const name = cleanText(payload.name || '',100);
      if (rawPhone && (!/^[+()\s\d-]+$/.test(rawPhone) || !/^91[6-9]\d{9}$/.test(phone || '')))
        return sendJson(res,400,{success:false,message:'Please enter a valid Indian WhatsApp number.'});

      if (!email && !phone) {
        return sendJson(res, 400, { success: false, message: 'Valid email address or WhatsApp phone number is required' });
      }
      if (email && (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) {
        return sendJson(res, 400, { success: false, message: 'Valid email address is required' });
      }

      const currentSubs = await getUnifiedSubscribers();
      const existing = currentSubs.find(s => (email && (s.email || '').toLowerCase() === email) || (phone && s.phone === phone));
      if (existing) {
        if (email && phone && payload.whatsapp_consent===true &&
            (!existing.whatsapp_consent || existing.phone!==phone)) {
          const identity = await getAuthenticatedIdentity(req);
          if (identity?.email?.toLowerCase()!==email || existing.email?.toLowerCase()!==email)
            return sendJson(res,409,{success:false,message:'Sign in with your subscribed email to update WhatsApp preferences.'});
          if ((existing.phone && existing.phone!==phone) || currentSubs.some(s=>s.id!==existing.id && s.phone===phone) ||
              (existing.status && existing.status.toLowerCase()!=='active'))
            return sendJson(res,409,{success:false,message:'Contact support to verify your subscription details.'});
          if(db?.isConfigured) {
            const stored=await db.query("UPDATE subscribers SET phone=$1, whatsapp_consent=true WHERE id=$2 AND (phone IS NULL OR phone=$1) AND lower(status)='active'",[phone,existing.id]);
            if(!stored.rowCount) return sendJson(res,409,{success:false,message:'Refresh your subscription details.'});
          } else {
            if(supabase.isConfigured) return sendJson(res,409,{success:false,message:'Contact support to change WhatsApp preferences.'});
            existing.phone=phone;
            existing.whatsapp_consent=true;
            if(!writeJsonFile('subscribers.json',currentSubs)) return sendJson(res,503,{success:false,message:'Could not save preferences.'});
          }
          return sendJson(res,200,{success:true});
        }
        return sendJson(res, 200, {
          success: true,
          message: 'You are already a member of the Inner Circle.',
          alreadySubscribed: true
        });
      }

      const newSub = {
        id: `SUB-${crypto.randomUUID()}`,
        email: email || '',
        phone: phone || '',
        whatsapp_consent: !!phone && payload.whatsapp_consent === true,
        name: name || '',
        subscribedAt: new Date().toISOString(),
        source: cleanText(payload.source || '',64) || (phone ? (email ? 'footer_email_and_whatsapp' : 'footer_whatsapp_vip') : 'footer_newsletter'),
        status: 'Active'
      };

      if (db?.isConfigured) {
        try {
          const saved = await db.subscribers.add(email,newSub.source,newSub);
          if (!saved) return sendJson(res,200,{success:true,alreadySubscribed:true});
        } catch {
          return sendJson(res,503,{success:false,message:'Could not save your signup. Please try again.'});
        }
      } else {
        const localSubs = readJsonFile('subscribers.json', []);
        if (localSubs.some(s=>(email && s.email===email) || (phone && s.phone===phone)))
          return sendJson(res,200,{success:true,alreadySubscribed:true});
        localSubs.unshift(newSub);
        if (!writeJsonFile('subscribers.json',localSubs))
          return sendJson(res,503,{success:false,message:'Could not save your signup. Please try again.'});
      }

      if (supabase.isConfigured && supabase.subscribers) {
        try {
          await supabase.subscribers.insert(newSub);
        } catch (e) {
          console.warn('Newsletter Supabase insert notice:', e.message);
        }
      }

      return sendJson(res, 201, {
        success: true,
        message: 'Welcome to the Inner Circle. Exclusive drop access confirmed.',
        subscriber: newSub
      });
    }

    if (req.method === 'GET') {
      return sendJson(res, 405, { success: false, message: 'Subscriber listing is restricted to administrators.' });
    }
  }

  // -------------------------------------------------------------
  // Storefront Public Customer Wishlist & Profile Endpoint
  // -------------------------------------------------------------
  if (pathname.startsWith('/api/customers/')) {
    const custId = pathname.replace('/api/customers/', '').replace(/\/$/, '');
    const emailQuery = (parsedUrl.searchParams.get('email') || '').toLowerCase().trim();
    let customers = readJsonFile('customers.json', []);
    let customer = customers.find(c => String(c.id) === String(custId) || (emailQuery && c.email && c.email.toLowerCase() === emailQuery));
    if (!customer && db && db.isConfigured && db.customers) {
      try {
        customer = await db.customers.getById(custId) || (emailQuery ? await db.customers.getByEmail(emailQuery) : null);
        if (customer) {
          customers.unshift(customer);
        }
      } catch (_) {}
    }

    if (!await isAdminAuthorizedAsync(req)) {
      const identity = await getAuthenticatedIdentity(req);
      const custIdStr = customer ? String(customer.id || '') : '';
      const custEmailStr = customer ? String(customer.email || '').toLowerCase() : '';
      const matchesIdentity = Boolean(identity && customer && (
        (identity.id && custIdStr && custIdStr === identity.id) ||
        (identity.email && custEmailStr && custEmailStr === identity.email)
      ));
      if (!matchesIdentity) return sendJson(res, 404, { success: false, message: 'Customer not found' });
    }

    if (req.method === 'PUT') {
      const payload = await parseBody(req);
      if (!customer) return sendJson(res, 404, { success: false, message: 'Customer not found' });
      /*
        customer = {
          id: custId,
          name: payload.name || 'Storefront Member',
          email: payload.email || (custId.includes('@') ? custId : ''),
          phone: payload.phone || '',
          city: payload.city || '',
          state: payload.state || '',
          address: payload.address || '',
          locality: payload.locality || '',
          pincode: payload.pincode || '',
          country: payload.country || 'India',
          ordersCount: 0,
          totalSpent: 0,
          status: 'Active',
          wishlist: [],
          cart: []
        };
        customers.unshift(customer);
      }
      */

      if (payload.wishlist !== undefined) customer.wishlist = payload.wishlist;
      if (payload.cart !== undefined) customer.cart = payload.cart;
      if (payload.name) customer.name = payload.name;
      if (payload.email) customer.email = payload.email;
      if (payload.phone) customer.phone = payload.phone;
      if (payload.city !== undefined) customer.city = payload.city;
      if (payload.state !== undefined) customer.state = payload.state;
      if (payload.address !== undefined) customer.address = payload.address;
      if (payload.locality !== undefined) customer.locality = payload.locality;
      if (payload.pincode !== undefined) customer.pincode = payload.pincode;
      if (payload.country !== undefined) customer.country = payload.country;

      writeJsonFile('customers.json', customers);

      // Sync directly to AWS RDS PostgreSQL
      if (db && db.isConfigured) {
        try {
          const rdsSaved = await db.customers.upsert(customer);
          if (rdsSaved && rdsSaved.id) {
            customer.id = rdsSaved.id;
            writeJsonFile('customers.json', customers);
          }
          if (Array.isArray(payload.wishlist) && customer.email) {
            await db.customers.updateWishlist(customer.email, customer.wishlist);
          }
          if (Array.isArray(payload.cart) && customer.email) {
            await db.customers.updateCart(customer.email, customer.cart);
          }
        } catch (dbErr) {
          console.warn('AWS RDS customer update error:', dbErr.message);
        }
      }

      // Sync to Supabase PostgreSQL & Auth user_metadata (ONLY explicitly provided fields to protect saved address!)
      if (supabase.isConfigured && custId) {
        try {
          if (payload.wishlist !== undefined) {
            await supabase.wishlists.sync(custId, customer.wishlist, customer.email);
          }
          const supaUpdate = { email: customer.email };
          if (payload.name !== undefined) supaUpdate.name = payload.name;
          if (payload.phone !== undefined) supaUpdate.phone = payload.phone;
          if (payload.address !== undefined) supaUpdate.address = payload.address;
          if (payload.locality !== undefined) supaUpdate.locality = payload.locality;
          if (payload.city !== undefined) supaUpdate.city = payload.city;
          if (payload.state !== undefined) supaUpdate.state = payload.state;
          if (payload.pincode !== undefined) supaUpdate.pincode = payload.pincode;
          if (payload.country !== undefined) supaUpdate.country = payload.country;
          if (payload.wishlist !== undefined) supaUpdate.wishlist = payload.wishlist;
          if (payload.cart !== undefined) supaUpdate.cart = payload.cart;

          await supabase.profiles.update(custId, supaUpdate);
        } catch (supaErr) {
          console.warn('Customer update Supabase sync notice:', supaErr.message);
        }
      }

      const safeUser = { ...customer };
      delete safeUser.password;
      delete safeUser.passwordHash;
      delete safeUser.password_hash;
      return sendJson(res, 200, { success: true, customer: safeUser, user: safeUser });
    }

    if (req.method === 'GET') {
      if (!customer && supabase.isConfigured) {
        try {
          customer = await supabase.profiles.get(custId, emailQuery || (custId.includes('@') ? custId : null));
          if (!customer && emailQuery) {
            customer = await supabase.profiles.getByEmail(emailQuery);
          }
        } catch (e) {}
      } else if (customer && supabase.isConfigured) {
        try {
          const supaProfile = await supabase.profiles.getByEmail(customer.email || emailQuery) || await supabase.profiles.get(custId, customer.email || emailQuery);
          if (supaProfile) {
            if (supaProfile.address && !customer.address) customer.address = supaProfile.address;
            if (supaProfile.locality && !customer.locality) customer.locality = supaProfile.locality;
            if (supaProfile.city && !customer.city) customer.city = supaProfile.city;
            if (supaProfile.state && !customer.state) customer.state = supaProfile.state;
            if (supaProfile.pincode && !customer.pincode) customer.pincode = supaProfile.pincode;
            if (supaProfile.country && (!customer.country || customer.country === 'India')) customer.country = supaProfile.country;
            if (supaProfile.phone && !customer.phone) customer.phone = supaProfile.phone;
            if (supaProfile.name && (!customer.name || customer.name === 'Storefront Member')) customer.name = supaProfile.name;
            if (Array.isArray(supaProfile.cart) && (!customer.cart || customer.cart.length === 0)) customer.cart = supaProfile.cart;
            if (Array.isArray(supaProfile.wishlist)) {
              customer.wishlist = Array.from(new Set([...(customer.wishlist || []), ...supaProfile.wishlist]));
            }
          }
        } catch (e) {}
      }
      if (!customer) return sendJson(res, 404, { success: false, message: 'Customer not found' });
      const safeUser = { ...customer };
      delete safeUser.password;
      delete safeUser.passwordHash;
      delete safeUser.password_hash;
      return sendJson(res, 200, { success: true, customer: safeUser, user: safeUser });
    }
  }

  // Dedicated Cloud Wishlist Sync API
  if (pathname === '/api/wishlist/sync' || pathname === '/api/wishlist') {
    if (req.method === 'POST' || req.method === 'PUT') {
      const payload = await parseBody(req);
      const identity = await getAuthenticatedIdentity(req);
      if (!identity) return sendJson(res, 401, { success: false, message: 'Not authenticated' });
      const userId = identity.id;
      const email = identity.email;
      const wishlist = Array.isArray(payload.wishlist) ? payload.wishlist.slice(0, 500) : [];

      const lookupId = userId || email;

      // Update local customers.json
      let customers = readJsonFile('customers.json', []);
      let cust = customers.find(c => String(c.id) === String(lookupId) || (email && c.email && c.email.toLowerCase() === email));
      if (cust) {
        cust.wishlist = wishlist;
        writeJsonFile('customers.json', customers);
      }

      // Update AWS RDS PostgreSQL customer wishlist
      if (db && db.isConfigured && (email || cust?.email)) {
        try {
          const targetEmail = email || cust?.email;
          const updatedRow = await db.customers.updateWishlist(targetEmail, wishlist);
          if (!updatedRow) {
            await db.customers.upsert({ id: lookupId, email: targetEmail, wishlist });
          }
        } catch (e) {
          console.warn('Wishlist sync to AWS RDS error:', e.message);
        }
      }

      // Update Supabase PostgreSQL wishlists and user_metadata
      if (supabase.isConfigured) {
        try {
          await supabase.wishlists.sync(lookupId, wishlist, email || cust?.email);
        } catch (e) {
          console.warn('Wishlist sync to Supabase error:', e.message);
        }
      }

      return sendJson(res, 200, { success: true, count: wishlist.length, wishlist });
    }

    if (req.method === 'GET') {
      const identity = await getAuthenticatedIdentity(req);
      if (!identity) return sendJson(res, 401, { success: false, message: 'Not authenticated' });
      const userId = identity.id;
      const email = identity.email;

      const lookupId = userId || email;
      let list = [];
      let customers = readJsonFile('customers.json', []);
      const cust = customers.find(c => String(c.id) === String(lookupId) || (email && c.email && c.email.toLowerCase() === email.toLowerCase()));
      if (cust && Array.isArray(cust.wishlist)) list = cust.wishlist;

      if (db && db.isConfigured) {
        try {
          const rdsCust = await db.customers.getByEmail(email) || await db.customers.getById(lookupId);
          if (rdsCust && Array.isArray(rdsCust.wishlist)) {
            list = rdsCust.wishlist;
          }
        } catch (e) {}
      }

      if (supabase.isConfigured) {
        try {
          const cloudList = await supabase.wishlists.getByUserId(lookupId, email || cust?.email);
          if (cloudList && cloudList.length > 0) {
            list = Array.from(new Set([...list, ...cloudList]));
          }
        } catch (e) {}
      }

      return sendJson(res, 200, { success: true, count: list.length, wishlist: list });
    }
  }

  // Dedicated Cloud Cart Sync API
  if (pathname === '/api/cart/sync' || pathname === '/api/cart') {
    if (req.method === 'POST' || req.method === 'PUT') {
      const payload = await parseBody(req);
      const identity = await getAuthenticatedIdentity(req);
      if (!identity) return sendJson(res, 401, { success: false, message: 'Not authenticated' });
      const userId = identity.id;
      const email = identity.email;
      if (Array.isArray(payload.cart) && payload.cart.length > MAX_CART_ITEMS)
        return sendJson(res,400,{success:false,message:'Your bag allows up to '+MAX_CART_ITEMS+' lines. Remove an item and try again.'});
      if (!Array.isArray(payload.cart) ||
          payload.cart.some(i => !i || (!i.id && !i.handle) || !Number.isSafeInteger(Number(i.quantity)) || Number(i.quantity) < 1 || Number(i.quantity) > MAX_QTY_PER_ITEM))
        return sendJson(res,400,{success:false,message:'Invalid bag contents.'});
      const cart = payload.cart;
      if (cart.length) {
        const catalog=await getAllProducts();
        const counts=new Map();
        for (const line of cart) {
          const product=catalog.find(p=>line.id ? String(p.id)===String(line.id) : p.handle===line.handle);
          if (!product) continue;
          const limit=productDropLimit(product);
          if (!limit) continue;
          const count=(counts.get(product)||0)+Number(line.quantity);
          if (count>limit) return sendJson(res,400,{success:false,message:'Limit of '+limit+' per bag for '+product.title+'.'});
          counts.set(product,count);
        }
      }
      const expected=payload.expectedCart;
      if (expected!==undefined && (!Array.isArray(expected) || cart.length))
        return sendJson(res,400,{success:false,message:'Invalid cart clear request.'});

      const lookupId = userId || email;
      const customers = readJsonFile('customers.json', []);
      const cust = customers.find(c => String(c.id) === String(lookupId) || (email && c.email?.toLowerCase() === email));

      if (expected && !db?.isConfigured && JSON.stringify(cust?.cart || [])!==JSON.stringify(expected))
        return sendJson(res,409,{success:false,cartChanged:true});
      // Commit the primary store before updating any cache.
      if (db && db.isConfigured && (email || cust?.email)) {
        try {
          const targetEmail = email || cust?.email;
          const updatedRow = await db.customers.updateCart(targetEmail,cart,expected);
          if (!updatedRow && expected) return sendJson(res,409,{success:false,cartChanged:true});
          if (!updatedRow) {
            await db.customers.upsert({ id: lookupId, email: targetEmail, cart });
          }
        } catch (e) {
          return sendJson(res,503,{success:false,message:'Bag could not be saved. Please retry.'});
        }
      }

      // Update Supabase PostgreSQL profile with cart
      if (supabase.isConfigured) {
        try {
          await supabase.profiles.update(lookupId, { email: email || cust?.email, cart });
        } catch (e) {
          if (!db?.isConfigured) return sendJson(res,503,{success:false,message:'Bag could not be saved. Please retry.'});
        }
      }

      if (cust) {
        const latest = readJsonFile("customers.json", []);
        const row = latest.find(item => String(item.id) === String(cust.id));
        if (row) { row.cart = cart; writeJsonFile("customers.json", latest); }
      }
      await redis.setUserCart(lookupId, cart, 2592000);
      if (email && email !== lookupId) await redis.setUserCart(email, cart, 2592000);
      return sendJson(res, 200, { success: true, count: cart.length, cart });
    }

    if (req.method === 'GET') {
      const identity = await getAuthenticatedIdentity(req);
      if (!identity) return sendJson(res, 401, { success: false, message: 'Not authenticated' });
      const userId = identity.id;
      const email = identity.email;

      const lookupId = userId || email;
      if (db?.isConfigured) {
        try {
          const profile=await db.customers.getByEmail(email) || await db.customers.getById(lookupId);
          const cart=Array.isArray(profile?.cart) ? profile.cart : [];
          return sendJson(res,200,{success:true,count:cart.length,cart});
        } catch {
          return sendJson(res,503,{success:false,message:'Your bag is temporarily unavailable.'});
        }
      }
      let cart = await redis.getUserCart(lookupId);
      if (!cart && email) {
        cart = await redis.getUserCart(email);
      }
      if (!cart) {
        cart = [];
        let customers = readJsonFile('customers.json', []);
        const cust = customers.find(c => String(c.id) === String(lookupId) || (email && c.email && c.email.toLowerCase() === email.toLowerCase()));
        if (cust && Array.isArray(cust.cart)) cart = cust.cart;


        if (!db?.isConfigured && supabase.isConfigured) {
          try {
            const supaProfile = await supabase.profiles.getByEmail(email || lookupId) || await supabase.profiles.get(lookupId, email);
            if (supaProfile && Array.isArray(supaProfile.cart)) {
              cart = supaProfile.cart;
            }
          } catch (e) {}
        }
        if (cart.length > 0) {
          await redis.setUserCart(lookupId, cart, 2592000);
        }
      }

      return sendJson(res, 200, { success: true, count: cart.length, cart });
    }
  }

  // -------------------------------------------------------------
  // Storefront Static Pages (Sub-millisecond in-memory delivery)
  // -------------------------------------------------------------
  // Serve Homepage
  if (pathname === '/' || pathname === '/index.html') {
    return serveCachedHtml(req, res, path.join(PUBLIC_DIR, 'index.html'));
  }

  // Serve Checkout Page
  if (pathname === '/checkout' || pathname === '/checkout/' || pathname === '/checkout.html') {
    return serveCachedHtml(req, res, path.join(PUBLIC_DIR, 'checkout.html'));
  }

  // Serve Customer Account Page
  if (pathname === '/account' || pathname === '/account/' || pathname === '/account.html') {
    return serveCachedHtml(req, res, path.join(PUBLIC_DIR, 'account.html'));
  }

  // Serve Customer Login Page
  if (pathname === '/login' || pathname === '/login/' || pathname === '/login.html') {
    return serveCachedHtml(req, res, path.join(PUBLIC_DIR, 'login.html'));
  }

  // Serve Order Success Page
  if (pathname === '/order-success' || pathname === '/order-success/' || pathname === '/order-success.html') {
    return serveCachedHtml(req, res, path.join(PUBLIC_DIR, 'order-success.html'));
  }

  // Serve Collections Page for ANY collection / category URL
  if (pathname.startsWith('/collections/')) {
    const handle = pathname.slice('/collections/'.length).replace(/\/$/, '').toLowerCase();
    if (handle && !Object.hasOwn(require('./assets/js/catalog-match').labels, handle) &&
        !readJsonFile('collections.json', {collections:[]}).collections.some(c => c.handle === handle)) {
      res.writeHead(404, {'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'});
      return res.end('<meta name="viewport" content="width=device-width"><title>Collection unavailable | ALLEYRICH</title><main style="text-align:center;padding:15vh 1rem"><h1>Collection unavailable</h1><a href="/collections/shop">Browse the collection</a></main>');
    }
  }
  if (pathname.startsWith('/collections')) {
    return serveCachedHtml(req, res, path.join(PUBLIC_DIR, 'collections.html'));
  }

  // Serve Search Route (HTML search results via collections.html engine)
  if (pathname === '/search' || pathname === '/search/' || pathname === '/search.html') {
    return serveCachedHtml(req, res, path.join(PUBLIC_DIR, 'collections.html'));
  }

  // Handle /cart Route (Redirect to collections with openCart drawer)
  if (pathname === '/cart' || pathname === '/cart/') {
    res.writeHead(302, { 'Location': '/collections/shop?openCart=true' });
    return res.end();
  }

  // Handle Policy & Informational Pages (/pages/:page, /refund-policy, /privacy-policy, etc.)
  const policyMap = {
    '/track': 'track-order.html',
    '/track-order': 'track-order.html',
    '/pages/track': 'track-order.html',
    '/pages/track-order': 'track-order.html',
    '/pages/track-order.html': 'track-order.html',
    '/refund-policy': 'refund-policy.html',
    '/pages/refund-policy': 'refund-policy.html',
    '/pages/refund-policy.html': 'refund-policy.html',
    '/cookie-policy': 'cookie-policy.html',
    '/pages/cookie-policy': 'cookie-policy.html',
    '/pages/cookie-policy.html': 'cookie-policy.html',
    '/cookies': 'cookie-policy.html',
    '/privacy-policy': 'privacy-policy.html',
    '/pages/privacy-policy': 'privacy-policy.html',
    '/pages/privacy-policy.html': 'privacy-policy.html',
    '/terms-of-service': 'terms-of-service.html',
    '/pages/terms-of-service': 'terms-of-service.html',
    '/pages/terms-of-service.html': 'terms-of-service.html',
    '/terms': 'terms-of-service.html',
    '/shipping-policy': 'shipping-policy.html',
    '/pages/shipping-policy': 'shipping-policy.html',
    '/pages/shipping-policy.html': 'shipping-policy.html',
    '/contact': 'contact.html',
    '/contact-us': 'contact.html',
    '/pages/contact': 'contact.html',
    '/pages/contact.html': 'contact.html',
    '/chat': 'contact.html',
    '/chat-with-us': 'contact.html',
    '/pages/chat': 'contact.html',
    '/pages/chat.html': 'contact.html',
    '/returns': 'returns.html',
    '/pages/returns': 'returns.html',
    '/pages/returns.html': 'returns.html',
    '/reviews': 'reviews.html',
    '/pages/reviews': 'reviews.html',
    '/pages/reviews.html': 'reviews.html',
    '/size-guide': 'size-guide.html',
    '/pages/size-guide': 'size-guide.html',
    '/pages/size-guide.html': 'size-guide.html',
    '/size-chart': 'size-guide.html',
    '/pages/size-chart': 'size-guide.html',
    '/pages/size-chart.html': 'size-guide.html'
  };

  const normPolicyPath = pathname.toLowerCase().replace(/\/+$/, '');
  if (policyMap[normPolicyPath] || policyMap[pathname]) {
    const pageFileName = policyMap[normPolicyPath] || policyMap[pathname];
    return serveCachedHtml(req, res, path.join(PUBLIC_DIR, 'pages', pageFileName));
  }

  if (pathname==='/product.html') return serveCachedHtml(req,res,path.join(PUBLIC_DIR,'product.html'));
  if (pathname.startsWith('/pages/')) {
    let pName = pathname.replace('/pages/', '').split('?')[0];
    if (!pName.endsWith('.html')) pName += '.html';
    const pagesRoot = path.resolve(PUBLIC_DIR, 'pages') + path.sep;
    const pageTarget = path.resolve(PUBLIC_DIR, 'pages', pName);
    if (!pageTarget.startsWith(pagesRoot)) {
      return sendJson(res, 403, { success: false, message: 'Forbidden' });
    }
    return serveCachedHtml(req, res, pageTarget);
  }

  // Serve Single Product Page
  if (pathname.startsWith('/products/')) {
    const key = pathname.slice('/products/'.length).replace(/\/$/, '').toLowerCase();
    const products = await getAllProducts();
    if (!products.some(p => String(p.id).toLowerCase() === key || p.handle?.toLowerCase() === key)) {
      res.writeHead(404, {'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'});
      return res.end('<meta name="viewport" content="width=device-width"><title>Product unavailable | ALLEYRICH</title><main style="text-align:center;padding:15vh 1rem"><h1>Product unavailable</h1><a href="/collections/shop">Browse the collection</a></main>');
    }
    return serveCachedHtml(req, res, path.join(PUBLIC_DIR, 'product.html'));
  }

  // Handle Video files with HTTP 206 Range support
  if (pathname.startsWith('/assets/videos/')) {
    const videoFile = path.join(PUBLIC_DIR, pathname);
    if (fs.existsSync(videoFile)) {
      return serveVideoWithRange(req, res, videoFile);
    }
  }

  if (pathname.startsWith('/sd-garments-3d/stream/')) {
    return require('./lib/store-3d.cjs')(req,res,pathname);
  }

  // Check local files
  let localPath = path.resolve(PUBLIC_DIR, `.${pathname}`);
  const publicRoot = path.resolve(PUBLIC_DIR) + path.sep;
  if (!localPath.startsWith(publicRoot)) {
    return sendJson(res, 403, { success: false, message: 'Forbidden' });
  }
  // Limit filesystem access to storefront assets and supported legacy routes.
  const publicFile = pathname.startsWith('/assets/') || pathname.startsWith('/images/') ||
    pathname.startsWith('/sd-garments-3d/') ||
    ['/tick.mp3', '/background.png', '/collections.html', '/product.html', '/track.html',
     '/data/collections.json', '/data/customers.json', '/data/subscribers.json',
     '/data/settings.json', '/data/reviews.json', '/data/discounts.json'].includes(pathname);
  const fileStat = publicFile && fs.statSync(localPath,{throwIfNoEntry:false});
  if (fileStat?.isFile()) {
    const ext = path.extname(localPath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';

    if (ext === '.mp4') {
      return serveVideoWithRange(req, res, localPath);
    }

    const isImmutable = /\.(webp|splinecode|bin|glb|gltf|hdr|png|jpg|jpeg|gif|woff2|woff|ttf|svg|ico)$/i.test(ext) || pathname.startsWith('/assets/') || pathname.startsWith('/images/');
    const cacheHeader = isImmutable 
      ? 'public, max-age=31536000, immutable' 
      : (/\.(js|css)$/i.test(ext) ? 'public, max-age=86400, stale-while-revalidate=604800' : 'public, max-age=3600');

    const headers = {
      'Content-Type': contentType,
      'Cache-Control': pathname.startsWith('/data/') ? 'private, no-store' : cacheHeader,
      'Access-Control-Allow-Origin': '*'
    };
    const gzPath = ext === '.hdr' ? localPath + '.gz' : null;
    const gzStat = gzPath ? fs.statSync(gzPath, { throwIfNoEntry: false }) : null;
    if (startupAssets.has(pathname) || gzStat?.isFile()) {
      headers.Vary = 'Accept-Encoding';
      const encodings = (req.headers['accept-encoding'] || '').split(',');
      const acceptsGzip = encodings.some(value => {
        const match = /^\s*gzip\s*(?:;\s*q\s*=\s*([\d.]+))?\s*$/i.exec(value);
        return match && (match[1] === undefined || (Number(match[1]) > 0 && Number(match[1]) <= 1));
      });
      if (acceptsGzip) {
        if (gzStat?.isFile()) {
          res.writeHead(200, { ...headers, 'Content-Encoding':'gzip', 'Content-Length':gzStat.size });
          if (req.method === 'HEAD') return res.end();
          return fs.createReadStream(gzPath).on('error', () => res.destroy()).pipe(res);
        }
        const bytes = await compressedStartupAsset(localPath, fileStat.mtimeMs);
        if (bytes) {
          res.writeHead(200, { ...headers, 'Content-Encoding':'gzip', 'Content-Length':bytes.length });
          if (req.method === 'HEAD') return res.end();
          return res.end(bytes);
        }
      }
    }
    headers['Content-Length'] = fileStat.size;
    res.writeHead(200, headers);
    if (req.method === 'HEAD') return res.end();
    return fs.createReadStream(localPath).on('error', () => res.destroy()).pipe(res);
  }

  // Storefront JSON endpoints
  if (pathname === '/cart.js' || pathname === '/cart.json') {
    return sendJson(res, 200, {
      token: "cart_token_local",
      note: null,
      attributes: {},
      original_total_price: 0,
      total_price: 0,
      total_discount: 0,
      total_weight: 0.0,
      item_count: 0,
      items: [],
      requires_shipping: true,
      currency: "INR",
      items_subtotal_price: 0
    });
  }

  if (pathname === '/recommendations/products.json') {
    return sendJson(res, 200, { products: [] });
  }

  if (pathname === '/search/suggest.json') {
    return sendJson(res, 200, { resources: { results: { products: [] } } });
  }

  if (pathname === '/api/products') {
    return await handleGetProducts(req, res, parsedUrl);
  }

  // Fallback 404 (JSON formatted for JSON endpoints to prevent SyntaxError)
  if (pathname.endsWith('.json') || pathname.endsWith('.js') || pathname.startsWith('/api/')) {
    return sendJson(res, 404, { success: false, error: 'Endpoint not found', pathname });
  }

  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('404 Not Found');
  } catch (err) {
    const isPayloadTooLarge = err.message && err.message.includes('Payload too large');
    const isMalformedJson = err.message === 'Malformed JSON request body';
    const statusCode = isPayloadTooLarge ? 413 : (isMalformedJson ? 400 : 500);
    return sendJson(res, statusCode, {
      success: false,
      error: isPayloadTooLarge ? 'Payload Too Large' : 'Internal Server Error',
      message: isPayloadTooLarge || err.message === 'Malformed JSON request body'
        ? err.message
        : 'An unexpected server error occurred.'
    });
  }
}

const server = http.createServer(appHandler);
server.keepAliveTimeout = 65000; // 65s keep-alive window for AWS ALB / CloudFront compatibility
server.headersTimeout = 66000;
server.maxRequestsPerSocket = 0; // High-throughput socket re-use without premature resets

const cluster = require('cluster');
const os = require('os');

if (!process.env.VERCEL && require.main === module) {
  const numCPUs = (os.cpus() || []).length || 1;
  const isClusterMode = process.env.NODE_ENV === 'production' && numCPUs > 1 && process.env.DISABLE_CLUSTER !== 'true';

  if (isClusterMode && cluster.isPrimary) {
    console.log('\n==================================================');
    console.log('🚀 ALLEYRICH Multi-Core Cluster Active!');
    console.log('⚡ Master PID: ' + process.pid + ' - Spawning ' + numCPUs + ' Workers across CPU cores');
    console.log('==================================================\n');

    let reconLeaderWorkerId = null;
    const electReconLeader = () => {
      const aliveIds = Object.keys(cluster.workers || {})
        .map(Number)
        .filter(id => Number.isFinite(id) && cluster.workers[id] && !cluster.workers[id].isDead())
        .sort((a, b) => a - b);
      if (aliveIds.length === 0) {
        reconLeaderWorkerId = null;
        return;
      }
      if (reconLeaderWorkerId && aliveIds.includes(reconLeaderWorkerId)) return;
      reconLeaderWorkerId = aliveIds[0];
      try {
        cluster.workers[reconLeaderWorkerId].send({ type: 'recon-leader' });
      } catch (_) {}
    };

    for (let i = 0; i < numCPUs; i++) cluster.fork();
    electReconLeader();

    cluster.on('message', (source, message) => {
      if (!['catalog-updated','orders-updated'].includes(message?.type)) return;
      for (const worker of Object.values(cluster.workers)) {
        if (worker !== source && worker?.isConnected()) worker.send(message);
      }
    });

    cluster.on('exit', (w, code, signal) => {
      console.warn('Worker ' + w.process.pid + ' exited (' + (signal || code) + '). Spawning replacement...');
      const wasLeader = w.id === reconLeaderWorkerId;
      cluster.fork();
      if (wasLeader) {
        reconLeaderWorkerId = null;
        electReconLeader();
      }
    });
  } else {
    server.listen(PORT, () => {
      console.log('\n==================================================');
      console.log('🔥 ALLEYRICH Production Server Running! [PID: ' + process.pid + ']');
      console.log('📍 Storefront: http://localhost:' + PORT);
      console.log('⚡ Admin Portal: http://localhost:' + PORT + '/allyrich-hq (or /admin on localhost)');
      console.log('🎥 6 High-Definition Videos Ready & Streaming Locally');
      console.log('==================================================\n');
    });

    // Leader-only scheduled reconciliation (every 15 min) with automatic failover on leader crash
    let reconTimerStarted = false;
    const startReconLoop = () => {
      if (reconTimerStarted || process.env.NODE_ENV === 'test') return;
      reconTimerStarted = true;
    if (db?.isConfigured) {
      const retryReceipts=()=>receipts.drain().catch(()=>console.warn('Receipt retry deferred'));
      const receiptTimer=setInterval(retryReceipts,60000);
      receiptTimer.unref();
    }
      const reconTimer = setInterval(async () => {
        try {
          const r = await reconciliation.reconcileStuckOrders({
            mayReleasePaymentHold, cancelUnpaidReservation, releaseLocalCoupon,
            maxAgeMinutes: 30,
            releaseInventoryFn: releaseInventory,
            getAllOrdersFn: getAllOrders,
            readJsonFileFn: readJsonFile,
            writeJsonFileFn: writeJsonFile
          });
          if (r && r.reconciledCount > 0) {
            invalidateOrders();
            memoryOrdersLastFetch = 0;
            console.log(`♻️ [RECONCILIATION] Released inventory for ${r.reconciledCount} stale unpaid order(s):`, r.cancelledOrders);
          }
        } catch (err) {
          console.warn('[RECONCILIATION SCHEDULE NOTICE]:', err.message);
        }
      }, 15 * 60 * 1000);
      if (reconTimer.unref) reconTimer.unref();
    };

    if (!cluster.isWorker) {
      startReconLoop();
    } else {
      process.on('message', (msg) => {
        if (msg?.type === 'orders-updated') {
          invalidateOrders();
          memoryOrdersLastFetch = 0;
        }
        if (msg?.type === 'catalog-updated') {
          catalogRevision++;
          memoryProducts = null;
          memoryProductsLastFetch = 0;
          redis.clearLocalCatalog();
        }
        if (msg && msg.type === 'recon-leader') {
          startReconLoop();
        }
      });
    }
  }
}

module.exports = appHandler;
module.exports.server = server;