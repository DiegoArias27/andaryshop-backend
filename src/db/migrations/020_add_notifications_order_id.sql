-- Lets a notification point at a specific order (e.g. "order_updated", when
-- a customer self-service-edits their pending order) so clicking it in the
-- admin can jump straight to that order in Ventas, same as product_id
-- already does for a stock alert.
ALTER TABLE notifications
  ADD COLUMN order_id INT NULL AFTER product_id,
  ADD CONSTRAINT fk_notifications_order FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE SET NULL;
