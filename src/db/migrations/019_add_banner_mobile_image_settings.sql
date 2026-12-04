-- Until now, image_url_mobile (the optional separate mobile photo) reused
-- the SAME image_focus_x/y, image_zoom and scrim_opacity as the desktop
-- photo, even though it's a different crop/composition that usually needs
-- its own position/size/darkening. These mirror image_url_mobile: NULL
-- falls back to the shared desktop value, same as before this existed.
ALTER TABLE banners
  ADD COLUMN image_focus_x_mobile TINYINT UNSIGNED NULL,
  ADD COLUMN image_focus_y_mobile TINYINT UNSIGNED NULL,
  ADD COLUMN image_zoom_mobile TINYINT UNSIGNED NULL,
  ADD COLUMN scrim_opacity_mobile TINYINT UNSIGNED NULL;
