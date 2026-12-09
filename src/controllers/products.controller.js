import { pool } from '../config/db.js'
import { slugify } from '../utils/slugify.js'
import { deleteR2ObjectByUrl } from '../utils/r2Cleanup.js'
import { deriveThumbUrl } from '../utils/imageVariants.js'

// Every URL passed here was already uploaded through uploadImage (or picked
// from the "elegir de la galería" list of past uploads), so it already has
// a row in media_library with whatever phash was computed for it then —
// this just carries that over onto the product_images row being created, so
// checkSimilarImages' scan never has to touch media_library itself.
async function phashMapForUrls(urls) {
  if (urls.length === 0) return new Map()
  const [rows] = await pool.query('SELECT url, phash FROM media_library WHERE url IN (?)', [urls])
  return new Map(rows.map((r) => [r.url, r.phash]))
}

// The admin can legitimately want many products sharing the same display
// name (e.g. the same shirt in several colors, kept as separate products
// instead of variants) — slugify() alone would collide on products.slug's
// UNIQUE constraint for the second one, rejecting it outright. This picks
// "name", "name-2", "name-3", … instead, so the name itself never has to
// change — the admin only ever sees/types the plain name; the disambiguating
// suffix only ever shows up in the product's URL.
async function uniqueProductSlug(baseSlug, excludeId = null) {
  const params = excludeId ? [baseSlug, `${baseSlug}-%`, excludeId] : [baseSlug, `${baseSlug}-%`]
  const [rows] = await pool.query(
    `SELECT slug FROM products WHERE (slug = ? OR slug LIKE ?)${excludeId ? ' AND id != ?' : ''}`,
    params
  )
  const taken = new Set(rows.map((r) => r.slug))
  if (!taken.has(baseSlug)) return baseSlug
  let n = 2
  while (taken.has(`${baseSlug}-${n}`)) n++
  return `${baseSlug}-${n}`
}

const BASE_SELECT = `
  SELECT p.*, c.name AS category_name, c.slug AS category_slug,
         b.name AS brand_name, b.slug AS brand_slug
  FROM products p
  LEFT JOIN categories c ON c.id = p.category_id
  LEFT JOIN brands b ON b.id = p.brand_id
`

// Fallbacks only for the unlikely case the app_settings row is missing —
// the real values live in the database (see admin/src/pages/Settings.tsx)
// so the shop can tune them without a redeploy.
const DEFAULT_BESTSELLER_MIN_QTY = 3
const DEFAULT_BESTSELLER_LIMIT = 10

/** Computed fresh from real sales every time — never stored — so the badge
 * always reflects current standing instead of a stale manual flag. A
 * product needs at least `bestseller_min_qty` confirmed, non-gift units
 * sold (all-time) to qualify — keeps a handful of one-off sales in a
 * young/low-volume shop from trivially badging half the catalog. Only the
 * top `bestseller_limit` products beyond that floor qualify. */
async function getBestsellerProductIds() {
  const [settingsRows] = await pool.query('SELECT bestseller_min_qty, bestseller_limit FROM app_settings WHERE id = 1')
  const minQty = Number(settingsRows[0]?.bestseller_min_qty) || DEFAULT_BESTSELLER_MIN_QTY
  const limit = Number(settingsRows[0]?.bestseller_limit) || DEFAULT_BESTSELLER_LIMIT

  const [rows] = await pool.query(
    `SELECT oi.product_id, SUM(oi.quantity) AS total_sold
     FROM order_items oi
     JOIN orders o ON o.id = oi.order_id
     WHERE o.status = 'confirmed' AND oi.is_gift = 0 AND oi.product_id IS NOT NULL
     GROUP BY oi.product_id
     HAVING total_sold >= ?
     ORDER BY total_sold DESC
     LIMIT ?`,
    [minQty, limit]
  )
  return new Set(rows.map((r) => r.product_id))
}

// All-time confirmed, non-gift units sold per product — admin-only (not
// mixed into the public listProducts response, which the storefront also
// hits on every page load and has no use for this). Powers the "Vendidas"
// column in Productos; unscoped by date on purpose — Ventas' own
// Estadísticas already covers a specific range, this is "ever".
export async function getProductSalesCounts(req, res, next) {
  try {
    const [rows] = await pool.query(
      `SELECT oi.product_id, SUM(oi.quantity) AS total_sold
       FROM order_items oi
       JOIN orders o ON o.id = oi.order_id
       WHERE o.status = 'confirmed' AND oi.is_gift = 0 AND oi.product_id IS NOT NULL
       GROUP BY oi.product_id`
    )
    res.json(rows.map((r) => ({ productId: r.product_id, sold: Number(r.total_sold) })))
  } catch (err) {
    next(err)
  }
}

