-- A confirmed Cashfree transaction can fund only one purchase.
CREATE UNIQUE INDEX IF NOT EXISTS payments_cashfree_paid_reference
ON payments(provider_payment_id)
WHERE provider = 'cashfree' AND status = 'paid' AND provider_payment_id IS NOT NULL;
