-- Lets an admin flag a pending WhatsApp order as "nunca llegó el mensaje"
-- by hand, same meaning as the automatic 48h-stale detection in Orders.tsx
-- (see UNCONTACTED_STALE_HOURS) but settable immediately instead of having
-- to wait out the clock — e.g. the admin already knows from context (same
-- customer, same excuse) that this one isn't coming either. Counts the same
-- as the automatic case toward createOrder's ghost_orders_blocked check.
ALTER TABLE orders ADD COLUMN marked_uncontacted TINYINT(1) NOT NULL DEFAULT 0 AFTER ip_address;
