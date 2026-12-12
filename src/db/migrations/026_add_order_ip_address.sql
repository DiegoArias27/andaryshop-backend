-- Lets createOrder detect a repeat "ghost" submitter — a guest whose past
-- WhatsApp orders sat untouched (never even reached fulfillment_status
-- 'missing' -> anything else) because the customer never actually sent the
-- WhatsApp message. NULL for a POS sale (no browser request behind it) or
-- any order created before this column existed.
ALTER TABLE orders ADD COLUMN ip_address VARCHAR(45) NULL AFTER guest_name;