async function attachRelations(products) {
  if (products.length === 0) return []

  const productIds = products.map((p) => p.id)

  const [images] = await pool.query(
    `SELECT * FROM product_images WHERE product_id IN (?) ORDER BY sort_order ASC`,
    [productIds]
  )
  const [variants] = await pool.query(
    `SELECT * FROM product_variants WHERE product_id IN (?) ORDER BY sort_order ASC`,
    [productIds]
  )
  const [collections] = await pool.query(
    `SELECT cp.product_id, cp.discount_price, c.id, c.name, c.slug, c.pricing_mode, c.unit_price, c.unit_min_qty, c.bundle_qty, c.bundle_price
     FROM collection_products cp
     JOIN collections c ON c.id = cp.collection_id
     WHERE cp.product_id IN (?) AND c.is_active = 1
     ORDER BY c.sort_order ASC`,
    [productIds]
  )
  const [tags] = await pool.query(
    `SELECT pt.product_id, t.id, t.name, t.slug
     FROM product_tags pt JOIN tags t ON t.id = pt.tag_id
     WHERE pt.product_id IN (?)
     ORDER BY t.name ASC`,
    [productIds]
  )
  const bestsellerIds = await getBestsellerProductIds()

  return products.map((product) => ({
    ...product,
    is_bestseller: bestsellerIds.has(product.id),
    images: images.filter((img) => img.product_id === product.id),
    variants: variants.filter((v) => v.product_id === product.id),
    collections: collections
      .filter((c) => c.product_id === product.id)
      .map(({ product_id, discount_price, ...c }) => ({ ...c, discount_price })),
    tags: tags.filter((t) => t.product_id === product.id).map(({ product_id, ...t }) => t),
  }))
}

/** Keeps products.main_image_url mirroring the lowest-sort_order gallery
 * photo, so the "main image" is just whichever image sits first — dragging
 * the gallery order changes the cover photo, deleting it promotes the next one. */
async function syncMainImage(productId) {
  const [rows] = await pool.query(
    'SELECT image_url FROM product_images WHERE product_id = ? ORDER BY sort_order ASC LIMIT 1',
    [productId]
  )
  const mainImageUrl = rows[0]?.image_url ?? null
  await pool.query('UPDATE products SET main_image_url = ?, main_thumb_url = ? WHERE id = ?', [
    mainImageUrl,
    deriveThumbUrl(mainImageUrl),
    productId,
  ])
}

export async function listProducts(req, res, next) {
  try {
    const { category, brand, search, isNew, isFeatured, discounted, includeInactive } = req.query

    const conditions = []
    const params = []

    if (!includeInactive) {
      conditions.push('p.is_active = 1')
    }

    if (category) {
      conditions.push('c.slug = ?')
      params.push(category)
    }

    if (brand) {
      conditions.push('b.slug = ?')
      params.push(brand)
    }

    if (search) {
      conditions.push(
        '(p.name LIKE ? OR p.description LIKE ? OR b.name LIKE ? OR p.id IN (SELECT product_id FROM product_variants WHERE barcode LIKE ?))'
      )
      params.push(`%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`)
    }

    if (isNew === 'true') conditions.push('p.is_new = 1')
    if (isFeatured === 'true') conditions.push('p.is_featured = 1')
    if (discounted === 'true') conditions.push('p.discount_type IS NOT NULL')

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''

    const [rows] = await pool.query(`${BASE_SELECT} ${where} ORDER BY p.created_at DESC`, params)

    const withRelations = await attachRelations(rows)
    res.json(withRelations)
  } catch (err) {
    next(err)
  }
}

export async function getProductBySlug(req, res, next) {
  try {
    const { slug } = req.params

    const [rows] = await pool.query(`${BASE_SELECT} WHERE p.slug = ? LIMIT 1`, [slug])

    if (rows.length === 0) {
      return res.status(404).json({ error: 'Product not found' })
    }

    const [withRelations] = await attachRelations(rows)
    res.json(withRelations)
  } catch (err) {
    next(err)
  }
}

export async function getProductById(req, res, next) {
  try {
    const { id } = req.params

    const [rows] = await pool.query(`${BASE_SELECT} WHERE p.id = ? LIMIT 1`, [id])

    if (rows.length === 0) {
      return res.status(404).json({ error: 'Product not found' })
    }

    const [withRelations] = await attachRelations(rows)
    res.json(withRelations)
  } catch (err) {
    next(err)
  }
}

