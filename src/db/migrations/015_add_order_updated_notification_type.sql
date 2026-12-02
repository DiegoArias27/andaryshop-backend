ALTER TABLE notifications
  MODIFY COLUMN type ENUM('low_stock','out_of_stock','cash_cut','whatsapp_order','order_updated') NOT NULL;
