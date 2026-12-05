-- Human-readable summary of the customer's own last self-service edit
-- (/pedido/:token's "Editar pedido" — see updateMyOrderItems's
-- summarizeItemChanges) — shown in Ventas so the admin sees exactly what
-- was removed/added/quantity-adjusted, not just "se actualizó" with no detail.
ALTER TABLE orders ADD COLUMN last_edit_note TEXT NULL AFTER cancel_reason;
