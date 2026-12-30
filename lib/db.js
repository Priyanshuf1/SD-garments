/**
 * ALLEYRICH AWS RDS PostgreSQL Native Database Adapter
 * High-performance connection pool using 'pg'.
 * Directly handles products, customers/profiles, orders, subscribers, wishlists, and webhook events.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Pool } = require('pg');

let pool = null;

function getConnectionString() {
  return process.env.DATABASE_URL || 
    (process.env.RDS_HOST ? `postgresql://${process.env.RDS_USER || 'postgres'}:${encodeURIComponent(process.env.RDS_PASSWORD || '')}@${process.env.RDS_HOST}:${process.env.RDS_PORT || 5432}/${process.env.RDS_DATABASE || 'allyrich'}` : null);
}

function initPool() {
  const connStr = getConnectionString();
  if (!connStr || pool) return pool;

  const isLocal = connStr.includes('@localhost') || 
                  connStr.includes('@127.0.0.1') || 
                  connStr.includes('@db:') || 
                  connStr.includes('@db/') ||
                  connStr.includes('@postgres:') || 
                  connStr.includes('@postgres/') ||
                  connStr.includes('sslmode=disable');
  const rawPoolMax = parseInt(process.env.DB_POOL_MAX || process.env.PG_POOL_MAX || '8', 10);
  const poolMax = Math.max(5, Math.min(Number.isFinite(rawPoolMax) ? rawPoolMax : 8, 25));
  const rejectUnauthorized = process.env.DB_SSL_REJECT_UNAUTHORIZED !== 'false';
  pool = new Pool({
    connectionString: connStr,
    ssl: isLocal ? false : { rejectUnauthorized },
    max: poolMax,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000,
    statement_timeout: 15000,
    idle_in_transaction_session_timeout: 10000
  });

  pool.on('error', (err) => {
    console.error('AWS RDS Pool Background Error:', err.message);
  });

  return pool;
}

const isAwsConfigured = Boolean(getConnectionString());

// Initialize pool if connection string exists
if (isAwsConfigured) {
  initPool();
  setTimeout(() => {
    initSchema();
  }, 1000);
}

const db = {
  schemaReady:!isAwsConfigured,
  async runInTransaction(callback) {
    const p = initPool();
    if (!p) throw new Error('AWS RDS Database not configured');
    const client = await p.connect();
    let releaseErr = undefined;
    try {
      await client.query('BEGIN;');
      const result = await callback(client);
      await client.query('COMMIT;');
      return result;
    } catch (err) {
      try {
        await client.query('ROLLBACK;');
      } catch (rbErr) {
        releaseErr = rbErr;
      }
      throw err;
    } finally {
      client.release(releaseErr);
    }
  },

  isConfigured: isAwsConfigured,
  get pool() {
    return initPool();
  },

  async query(text, params) {
    const p = initPool();
    if (!p) throw new Error('AWS RDS Database not configured');
    return p.query(text, params);
  },

  // 1. Products
  products: {
    async getAll() {
      const res = await db.query(`
        SELECT p.*, stock.quantities
        FROM products p
        LEFT JOIN (
          SELECT product_id, jsonb_object_agg(id, inventory_quantity) AS quantities
          FROM product_variants GROUP BY product_id
        ) stock ON stock.product_id = p.id
        ORDER BY p.title ASC
      `);
      return res.rows.map(r => ({
        id: r.id,
        handle: r.handle,
        title: r.title,
        body_html: r.body_html,
        vendor: r.vendor,
        category: r.category,
        department: r.raw_data?.department,
        sub_category: r.raw_data?.sub_category,
        fit: r.raw_data?.fit,
        product_type: r.product_type,
        homepage_section: r.homepage_section,
        tags: r.tags || [],
        variants: (r.variants || []).map(variant => {
          const quantity = r.quantities?.[variant.id];
          if (quantity == null) return variant;
          return { ...variant, inventory_quantity: quantity, available: quantity > 0 };
        }),
        images: r.images || [],
        published_at: r.published_at,
        created_at: r.created_at,
        updated_at: r.updated_at
      }));
    },

    async getByHandle(handle) {
      const res = await db.query('SELECT * FROM products WHERE handle = $1 LIMIT 1', [handle]);
      if (res.rows.length === 0) return null;
      const r = res.rows[0];
      return {
        id: r.id,
        handle: r.handle,
        title: r.title,
        body_html: r.body_html,
        vendor: r.vendor,
        category: r.category,
        department: r.raw_data?.department,
        sub_category: r.raw_data?.sub_category,
        fit: r.raw_data?.fit,
        product_type: r.product_type,
        homepage_section: r.homepage_section,
        tags: r.tags || [],
        variants: r.variants || [],
        images: r.images || [],
        published_at: r.published_at,
        created_at: r.created_at,
        updated_at: r.updated_at
      };
    },

    async upsert(p, client = null, { createOnly = false } = {}) {
      const q = client ? client.query.bind(client) : db.query.bind(db);
      const id = String(p.id || `prod_${Date.now()}`);
      const handle = String(p.handle || `prod-${Date.now()}`);
      const query = `
        INSERT INTO products (
          id, handle, title, body_html, vendor, category, product_type,
          homepage_section, tags, variants, images, published_at, updated_at, raw_data
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, NOW(), $13::jsonb)
        ON CONFLICT (handle) DO ${createOnly ? 'NOTHING' : `UPDATE SET
          title = EXCLUDED.title,
          body_html = EXCLUDED.body_html,
          vendor = EXCLUDED.vendor,
          category = EXCLUDED.category,
          product_type = EXCLUDED.product_type,
          homepage_section = EXCLUDED.homepage_section,
          tags = EXCLUDED.tags,
          variants = EXCLUDED.variants,
          images = EXCLUDED.images,
          raw_data = COALESCE(products.raw_data, '{}'::jsonb) || EXCLUDED.raw_data,
          updated_at = NOW()`}
        RETURNING *;
      `;
      const res = await q(query, [
        id,
        handle,
        p.title || 'Untitled Product',
        p.body_html || '',
        p.vendor || 'ALLEYRICH',
        p.category || 'streetwear',
        p.product_type || '',
        p.homepage_section || null,
        JSON.stringify(p.tags || []),
        JSON.stringify(p.variants || []),
        JSON.stringify(p.images || []),
        p.published_at || new Date().toISOString(),
        JSON.stringify({department:p.department, sub_category:p.sub_category, fit:p.fit})
      ]);
      return res.rows[0];
    },

    async delete(idOrHandle) {
      const res = await db.query('DELETE FROM products WHERE id = $1 OR handle = $1 RETURNING *', [String(idOrHandle)]);
      return res.rowCount > 0;
    }
  },

  // 2. Customers / Profiles
  customers: {
    async getByEmail(email) {
      if (!email) return null;
      const cleanEmail = email.trim().toLowerCase();
      const res = await db.query('SELECT * FROM customers WHERE LOWER(email) = $1 LIMIT 1', [cleanEmail]);
      if (res.rows.length === 0) return null;
      return res.rows[0];
    },

    async getById(id) {
      const res = await db.query('SELECT * FROM customers WHERE id = $1 LIMIT 1', [String(id)]);
      if (res.rows.length === 0) return null;
      return res.rows[0];
    },

    async getAll() {
      const res = await db.query('SELECT * FROM customers ORDER BY created_at DESC');
      return res.rows;
    },

    async upsert(cust, {insertOnly=false,profileFields=[]} = {}) {
      const id = String(cust.id || `cust_${Date.now()}`);
      const email = String(cust.email || '').trim().toLowerCase();
      const query = `
        INSERT INTO customers (
          id, email, name, phone, role, status, address, locality, city, state, pincode, country, wishlist, cart, password_hash, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, NOW())
        ON CONFLICT (email) ${insertOnly ? 'DO NOTHING' : `DO UPDATE SET
          name = COALESCE(NULLIF(EXCLUDED.name, ''), customers.name),
          phone = CASE WHEN 'phone'=ANY($17::text[]) THEN EXCLUDED.phone ELSE COALESCE(NULLIF(EXCLUDED.phone, ''), customers.phone) END,
          address = CASE WHEN 'address'=ANY($17::text[]) THEN EXCLUDED.address ELSE COALESCE(NULLIF(EXCLUDED.address, ''), customers.address) END,
          locality = CASE WHEN 'locality'=ANY($17::text[]) THEN EXCLUDED.locality ELSE COALESCE(NULLIF(EXCLUDED.locality, ''), customers.locality) END,
          city = CASE WHEN 'city'=ANY($17::text[]) THEN EXCLUDED.city ELSE COALESCE(NULLIF(EXCLUDED.city, ''), customers.city) END,
          state = CASE WHEN 'state'=ANY($17::text[]) THEN EXCLUDED.state ELSE COALESCE(NULLIF(EXCLUDED.state, ''), customers.state) END,
          pincode = CASE WHEN 'pincode'=ANY($17::text[]) THEN EXCLUDED.pincode ELSE COALESCE(NULLIF(EXCLUDED.pincode, ''), customers.pincode) END,
          country = CASE WHEN 'country'=ANY($17::text[]) THEN EXCLUDED.country ELSE COALESCE(NULLIF(EXCLUDED.country, ''), customers.country) END,
          wishlist = CASE WHEN EXCLUDED.wishlist IS NOT NULL AND jsonb_array_length(EXCLUDED.wishlist) > 0 THEN EXCLUDED.wishlist ELSE customers.wishlist END,
          cart = CASE WHEN $16::boolean THEN EXCLUDED.cart ELSE customers.cart END,
          password_hash = COALESCE(NULLIF(EXCLUDED.password_hash, ''), customers.password_hash),
          updated_at = NOW()`}
        RETURNING *;
      `;
      const params = [
        id,
        email,
        cust.name || '',
        cust.phone || '',
        cust.role || 'customer',
        cust.status || 'Active',
        cust.address || '',
        cust.locality || '',
        cust.city || '',
        cust.state || '',
        cust.pincode || '',
        cust.country || 'India',
        JSON.stringify(cust.wishlist || []),
        JSON.stringify(cust.cart || []),
        cust.password_hash || '',
        Array.isArray(cust.cart),
        profileFields
      ];
      const res = await db.query(query,insertOnly ? params.slice(0,15) : params);
      return res.rows[0];
    },

    async updateWishlist(email, wishlist) {
      const res = await db.query(
        'UPDATE customers SET wishlist = $1, updated_at = NOW() WHERE LOWER(email) = LOWER($2) RETURNING *',
        [JSON.stringify(wishlist || []), email]
      );
      return res.rows[0];
    },

    async updateCart(email, cart, expected) {
      const res = await db.query(
        'UPDATE customers SET cart = $1, updated_at = NOW() WHERE LOWER(email) = LOWER($2) AND ($3::jsonb IS NULL OR COALESCE(cart::jsonb,\'[]\'::jsonb)=$3::jsonb) RETURNING *',
        [JSON.stringify(cart || []), email, expected===undefined?null:JSON.stringify(expected)]
      );
      return res.rows[0];
    },

    async updatePassword(email, passwordHash) {
      const cleanEmail = String(email || '').trim().toLowerCase();
      const res = await db.query(
        'UPDATE customers SET password_hash = $1, updated_at = NOW() WHERE LOWER(email) = $2 RETURNING *',
        [passwordHash, cleanEmail]
      );
      return res.rows[0];
    }
  },

  // 3. Orders
  orders: {
    async getAll() {
      const res = await db.query('SELECT * FROM orders ORDER BY created_at DESC');
      return res.rows.map(r => {
        let raw = {};
        try {
          raw = typeof r.raw_data === 'string' ? JSON.parse(r.raw_data) : (r.raw_data || {});
        } catch (e) {}
        let shipAddr = r.shipping_address;
        if (typeof shipAddr === 'string') {
          try { shipAddr = JSON.parse(shipAddr); } catch(e) {}
        }
        let items = r.items;
        if (typeof items === 'string') {
          try { items = JSON.parse(items); } catch(e) {}
        }

        return {
          ...raw,
          id: r.id,
          status: r.status || raw.status || (r.payment_status === 'Paid' ? 'paid' : (r.fulfillment_status === 'Cancelled' ? 'cancelled' : 'created')),
          customer_id: r.customer_id || raw.customer_id,
          customer_email: r.customer_email || raw.customer_email || raw.customer?.email,
          customer: raw.customer || shipAddr || {},
          shipping_address: shipAddr || raw.customer || {},
          total: Number(r.total) || Number(raw.total) || 0,
          subtotal: Number(r.subtotal) || Number(raw.subtotal) || 0,
          items: items || raw.items || [],
          payment_status: r.payment_status || raw.paymentStatus || 'Pending',
          paymentStatus: r.payment_status || raw.paymentStatus || 'Pending',
          fulfillment_status: r.fulfillment_status || raw.orderStatus || 'Processing',
          orderStatus: r.fulfillment_status || raw.orderStatus || 'Processing',
          awb: r.awb || (raw.manualTracking ? '' : raw.trackingNumber) || '',
          trackingNumber: r.awb || raw.trackingNumber || '',
          delhiveryWaybill: r.awb || raw.delhiveryWaybill || '',
          cod_risk_score: r.cod_risk_score !== undefined && r.cod_risk_score !== null ? r.cod_risk_score : (raw.cod_risk_score || 0),
          cod_risk_reasons: r.cod_risk_reasons || raw.cod_risk_reasons || [],
          cod_risk_mode: r.cod_risk_mode || raw.cod_risk_mode || 'shadow',
          cod_risk_action: r.cod_risk_action || raw.cod_risk_action || 'ALLOW',
          cod_confirmed: r.cod_confirmed !== undefined && r.cod_confirmed !== null ? Boolean(r.cod_confirmed) : Boolean(raw.cod_confirmed),
          carrier: raw.carrier || (r.awb ? 'Delhivery Express Air Priority' : ''),
          trackingUrl: raw.trackingUrl || (r.awb ? `https://www.delhivery.com/track/package/${r.awb}` : ''),
          shippingLabelUrl: r.awb ? `/api/admin/orders/${r.id}/shipping-label` : '',
          created_at: r.created_at || raw.createdAt,
          createdAt: r.created_at || raw.createdAt,
          updated_at: r.updated_at || raw.updatedAt,
          updatedAt: r.updated_at || raw.updatedAt
        };
      }).filter(row=>!row.archivedAt || row.paymentReview);
    },

    async getById(id, client = null) {
      const res = client
        ? await client.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [String(id)])
        : await db.query('SELECT * FROM orders WHERE id = $1 LIMIT 1', [String(id)]);
      if (res.rows.length === 0) return null;
      const r = res.rows[0];
      let raw = {};
      try {
        raw = typeof r.raw_data === 'string' ? JSON.parse(r.raw_data) : (r.raw_data || {});
      } catch (e) {}
      let shipAddr = r.shipping_address;
      if (typeof shipAddr === 'string') {
        try { shipAddr = JSON.parse(shipAddr); } catch(e) {}
      }
      return {
        ...raw,
        id: r.id,
        status: r.status || raw.status || (r.payment_status === 'Paid' ? 'paid' : (r.fulfillment_status === 'Cancelled' ? 'cancelled' : 'created')),
        customer: raw.customer || shipAddr || {},
        items: raw.items || (typeof r.items === 'string' ? JSON.parse(r.items) : r.items) || [],
        total: Number(r.total) || Number(raw.total) || 0,
        subtotal: Number(r.subtotal) || Number(raw.subtotal) || 0,
        orderStatus: r.fulfillment_status || raw.orderStatus || 'Processing',
        paymentStatus: r.payment_status || raw.paymentStatus || 'Pending',
        trackingNumber: r.awb || raw.trackingNumber || '',
        delhiveryWaybill: r.awb || raw.delhiveryWaybill || '',
        createdAt: r.created_at || raw.createdAt,
        updatedAt: r.updated_at || raw.updatedAt
      };
    },

    async getByCustomerEmail(email) {
      const res = await db.query('SELECT * FROM orders WHERE LOWER(customer_email) = LOWER($1) ORDER BY created_at DESC', [email]);
      return res.rows;
    },

    async create(order, client = null) {
      const q = client ? client.query.bind(client) : db.query.bind(db);
      const id = String(order.id || `ORD-${Date.now()}`);
      const custEmail = (order.customer?.email || order.customer_email || order.email || '').toLowerCase();
      const status = order.orderStatus || order.fulfillment_status || 'Processing';
      const awb = order.manualTracking ? '' : order.trackingNumber || order.delhiveryWaybill || order.awb || '';
      const subtotalPaise = order.subtotal_paise !== undefined ? Number(order.subtotal_paise) : Math.round((Number(order.subtotal) || 0) * 100);
      const discountPaise = order.discount_paise !== undefined ? Number(order.discount_paise) : Math.round((Number(order.discount) || 0) * 100);
      const shippingPaise = order.shipping_paise !== undefined ? Number(order.shipping_paise) : Math.round((Number(order.shipping) || 0) * 100);
      const codFeePaise = order.cod_fee_paise !== undefined ? Number(order.cod_fee_paise) : Math.round((Number(order.codFee) || 0) * 100);
      const taxPaise = order.tax_paise !== undefined ? Number(order.tax_paise) : Math.round((Number(order.tax) || 0) * 100);
      const totalPaise = order.total_paise !== undefined ? Number(order.total_paise) : Math.round((Number(order.total) || 0) * 100);
      const idempotencyKey = order.idempotency_key || order.idempotencyKey || null;
      const unifiedStatus = String(
        order.status ||
        (order.paymentStatus === 'Paid' ? 'paid' : (status === 'Cancelled' ? 'cancelled' : 'created'))
      ).toLowerCase();
      const codRiskScore = Number(order.cod_risk_score || 0);
      const codRiskReasons = Array.isArray(order.cod_risk_reasons) ? order.cod_risk_reasons : [];
      const codRiskMode = String(order.cod_risk_mode || 'shadow');
      const codRiskAction = String(order.cod_risk_action || 'ALLOW');
      const codConfirmed = Boolean(order.cod_confirmed);

      const query = `
        INSERT INTO orders (
          id, customer_id, customer_email, total, subtotal, shipping_address, items, payment_status, fulfillment_status, awb, raw_data,
          subtotal_paise, discount_paise, shipping_paise, cod_fee_paise, tax_paise, total_paise, idempotency_key,
          status, cod_risk_score, cod_risk_reasons, cod_risk_mode, cod_risk_action, cod_confirmed, created_at, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, NOW(), NOW())
        ON CONFLICT (id) DO UPDATE SET
          customer_email = EXCLUDED.customer_email,
          total = CASE
            WHEN LOWER(COALESCE(orders.status, '')) IN ('paid', 'fulfilled', 'refunded') THEN orders.total
            ELSE EXCLUDED.total
          END,
          subtotal = CASE
            WHEN LOWER(COALESCE(orders.status, '')) IN ('paid', 'fulfilled', 'refunded') THEN orders.subtotal
            ELSE EXCLUDED.subtotal
          END,
          shipping_address = EXCLUDED.shipping_address,
          items = CASE
            WHEN LOWER(COALESCE(orders.status, '')) IN ('paid', 'fulfilled', 'refunded') THEN orders.items
            ELSE EXCLUDED.items
          END,
          payment_status = CASE
            WHEN LOWER(COALESCE(orders.status, '')) = 'refunded' THEN orders.payment_status
            WHEN LOWER(COALESCE(orders.status, '')) IN ('paid', 'fulfilled') AND LOWER(COALESCE(EXCLUDED.status, '')) IN ('created', 'payment_pending', 'pending', 'failed', 'cancelled') THEN orders.payment_status
            WHEN LOWER(COALESCE(orders.status, '')) = 'cancelled' AND LOWER(COALESCE(EXCLUDED.status, '')) IN ('created', 'payment_pending', 'pending', 'paid') THEN orders.payment_status
            ELSE EXCLUDED.payment_status
          END,
          fulfillment_status = CASE
            WHEN LOWER(COALESCE(orders.status, '')) = 'refunded' THEN orders.fulfillment_status
            WHEN LOWER(COALESCE(orders.status, '')) = 'fulfilled' AND LOWER(COALESCE(EXCLUDED.status, '')) <> 'refunded' THEN orders.fulfillment_status
            WHEN LOWER(COALESCE(orders.status, '')) = 'paid' AND LOWER(COALESCE(EXCLUDED.status, '')) IN ('created', 'payment_pending', 'pending', 'failed', 'cancelled') THEN orders.fulfillment_status
            WHEN LOWER(COALESCE(orders.status, '')) = 'cancelled' AND LOWER(COALESCE(EXCLUDED.status, '')) IN ('created', 'payment_pending', 'pending', 'paid') THEN orders.fulfillment_status
            ELSE EXCLUDED.fulfillment_status
          END,
          awb = COALESCE(NULLIF(EXCLUDED.awb, ''), orders.awb),
          raw_data = CASE
            WHEN orders.status='fulfilled' AND orders.payment_status='Pending COD' AND EXCLUDED.payment_status='Paid'
              THEN orders.raw_data || jsonb_build_object('paidAt',EXCLUDED.raw_data->'paidAt','paymentStatus','Paid','updatedAt',EXCLUDED.raw_data->'updatedAt')
            WHEN LOWER(COALESCE(orders.status, '')) = 'refunded' THEN orders.raw_data
            WHEN LOWER(COALESCE(orders.status, '')) = 'fulfilled' AND LOWER(COALESCE(EXCLUDED.status, '')) <> 'refunded' THEN orders.raw_data
            WHEN LOWER(COALESCE(orders.status, '')) = 'paid' AND LOWER(COALESCE(EXCLUDED.status, '')) IN ('created', 'payment_pending', 'pending', 'failed', 'cancelled') THEN orders.raw_data
            WHEN LOWER(COALESCE(orders.status, '')) = 'cancelled' AND LOWER(COALESCE(EXCLUDED.status, '')) IN ('created', 'payment_pending', 'pending', 'paid') THEN orders.raw_data
            ELSE EXCLUDED.raw_data
          END,
          subtotal_paise = CASE
            WHEN LOWER(COALESCE(orders.status, '')) IN ('paid', 'fulfilled', 'refunded') THEN orders.subtotal_paise
            ELSE EXCLUDED.subtotal_paise
          END,
          discount_paise = CASE
            WHEN LOWER(COALESCE(orders.status, '')) IN ('paid', 'fulfilled', 'refunded') THEN orders.discount_paise
            ELSE EXCLUDED.discount_paise
          END,
          shipping_paise = CASE
            WHEN LOWER(COALESCE(orders.status, '')) IN ('paid', 'fulfilled', 'refunded') THEN orders.shipping_paise
            ELSE EXCLUDED.shipping_paise
          END,
          cod_fee_paise = CASE
            WHEN LOWER(COALESCE(orders.status, '')) IN ('paid', 'fulfilled', 'refunded') THEN orders.cod_fee_paise
            ELSE EXCLUDED.cod_fee_paise
          END,
          tax_paise = CASE
            WHEN LOWER(COALESCE(orders.status, '')) IN ('paid', 'fulfilled', 'refunded') THEN orders.tax_paise
            ELSE EXCLUDED.tax_paise
          END,
          total_paise = CASE
            WHEN LOWER(COALESCE(orders.status, '')) IN ('paid', 'fulfilled', 'refunded') THEN orders.total_paise
            ELSE EXCLUDED.total_paise
          END,
          idempotency_key = COALESCE(EXCLUDED.idempotency_key, orders.idempotency_key),
          status = CASE
            WHEN LOWER(COALESCE(orders.status, '')) = 'refunded' THEN orders.status
            WHEN LOWER(COALESCE(orders.status, '')) = 'fulfilled' AND LOWER(COALESCE(EXCLUDED.status, '')) <> 'refunded' THEN orders.status
            WHEN LOWER(COALESCE(orders.status, '')) = 'paid' AND LOWER(COALESCE(EXCLUDED.status, '')) IN ('created', 'payment_pending', 'pending', 'failed', 'cancelled') THEN orders.status
            WHEN LOWER(COALESCE(orders.status, '')) = 'cancelled' AND LOWER(COALESCE(EXCLUDED.status, '')) IN ('created', 'payment_pending', 'pending', 'paid') THEN orders.status
            ELSE COALESCE(EXCLUDED.status, orders.status)
          END,
          cod_risk_score = EXCLUDED.cod_risk_score,
          cod_risk_reasons = EXCLUDED.cod_risk_reasons,
          cod_risk_mode = EXCLUDED.cod_risk_mode,
          cod_risk_action = EXCLUDED.cod_risk_action,
          cod_confirmed = EXCLUDED.cod_confirmed,
          updated_at = NOW()
        RETURNING *;
      `;
      const res = await q(query, [
        id,
        order.customer_id || order.userId || null,
        custEmail,
        Number(order.total) || (totalPaise / 100),
        Number(order.subtotal) || (subtotalPaise / 100),
        JSON.stringify(order.customer || order.shipping_address || {}),
        JSON.stringify(order.items || []),
        order.paymentStatus || order.payment_status || 'Pending',
        status,
        awb,
        JSON.stringify(order),
        subtotalPaise,
        discountPaise,
        shippingPaise,
        codFeePaise,
        taxPaise,
        totalPaise,
        idempotencyKey,
        unifiedStatus,
        codRiskScore,
        JSON.stringify(codRiskReasons),
        codRiskMode,
        codRiskAction,
        codConfirmed
      ]);
      return res.rows[0];
    },

    async getByIdempotencyKey(key, client = null) {
      if (!key) return null;
      const q = client ? client.query.bind(client) : db.query.bind(db);
      const res = await q('SELECT * FROM orders WHERE idempotency_key = $1 LIMIT 1', [String(key)]);
      if (res.rows.length === 0) return null;
      const r = res.rows[0];
      let raw = {};
      try {
        raw = typeof r.raw_data === 'string' ? JSON.parse(r.raw_data) : (r.raw_data || {});
      } catch (_) {}
      return { ...raw, ...r, total: Number(r.total), subtotal: Number(r.subtotal) };
    },

    async updateStatus(id, param2, param3, client = null) {
      // Phase 4: State Machine Transition (id, expectedStatus, nextStatus)
      if (typeof param2 === 'string' && typeof param3 === 'string') {
        const expectedStatus = param2.toLowerCase();
        const nextStatus = param3.toLowerCase();
        const q = client ? client.query.bind(client) : db.query.bind(db);
        const sql = `
          UPDATE orders
          SET status = $1::varchar,
              payment_status = CASE
                WHEN $1::varchar = 'paid' THEN 'Paid'
                WHEN $1::varchar = 'refunded' THEN 'Refunded'
                ELSE payment_status
              END,
              fulfillment_status = CASE
                WHEN $1::varchar = 'cancelled' THEN 'Cancelled'
                WHEN $1::varchar = 'fulfilled' THEN 'Delivered'
                WHEN $1::varchar = 'refunded' THEN 'Refunded'
                ELSE fulfillment_status
              END,
              updated_at = NOW()
          WHERE id = $2 AND LOWER(status) = $3
          RETURNING *;
        `;
        const res = await q(sql, [nextStatus, String(id), expectedStatus]);
        return res.rows[0] || null;
      }

      // Legacy patch: (id, { payment_status, fulfillment_status, awb, status })
      const updates = [];
      const values = [String(id)];
      let i = 2;
      const patch = param2 || {};

      if (patch.status !== undefined) {
        updates.push(`status = $${i++}`);
        values.push(patch.status);
      }
      if (patch.payment_status !== undefined) {
        updates.push(`payment_status = $${i++}`);
        values.push(patch.payment_status);
      }
      if (patch.fulfillment_status !== undefined) {
        updates.push(`fulfillment_status = $${i++}`);
        values.push(patch.fulfillment_status);
      }
      if (patch.awb !== undefined) {
        updates.push(`awb = $${i++}`);
        values.push(patch.awb);
      }

      updates.push(`updated_at = NOW()`);
      const q = client ? client.query.bind(client) : db.query.bind(db);
      const query = `UPDATE orders SET ${updates.join(', ')} WHERE id = $1 RETURNING *`;
      const res = await q(query, values);
      return res.rows[0];
    },

    async getStuckOrders(timeoutMs = 30 * 60 * 1000) {
      const sql = `
        SELECT * FROM orders
        WHERE (
          LOWER(COALESCE(status, '')) = 'payment_pending'
          OR (COALESCE(cod_confirmed, FALSE) = FALSE AND LOWER(COALESCE(payment_status, '')) = 'pending cod confirmation')
        )
          AND COALESCE(payment_status, '') <> 'Paid'
          AND COALESCE(fulfillment_status, '') NOT IN ('Cancelled', 'Delivered', 'Refunded')
          AND (raw_data IS NULL OR raw_data->>'inventoryReleasedAt' IS NULL)
          AND created_at < (NOW() - make_interval(secs => $1::double precision / 1000))
        ORDER BY created_at ASC;
      `;
      const res = await db.query(sql, [timeoutMs]);
      return res.rows.map(r => {
        let raw = {};
        try { raw = typeof r.raw_data === 'string' ? JSON.parse(r.raw_data) : (r.raw_data || {}); } catch (_) {}
        let items = r.items || raw.items || [];
        if (typeof items === 'string') {
          try { items = JSON.parse(items); } catch (_) { items = []; }
        }
        return {
          ...raw,
          id: r.id,
          status: r.status || raw.status || 'payment_pending',
          paymentStatus: r.payment_status || raw.paymentStatus || 'Pending',
          orderStatus: r.fulfillment_status || raw.orderStatus || 'Processing',
          items: Array.isArray(items) ? items : [],
          inventoryReleasedAt: raw.inventoryReleasedAt || null,
          cod_confirmed: r.cod_confirmed !== undefined && r.cod_confirmed !== null ? Boolean(r.cod_confirmed) : Boolean(raw.cod_confirmed),
          createdAt: r.created_at || raw.createdAt
        };
      });
    },

    async delete(id,client=null) {
      const res = await (client || db).query('DELETE FROM orders WHERE id = $1', [String(id)]);
      return res.rowCount > 0;
    }
  },

  // 4. Subscribers
  subscribers: {
    async getAll() {
      const res = await db.query('SELECT * FROM subscribers ORDER BY subscribed_at DESC');
      return res.rows;
    },

    async add(email, source = 'footer_newsletter', contact = {}) {
      const result = await db.query(`
        INSERT INTO subscribers (id, email, source, phone, name, whatsapp_consent, status, subscribed_at)
        VALUES ($1, $2, $3, $4, $5, $6, 'Active', NOW())
        ON CONFLICT DO NOTHING RETURNING *`,
        [contact.id || 'sub_'+crypto.randomUUID(), String(email || '').trim().toLowerCase() || null,
          source, contact.phone || null, contact.name || null, !!contact.phone && contact.whatsapp_consent === true]);
      return result.rows[0] || null;
    },

    async delete(idOrEmail) {
      const val = String(idOrEmail || '').trim();
      if (!val) return false;
      const res = await db.query('DELETE FROM subscribers WHERE id = $1 OR LOWER(email) = LOWER($2)', [val, val]);
      return res.rowCount > 0;
    }
  },

  // 5. OTP & Webhook Events
  events: {
    async setOtp(key, code, expiryMs = 10 * 60 * 1000) {
      const cleanKey = String(key || '').trim().toLowerCase();
      const event_id = cleanKey.startsWith('otp_') ? cleanKey : `OTP_${cleanKey}`;
      const payload = {
        key: cleanKey,
        email: cleanKey.replace(/^reset:/, ''),
        code: String(code),
        expiresAt: Date.now() + expiryMs
      };
      const query = `
        INSERT INTO webhook_events (event_id, event_type, order_id, payload, processed_at)
        VALUES ($1, 'otp_verification', $2, $3, NOW())
        ON CONFLICT (event_id) DO UPDATE SET
          payload = EXCLUDED.payload,
          processed_at = NOW();
      `;
      await db.query(query, [event_id, cleanKey, JSON.stringify(payload)]);
    },

    async getOtp(key) {
      const cleanKey = String(key || '').trim().toLowerCase();
      const event_id = cleanKey.startsWith('otp_') ? cleanKey : `OTP_${cleanKey}`;
      const res = await db.query('SELECT payload FROM webhook_events WHERE event_id = $1 LIMIT 1', [event_id]);
      if (res.rows.length === 0) return null;
      const payload = res.rows[0].payload;
      if (!payload) return null;
      if (payload.expiresAt && Date.now() > Number(payload.expiresAt)) {
        db.query('DELETE FROM webhook_events WHERE event_id = $1', [event_id]).catch(() => {});
        return null;
      }
      return payload;
    },

    async deleteOtp(key) {
      const cleanKey = String(key || '').trim().toLowerCase();
      const event_id = cleanKey.startsWith('otp_') ? cleanKey : `OTP_${cleanKey}`;
      await db.query('DELETE FROM webhook_events WHERE event_id = $1', [event_id]);
    }
  },

  // 6. Customer & Admin Sessions
  sessions: {
    async create({ id, userId, email, tokenHash, ip, userAgent, idleExpiresAt, absoluteExpiresAt }) {
      const sessId = id || `sess_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
      const cleanEmail = email ? String(email).trim().toLowerCase() : null;
      const q = `
        INSERT INTO customer_sessions (id, user_id, email, token_hash, ip, user_agent, idle_expires_at, absolute_expires_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        ON CONFLICT (token_hash) DO UPDATE SET
          last_active_at = CURRENT_TIMESTAMP,
          idle_expires_at = EXCLUDED.idle_expires_at,
          email = COALESCE(EXCLUDED.email, customer_sessions.email)
        RETURNING *;
      `;
      const res = await db.query(q, [sessId, userId, cleanEmail, tokenHash, ip, userAgent, idleExpiresAt, absoluteExpiresAt]);
      return res.rows[0];
    },

    async getByHash(tokenHash) {
      const res = await db.query('SELECT * FROM customer_sessions WHERE token_hash = $1 LIMIT 1;', [tokenHash]);
      return res.rows[0] || null;
    },

    async touch(tokenHash, newIdleExpiresAt) {
      await db.query(
        'UPDATE customer_sessions SET last_active_at = CURRENT_TIMESTAMP, idle_expires_at = $2 WHERE token_hash = $1;',
        [tokenHash, newIdleExpiresAt]
      );
    },

    async deleteByHash(tokenHash) {
      await db.query('DELETE FROM customer_sessions WHERE token_hash = $1;', [tokenHash]);
    },

    async deleteAllForUser(userId) {
      await db.query('DELETE FROM customer_sessions WHERE user_id = $1;', [userId]);
    }
  },

  adminSessions: {
    async create({ id, username, tokenHash, ip, expiresAt }) {
      const sessId = id || `asess_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
      const q = `
        INSERT INTO admin_sessions (id, username, token_hash, ip, expires_at)
        VALUES ($1, $2, $3, $4, $5)
        ON CONFLICT (token_hash) DO UPDATE SET
          last_active_at = CURRENT_TIMESTAMP,
          expires_at = EXCLUDED.expires_at
        RETURNING *;
      `;
      const res = await db.query(q, [sessId, username, tokenHash, ip, expiresAt]);
      return res.rows[0];
    },

    async getByHash(tokenHash) {
      const res = await db.query('SELECT * FROM admin_sessions WHERE token_hash = $1 LIMIT 1;', [tokenHash]);
      return res.rows[0] || null;
    },

    async deleteByHash(tokenHash) {
      await db.query('DELETE FROM admin_sessions WHERE token_hash = $1;', [tokenHash]);
    }
  },

  // 7. Append-Only Administrative Audit Log
  auditLog: {
    async create({ adminUsername, ipAddress, action, targetType = null, targetId = null, details = {} }) {
      const q = `
        INSERT INTO audit_log (admin_username, ip_address, action, target_type, target_id, details)
        VALUES ($1, $2, $3, $4, $5, $6)
        RETURNING id, created_at;
      `;
      const res = await db.query(q, [
        adminUsername,
        ipAddress,
        action,
        targetType,
        targetId,
        JSON.stringify(details || {})
      ]);
      return res.rows[0];
    },

    async query({ action = null, targetType = null, targetId = null, limit = 50, offset = 0 } = {}) {
      const conditions = [];
      const params = [];
      let idx = 1;

      if (action) {
        conditions.push(`action = $${idx++}`);
        params.push(action);
      }
      if (targetType) {
        conditions.push(`target_type = $${idx++}`);
        params.push(targetType);
      }
      if (targetId) {
        conditions.push(`target_id = $${idx++}`);
        params.push(targetId);
      }

      const safeLimit = Math.min(Math.max(1, Number(limit) || 50), 500);
      const safeOffset = Math.max(0, Number(offset) || 0);
      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
      params.push(safeLimit, safeOffset);
      const q = `
        SELECT id, admin_username, ip_address, action, target_type, target_id, details, created_at
        FROM audit_log
        ${whereClause}
        ORDER BY created_at DESC
        LIMIT $${idx++} OFFSET $${idx++};
      `;
      const res = await db.query(q, params);
      return res.rows;
    }
  },

  // 8. Payment Records
  payments: {
    async create({ id, orderId, provider, providerOrderId, providerPaymentId, amountPaise, currency = 'INR', status = 'pending', rawResponse = {} }, client = null) {
      const paymentId = id || `pay_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
      const q = `
        INSERT INTO payments (id, order_id, provider, provider_order_id, provider_payment_id, amount_paise, currency, status, raw_response)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        RETURNING *;
      `;
      const run = client ? client.query.bind(client) : db.query.bind(db);
      const res = await run(q, [
        paymentId,
        orderId,
        provider,
        providerOrderId || null,
        providerPaymentId || null,
        amountPaise,
        currency,
        status,
        JSON.stringify(rawResponse || {})
      ]);
      return res.rows[0];
    },

    async getByOrderId(orderId) {
      const res = await db.query('SELECT * FROM payments WHERE order_id = $1 ORDER BY created_at DESC;', [orderId]);
      return res.rows;
    },

    async getByProviderPaymentId(paymentId) {
      const res = await db.query('SELECT * FROM payments WHERE provider_payment_id = $1 LIMIT 1;', [paymentId]);
      return res.rows[0] || null;
    },

    async updateStatus(id, status, errorCode = null, errorDescription = null, rawResponse = null) {
      const q = `
        UPDATE payments
        SET status = $2, error_code = $3, error_description = $4,
            raw_response = COALESCE($5, raw_response),
            updated_at = CURRENT_TIMESTAMP
        WHERE id = $1
        RETURNING *;
      `;
      const res = await db.query(q, [
        id,
        status,
        errorCode,
        errorDescription,
        rawResponse ? JSON.stringify(rawResponse) : null
      ]);
      return res.rows[0] || null;
    }
  },

  // 9. Product Variants & Atomic Stock Control
  variants: {
    async getById(variantId, client = null) {
      const q = client ? client.query.bind(client) : db.query.bind(db);
      const res = await q('SELECT * FROM product_variants WHERE id = $1 LIMIT 1;', [String(variantId)]);
      return res.rows[0] || null;
    },

    async syncFromProduct(product, client = null, { forceStock = false, stockVariantId } = {}) {
      if (!product || !Array.isArray(product.variants)) return [];
      const q = client ? client.query.bind(client) : db.query.bind(db);
      const productId = String(product.id);
      const synced = [];

      for (const v of product.variants) {
        if (!v || !v.id) continue;
        const variantId = String(v.id);
        let sku = v.sku ? String(v.sku).trim() : null;
        if (sku) {
          const skuRes = await q('SELECT id FROM product_variants WHERE sku = $1 LIMIT 1;', [sku]);
          if (skuRes.rows.length > 0 && String(skuRes.rows[0].id) !== variantId) {
            sku = `${sku}-${variantId}`;
          }
        }
        const pricePaise = Math.round(Number(v.price || product.price || 0) * 100);
        const comparePaise = Math.round(Number(v.compare_at_price || product.compare_at_price || 0) * 100);
        const invQty = v.available === false ? 0 : Math.max(0, Math.floor(Number(v.inventory_quantity ?? 0)));
        const title = String(v.title || v.size || 'Default');
        const size = String(v.size || v.option1 || v.title || 'M');
        const isDropItem = Boolean(v.is_drop_item || (Array.isArray(product.tags) && product.tags.some(t => String(t).trim().toLowerCase()==='drop')));
        const maxQty = Math.max(1, Number(v.max_qty_per_customer || (isDropItem ? process.env.DROP_ITEM_MAX_QTY || 2 : 5)));

        const sql = `
          INSERT INTO product_variants (
            id, product_id, sku, title, size, price_paise, compare_at_price_paise,
            inventory_quantity, is_drop_item, max_qty_per_customer, updated_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NOW())
          ON CONFLICT (id) DO UPDATE SET
            sku = COALESCE(EXCLUDED.sku, product_variants.sku),
            title = EXCLUDED.title,
            size = EXCLUDED.size,
            price_paise = EXCLUDED.price_paise,
            compare_at_price_paise = EXCLUDED.compare_at_price_paise,
            inventory_quantity = ${(forceStock || variantId === stockVariantId || stockVariantId?.has?.(variantId)) ? 'EXCLUDED.inventory_quantity' : 'COALESCE(product_variants.inventory_quantity, EXCLUDED.inventory_quantity)'},
            is_drop_item = EXCLUDED.is_drop_item,
            max_qty_per_customer = EXCLUDED.max_qty_per_customer,
            updated_at = NOW()
          WHERE product_variants.product_id = EXCLUDED.product_id
          RETURNING *;
        `;
        const res = await q(sql, [
          variantId,
          productId,
          sku,
          title,
          size,
          pricePaise,
          comparePaise,
          invQty,
          isDropItem,
          maxQty
        ]);
        if (!res.rows[0]) throw new Error('Variant belongs to a different product');
        synced.push(res.rows[0]);
      }
      return synced;
    },

    async decrementStock(variantId, quantity, client = null) {
      if (!variantId) return null;
      const qty = Math.max(1, Math.floor(Number(quantity) || 1));
      const q = client ? client.query.bind(client) : db.query.bind(db);
      const res = await q(
        `UPDATE product_variants
         SET inventory_quantity = inventory_quantity - $1, updated_at = NOW()
         WHERE id = $2 AND inventory_quantity >= $1
         RETURNING *;`,
        [qty, String(variantId)]
      );
      return res.rows[0] || null;
    },

    async incrementStock(variantId, quantity, client = null) {
      if (!variantId) return null;
      const qty = Math.max(1, Math.floor(Number(quantity) || 1));
      const q = client ? client.query.bind(client) : db.query.bind(db);
      const res = await q(
        `UPDATE product_variants
         SET inventory_quantity = inventory_quantity + $1, updated_at = NOW()
         WHERE id = $2
         RETURNING *;`,
        [qty, String(variantId)]
      );
      return res.rows[0] || null;
    }
  },

  // 10. Coupons & Usage Ledger
  coupons: {
    async getAll(client = null) {
      const q = client ? client.query.bind(client) : db.query.bind(db);
      const res = await q('SELECT * FROM coupons ORDER BY created_at DESC;');
      return res.rows;
    },

    async get(code, client = null) {
      const cleanCode = String(code || '').trim().toUpperCase();
      if (!cleanCode) return null;
      const q = client ? client.query.bind(client) : db.query.bind(db);
      const res = await q('SELECT * FROM coupons WHERE UPPER(code) = $1 LIMIT 1;', [cleanCode]);
      return res.rows[0] || null;
    },

    async upsert(rule, client = null) {
      if (!rule || !rule.code) return null;
      const q = client ? client.query.bind(client) : db.query.bind(db);
      const code = String(rule.code).trim().toUpperCase();
      const minOrderPaise = rule.min_order_paise !== undefined
        ? Number(rule.min_order_paise)
        : Math.round(Number(rule.minOrderValue || 0) * 100);
      const maxDiscountPaise = rule.max_discount_paise !== undefined
        ? Number(rule.max_discount_paise)
        : Math.round(Number(rule.maxDiscount || 0) * 100);
      const globalLimit = rule.global_usage_limit !== undefined
        ? rule.global_usage_limit
        : (rule.usageLimit ?? null);
      const perUserLimit = rule.per_user_limit !== undefined
        ? Number(rule.per_user_limit)
        : Number(rule.perUserLimit ?? 1);
      const usageCount = rule.usage_count !== undefined
        ? Number(rule.usage_count)
        : Number(rule.usageCount || 0);
      const isActive = rule.is_active !== undefined
        ? Boolean(rule.is_active)
        : (rule.isActive !== false);
      const expiresAt = rule.expires_at ?? rule.expiresAt ?? null;

      const sql = `
        INSERT INTO coupons (
          code, type, value, min_order_paise, max_discount_paise,
          global_usage_limit, per_user_limit, usage_count, is_active, expires_at, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NOW())
        ON CONFLICT (code) DO UPDATE SET
          type = EXCLUDED.type,
          value = EXCLUDED.value,
          min_order_paise = EXCLUDED.min_order_paise,
          max_discount_paise = EXCLUDED.max_discount_paise,
          global_usage_limit = EXCLUDED.global_usage_limit,
          per_user_limit = EXCLUDED.per_user_limit,
          is_active = EXCLUDED.is_active,
          expires_at = EXCLUDED.expires_at,
          updated_at = NOW()
        RETURNING *;
      `;
      const res = await q(sql, [
        code,
        String(rule.type || 'percentage'),
        Number(rule.value || 0),
        minOrderPaise,
        maxDiscountPaise,
        globalLimit === null || globalLimit === '' ? null : Number(globalLimit),
        perUserLimit,
        usageCount,
        isActive,
        expiresAt
      ]);
      return res.rows[0] || null;
    },

    async delete(code, client = null) {
      const cleanCode = String(code || '').trim().toUpperCase();
      if (!cleanCode) return false;
      const q = client ? client.query.bind(client) : db.query.bind(db);
      const res = await q('DELETE FROM coupons WHERE UPPER(code) = $1 AND usage_count = 0;', [cleanCode]);
      return res.rowCount > 0;
    },

    async getUserUsageCount(code, email, client = null) {
      const cleanCode = String(code || '').trim().toUpperCase();
      const cleanEmail = String(email || '').trim().toLowerCase();
      if (!cleanCode || !cleanEmail) return 0;
      const q = client ? client.query.bind(client) : db.query.bind(db);
      const res = await q(
        'SELECT count(*)::int AS cnt FROM coupon_usages WHERE UPPER(coupon_code) = $1 AND LOWER(customer_email) = $2;',
        [cleanCode, cleanEmail]
      );
      return res.rows[0]?.cnt || 0;
    },

    async recordUsage({ coupon_code, order_id, customer_id = null, customer_email, discount_paise = 0 }, client = null) {
      const cleanCode = String(coupon_code || '').trim().toUpperCase();
      const cleanEmail = String(customer_email || '').trim().toLowerCase();
      if (!cleanCode || !order_id) return null;
      const q = client ? client.query.bind(client) : db.query.bind(db);

      const couponRes = await q('SELECT * FROM coupons WHERE UPPER(code) = $1 LIMIT 1 FOR UPDATE;', [cleanCode]);
      if (couponRes.rows.length === 0) {
        const err = new Error(`Coupon '${cleanCode}' does not exist in database`);
        err.statusCode = 400;
        throw err;
      }
      const coupon = couponRes.rows[0];
      const canonicalCode = coupon.code;

      if (coupon.is_active === false) {
        const err = new Error(`Coupon '${canonicalCode}' is no longer active`);
        err.statusCode = 409;
        throw err;
      }
      if (coupon.expires_at && Date.now() > new Date(coupon.expires_at).getTime()) {
        const err = new Error(`Coupon '${canonicalCode}' has expired`);
        err.statusCode = 409;
        throw err;
      }

      const perUserLimit = coupon.per_user_limit !== null && coupon.per_user_limit !== undefined
        ? Number(coupon.per_user_limit)
        : 1;
      if (cleanEmail && perUserLimit > 0) {
        const userCountRes = await q(
          'SELECT count(*)::int AS cnt FROM coupon_usages WHERE UPPER(coupon_code) = $1 AND LOWER(customer_email) = $2;',
          [cleanCode, cleanEmail]
        );
        const usedByUser = userCountRes.rows[0]?.cnt || 0;
        if (usedByUser >= perUserLimit) {
          const err = new Error(`Coupon '${canonicalCode}' per-user usage limit reached`);
          err.statusCode = 409;
          throw err;
        }
      }

      const updRes = await q(
        `UPDATE coupons SET usage_count = usage_count + 1, updated_at = NOW()
         WHERE code = $1 AND (global_usage_limit IS NULL OR usage_count < global_usage_limit)
         RETURNING *;`,
        [canonicalCode]
      );
      if (updRes.rowCount === 0) {
        const err = new Error(`Coupon '${canonicalCode}' usage limit reached`);
        err.statusCode = 409;
        throw err;
      }

      const ins = await q(
        `INSERT INTO coupon_usages (coupon_code, order_id, customer_id, customer_email, discount_paise)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING *;`,
        [canonicalCode, String(order_id), customer_id ? String(customer_id) : null, cleanEmail, Math.round(Number(discount_paise) || 0)]
      );
      return ins.rows[0] || null;
    }
  }
};

module.exports = db;


async function initSchema() {
  let lockClient = null;
  try {
    const p = initPool();
    if (!p) return;
    lockClient = await p.connect();
    await lockClient.query('SELECT pg_advisory_lock(492026);');
    await p.query(`
      CREATE TABLE IF NOT EXISTS products (
        id TEXT PRIMARY KEY,
        handle TEXT UNIQUE NOT NULL,
        title TEXT NOT NULL,
        body_html TEXT,
        vendor TEXT,
        category TEXT,
        product_type TEXT,
        homepage_section TEXT,
        tags JSONB DEFAULT '[]'::jsonb,
        variants JSONB DEFAULT '[]'::jsonb,
        images JSONB DEFAULT '[]'::jsonb,
        raw_data JSONB,
        published_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_products_handle ON products(handle);
      CREATE INDEX IF NOT EXISTS idx_products_category ON products(category);
      CREATE INDEX IF NOT EXISTS idx_products_homepage ON products(homepage_section);

      CREATE TABLE IF NOT EXISTS customers (
        id TEXT PRIMARY KEY,
        email TEXT UNIQUE NOT NULL,
        name TEXT,
        phone TEXT,
        role TEXT DEFAULT 'customer',
        status TEXT DEFAULT 'Active',
        address TEXT,
        locality TEXT,
        city TEXT,
        state TEXT,
        pincode TEXT,
        country TEXT DEFAULT 'India',
        wishlist JSONB DEFAULT '[]'::jsonb,
        cart JSONB DEFAULT '[]'::jsonb,
        password_hash TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_customers_email ON customers(email);

      CREATE TABLE IF NOT EXISTS profiles (
        id TEXT PRIMARY KEY,
        email TEXT,
        full_name TEXT,
        phone TEXT,
        role TEXT DEFAULT 'customer',
        avatar_url TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS orders (
        id TEXT PRIMARY KEY,
        customer_id TEXT,
        customer_email TEXT,
        total NUMERIC DEFAULT 0,
        subtotal NUMERIC DEFAULT 0,
        shipping_address JSONB,
        items JSONB DEFAULT '[]'::jsonb,
        payment_status TEXT DEFAULT 'Pending',
        fulfillment_status TEXT DEFAULT 'Unfulfilled',
        awb TEXT,
        raw_data JSONB,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_orders_customer ON orders(customer_email);

      CREATE TABLE IF NOT EXISTS subscribers (
        id TEXT PRIMARY KEY,
        email TEXT UNIQUE NOT NULL,
        source TEXT DEFAULT 'footer_newsletter',
        status TEXT DEFAULT 'Active',
        subscribed_at TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_subscribers_email ON subscribers(email);

      CREATE TABLE IF NOT EXISTS webhook_events (
        event_id TEXT PRIMARY KEY,
        event_type TEXT NOT NULL,
        order_id TEXT,
        payload JSONB NOT NULL,
        processed_at TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_webhook_events_type ON webhook_events(event_type);
      CREATE INDEX IF NOT EXISTS idx_webhook_events_order ON webhook_events(order_id);

      CREATE TABLE IF NOT EXISTS wishlists (
        id SERIAL PRIMARY KEY,
        user_id TEXT NOT NULL,
        product_id TEXT NOT NULL,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE(user_id, product_id)
      );
      CREATE INDEX IF NOT EXISTS idx_wishlists_user ON wishlists(user_id);

      CREATE TABLE IF NOT EXISTS customer_sessions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        email TEXT,
        token_hash TEXT UNIQUE NOT NULL,
        ip TEXT,
        user_agent TEXT,
        last_active_at TIMESTAMPTZ DEFAULT NOW(),
        idle_expires_at TIMESTAMPTZ NOT NULL,
        absolute_expires_at TIMESTAMPTZ NOT NULL,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_customer_sessions_token ON customer_sessions(token_hash);
      CREATE INDEX IF NOT EXISTS idx_customer_sessions_user ON customer_sessions(user_id);
      ALTER TABLE customer_sessions ADD COLUMN IF NOT EXISTS email TEXT;

      CREATE TABLE IF NOT EXISTS admin_sessions (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL,
        token_hash TEXT UNIQUE NOT NULL,
        ip TEXT,
        last_active_at TIMESTAMPTZ DEFAULT NOW(),
        expires_at TIMESTAMPTZ NOT NULL,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_admin_sessions_token ON admin_sessions(token_hash);
    `);
    console.log('✓ PostgreSQL schema verified/initialized successfully.');
    // Run additive schema migrations from /migrations
    try {
      const migrate = require('./migrate.js');
      await migrate.runMigrations(p, 'up');
      db.schemaReady=true;
    } catch (migErr) {
      console.error('Schema migration failed:',migErr.message);
      return;
    }


    // Seed and synchronize products from data/products.json if missing or incomplete
    const prodPath = path.join(__dirname, '..', 'data', 'products.json');
    if (fs.existsSync(prodPath)) {
      try {
        const raw = JSON.parse(fs.readFileSync(prodPath, 'utf8'));
        const prods = Array.isArray(raw) ? raw : (raw.products || []);
        const countRes = await p.query('SELECT count(*) FROM products;');
        const dbCount = parseInt(countRes.rows[0].count, 10);
        const forceSeed = process.env.FORCE_CATALOG_SEED === 'true';

        if (dbCount === 0 || forceSeed) {
          console.log(`PostgreSQL catalog seed triggered (${dbCount} existing products, forceSeed=${forceSeed}). Syncing from local JSON...`);
          for (const pr of prods) {
            const savedProd = await db.products.upsert(pr, p);
            await db.variants.syncFromProduct({ ...pr, id: (savedProd && savedProd.id) ? savedProd.id : pr.id }, p);
          }
          console.log(`✓ Successfully seeded and synchronized ${prods.length} products and variants into PostgreSQL database.`);
        }
      } catch (seedErr) {
        console.warn('PostgreSQL product seed parsing notice:', seedErr.message);
      }
    }

    // Seed coupons from data/discounts.json if empty
    const discPath = path.join(__dirname, '..', 'data', 'discounts.json');
    if (fs.existsSync(discPath)) {
      try {
        const couponCountRes = await p.query('SELECT count(*) FROM coupons;');
        const couponCount = parseInt(couponCountRes.rows[0].count, 10);
        if (couponCount === 0) {
          const discounts = JSON.parse(fs.readFileSync(discPath, 'utf8'));
          if (Array.isArray(discounts)) {
            for (const rule of discounts) {
              await db.coupons.upsert(rule, p);
            }
            console.log(`✓ Successfully seeded ${discounts.length} coupons into PostgreSQL database.`);
          }
        }
      } catch (coupErr) {
        console.warn('PostgreSQL coupon seed notice:', coupErr.message);
      }
    }
  } catch (err) {
    console.warn('PostgreSQL schema auto-init notice:', err.message);
  } finally {
    if (lockClient) {
      try { await lockClient.query('SELECT pg_advisory_unlock(492026);'); } catch (_) {}
      lockClient.release();
    }
  }
}
