-- "Poner en espera" in Punto de Venta used to live only in sessionStorage
-- (lost on closing the browser or switching devices) — now persisted here
-- so a held sale survives both.
CREATE TABLE IF NOT EXISTS held_sales (
  id VARCHAR(40) PRIMARY KEY,
  label VARCHAR(255) NOT NULL,
  data JSON NOT NULL,
  admin_email VARCHAR(190) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB;
