-- Two new stages between 'packaging' and 'delivered' — "Paquete listo" and
-- "Enviado" — see orders.controller.js's updated fulfillment_status comment
-- for what the full stage order now means (the reservation point moved to
-- leaving 'missing', not confirming the sale).
ALTER TABLE orders
  MODIFY COLUMN fulfillment_status ENUM('missing','pending','packaging','ready','shipped','delivered') NULL;
