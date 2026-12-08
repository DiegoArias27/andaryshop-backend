-- Lets Punto de venta charge for a garment that hasn't been cataloged yet
-- (merchandise arrives and gets sold before anyone creates the product).
-- category_id/brand_id + their _name snapshots are only ever filled in for
-- such a line (is_pending_catalog = 1) — a normal line keeps them NULL since
-- its category/brand are already derivable from product_id when needed.
-- "still needs linking" is is_pending_catalog = 1 AND variant_id IS NULL;
-- is_pending_catalog itself stays 1 forever as a historical marker, same
-- spirit as is_preorder.
ALTER TABLE order_items
  ADD COLUMN category_id INT NULL AFTER product_id,
  ADD COLUMN category_name VARCHAR(100) NULL AFTER category_id,
  ADD COLUMN brand_id INT NULL AFTER category_name,
  ADD COLUMN brand_name VARCHAR(100) NULL AFTER brand_id,
  ADD COLUMN is_pending_catalog TINYINT(1) NOT NULL DEFAULT 0 AFTER is_preorder,
  ADD COLUMN linked_at TIMESTAMP NULL AFTER is_pending_catalog,
  ADD CONSTRAINT fk_order_items_category FOREIGN KEY (category_id) REFERENCES categories(id) ON DELETE SET NULL,
  ADD CONSTRAINT fk_order_items_brand FOREIGN KEY (brand_id) REFERENCES brands(id) ON DELETE SET NULL;
