-- The admin's "Talla" dropdown (VariantsEditor, ProductsList, Dashboard)
-- used to be a hardcoded list (XS/S/M/L/XL/XXL/Unitalla) duplicated in
-- several files — this makes it an editable, orderable list instead, so the
-- admin can add e.g. "3XL" or numeric sizes without a redeploy. Purely a
-- source for that dropdown: product_variants.size stays a free-text column,
-- so renaming/deleting an option here never touches existing variants.
CREATE TABLE IF NOT EXISTS size_options (
  id INT AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(20) NOT NULL UNIQUE,
  sort_order INT NOT NULL DEFAULT 0,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB;

INSERT INTO size_options (name, sort_order) VALUES
  ('XS', 0), ('S', 1), ('M', 2), ('L', 3), ('XL', 4), ('XXL', 5), ('Unitalla', 6);
