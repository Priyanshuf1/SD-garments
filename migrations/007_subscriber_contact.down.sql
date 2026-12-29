-- Refuse to discard contact details during rollback.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM subscribers WHERE email IS NULL OR NULLIF(phone,'') IS NOT NULL OR NULLIF(name,'') IS NOT NULL) THEN
    RAISE EXCEPTION 'Export subscriber contact details and reconcile phone signups before rollback';
  END IF;
END $$;
ALTER TABLE subscribers ALTER COLUMN email SET NOT NULL;
ALTER TABLE subscribers DROP CONSTRAINT IF EXISTS subscribers_contact_required;
DROP INDEX IF EXISTS subscriber_phone_unique;
ALTER TABLE subscribers DROP COLUMN IF EXISTS phone;
ALTER TABLE subscribers DROP COLUMN IF EXISTS whatsapp_consent;
ALTER TABLE subscribers DROP COLUMN IF EXISTS name;