export async function createProduct(req, res, next) {
  try {
    const {
      name,
      description = '',
      price,
      brandId = null,
      categoryId = null,
      neckType = null,
      mainImageUrl = null,
      isNew = false,
      isFeatured = false,
      discountType = null,
      discountValue = null,
      images = [],
    } = req.body

    if (!name || price === undefined) {
      return res.status(400).json({ error: 'name and price are required' })
    }

    const slug = await uniqueProductSlug(slugify(name))

    const [result] = await pool.query(
      `INSERT INTO products (category_id, neck_type, brand_id, name, slug, description, price, main_image_url, main_thumb_url, is_new, is_featured, discount_type, discount_value)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        categoryId,
        neckType,
        brandId,
        name,
        slug,
        description,
        price,
        mainImageUrl,
        deriveThumbUrl(mainImageUrl),
        !!isNew,
        !!isFeatured,
        discountType,
        discountValue,
      ]
    )

    const productId = result.insertId

    const phashByUrl = await phashMapForUrls([mainImageUrl, ...(Array.isArray(images) ? images : [])].filter(Boolean))

    if (mainImageUrl) {
      await pool.query(
        'INSERT INTO product_images (product_id, image_url, thumb_url, phash, sort_order) VALUES (?, ?, ?, ?, -1)',
        [productId, mainImageUrl, deriveThumbUrl(mainImageUrl), phashByUrl.get(mainImageUrl) ?? null]
      )
    }

    if (Array.isArray(images) && images.length > 0) {
      const values = images.map((url, index) => [productId, url, deriveThumbUrl(url), phashByUrl.get(url) ?? null, index])
      await pool.query(
        'INSERT INTO product_images (product_id, image_url, thumb_url, phash, sort_order) VALUES ?',
        [values]
      )
    }

    const [rows] = await pool.query(`${BASE_SELECT} WHERE p.id = ?`, [productId])
    const [withRelations] = await attachRelations(rows)
    res.status(201).json(withRelations)
  } catch (err) {
    next(err)
  }
}

export async function updateProduct(req, res, next) {
  try {
    const { id } = req.params
    const {
      name,
      description,
      price,
      brandId,
      categoryId,
      neckType,
      mainImageUrl,
      isNew,
      isFeatured,
      isActive,
      discountType,
      discountValue,
    } = req.body

    const fields = []
    const params = []

    if (name !== undefined) {
      fields.push('name = ?', 'slug = ?')
      params.push(name, await uniqueProductSlug(slugify(name), id))
    }
    if (description !== undefined) { fields.push('description = ?'); params.push(description) }
    if (price !== undefined) { fields.push('price = ?'); params.push(price) }
    if (brandId !== undefined) { fields.push('brand_id = ?'); params.push(brandId) }
    if (categoryId !== undefined) { fields.push('category_id = ?'); params.push(categoryId) }
    if (neckType !== undefined) { fields.push('neck_type = ?'); params.push(neckType) }
    if (mainImageUrl !== undefined) {
      fields.push('main_image_url = ?', 'main_thumb_url = ?')
      params.push(mainImageUrl, deriveThumbUrl(mainImageUrl))
    }
    if (isNew !== undefined) { fields.push('is_new = ?'); params.push(!!isNew) }
    if (isFeatured !== undefined) { fields.push('is_featured = ?'); params.push(!!isFeatured) }
    if (isActive !== undefined) { fields.push('is_active = ?'); params.push(!!isActive) }
    if (discountType !== undefined) { fields.push('discount_type = ?'); params.push(discountType) }
    if (discountValue !== undefined) { fields.push('discount_value = ?'); params.push(discountValue) }

    if (fields.length === 0) {
      return res.status(400).json({ error: 'No fields to update' })
    }

    params.push(id)
    const [result] = await pool.query(
      `UPDATE products SET ${fields.join(', ')} WHERE id = ?`,
      params
    )

    if (result.affectedRows === 0) {
      return res.status(404).json({ error: 'Product not found' })
    }

    const [rows] = await pool.query(`${BASE_SELECT} WHERE p.id = ?`, [id])
    const [withRelations] = await attachRelations(rows)
    res.json(withRelations)
  } catch (err) {
    next(err)
  }
}

export async function deleteProduct(req, res, next) {
  try {
    const { id } = req.params
    const [images] = await pool.query('SELECT image_url FROM product_images WHERE product_id = ?', [id])
    const [result] = await pool.query('DELETE FROM products WHERE id = ?', [id])

    if (result.affectedRows === 0) {
      return res.status(404).json({ error: 'Product not found' })
    }

    await Promise.all(images.map((img) => deleteR2ObjectByUrl(img.image_url)))

    res.status(204).send()
  } catch (err) {
    next(err)
  }
}

export async function bulkDeleteProducts(req, res, next) {
  try {
    const { productIds } = req.body
    if (!Array.isArray(productIds) || productIds.length === 0) {
      return res.status(400).json({ error: 'productIds array is required' })
    }

    const [images] = await pool.query('SELECT image_url FROM product_images WHERE product_id IN (?)', [productIds])
    await pool.query('DELETE FROM products WHERE id IN (?)', [productIds])
    await Promise.all(images.map((img) => deleteR2ObjectByUrl(img.image_url)))

    res.status(204).send()
  } catch (err) {
    next(err)
  }
}

export async function addProductImages(req, res, next) {
  try {
    const { id } = req.params
    const { images = [] } = req.body

    if (!Array.isArray(images) || images.length === 0) {
      return res.status(400).json({ error: 'images array is required' })
    }

    const [maxRows] = await pool.query(
      'SELECT COALESCE(MAX(sort_order), -1) AS maxOrder FROM product_images WHERE product_id = ?',
      [id]
    )
    const maxOrder = maxRows[0].maxOrder

    const urls = images.map((entry) => (typeof entry === 'string' ? entry : entry.url))
    const phashByUrl = await phashMapForUrls(urls)

    const values = images.map((entry, index) => {
      const url = typeof entry === 'string' ? entry : entry.url
      const colorName = typeof entry === 'string' ? null : entry.colorName ?? null
      return [id, url, deriveThumbUrl(url), phashByUrl.get(url) ?? null, colorName, maxOrder + 1 + index]
    })
    await pool.query(
      'INSERT INTO product_images (product_id, image_url, thumb_url, phash, color_name, sort_order) VALUES ?',
      [values]
    )
    await syncMainImage(id)

    const [rows] = await pool.query('SELECT * FROM product_images WHERE product_id = ? ORDER BY sort_order ASC', [id])
    res.status(201).json(rows)
  } catch (err) {
    next(err)
  }
}

// How different two dHashes can be (out of 64 bits) and still count as
// "parecido" — checked against the whole real catalog instead of guessing,
// because every product's photos share the same studio background/pose
// here, which a coarse hash like this can mistake for the photos
// themselves being alike. Every cross-product pair at distance 0 (55 of
// them) turned out to be the literal same file attached to two product
// rows; every pair above that (103 checked, up to distance 7) was a
// genuinely different photo despite the close hash. There's no middle
// ground on this catalog where "same garment, photographed again" reliably
// scores closer than "different garment, same background" — so 0 is the
// only value with no observed false positives; this realistically only
// catches the same photo file reused across products, not a second photo
// of the same piece from a different angle. Still shown as a dismissable
// "se parece a" list, never a hard block.
const PHASH_SIMILARITY_THRESHOLD = 0

/** Scans every OTHER product's photos for one matching any of this
 * product's current gallery (see GalleryManager) — catches a garment
 * that's already catalogued even though its name says nothing (names are
 * usually auto-generated from categoría+marca, so unrelated pieces
 * routinely share the exact same name; see uniqueProductSlug above). See
 * PHASH_SIMILARITY_THRESHOLD for why this only reliably catches the same
 * photo file reused, not a second photo of the same piece. */
export async function checkSimilarImages(req, res, next) {
  try {
    const { phashes, excludeProductId } = req.body
    if (!Array.isArray(phashes) || !excludeProductId) {
      return res.status(400).json({ error: 'phashes array and excludeProductId are required' })
    }
    const validHashes = phashes.filter((h) => h != null && h !== '')
    if (validHashes.length === 0) return res.json([])

    const distanceExprs = validHashes.map(() => 'BIT_COUNT(pi.phash ^ ?)')
    const distanceExpr = distanceExprs.length > 1 ? `LEAST(${distanceExprs.join(', ')})` : distanceExprs[0]

    const [rows] = await pool.query(
      `SELECT pi.product_id AS productId, p.name AS productName, p.is_active AS isActive,
              p.main_image_url AS mainImageUrl, p.price,
              MIN(${distanceExpr}) AS distance
       FROM product_images pi
       JOIN products p ON p.id = pi.product_id
       WHERE pi.phash IS NOT NULL AND pi.product_id != ?
       GROUP BY pi.product_id, p.name, p.is_active, p.main_image_url, p.price
       HAVING distance <= ?
       ORDER BY distance ASC
       LIMIT 10`,
      [...validHashes, excludeProductId, PHASH_SIMILARITY_THRESHOLD]
    )
    res.json(rows)
  } catch (err) {
    next(err)
  }
}

export async function updateProductImage(req, res, next) {
  try {
    const { imageId } = req.params
    const { colorName } = req.body

    if (colorName === undefined) {
      return res.status(400).json({ error: 'colorName is required' })
    }

    const [result] = await pool.query('UPDATE product_images SET color_name = ? WHERE id = ?', [colorName, imageId])

    if (result.affectedRows === 0) {
      return res.status(404).json({ error: 'Image not found' })
    }

    const [rows] = await pool.query('SELECT * FROM product_images WHERE id = ?', [imageId])
    res.json(rows[0])
  } catch (err) {
    next(err)
  }
}

export async function reorderProductImages(req, res, next) {
  try {
    const { id } = req.params
    const { orderedIds } = req.body

    if (!Array.isArray(orderedIds) || orderedIds.length === 0) {
      return res.status(400).json({ error: 'orderedIds array is required' })
    }

    await Promise.all(
      orderedIds.map((imageId, index) =>
        pool.query('UPDATE product_images SET sort_order = ? WHERE id = ? AND product_id = ?', [index, imageId, id])
      )
    )
    await syncMainImage(id)

    const [rows] = await pool.query('SELECT * FROM product_images WHERE product_id = ? ORDER BY sort_order ASC', [id])
    res.json(rows)
  } catch (err) {
    next(err)
  }
}

export async function deleteProductImage(req, res, next) {
  try {
    const { imageId } = req.params
    const [existing] = await pool.query('SELECT product_id, image_url FROM product_images WHERE id = ?', [imageId])

    if (existing.length === 0) {
      return res.status(404).json({ error: 'Image not found' })
    }

    await pool.query('DELETE FROM product_images WHERE id = ?', [imageId])
    await syncMainImage(existing[0].product_id)
    await deleteR2ObjectByUrl(existing[0].image_url)

    res.status(204).send()
  } catch (err) {
    next(err)
  }
}

/** Replaces this product's full set of tags in one call (not additive) —
 * simplest match for a chip-picker UI where every tag's on/off state is
 * already known client-side; no need for separate add/remove endpoints. */
export async function setProductTags(req, res, next) {
  try {
    const { id } = req.params
    const { tagIds } = req.body
    if (!Array.isArray(tagIds)) return res.status(400).json({ error: 'tagIds array is required' })

    await pool.query('DELETE FROM product_tags WHERE product_id = ?', [id])
    if (tagIds.length > 0) {
      await pool.query('INSERT INTO product_tags (product_id, tag_id) VALUES ?', [tagIds.map((tagId) => [id, tagId])])
    }

    const [rows] = await pool.query(`${BASE_SELECT} WHERE p.id = ?`, [id])
    if (rows.length === 0) return res.status(404).json({ error: 'Product not found' })
    const [withRelations] = await attachRelations(rows)
    res.json(withRelations)
  } catch (err) {
    next(err)
  }
}

export async function bulkUpdateDiscount(req, res, next) {
  try {
    const { productIds, discountType = null, discountValue = null } = req.body

    if (!Array.isArray(productIds) || productIds.length === 0) {
      return res.status(400).json({ error: 'productIds array is required' })
    }

    await pool.query('UPDATE products SET discount_type = ?, discount_value = ? WHERE id IN (?)', [
      discountType,
      discountValue,
      productIds,
    ])

    const [rows] = await pool.query(`${BASE_SELECT} WHERE p.id IN (?)`, [productIds])
    const withRelations = await attachRelations(rows)
    res.json(withRelations)
  } catch (err) {
    next(err)
  }
}

// Lets the admin retag a specific batch (e.g. today's shipment that was
// created before this label existed yet) without opening each product.
export async function bulkSetNew(req, res, next) {
  try {
    const { productIds, isNew } = req.body

    if (!Array.isArray(productIds) || productIds.length === 0) {
      return res.status(400).json({ error: 'productIds array is required' })
    }

    await pool.query('UPDATE products SET is_new = ? WHERE id IN (?)', [!!isNew, productIds])

    const [rows] = await pool.query(`${BASE_SELECT} WHERE p.id IN (?)`, [productIds])
    const withRelations = await attachRelations(rows)
    res.json(withRelations)
  } catch (err) {
    next(err)
  }
}

// The one-button "end of the week" action — clears the "Nuevo modelo" tag
// off every product that still has it, instead of the admin having to find
// and untick each one by hand.
export async function clearAllNewTags(req, res, next) {
  try {
    const [result] = await pool.query('UPDATE products SET is_new = 0 WHERE is_new = 1')
    res.json({ updated: result.affectedRows })
  } catch (err) {
    next(err)
  }
}
