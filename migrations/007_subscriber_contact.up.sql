-- Preserve both channels submitted by the storefront. Existing email rows stay valid.
ALTER TABLE subscribers ADD COLUMN IF NOT EXISTS phone TEXT;
ALTER TABLE subscribers ADD COLUMN IF NOT EXISTS whatsapp_consent BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE subscribers ADD COLUMN IF NOT EXISTS name TEXT;
ALTER TABLE subscribers ALTER COLUMN email DROP NOT NULL;
ALTER TABLE subscribers ADD CONSTRAINT subscribers_contact_required CHECK
  (NULLIF(BTRIM(email),'') IS NOT NULL OR NULLIF(BTRIM(phone),'') IS NOT NULL) NOT VALID;
CREATE UNIQUE INDEX IF NOT EXISTS subscriber_phone_unique ON subscribers(phone)
  WHERE phone IS NOT NULL AND phone <> '';
