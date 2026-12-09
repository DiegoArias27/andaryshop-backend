-- Structured twin of last_edit_note (see summarizeItemChanges) — lets the
-- admin's order detail actually RENDER what changed in the customer's last
-- self-service edit (/pedido/:token), not just read it as prose. Needed
-- because two order_items rows can share the exact same name/size/color
-- here (each physical piece is its own product row), so the admin can't
-- always tell which real row an "Agregó: X" in the text refers to — and a
-- REMOVED/replaced line has no row left at all to point at once
-- replaceOrderItems wipes it, so it has to be kept here instead.
-- Shape: { added: [{productId,name,size,colorName,quantity,image}], removed: [...] } — same scope as last_edit_note (only the latest edit, overwritten whole each time).
ALTER TABLE orders ADD COLUMN last_edit_diff_json JSON NULL AFTER last_edit_note;
