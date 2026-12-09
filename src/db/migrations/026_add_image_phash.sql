-- Perceptual hash (dHash, see utils/imageHash.js) of each uploaded photo —
-- lets the admin spot a garment that's already catalogued even when its
-- name tells them nothing (names are usually auto-generated from
-- categoría+marca, so two different physical pieces routinely share the
-- exact same name). Two photos are "similar" when BIT_COUNT(a ^ b) (Hamming
-- distance) between their hashes is low, which a plain index can't help
-- with — any comparison has to scan, but the catalog is small enough that
-- a full scan per upload is cheap.
-- media_library.phash is the source (every uploaded URL lands there first,
-- see uploadImage); product_images.phash is copied from it when a photo is
-- actually attached to a product (see addProductImages/createProduct), so
-- the "¿se parece a algo ya catalogado?" scan only ever looks at real
-- catalog photos, not category/banner/collection images that share the same
-- upload endpoint.
ALTER TABLE media_library ADD COLUMN phash BIGINT UNSIGNED NULL AFTER url;
ALTER TABLE product_images ADD COLUMN phash BIGINT UNSIGNED NULL AFTER thumb_url;
