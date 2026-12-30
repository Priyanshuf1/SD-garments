'use strict';
const {randomUUID} = require('node:crypto');

// Write the job in the order transaction. A worker may claim it after commit.
// A lease lets a different worker retry after a crash without holding SQL locks during mail delivery.
module.exports = function receipts(db, send) {
  async function enqueue(client,id) {
    await client.query('INSERT INTO order_receipts(order_id) VALUES ($1) ON CONFLICT DO NOTHING',[id]);
  }
  async function deliver(id,manual=false) {
    const claim=randomUUID();
    const taken=await db.query(`UPDATE order_receipts SET attempts=attempts+1,
      next_attempt=now()+interval '10 minutes',claim=$2
      WHERE order_id=$1 AND sent_at IS NULL AND
      (next_attempt<=now() OR ($3 AND claim IS NULL)) RETURNING attempts`,[id,claim,manual]);
    if (!taken.rows.length) return false;
    const order=await db.orders.getById(id);
    if (!order || order.inventoryReleasedAt || /cancelled|refunded/i.test(order.orderStatus)) {
      await db.query('DELETE FROM order_receipts WHERE order_id=$1 AND claim=$2',[id,claim]);
      return false;
    }
    const ok=await send(order).catch(()=>false);
    await db.query(`UPDATE order_receipts SET claim=NULL,
      sent_at=CASE WHEN $3 THEN now() ELSE NULL END,
      next_attempt=now()+make_interval(mins=>LEAST(360,5*(1<<LEAST(attempts,6))))
      WHERE order_id=$1 AND claim=$2`,[id,claim,!!ok]);
    return !!ok;
  }
  async function drain() {
    const due=await db.query(`SELECT order_id FROM order_receipts WHERE sent_at IS NULL
      AND next_attempt<=now() AND attempts<8 ORDER BY next_attempt LIMIT 20`);
    for (const {order_id} of due.rows) await deliver(order_id);
  }
  return {enqueue,deliver,drain};
};
