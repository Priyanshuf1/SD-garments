'use strict';

const db = require('./db.js');
const { transitionOrder, ORDER_STATUSES } = require('./orderStateMachine.js');
const security = require('./security.js');

/**
 * Reconciles stuck 'payment_pending' orders and expires inventory holds.
 *
 * @param {object} options
 * @param {number} [options.maxAgeMinutes=30] - Age threshold after which unpaid orders are cancelled
 * @param {Function} [options.releaseInventoryFn] - Callback to return items to catalog inventory
 * @param {Function} [options.getAllOrdersFn] - Function to read current orders
 * @param {Function} [options.writeJsonFileFn] - Function to persist orders to disk
 * @returns {Promise<{ reconciledCount: number, ordersChecked: number, cancelledOrders: string[] }>}
 */
async function reconcileStuckOrders({
  maxAgeMinutes = Number(process.env.COD_CONFIRMATION_TIMEOUT_MINUTES) || 60,
  mayReleasePaymentHold = null,
  cancelUnpaidReservation = null,
  releaseLocalCoupon = null,
  releaseInventoryFn = null,
  getAllOrdersFn = null,
  readJsonFileFn = null,
  writeJsonFileFn = null
} = {}) {
  const timeoutMs = maxAgeMinutes * 60 * 1000;
  const now = Date.now();
  const cancelledOrders = [];
  const dbActive = Boolean(db && db.isConfigured && db.orders);

  let pendingOrders = [];
  let dbQueried = false;

  // 1. Fetch from Database if available
  if (dbActive && typeof db.orders.getStuckOrders === 'function') {
    try {
      pendingOrders = await db.orders.getStuckOrders(timeoutMs);
      dbQueried = true;
    } catch (dbErr) {
      if (process.env.ALLOW_JSON_FALLBACK === 'false') {
        throw dbErr;
      }
      console.warn('[RECONCILIATION] DB stuck-order query failed:', dbErr.message);
    }
  }

  // 2. Fallback to memory / local JSON only when DB is unconfigured or unavailable (and fallback allowed)
  if (!dbQueried && pendingOrders.length === 0 && (!dbActive || process.env.ALLOW_JSON_FALLBACK !== 'false')) {
    let all = [];
    if (typeof getAllOrdersFn === 'function') {
      try { all = await getAllOrdersFn(); } catch (_) {}
    }
    if (typeof readJsonFileFn === 'function') {
      const diskOrders = readJsonFileFn('orders.json', []);
      if (diskOrders.length >= all.length) all = diskOrders;
    }
    pendingOrders = all.filter(o => {
      if (o.inventoryReleasedAt) return false;
      const payLower = String(o.paymentStatus || o.payment_status || '').toLowerCase();
      const status = String(o.status || (payLower === 'pending' ? 'payment_pending' : '')).toLowerCase();
      if (status === ORDER_STATUSES.CANCELLED || status === ORDER_STATUSES.PAID || status === ORDER_STATUSES.FULFILLED || status === ORDER_STATUSES.REFUNDED || String(o.orderStatus || '').toLowerCase() === 'cancelled' || payLower === 'paid') return false;
      const isUnconfirmedCod = payLower === 'pending cod confirmation' && !o.cod_confirmed;
      const created = new Date(o.createdAt || o.created_at || 0).getTime();
      return (status === ORDER_STATUSES.PAYMENT_PENDING || status === 'pending' || isUnconfirmedCod) && (now - created) > timeoutMs;
    });
  }

  for (const order of pendingOrders) {
    try {
      if (order.inventoryReleasedAt) continue;
      const payLower = String(order.paymentStatus || order.payment_status || '').toLowerCase();
      if (payLower === 'paid' || payLower === 'refunded') continue;

      const current = String(order.status || (payLower === 'pending' ? ORDER_STATUSES.PAYMENT_PENDING : ORDER_STATUSES.CREATED)).toLowerCase();
      if ([ORDER_STATUSES.PAID, ORDER_STATUSES.FULFILLED, ORDER_STATUSES.CANCELLED, ORDER_STATUSES.REFUNDED].includes(current)) continue;

      if (mayReleasePaymentHold && !await mayReleasePaymentHold(order)) continue;

      if (dbActive && cancelUnpaidReservation && /cashfree/i.test(order.paymentMethod)) {
        if (await cancelUnpaidReservation(order)) cancelledOrders.push(order.id);
        continue;
      }

      // Atomically transition from expected unpaid state -> cancelled BEFORE releasing inventory.
      // If a payment webhook concurrently moved this order to 'paid', transitionOrder throws 409 and we skip safely.
      const updated = await transitionOrder(order.id, current, ORDER_STATUSES.CANCELLED, {
        readJsonFile: typeof readJsonFileFn === 'function' ? readJsonFileFn : () => pendingOrders,
        writeJsonFile: writeJsonFileFn
      });

      if (updated) {
        const updatedStatus = String(updated.status || '').toLowerCase();
        const updatedPay = String(updated.payment_status || updated.paymentStatus || '').toLowerCase();
        if (updatedPay === 'paid' || updatedStatus !== ORDER_STATUSES.CANCELLED) {
          continue;
        }
      }

      let orderItems = order.items;
      if (typeof orderItems === 'string') {
        try { orderItems = JSON.parse(orderItems); } catch (_) { orderItems = []; }
      }

      // Release reserved stock hold safely (only once, after CAS transition succeeded)
      const releasedAt = new Date().toISOString();
      if (typeof releaseInventoryFn === 'function' && Array.isArray(orderItems) && orderItems.length > 0) {
        await releaseInventoryFn(orderItems);
      }

      if (!dbActive && releaseLocalCoupon) releaseLocalCoupon(order);
      order.inventoryReleasedAt = releasedAt;
      order.orderStatus = 'Cancelled';
      order.status = ORDER_STATUSES.CANCELLED;
      if (typeof readJsonFileFn === 'function' && typeof writeJsonFileFn === 'function') {
        const diskOrders = readJsonFileFn('orders.json', []);
        const idx = diskOrders.findIndex(x => String(x.id) === String(order.id));
        if (idx >= 0) {
          diskOrders[idx].inventoryReleasedAt = releasedAt;
          diskOrders[idx].orderStatus = 'Cancelled';
          diskOrders[idx].status = ORDER_STATUSES.CANCELLED;
          writeJsonFileFn('orders.json', diskOrders);
        }
      }

      // Guarded metadata update only — NEVER use db.orders.create() upsert which could overwrite a concurrently Paid order.
      if (dbActive && typeof db.query === 'function') {
        await db.query(
          `UPDATE orders
           SET raw_data = COALESCE(raw_data, '{}'::jsonb) || jsonb_build_object('inventoryReleasedAt', $2::text),
               updated_at = NOW()
           WHERE id = $1
             AND LOWER(COALESCE(status, '')) = 'cancelled'
             AND COALESCE(LOWER(payment_status), '') <> 'paid'
             AND (raw_data IS NULL OR raw_data->>'inventoryReleasedAt' IS NULL);`,
          [String(order.id), releasedAt]
        ).catch(() => {});
      }

      // Log in append-only administrative audit trail
      if (security && typeof security.logAuditAsync === 'function') {
        await security.logAuditAsync({
          adminUsername: 'system_reconciliation',
          ipAddress: '127.0.0.1',
          action: 'order_reconciliation_timeout',
          targetType: 'order',
          targetId: order.id,
          details: {
            reason: 'payment_pending_timeout',
            timeoutMinutes: maxAgeMinutes
          }
        });
      }

      cancelledOrders.push(order.id);
    } catch (err) {
      console.warn(`[RECONCILIATION] Failed to cancel stuck order ${order.id}:`, err.message);
    }
  }

  return {
    reconciledCount: cancelledOrders.length,
    ordersChecked: pendingOrders.length,
    cancelledOrders
  };
}

module.exports = {
  reconcileStuckOrders
};
