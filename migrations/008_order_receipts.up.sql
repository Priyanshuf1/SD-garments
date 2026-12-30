CREATE TABLE IF NOT EXISTS order_receipts (
  order_id text PRIMARY KEY,
  attempts integer NOT NULL DEFAULT 0,
  next_attempt timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz,
  claim text
);
CREATE INDEX IF NOT EXISTS receipts_pending ON order_receipts(next_attempt) WHERE sent_at IS NULL;
CREATE INDEX IF NOT EXISTS orders_active_bag ON orders ((raw_data->>'recoveryCart')) WHERE status='payment_pending';
CREATE INDEX IF NOT EXISTS orders_bag_reference ON orders ((raw_data->>'bagReference'));
