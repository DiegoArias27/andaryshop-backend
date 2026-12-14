import jwt from 'jsonwebtoken'
import bcrypt from 'bcrypt'
import { randomBytes } from 'crypto'
import { pool } from '../config/db.js'
import { env } from '../config/env.js'
import { createNotification } from './notifications.controller.js'

/** Random and unguessable (never the sequential order id) — this is the
 * only thing standing between a public /pedido/:token link and letting
 * anyone read anyone else's order by changing a number in the URL. */
function generatePublicToken() {
  return randomBytes(12).toString('hex')
}

/** Which of this order's own variant_ids currently have zero stock — only
 * meaningful for a still-pending order that HASN'T reserved its own stock
 * yet (fulfillment_status still 'missing'): a confirmed order already
 * deducted exactly what it charged for, so a LATER stock change should
 * never retroactively change what it billed, and a pending order that
 * already reserved its own stock (see updateFulfillmentStatus) can show
 * low/zero live stock simply because IT is the one holding it — that's not
 * "can't be delivered", it's already spoken for. Used to zero those lines
 * out of the order's own "total" below — an item that can't actually be
 * delivered shouldn't still be counted as owed. */
async function zeroStockVariantIds(order) {
  if (order.status !== 'pending' || (order.fulfillment_status ?? 'missing') !== 'missing') return new Set()
  const variantIds = order.items.map((i) => i.variant_id).filter((id) => id != null)
  if (variantIds.length === 0) return new Set()
  const [rows] = await pool.query('SELECT id FROM product_variants WHERE id IN (?) AND stock <= 0', [variantIds])
  return new Set(rows.map((r) => r.id))
}

/** Fields safe to hand back from a PUBLIC lookup (no auth at all) — strips
 * customer_id, guest_phone and any joined customer name/phone, none of
 * which the person holding the link needs or should be able to read. */
async function publicOrderFields(order) {
  const outOfStock = await zeroStockVariantIds(order)
  return {
    id: order.id,
    token: order.public_token,
    status: order.status,
    // Same "WhatsApp message never arrived" signal as the admin's own "Sin
    // contacto" badge (Orders.tsx's isUncontacted) and createOrder's
    // ghost_orders_blocked — shown on the customer's own tracking page (see
    // OrderStatus.tsx) as a nudge to actually send that message, instead of
    // leaking the raw marked_uncontacted flag or the 48h threshold itself.
    uncontacted:
      order.status === 'pending' &&
      (!!order.marked_uncontacted ||
        ((order.fulfillment_status ?? 'missing') === 'missing' &&
          Date.now() - new Date(order.created_at).getTime() > GHOST_STALE_HOURS * 60 * 60 * 1000)),
    // Shown instead of a bare "Cancelado" on the tracking page when present
    // — see cancelOrder.
    cancelReason: order.cancel_reason,
    // The customer's own tracking page shows this (see OrderStatus.tsx) —
    // more informative than just status's pending/confirmed/cancelled.
    // Null for a POS sale, which a customer never opens this page for
    // anyway.
    fulfillmentStatus: order.fulfillment_status,
    source: order.source,
    discountAmount: Number(order.discount_amount),
    paymentMethod: order.payment_method,
    createdAt: order.created_at,
    confirmedAt: order.confirmed_at,
    items: order.items.map((i) => ({
      productId: i.product_id,
      name: i.product_name,
      size: i.size,
      colorName: i.color_name,
      image: i.main_image_url,
      unitPrice: Number(i.unit_price),
      quantity: i.quantity,
      discountAmount: Number(i.discount_amount),
      isGift: !!i.is_gift,
      isPreorder: !!i.is_preorder,
    })),
    total: orderRevenue(order, outOfStock),
  }
}

/** Orders can be created by a guest or a logged-in customer — unlike
 * requireCustomer, a missing/invalid token here just means "guest", not a
 * rejected request. */
function tryGetCustomerId(req) {
  const header = req.headers.authorization || ''
  const [scheme, token] = header.split(' ')
  if (scheme !== 'Bearer' || !token) return null
  try {
    const payload = jwt.verify(token, env.jwt.secret, { algorithms: ['HS256'] })
    return payload.type === 'customer' ? payload.sub : null
  } catch {
    return null
  }
}

async function attachItems(orders) {
  if (orders.length === 0) return []
  const orderIds = orders.map((o) => o.id)
  const [items] = await pool.query(
    'SELECT * FROM order_items WHERE order_id IN (?) ORDER BY id ASC',
    [orderIds]
  )
  return orders.map((order) => ({ ...order, items: items.filter((i) => i.order_id === order.id) }))
}

/** (unit_price - discount_amount) * quantity, floored at 0 per unit — never
 * counts a gift line, since it was given away, not sold, nor a line whose
 * variant_id is in outOfStock (see zeroStockVariantIds — pending orders
 * only; empty for every other caller, so confirmed-sale revenue is
 * unaffected). */
function itemRevenue(item, outOfStock = new Set()) {
  if (item.is_gift) return 0
  if (outOfStock.has(item.variant_id)) return 0
  const net = Math.max(0, Number(item.unit_price) - Number(item.discount_amount))
  return net * item.quantity
}

function orderRevenue(order, outOfStock = new Set()) {
  const gross = order.items.reduce((sum, item) => sum + itemRevenue(item, outOfStock), 0)
  return Math.max(0, gross - Number(order.discount_amount))
}

// A WhatsApp order this stale, still untouched since creation (never even
// reached fulfillment_status 'missing' -> anything else), is almost
// certainly one where the customer never actually sent the WhatsApp message
// — a real one gets SOME admin reaction well within two days. GHOST_LIMIT
// gives one free pass (their first stale order alone never blocks anything)
// before a second one in a row starts refusing new orders from the same
// device.
const GHOST_STALE_HOURS = 48
const GHOST_LIMIT = 2

// Shared by createOrder's block check and getMyUncontactedOrder's reminder
// banner below — same definition of "this one's WhatsApp message never
// arrived" either way, just two different reactions to it (refuse a NEW
// order vs. nudge about an OLD one). Needs its own `?` for GHOST_STALE_HOURS
// wherever it's spliced in.
const GHOST_CONDITION_SQL = `(
             marked_uncontacted = 1
             OR ((fulfillment_status IS NULL OR fulfillment_status = 'missing') AND created_at < NOW() - INTERVAL ? HOUR)
           )`

export async function createOrder(req, res, next) {
  try {
    const { items, notes = null } = req.body
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'items is required' })
    }

    const ipAddress = req.ip ?? null
    const deviceId = req.get('X-Device-Id') || null
    if (deviceId) {
      const [[{ ghostCount }]] = await pool.query(
        `SELECT COUNT(*) AS ghostCount FROM orders
         WHERE device_id = ? AND source = 'whatsapp' AND status = 'pending'
           AND ${GHOST_CONDITION_SQL}`,
        [deviceId, GHOST_STALE_HOURS]
      )
      if (ghostCount >= GHOST_LIMIT) {
        return res.status(403).json({
          error: 'ghost_orders_blocked',
          message:
            'Tus pedidos anteriores no se pudieron procesar porque nunca llegó tu mensaje de WhatsApp. Escríbenos directo por WhatsApp para poder ayudarte con tu pedido.',
        })
      }
    }

    const customerId = tryGetCustomerId(req)

    // A logged-in "cliente frecuente" gets their standing per-unit discount
    // applied automatically to every line, labeled so the admin can see WHY
    // (as opposed to a discount someone typed in manually while editing).
    let loyaltyDiscount = 0
    if (customerId) {
      const [customerRows] = await pool.query('SELECT discount_amount FROM customers WHERE id = ?', [customerId])
      loyaltyDiscount = Number(customerRows[0]?.discount_amount ?? 0)
    }

    const publicToken = generatePublicToken()
    const [orderResult] = await pool.query(
      "INSERT INTO orders (customer_id, notes, public_token, fulfillment_status, ip_address, device_id) VALUES (?, ?, ?, 'missing', ?, ?)",
      [customerId, notes, publicToken, ipAddress, deviceId]
    )
    const orderId = orderResult.insertId

    for (const item of items) {
      let variantId = null
      if (item.productId && item.size && item.colorName) {
        const [variantRows] = await pool.query(
          'SELECT id FROM product_variants WHERE product_id = ? AND size = ? AND color_name = ? LIMIT 1',
          [item.productId, item.size, item.colorName]
        )
        variantId = variantRows[0]?.id ?? null
      }
      // A gift line (a combo/bundle "de regalo" slot, already priced at $0)
      // never gets the loyalty discount stacked on top of it too — same rule
      // createPosSale already applies for a POS sale's gift lines.
      const lineDiscount = item.isGift ? 0 : loyaltyDiscount
      await pool.query(
        `INSERT INTO order_items (order_id, product_id, variant_id, product_name, size, color_name, main_image_url, unit_price, quantity, collection_id, collection_name, tier_key, discount_amount, discount_reason, is_preorder, is_gift)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          orderId,
          item.productId ?? null,
          variantId,
          item.name,
          item.size ?? null,
          item.colorName ?? null,
          item.image ?? null,
          item.unitPrice,
          item.quantity,
          item.collectionId ?? null,
          item.collectionName ?? null,
          item.tierKey ?? null,
          lineDiscount,
          lineDiscount > 0 ? 'Cliente frecuente' : null,
          !!item.isPreorder,
          !!item.isGift,
        ]
      )
    }

    const itemCount = items.reduce((sum, item) => sum + (Number(item.quantity) || 0), 0)
    await createNotification({
      type: 'whatsapp_order',
      title: 'Nuevo pedido de WhatsApp',
      body: `${itemCount} artículo(s) en el pedido #${orderId}.`,
    }).catch((err) => console.error('[orders] notification failed', err))

    res.status(201).json({ id: orderId, token: publicToken })
  } catch (err) {
    next(err)
  }
}

/** Public, keyed only by the caller's own X-Device-Id (no token, no login)
 * — lets the storefront show a "contáctanos por tu pedido #X" reminder
 * banner to whoever's browser this is, the moment they land on the site
 * again, instead of only ever reacting once they try to place ANOTHER order
 * (see createOrder's ghost_orders_blocked). device_id, not ip_address, so
 * someone else on the same WiFi never gets someone else's reminder.
 * Deliberately returns just the bare order id, nothing else — NOT the
 * public_token (that would hand whoever reads this device's id a real
 * customer's order detail and self-service editor) and nothing from the
 * order content itself. */
export async function getMyUncontactedOrder(req, res, next) {
  try {
    const deviceId = req.get('X-Device-Id') || null
    if (!deviceId) return res.status(204).end()

    const [rows] = await pool.query(
      `SELECT id FROM orders
       WHERE device_id = ? AND source = 'whatsapp' AND status = 'pending'
         AND ${GHOST_CONDITION_SQL}
       ORDER BY created_at DESC
       LIMIT 1`,
      [deviceId, GHOST_STALE_HOURS]
    )
    if (rows.length === 0) return res.status(204).end()
    res.json({ id: rows[0].id })
  } catch (err) {
    next(err)
  }
}

/** Public — no auth at all, just the unguessable token. Lets the customer
 * (guest or logged in) open their own order's status from the link the
 * WhatsApp message/their account includes, without needing to sign in. */
export async function getOrderByToken(req, res, next) {
  try {
    const { token } = req.params
    const [rows] = await pool.query('SELECT * FROM orders WHERE public_token = ? LIMIT 1', [token])
    if (rows.length === 0) return res.status(404).json({ error: 'Pedido no encontrado' })
    const [order] = await attachItems(rows)
    res.json(await publicOrderFields(order))
  } catch (err) {
    next(err)
  }
}

/** Attaches a guest order to the now-logged-in customer holding its link —
 * OrderStatus.tsx calls this right after a successful Google sign-in from
 * the /pedido/:token page. Only ever claims an order that's still
 * unowned (customer_id IS NULL); refuses outright if it already belongs to
 * someone else, so holding the token alone can never hijack another
 * customer's order. */
export async function claimOrder(req, res, next) {
  try {
    const { token } = req.params
    const [rows] = await pool.query('SELECT * FROM orders WHERE public_token = ? LIMIT 1', [token])
    if (rows.length === 0) return res.status(404).json({ error: 'Pedido no encontrado' })
    const order = rows[0]
    if (order.customer_id && order.customer_id !== req.customer.sub) {
      return res.status(403).json({ error: 'Este pedido ya está asociado a otra cuenta' })
    }
    if (!order.customer_id) {
      await pool.query('UPDATE orders SET customer_id = ? WHERE id = ?', [req.customer.sub, order.id])
    }
    const [updatedRows] = await pool.query('SELECT * FROM orders WHERE id = ?', [order.id])
    const [full] = await attachItems(updatedRows)
    res.json(await publicOrderFields(full))
  } catch (err) {
    next(err)
  }
}

/** Key a line by what makes it "the same garment" across an edit — product/
 * size/color, not quantity (that's exactly what's allowed to change on an
 * otherwise-unchanged line) and not price (irrelevant to "what changed"). */
function itemChangeKey(productId, size, colorName) {
  return `${productId ?? ''}|${size ?? ''}|${colorName ?? ''}`
}

/** Returns { summary, diff }: summary is "Quitó: X (M, Negro) x1. Agregó: Y
 * (Unitalla) x2. Cambió cantidad de Z de 1 a 3." — shown in Ventas and in
 * the push/notification body so the admin sees exactly what the customer
 * touched, not just "se actualizó" with no detail. Empty string when
 * nothing about the lines themselves changed (e.g. just a price correction
 * with the same garments). diff ({ added, removed }) is the same
 * added/removed lines as structured data instead of prose — stored
 * alongside as last_edit_diff_json so the admin's item list can actually
 * render which row is new (added) and show a dimmed "ghost" row for
 * whatever's gone (removed) now that replaceOrderItems has wiped it —
 * plain text can't do either, since two rows here can share the exact same
 * name/size/color (each physical piece is its own product row). */
function summarizeItemChanges(oldRows, newItems) {
  function lineOf(name, size, colorName, quantity, productId, image) {
    return { productId, name, size, colorName, quantity, image }
  }
  const oldByKey = new Map(
    oldRows.map((r) => [itemChangeKey(r.product_id, r.size, r.color_name), lineOf(r.product_name, r.size, r.color_name, r.quantity, r.product_id, r.main_image_url)])
  )
  const newByKey = new Map(
    newItems.map((i) => [itemChangeKey(i.productId, i.size, i.colorName), lineOf(i.productName, i.size, i.colorName, i.quantity, i.productId, i.mainImageUrl ?? null)])
  )

  function describe(line) {
    const variant = [line.size, line.colorName].filter(Boolean).join(', ')
    return variant ? `${line.name} (${variant})` : line.name
  }

  const removedText = []
  const addedText = []
  const changedQty = []
  const removed = []
  const added = []
  for (const [key, old] of oldByKey) {
    const next = newByKey.get(key)
    if (!next) {
      removedText.push(`${describe(old)} x${old.quantity}`)
      removed.push(old)
    } else if (next.quantity !== old.quantity) {
      changedQty.push(`${describe(old)} de ${old.quantity} a ${next.quantity}`)
    }
  }
  for (const [key, next] of newByKey) {
    if (!oldByKey.has(key)) {
      addedText.push(`${describe(next)} x${next.quantity}`)
      added.push(next)
    }
  }

  const parts = []
  if (removedText.length > 0) parts.push(`Quitó: ${removedText.join(', ')}`)
  if (addedText.length > 0) parts.push(`Agregó: ${addedText.join(', ')}`)
  if (changedQty.length > 0) parts.push(`Cambió cantidad de ${changedQty.join(', ')}`)
  return { summary: parts.join('. '), diff: { added, removed } }
}

/** Lets the person holding a /pedido/:token link edit their OWN pending
 * order directly — no login required, same "the token itself is the
 * authorization" rule as getOrderByToken above. Built for OrderStatus.tsx's
 * self-service editor: quitting a line that's gone out of stock, lowering
 * a quantity to whatever's actually left, or adding a replacement product
 * picked from the catalog — all three are really the same operation here
 * (send the whole new item list), same as the admin's own updateOrder.
 * "Pending" alone used to be exactly "not yet delivered" since nothing was
 * ever reserved before confirming; now a pending order can ALSO already
 * hold a stock reservation (fulfillment_status past 'missing' — see
 * updateFulfillmentStatus), so the stock check below branches on that
 * instead of assuming editing here is always stock-free. */
export async function updateMyOrderItems(req, res, next) {
  try {
    const { token } = req.params
    const { items } = req.body
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'Un pedido necesita al menos una prenda — si ya no quieres ninguna, mejor cancélalo por WhatsApp.' })
    }

    const [orderRows] = await pool.query('SELECT * FROM orders WHERE public_token = ? LIMIT 1', [token])
    if (orderRows.length === 0) return res.status(404).json({ error: 'Pedido no encontrado' })
    const order = orderRows[0]
    if (order.status !== 'pending' || ['shipped', 'delivered'].includes(order.fulfillment_status)) {
      return res.status(400).json({ error: 'Este pedido ya no se puede editar' })
    }

    // Same variant lookup createOrder already does — a replacement item
    // added from the catalog carries productId/size/colorName, not
    // necessarily a variantId it has no way of knowing.
    const resolved = []
    for (const item of items) {
      let variantId = item.variantId ?? null
      if (variantId == null && item.productId && item.size && item.colorName) {
        const [variantRows] = await pool.query(
          'SELECT id FROM product_variants WHERE product_id = ? AND size = ? AND color_name = ? LIMIT 1',
          [item.productId, item.size, item.colorName]
        )
        variantId = variantRows[0]?.id ?? null
      }
      resolved.push({ ...item, variantId })
    }

    // Snapshotted before replaceOrderItems wipes the old rows — the only
    // way to know what actually changed afterward, and (when already
    // reserved) what the stock reconciliation below needs to diff against.
    const [orderWithOldItems] = await attachItems([order])

    if ((order.fulfillment_status ?? 'missing') === 'missing') {
      const withVariant = resolved
        .filter((i) => i.variantId != null)
        .map((i) => ({ variant_id: i.variantId, product_name: i.productName, size: i.size, color_name: i.colorName, quantity: i.quantity }))
      const insufficient = await findInsufficientStock(withVariant)
      if (insufficient.length > 0) {
        const detail = insufficient
          .map((i) => `${i.productName} (${i.size}, ${i.colorName}): pide ${i.needed}, hay ${i.available}`)
          .join('; ')
        return res.status(400).json({ error: `Stock insuficiente — ${detail}`, insufficient })
      }
    } else {
      const result = await reconcileItemStock(toStockRows(orderWithOldItems.items), toStockRows(resolved), null, order.id)
      if (!result.ok) return res.status(400).json({ error: result.error, insufficient: result.insufficient })
    }

    const { summary: changeSummary, diff } = summarizeItemChanges(orderWithOldItems.items, resolved)

    await replaceOrderItems(order.id, resolved)
    if (changeSummary) {
      await pool.query('UPDATE orders SET last_edit_note = ?, last_edit_diff_json = ? WHERE id = ?', [
        changeSummary,
        JSON.stringify(diff),
        order.id,
      ])
    }

    await createNotification({
      type: 'order_updated',
      title: 'Pedido actualizado',
      body: changeSummary
        ? `Pedido #${order.id}: ${changeSummary}.`
        : `El cliente modificó el pedido #${order.id} desde su link de seguimiento.`,
      orderId: order.id,
    }).catch((err) => console.error('[updateMyOrderItems] notification failed', err))

    const [rows] = await pool.query('SELECT * FROM orders WHERE id = ?', [order.id])
    const [full] = await attachItems(rows)
    res.json(await publicOrderFields(full))
  } catch (err) {
    next(err)
  }
}

/** A logged-in customer's own order history (see Account.tsx's "Mis
 * pedidos") — a guest order only shows up here once it was placed while
 * actually logged in, or claimed afterward from /pedido/:token (see
 * claimOrder above). */
export async function listMyOrders(req, res, next) {
  try {
    const [rows] = await pool.query(
      'SELECT * FROM orders WHERE customer_id = ? ORDER BY created_at DESC LIMIT 100',
      [req.customer.sub]
    )
    const orders = await attachItems(rows)
    res.json(await Promise.all(orders.map(publicOrderFields)))
  } catch (err) {
    next(err)
  }
}

/** Same idea as listMyOrders, for a guest who's never logged in — Mis
 * pedidos otherwise had no way to show a guest their own past orders at
 * all (only the single /pedido/:token link from each order's own WhatsApp
 * message). Public, keyed only by X-Device-Id (same id createOrder already
 * stamps every order with, see getDeviceId on the frontend) — ties the list
 * to this browser, not an account, so it's gone if the customer switches
 * devices or clears storage, same tradeoff as the size-preference/cart
 * already kept client-side for a guest. */
export async function listMyOrdersByDevice(req, res, next) {
  try {
    const deviceId = req.get('X-Device-Id') || null
    if (!deviceId) return res.json([])

    const [rows] = await pool.query(
      "SELECT * FROM orders WHERE device_id = ? AND source = 'whatsapp' ORDER BY created_at DESC LIMIT 100",
      [deviceId]
    )
    const orders = await attachItems(rows)
    res.json(await Promise.all(orders.map(publicOrderFields)))
  } catch (err) {
    next(err)
  }
}

/** In-person sale rung up from the admin's Escáner/Punto de venta screen —
 * unlike createOrder (a pending WhatsApp request), this lands as 'confirmed'
 * immediately and deducts stock right away, since the item is already
 * physically handed over. */
export async function createPosSale(req, res, next) {
  try {
    const { items, notes = null, discountAmount = 0, paymentMethod = null, customerId = null } = req.body
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'items is required' })
    }

    // "Vender sin catalogar" — merchandise sold before it's a real product
    // (see PendingCatalog.tsx). Never carries a variantId/productId of its
    // own; needs a name and a category to be worth anything once it's
    // listed for linking later. A "prenda única" line (isPendingCatalog
    // false) uses the exact same free-form name/category/brand/size/color
    // capture but is never added to that worklist — it'll never become a
    // real product, so there's nothing to link.
    for (const item of items) {
      if (item.isPendingCatalog && (item.variantId || item.productId || !item.name || !item.categoryId)) {
        return res.status(400).json({ error: 'Una línea sin catalogar necesita nombre y categoría, y no puede traer un producto ya existente' })
      }
    }

    // Same "cliente frecuente" standing discount a WhatsApp order already
    // gets (see createOrder's loyaltyDiscount) — applied per line, on top of
    // whatever manual per-line discount the cashier already typed in.
    let loyaltyDiscount = 0
    if (customerId) {
      const [customerRows] = await pool.query('SELECT discount_amount FROM customers WHERE id = ?', [customerId])
      loyaltyDiscount = Number(customerRows[0]?.discount_amount ?? 0)
    }

    const resolved = []
    for (const item of items) {
      let variantId = item.variantId ?? null
      if (!variantId && item.productId && item.size && item.colorName) {
        const [variantRows] = await pool.query(
          'SELECT id FROM product_variants WHERE product_id = ? AND size = ? AND color_name = ? LIMIT 1',
          [item.productId, item.size, item.colorName]
        )
        variantId = variantRows[0]?.id ?? null
      }
      resolved.push({ ...item, variantId })
    }

    // Validate stock BEFORE inserting anything, so a sale either fully goes
    // through or leaves inventory/records untouched — same guarantee as
    // confirming a pending order.
    const withVariant = resolved.filter((i) => i.variantId != null)
    const neededByVariant = new Map()
    for (const item of withVariant) {
      neededByVariant.set(item.variantId, (neededByVariant.get(item.variantId) ?? 0) + item.quantity)
    }
    let stockById = new Map()
    if (neededByVariant.size > 0) {
      const [variants] = await pool.query('SELECT id, stock FROM product_variants WHERE id IN (?)', [
        [...neededByVariant.keys()],
      ])
      stockById = new Map(variants.map((v) => [v.id, v.stock]))
      const insufficient = []
      for (const [variantId, needed] of neededByVariant) {
        const available = stockById.get(variantId) ?? 0
        if (needed > available) {
          const item = withVariant.find((i) => i.variantId === variantId)
          insufficient.push({ productName: item.name, size: item.size, colorName: item.colorName, needed, available })
        }
      }
      if (insufficient.length > 0) {
        const detail = insufficient
          .map((i) => `${i.productName} (${i.size}, ${i.colorName}): pide ${i.needed}, hay ${i.available}`)
          .join('; ')
        return res.status(400).json({ error: `Stock insuficiente — ${detail}`, insufficient })
      }
    }

    const [orderResult] = await pool.query(
      "INSERT INTO orders (customer_id, notes, status, source, discount_amount, payment_method, confirmed_at, public_token) VALUES (?, ?, 'confirmed', 'pos', ?, ?, NOW(), ?)",
      [customerId, notes, discountAmount, paymentMethod, generatePublicToken()]
    )
    const orderId = orderResult.insertId

    for (const item of resolved) {
      const lineDiscount = item.isGift ? (item.discountAmount ?? 0) : (item.discountAmount ?? 0) + loyaltyDiscount
      await pool.query(
        `INSERT INTO order_items (order_id, product_id, category_id, category_name, brand_id, brand_name, variant_id, product_name, size, color_name, main_image_url, unit_price, quantity, collection_id, collection_name, discount_amount, discount_reason, is_gift, is_pending_catalog)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          orderId,
          item.productId ?? null,
          item.categoryId ?? null,
          item.categoryName ?? null,
          item.brandId ?? null,
          item.brandName ?? null,
          item.variantId,
          item.name,
          item.size ?? null,
          item.colorName ?? null,
          item.image ?? null,
          item.unitPrice,
          item.quantity,
          item.collectionId ?? null,
          item.collectionName ?? null,
          lineDiscount,
          loyaltyDiscount > 0 && !item.isGift ? 'Cliente frecuente' : null,
          !!item.isGift,
          !!item.isPendingCatalog,
        ]
      )
    }

    for (const [variantId, needed] of neededByVariant) {
      const nextStock = stockById.get(variantId) - needed
      await pool.query('UPDATE product_variants SET stock = ? WHERE id = ?', [nextStock, variantId])
      await pool.query(
        'INSERT INTO stock_movements (variant_id, delta, resulting_stock, admin_email, order_id) VALUES (?, ?, ?, ?, ?)',
        [variantId, -needed, nextStock, req.admin?.email ?? null, orderId]
      )
    }

    const [rows] = await pool.query(
      `SELECT o.*, c.name AS customer_name, c.phone AS customer_phone
       FROM orders o LEFT JOIN customers c ON c.id = o.customer_id
       WHERE o.id = ?`,
      [orderId]
    )
    const [order] = await attachItems(rows)
    res.status(201).json(order)
  } catch (err) {
    next(err)
  }
}

/** Every "vendí sin catalogar" line still waiting to be connected to a real
 * product — see linkPendingCatalogItem. Not expected to grow large: it's a
 * short-lived worklist, not a historical report. */
export async function getPendingCatalogItems(req, res, next) {
  try {
    const [rows] = await pool.query(
      `SELECT oi.*, o.created_at AS sold_at
       FROM order_items oi
       JOIN orders o ON o.id = oi.order_id
       WHERE oi.is_pending_catalog = 1 AND oi.variant_id IS NULL AND o.status != 'cancelled'
       ORDER BY o.created_at DESC`
    )
    res.json(rows)
  } catch (err) {
    next(err)
  }
}

/** Connects an already-charged "sin catalogar" line to the real product
 * variant once it's finally cataloged — pure bookkeeping, deliberately
 * never touches product_variants.stock/stock_movements: the admin already
 * typed the current real stock when creating the product, so re-deducting
 * here would double-count the units sold before cataloging.
 *
 * The name/size/color/image typed by hand at the register (possibly a
 * made-up color that doesn't exist anywhere else in the catalog) were only
 * ever a placeholder for this one sale — once linked, the real product's
 * own data replaces that snapshot, and category_id/category_name/brand_id/
 * brand_name (meaningless once product_id/variant_id are known, same as any
 * other order item) are cleared. */
export async function linkPendingCatalogItem(req, res, next) {
  try {
    const { itemId } = req.params
    const { variantId } = req.body
    if (!variantId) return res.status(400).json({ error: 'variantId is required' })

    const [itemRows] = await pool.query('SELECT * FROM order_items WHERE id = ?', [itemId])
    const item = itemRows[0]
    if (!item || !item.is_pending_catalog || item.variant_id != null) {
      return res.status(404).json({ error: 'Esta línea ya no está pendiente de catálogo' })
    }

    const [variantRows] = await pool.query(
      `SELECT v.id, v.product_id, v.size, v.color_name, p.name AS product_name, p.main_image_url
       FROM product_variants v
       JOIN products p ON p.id = v.product_id
       WHERE v.id = ?`,
      [variantId]
    )
    const variant = variantRows[0]
    if (!variant) return res.status(404).json({ error: 'La variante no existe' })

    await pool.query(
      `UPDATE order_items
       SET product_id = ?, variant_id = ?, product_name = ?, size = ?, color_name = ?, main_image_url = ?,
           category_id = NULL, category_name = NULL, brand_id = NULL, brand_name = NULL, linked_at = NOW()
       WHERE id = ?`,
      [variant.product_id, variant.id, variant.product_name, variant.size, variant.color_name, variant.main_image_url, itemId]
    )
    const [updatedRows] = await pool.query('SELECT * FROM order_items WHERE id = ?', [itemId])
    res.json(updatedRows[0])
  } catch (err) {
    next(err)
  }
}

/** Fixes a typo in a still-pending "sin catalogar" line (e.g. the wrong
 * color) before it gets linked — deliberately excludes unitPrice/quantity,
 * which are money already collected at the register, not catalog metadata.
 * The admin's edit form always resends every field (it's a small modal
 * preloaded with the current values), so this is a full replace of the
 * snapshot columns, not a partial merge. */
export async function updatePendingCatalogItem(req, res, next) {
  try {
    const { itemId } = req.params
    const { name, categoryId, categoryName, brandId, brandName, size, colorName } = req.body
    if (!name || !categoryId) {
      return res.status(400).json({ error: 'name y categoryId son requeridos' })
    }

    const [itemRows] = await pool.query('SELECT * FROM order_items WHERE id = ?', [itemId])
    const item = itemRows[0]
    if (!item || !item.is_pending_catalog || item.variant_id != null) {
      return res.status(404).json({ error: 'Esta línea ya no está pendiente de catálogo' })
    }

    await pool.query(
      `UPDATE order_items
       SET product_name = ?, category_id = ?, category_name = ?, brand_id = ?, brand_name = ?, size = ?, color_name = ?
       WHERE id = ?`,
      [name, categoryId, categoryName ?? null, brandId ?? null, brandName ?? null, size ?? null, colorName ?? null, itemId]
    )
    const [updatedRows] = await pool.query('SELECT * FROM order_items WHERE id = ?', [itemId])
    res.json(updatedRows[0])
  } catch (err) {
    next(err)
  }
}

/** For a "sin catalogar" line the admin decides will never become a real
 * product (a one-off/unique garment) — same end state as checking "Prenda
 * única" at the register (see createPosSale), just reachable afterward from
 * the worklist itself. Just drops is_pending_catalog so it stops showing up
 * here; the captured name/category/brand/size/color stay as the sale's
 * record, same as any other line. */
export async function markPendingCatalogItemUnique(req, res, next) {
  try {
    const { itemId } = req.params
    const [itemRows] = await pool.query('SELECT * FROM order_items WHERE id = ?', [itemId])
    const item = itemRows[0]
    if (!item || !item.is_pending_catalog || item.variant_id != null) {
      return res.status(404).json({ error: 'Esta línea ya no está pendiente de catálogo' })
    }

    await pool.query('UPDATE order_items SET is_pending_catalog = 0 WHERE id = ?', [itemId])
    const [updatedRows] = await pool.query('SELECT * FROM order_items WHERE id = ?', [itemId])
    res.json(updatedRows[0])
  } catch (err) {
    next(err)
  }
}

export async function listOrders(req, res, next) {
  try {
    const { from, to, status, source, confirmedFrom, confirmedTo, orderId } = req.query

    // source (whatsapp vs pos) scopes both the visible list and the summary
    // below, same as the date range — it's which sales channel to look at,
    // not a workflow state like status.
    const where = []
    const params = []
    // Jumping here from a single sale elsewhere (Devoluciones' "Venta #X" —
    // see Returns.tsx's own orderFilter) needs that exact order regardless
    // of which date range happens to be selected — takes over from every
    // other filter below entirely, same as confirmedFrom/confirmedTo does.
    if (orderId) {
      where.push('o.id = ?')
      params.push(orderId)
    } else if (confirmedFrom || confirmedTo) {
      // confirmedFrom/confirmedTo (exact datetimes, not just dates) reproduce
      // a specific cash cut's own membership rule exactly — see
      // summarizeConfirmedSales in cashCuts.controller.js, which this must
      // match bound-for-bound so the drill-down from a cut always adds up to
      // the same total the cut itself shows. Takes over from the day-level
      // from/to entirely (a cut's period can start/end mid-day) — a pending
      // or cancelled order has no confirmed_at, so it's naturally excluded,
      // which is correct: a cut only ever concerns confirmed sales.
      if (confirmedFrom) { where.push('o.confirmed_at > ?'); params.push(confirmedFrom) }
      if (confirmedTo) { where.push('o.confirmed_at <= ?'); params.push(confirmedTo) }
    } else {
      if (from) { where.push('o.created_at >= ?'); params.push(`${from} 00:00:00`) }
      if (to) { where.push('o.created_at <= ?'); params.push(`${to} 23:59:59`) }
    }
    if (source) { where.push('o.source = ?'); params.push(source) }
    const listWhere = [...where]
    const listParams = [...params]
    if (status) { listWhere.push('o.status = ?'); listParams.push(status) }

    const [orderRows] = await pool.query(
      `SELECT o.*, c.name AS customer_name, c.phone AS customer_phone
       FROM orders o
       LEFT JOIN customers c ON c.id = o.customer_id
       ${listWhere.length > 0 ? `WHERE ${listWhere.join(' AND ')}` : ''}
       ORDER BY o.created_at DESC`,
      listParams
    )
    const orders = await attachItems(orderRows)

    // Order counts by status, scoped by date+source only (not the Estado
    // filter) — so the stat badges always show the full breakdown no matter
    // which single status the visible list below is currently filtered to.
    const [statusRows] = await pool.query(
      `SELECT status, COUNT(*) AS cnt FROM orders o
       ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
       GROUP BY status`,
      params
    )
    const statusCounts = { pending: 0, confirmed: 0, cancelled: 0 }
    for (const r of statusRows) statusCounts[r.status] = r.cnt
    const totalCount = statusCounts.pending + statusCounts.confirmed + statusCounts.cancelled

    // The summary always reflects confirmed sales in the date range,
    // regardless of the status filter applied to the visible list above —
    // pending/cancelled rows were never real sales.
    const [confirmedRows] = await pool.query(
      `SELECT o.* FROM orders o
       WHERE o.status = 'confirmed' ${where.length > 0 ? `AND ${where.join(' AND ')}` : ''}`,
      params
    )
    const confirmedOrders = await attachItems(confirmedRows)

    // A later return/exchange nets out of "Total vendido" even though the
    // order_items themselves never change — same rule as netOrderTotal() in
    // admin/src/pages/Orders.tsx (charged_amount - refunded_amount per
    // return), just summed across the whole range instead of one order at a
    // time. Attributed to whichever period the ORIGINAL sale falls in,
    // regardless of when the return itself was recorded.
    const confirmedOrderIds = confirmedOrders.map((o) => o.id)
    const returnAdjustmentByOrder = new Map()
    if (confirmedOrderIds.length > 0) {
      const [returnRows] = await pool.query(
        'SELECT order_id, SUM(charged_amount - refunded_amount) AS net_diff FROM returns WHERE order_id IN (?) GROUP BY order_id',
        [confirmedOrderIds]
      )
      for (const r of returnRows) returnAdjustmentByOrder.set(r.order_id, Number(r.net_diff))
    }
    const revenue = confirmedOrders.reduce(
      (sum, o) => sum + Math.max(0, orderRevenue(o) + (returnAdjustmentByOrder.get(o.id) ?? 0)),
      0
    )
    const itemsSold = confirmedOrders.reduce(
      (sum, o) => sum + o.items.filter((i) => !i.is_gift).reduce((s, i) => s + i.quantity, 0),
      0
    )
    const giftsCount = confirmedOrders.reduce(
      (sum, o) => sum + o.items.filter((i) => i.is_gift).reduce((s, i) => s + i.quantity, 0),
      0
    )

    // Category breakdown for the same confirmed/date-range scope — joins
    // through the item's own product_id (a live lookup, not a snapshot), so
    // a product later moved to a different category or deleted won't match
    // its category at sale time; those fall under "Sin categoría".
    const [categoryRows] = await pool.query(
      `SELECT c.name AS category_name, SUM(oi.quantity) AS items_sold,
              SUM(CASE WHEN oi.is_gift THEN oi.quantity ELSE 0 END) AS gifts
       FROM order_items oi
       JOIN orders o ON o.id = oi.order_id
       LEFT JOIN products p ON p.id = oi.product_id
       LEFT JOIN categories c ON c.id = p.category_id
       WHERE o.status = 'confirmed' ${where.length > 0 ? `AND ${where.join(' AND ')}` : ''}
       GROUP BY c.id, c.name
       ORDER BY items_sold DESC`,
      params
    )
    const byCategory = categoryRows.map((r) => ({
      categoryName: r.category_name ?? 'Sin categoría',
      itemsSold: Number(r.items_sold),
      gifts: Number(r.gifts),
    }))

    // Per-product breakdown, grouped by the item's own snapshot name (so a
    // later renamed/deleted product still shows up under the name it
    // actually sold under) — drives "más vendidos" and the gifts list. Two
    // different catalog products can share the same display name (e.g. the
    // same shirt name reused across colorways as separate entries), so each
    // name group also carries its underlying product_id/color/size rows —
    // the admin can drill into "which ones" from there.
    const [productRows] = await pool.query(
      `SELECT oi.product_name, oi.product_id, oi.color_name, oi.size,
              MAX(oi.main_image_url) AS main_image_url, MAX(pv.color_hex) AS color_hex,
              SUM(CASE WHEN oi.is_gift THEN 0 ELSE oi.quantity END) AS sold_qty,
              SUM(CASE WHEN oi.is_gift THEN oi.quantity ELSE 0 END) AS gift_qty
       FROM order_items oi
       JOIN orders o ON o.id = oi.order_id
       LEFT JOIN product_variants pv ON pv.id = oi.variant_id
       WHERE o.status = 'confirmed' ${where.length > 0 ? `AND ${where.join(' AND ')}` : ''}
       GROUP BY oi.product_name, oi.product_id, oi.color_name, oi.size
       ORDER BY sold_qty DESC`,
      params
    )
    const byProductMap = new Map()
    for (const r of productRows) {
      if (!byProductMap.has(r.product_name)) {
        byProductMap.set(r.product_name, { productName: r.product_name, quantity: 0, gifts: 0, variants: [] })
      }
      const group = byProductMap.get(r.product_name)
      group.quantity += Number(r.sold_qty)
      group.gifts += Number(r.gift_qty)
      group.variants.push({
        productId: r.product_id,
        colorName: r.color_name,
        colorHex: r.color_hex,
        size: r.size,
        mainImageUrl: r.main_image_url,
        quantity: Number(r.sold_qty),
        gifts: Number(r.gift_qty),
      })
    }
    const byProduct = Array.from(byProductMap.values()).sort((a, b) => b.quantity - a.quantity)

    // Package/collection breakdown — grouped by the snapshot collection_id
    // (collection_name just for display), so a later renamed/deleted
    // collection still shows up under the name it actually sold under.
    // Plain retail lines (collection_id NULL) don't belong to any package.
    const [packageRows] = await pool.query(
      `SELECT oi.collection_id, oi.collection_name,
              SUM(CASE WHEN oi.is_gift THEN 0 ELSE oi.quantity END) AS sold_qty
       FROM order_items oi
       JOIN orders o ON o.id = oi.order_id
       WHERE o.status = 'confirmed' AND oi.collection_id IS NOT NULL
             ${where.length > 0 ? `AND ${where.join(' AND ')}` : ''}
       GROUP BY oi.collection_id, oi.collection_name
       ORDER BY sold_qty DESC`,
      params
    )
    const byPackage = packageRows.map((r) => ({
      collectionId: r.collection_id,
      collectionName: r.collection_name,
      quantity: Number(r.sold_qty),
    }))

    res.json({
      orders,
      summary: {
        confirmedCount: confirmedOrders.length,
        pendingCount: statusCounts.pending,
        cancelledCount: statusCounts.cancelled,
        totalCount,
        revenue,
        itemsSold,
        giftsCount,
        byCategory,
        byProduct,
        byPackage,
      },
    })
  } catch (err) {
    next(err)
  }
}

// Confirmed revenue + units sold — the Dashboard's own two extra KPIs.
// Mirrors listOrders' summary math exactly (same orderRevenue/returns
// adjustment). All-time by default; an optional from/to (plain dates, same
// convention as listOrders) scopes it to a period instead — the Dashboard's
// period picker uses this to answer "this week" / "last month" / etc.
// without a separate endpoint.
export async function getAllTimeStats(req, res, next) {
  try {
    const { from, to } = req.query
    const where = ["o.status = 'confirmed'"]
    const params = []
    if (from) { where.push('o.confirmed_at >= ?'); params.push(`${from} 00:00:00`) }
    if (to) { where.push('o.confirmed_at <= ?'); params.push(`${to} 23:59:59`) }

    const [confirmedRows] = await pool.query(`SELECT o.* FROM orders o WHERE ${where.join(' AND ')}`, params)
    const confirmedOrders = await attachItems(confirmedRows)

    const confirmedOrderIds = confirmedOrders.map((o) => o.id)
    const returnAdjustmentByOrder = new Map()
    if (confirmedOrderIds.length > 0) {
      const [returnRows] = await pool.query(
        'SELECT order_id, SUM(charged_amount - refunded_amount) AS net_diff FROM returns WHERE order_id IN (?) GROUP BY order_id',
        [confirmedOrderIds]
      )
      for (const r of returnRows) returnAdjustmentByOrder.set(r.order_id, Number(r.net_diff))
    }

    const revenue = confirmedOrders.reduce(
      (sum, o) => sum + Math.max(0, orderRevenue(o) + (returnAdjustmentByOrder.get(o.id) ?? 0)),
      0
    )
    const itemsSold = confirmedOrders.reduce(
      (sum, o) => sum + o.items.filter((i) => !i.is_gift).reduce((s, i) => s + i.quantity, 0),
      0
    )

    res.json({ revenue, itemsSold })
  } catch (err) {
    next(err)
  }
}

export async function getOrder(req, res, next) {
  try {
    const { id } = req.params
    const [rows] = await pool.query(
      `SELECT o.*, c.name AS customer_name, c.phone AS customer_phone
       FROM orders o LEFT JOIN customers c ON c.id = o.customer_id
       WHERE o.id = ?`,
      [id]
    )
    if (rows.length === 0) return res.status(404).json({ error: 'Order not found' })
    const [order] = await attachItems(rows)
    res.json(order)
  } catch (err) {
    next(err)
  }
}

/** Shared by updateOrder (admin) and updateMyOrderItems (the customer's own
 * pending order, from /pedido/:token) — same client-shaped item objects
 * either caller already builds (productId/variantId/productName/etc,
 * camelCase), replacing the order's lines wholesale rather than trying to
 * diff/patch individual rows. */
async function replaceOrderItems(orderId, items) {
  await pool.query('DELETE FROM order_items WHERE order_id = ?', [orderId])
  for (const item of items) {
    await pool.query(
      `INSERT INTO order_items (order_id, product_id, variant_id, product_name, size, color_name, main_image_url, unit_price, quantity, collection_id, collection_name, discount_amount, discount_reason, is_gift, is_preorder)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        orderId,
        item.productId ?? null,
        item.variantId ?? null,
        item.productName,
        item.size ?? null,
        item.colorName ?? null,
        item.mainImageUrl ?? null,
        item.unitPrice,
        item.quantity,
        item.collectionId ?? null,
        item.collectionName ?? null,
        item.discountAmount ?? 0,
        item.discountReason ?? null,
        !!item.isGift,
        !!item.isPreorder,
      ]
    )
  }
}

/** Used by updateMyOrderItems to check a customer's proposed new items
 * BEFORE saving them, while the order's own fulfillment_status is still
 * 'missing' (nothing reserved yet, so the full needed quantity has to fit
 * in whatever's currently free) — groups by variant_id, compares against
 * current product_variants.stock, and returns the same { productName,
 * size, colorName, needed, available } shape confirmOrder's own error
 * response used to rely on. Expects DB-row-shaped items (variant_id,
 * product_name, color_name, quantity) — items without a variant_id (no
 * matching size/color found) should already be filtered out by the caller,
 * nothing to check them against. Once fulfillment_status has already left
 * 'missing', use reconcileItemStock below instead — this one can't tell
 * the difference between "no stock" and "this exact order already holds
 * it", so it would under-report what's really available. */
async function findInsufficientStock(itemsWithVariant) {
  if (itemsWithVariant.length === 0) return []
  const [variants] = await pool.query('SELECT id, stock FROM product_variants WHERE id IN (?)', [
    itemsWithVariant.map((i) => i.variant_id),
  ])
  const stockById = new Map(variants.map((v) => [v.id, v.stock]))
  const neededByVariant = new Map()
  for (const item of itemsWithVariant) {
    const needed = (neededByVariant.get(item.variant_id) ?? 0) + item.quantity
    neededByVariant.set(item.variant_id, needed)
  }
  const insufficient = []
  for (const [variantId, needed] of neededByVariant) {
    const available = stockById.get(variantId) ?? 0
    if (needed > available) {
      const item = itemsWithVariant.find((i) => i.variant_id === variantId)
      insufficient.push({ productName: item.product_name, size: item.size, colorName: item.color_name, needed, available })
    }
  }
  return insufficient
}

/** Normalizes either a DB order_items row (variant_id/product_name/
 * color_name) or a client-shaped item payload (variantId/productName/
 * colorName) into the one shape reconcileItemStock needs — drops any line
 * with no resolvable variant_id, since there's nothing to reserve/release
 * for a line that was never tied to a real variant. */
function toStockRows(items) {
  return items
    .map((i) => ({
      variant_id: i.variant_id ?? i.variantId ?? null,
      product_name: i.product_name ?? i.productName,
      size: i.size,
      color_name: i.color_name ?? i.colorName,
      quantity: i.quantity,
    }))
    .filter((i) => i.variant_id != null)
}

/** Nets an order's OLD item list against a proposed NEW one, per
 * variant_id, and only touches product_variants.stock for the DIFFERENCE —
 * oldRows=[] models reserving everything for the first time (leaving
 * 'missing'), newRows=[] models releasing everything (back to 'missing', or
 * cancelling an order that already had stock reserved). A net INCREASE for
 * a variant must fit in its current stock (which already reflects whatever
 * this same order holds today, so only the extra amount needs to be free)
 * or the whole call is rejected before writing anything; a net decrease
 * always succeeds. Mirrors the same UPDATE product_variants + INSERT
 * stock_movements pattern confirmOrder/cancelConfirmedOrder/
 * returns.controller.js's createReturn already use inline — pulled out into
 * one shared place now that THREE call sites need the same old-vs-new
 * diffing (updateFulfillmentStatus, cancelOrder, updateOrder/
 * updateMyOrderItems). Returns { ok: true } or, if insufficient,
 * { ok: false, error, insufficient } in the same shape every other stock
 * rejection already uses — nothing is written in that case. */
async function reconcileItemStock(oldRows, newRows, adminEmail, orderId) {
  const sumByVariant = (rows) => {
    const m = new Map()
    for (const r of rows) m.set(r.variant_id, (m.get(r.variant_id) ?? 0) + r.quantity)
    return m
  }
  const oldQty = sumByVariant(oldRows)
  const newQty = sumByVariant(newRows)
  const variantIds = new Set([...oldQty.keys(), ...newQty.keys()])
  const deltas = new Map()
  for (const variantId of variantIds) {
    const delta = (newQty.get(variantId) ?? 0) - (oldQty.get(variantId) ?? 0)
    if (delta !== 0) deltas.set(variantId, delta)
  }
  if (deltas.size === 0) return { ok: true }

  const [variants] = await pool.query('SELECT id, stock FROM product_variants WHERE id IN (?)', [[...deltas.keys()]])
  const stockById = new Map(variants.map((v) => [v.id, v.stock]))

  const insufficient = []
  for (const [variantId, delta] of deltas) {
    if (delta <= 0) continue
    const available = stockById.get(variantId) ?? 0
    if (delta > available) {
      const ref = newRows.find((r) => r.variant_id === variantId) ?? oldRows.find((r) => r.variant_id === variantId)
      insufficient.push({ productName: ref.product_name, size: ref.size, colorName: ref.color_name, needed: delta, available })
    }
  }
  if (insufficient.length > 0) {
    const detail = insufficient
      .map((i) => `${i.productName} (${i.size}, ${i.colorName}): pide ${i.needed}, hay ${i.available}`)
      .join('; ')
    return { ok: false, error: `Stock insuficiente — ${detail}`, insufficient }
  }

  for (const [variantId, delta] of deltas) {
    if (!stockById.has(variantId)) continue // variant deleted since reservation — nothing left to adjust
    const nextStock = stockById.get(variantId) - delta
    await pool.query('UPDATE product_variants SET stock = ? WHERE id = ?', [nextStock, variantId])
    await pool.query(
      'INSERT INTO stock_movements (variant_id, delta, resulting_stock, admin_email, order_id) VALUES (?, ?, ?, ?, ?)',
      [variantId, -delta, nextStock, adminEmail ?? null, orderId]
    )
  }
  return { ok: true }
}

/** Edits a pending OR a confirmed sale ("por si hay una equivocación" — a
 * mistake found after the sale already went through). Reusing this same
 * endpoint for both keeps the admin's edit table (draftItems/startEdit/
 * handleSave) identical either way — the only real difference is whether
 * stock needs reconciling, and that's already correctly keyed off
 * fulfillment_status rather than status: a still-pending order can ALSO
 * already hold a stock reservation (see updateFulfillmentStatus), and a
 * confirmed WhatsApp order can never be 'missing' (confirmOrder's own gate
 * requires 'packaging' or later) while a confirmed POS sale's
 * fulfillment_status is always NULL, which isn't 'missing' either — so
 * "reconcile when it isn't 'missing'" already covers every case with no
 * extra status branching needed. */
export async function updateOrder(req, res, next) {
  try {
    const { id } = req.params
    const { notes, discountAmount, items } = req.body

    const [existing] = await pool.query('SELECT * FROM orders WHERE id = ?', [id])
    if (existing.length === 0) return res.status(404).json({ error: 'Order not found' })
    const existingOrder = existing[0]
    if (!['pending', 'confirmed'].includes(existingOrder.status)) {
      return res.status(400).json({ error: 'Solo se puede editar una venta pendiente o confirmada' })
    }

    const fields = []
    const params = []
    if (notes !== undefined) { fields.push('notes = ?'); params.push(notes) }
    if (discountAmount !== undefined) { fields.push('discount_amount = ?'); params.push(discountAmount) }
    if (fields.length > 0) {
      params.push(id)
      await pool.query(`UPDATE orders SET ${fields.join(', ')} WHERE id = ?`, params)
    }

    if (Array.isArray(items)) {
      const [oldItems] = await pool.query('SELECT * FROM order_items WHERE order_id = ?', [id])
      if ((existingOrder.fulfillment_status ?? 'missing') !== 'missing') {
        // replaceOrderItems below wipes order_items wholesale, and
        // returns.order_item_id cascades on delete — editing on top of an
        // already-recorded Devolución/Cambio would silently destroy it, so
        // that case goes through that flow instead, not this one.
        const [[{ cnt }]] = await pool.query('SELECT COUNT(*) AS cnt FROM returns WHERE order_id = ?', [id])
        if (cnt > 0) {
          return res
            .status(400)
            .json({ error: 'Esta venta ya tiene una devolución o cambio registrado — usa Devolución/Cambio en vez de editar las prendas directamente.' })
        }
        const result = await reconcileItemStock(toStockRows(oldItems), toStockRows(items), req.admin?.email, id)
        if (!result.ok) return res.status(400).json({ error: result.error, insufficient: result.insufficient })
      }
      await replaceOrderItems(id, items)

      // Same "what changed" tracking updateMyOrderItems already does for a
      // customer's own self-service edit — reused here so an admin swapping
      // one garment for another (quitar + agregar, same shape as a
      // "cambio") shows the exact same small Agregado/Quitado tags in the
      // item list, instead of this edit path leaving no trace at all.
      const { summary: changeSummary, diff } = summarizeItemChanges(oldItems, items)
      if (changeSummary) {
        await pool.query('UPDATE orders SET last_edit_note = ?, last_edit_diff_json = ? WHERE id = ?', [
          changeSummary,
          JSON.stringify(diff),
          id,
        ])
      }
    }

    const [rows] = await pool.query(
      `SELECT o.*, c.name AS customer_name, c.phone AS customer_phone
       FROM orders o LEFT JOIN customers c ON c.id = o.customer_id
       WHERE o.id = ?`,
      [id]
    )
    const [order] = await attachItems(rows)
    res.json(order)
  } catch (err) {
    next(err)
  }
}

const VALID_PAYMENT_METHODS = ['cash', 'debit', 'credit', 'transfer']

export async function confirmOrder(req, res, next) {
  try {
    const { id } = req.params
    const { paymentMethod } = req.body
    if (paymentMethod !== undefined && paymentMethod !== null && !VALID_PAYMENT_METHODS.includes(paymentMethod)) {
      return res.status(400).json({ error: 'Forma de pago inválida' })
    }
    const [orderRows] = await pool.query('SELECT * FROM orders WHERE id = ?', [id])
    if (orderRows.length === 0) return res.status(404).json({ error: 'Order not found' })
    if (orderRows[0].status !== 'pending') {
      return res.status(400).json({ error: 'Esta venta ya fue confirmada o cancelada' })
    }
    // The old is_packaged checklist flag is gone — fulfillment_status now
    // doubles as that same pre-confirm gate (see updateFulfillmentStatus).
    // No stock check here anymore — reaching 'packaging' or later already
    // means this order left 'missing' at some point, which is where stock
    // gets reserved now (see updateFulfillmentStatus/reconcileItemStock).
    const confirmGateStatuses = FULFILLMENT_STATUSES.slice(FULFILLMENT_STATUSES.indexOf('packaging'))
    if (!confirmGateStatuses.includes(orderRows[0].fulfillment_status)) {
      return res.status(400).json({ error: 'Marca el pedido como "Empaquetando" antes de confirmar la venta' })
    }

    // fulfillment_status is deliberately left untouched — confirming the
    // sale (charging it) no longer forces it to 'delivered'; it stays
    // wherever the packaging progress already was.
    if (paymentMethod) {
      await pool.query(
        "UPDATE orders SET status = 'confirmed', confirmed_at = NOW(), payment_method = ? WHERE id = ?",
        [paymentMethod, id]
      )
    } else {
      await pool.query("UPDATE orders SET status = 'confirmed', confirmed_at = NOW() WHERE id = ?", [id])
    }

    const [rows] = await pool.query(
      `SELECT o.*, c.name AS customer_name, c.phone AS customer_phone
       FROM orders o LEFT JOIN customers c ON c.id = o.customer_id
       WHERE o.id = ?`,
      [id]
    )
    const [order] = await attachItems(rows)
    res.json(order)
  } catch (err) {
    next(err)
  }
}

/** Independent of order status (unlike updateOrder, which only allows
 * editing a pending sale) — the customer's number is typically only learned
 * after seeing the incoming WhatsApp chat, which can be well after the sale
 * is already confirmed. */
export async function updateOrderPhone(req, res, next) {
  try {
    const { id } = req.params
    const { phone } = req.body
    const [result] = await pool.query('UPDATE orders SET guest_phone = ? WHERE id = ?', [phone || null, id])
    if (result.affectedRows === 0) return res.status(404).json({ error: 'Order not found' })

    const [rows] = await pool.query(
      `SELECT o.*, c.name AS customer_name, c.phone AS customer_phone
       FROM orders o LEFT JOIN customers c ON c.id = o.customer_id
       WHERE o.id = ?`,
      [id]
    )
    const [order] = await attachItems(rows)
    res.json(order)
  } catch (err) {
    next(err)
  }
}

// Same idea as updateOrderPhone, for a guest order's name instead — set by
// hand from Ventas once the admin actually knows who it is.
export async function updateOrderName(req, res, next) {
  try {
    const { id } = req.params
    const { name } = req.body
    const [result] = await pool.query('UPDATE orders SET guest_name = ? WHERE id = ?', [name || null, id])
    if (result.affectedRows === 0) return res.status(404).json({ error: 'Order not found' })

    const [rows] = await pool.query(
      `SELECT o.*, c.name AS customer_name, c.phone AS customer_phone
       FROM orders o LEFT JOIN customers c ON c.id = o.customer_id
       WHERE o.id = ?`,
      [id]
    )
    const [order] = await attachItems(rows)
    res.json(order)
  } catch (err) {
    next(err)
  }
}

// Manual override for the same "nunca llegó el WhatsApp" signal Orders.tsx
// otherwise infers automatically from staleness alone (see
// UNCONTACTED_STALE_HOURS there) — lets the admin flag it right away instead
// of waiting out that clock. Feeds the same ghost_orders_blocked count as
// the automatic case (see createOrder above).
export async function updateUncontacted(req, res, next) {
  try {
    const { id } = req.params
    const { uncontacted } = req.body
    const [result] = await pool.query('UPDATE orders SET marked_uncontacted = ? WHERE id = ?', [uncontacted ? 1 : 0, id])
    if (result.affectedRows === 0) return res.status(404).json({ error: 'Order not found' })

    const [rows] = await pool.query(
      `SELECT o.*, c.name AS customer_name, c.phone AS customer_phone
       FROM orders o LEFT JOIN customers c ON c.id = o.customer_id
       WHERE o.id = ?`,
      [id]
    )
    const [order] = await attachItems(rows)
    res.json(order)
  } catch (err) {
    next(err)
  }
}

const FULFILLMENT_STATUSES = ['missing', 'pending', 'packaging', 'ready', 'shipped', 'delivered']

/** Admin-only progress tracker for a WhatsApp order — pago faltante → pago
 * recibido → empaquetando → paquete listo → enviado → entregado. Also
 * doubles as the pre-confirm packaging checklist: confirmOrder refuses to
 * run until this is at least 'packaging'. Leaving 'missing' for the first
 * time (in either direction) is now also the stock RESERVATION boundary —
 * reserve on the way out, release on the way back — regardless of which
 * later stage is picked directly (the admin's select can jump straight to
 * any value, not just step by step), and regardless of which stage it was
 * already past when going back to 'missing'. Everything in between is a
 * pure status change with no stock side effects, since it was already
 * reserved the moment it first left 'missing'. */
export async function updateFulfillmentStatus(req, res, next) {
  try {
    const { id } = req.params
    const { fulfillmentStatus } = req.body
    if (!FULFILLMENT_STATUSES.includes(fulfillmentStatus)) {
      return res.status(400).json({ error: 'fulfillmentStatus must be one of: ' + FULFILLMENT_STATUSES.join(', ') })
    }
    const [orderRows] = await pool.query('SELECT * FROM orders WHERE id = ?', [id])
    if (orderRows.length === 0) return res.status(404).json({ error: 'Order not found' })
    const order = orderRows[0]
    // A cancelled order's stock story was already settled by cancelOrder
    // (released if it had been reserved) — touching this column again here
    // would double-release or phantom-reserve against it.
    if (order.status === 'cancelled') {
      return res.status(400).json({ error: 'No se puede cambiar el estado de empaque de un pedido cancelado' })
    }
    // A POS sale is already paid and handed over at creation — it never
    // has a real fulfillment_status to track (always NULL), so this
    // control has no business touching one.
    if (order.source !== 'whatsapp') {
      return res.status(400).json({ error: 'Solo los pedidos de WhatsApp tienen estado de empaque' })
    }

    const current = order.fulfillment_status ?? 'missing'
    if (current !== fulfillmentStatus) {
      const [itemRows] = await pool.query('SELECT * FROM order_items WHERE order_id = ?', [id])
      const stockRows = toStockRows(itemRows)
      if (current === 'missing' && fulfillmentStatus !== 'missing') {
        const result = await reconcileItemStock([], stockRows, req.admin?.email, id)
        if (!result.ok) return res.status(400).json({ error: result.error, insufficient: result.insufficient })
      } else if (current !== 'missing' && fulfillmentStatus === 'missing') {
        await reconcileItemStock(stockRows, [], req.admin?.email, id) // pure release, never rejected
      }
    }

    await pool.query('UPDATE orders SET fulfillment_status = ? WHERE id = ?', [fulfillmentStatus, id])

    const [rows] = await pool.query(
      `SELECT o.*, c.name AS customer_name, c.phone AS customer_phone
       FROM orders o LEFT JOIN customers c ON c.id = o.customer_id
       WHERE o.id = ?`,
      [id]
    )
    const [updated] = await attachItems(rows)
    res.json(updated)
  } catch (err) {
    next(err)
  }
}

export async function cancelOrder(req, res, next) {
  try {
    const { id } = req.params
    // Optional — most commonly the exact "Stock insuficiente — pide X, hay
    // Y" message passed back in verbatim by the admin's "Cancelar pedido
    // (sin stock)" follow-up (see Orders.tsx) so the customer's tracking
    // page can show precisely why instead of a bare "Cancelado".
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.slice(0, 500) : null

    const [orderRows] = await pool.query("SELECT * FROM orders WHERE id = ? AND status = 'pending'", [id])
    if (orderRows.length === 0) {
      return res.status(400).json({ error: 'Solo se puede cancelar una venta pendiente' })
    }
    const order = orderRows[0]

    // Unlike before, a pending order can already hold a stock reservation
    // (see updateFulfillmentStatus) if it reached "Pago recibido" or later
    // before being cancelled — release it so it doesn't leak forever.
    if ((order.fulfillment_status ?? 'missing') !== 'missing') {
      const [items] = await pool.query('SELECT * FROM order_items WHERE order_id = ?', [id])
      await reconcileItemStock(toStockRows(items), [], req.admin?.email, id)
    }

    await pool.query("UPDATE orders SET status = 'cancelled', cancel_reason = ? WHERE id = ?", [reason, id])
    res.status(204).send()
  } catch (err) {
    next(err)
  }
}

/** Cancelling a CONFIRMED sale reverses real stock/revenue, unlike cancelling
 * a pending one — gated behind the admin re-typing their own password so it
 * can't happen from an idle, unlocked screen. */
export async function cancelConfirmedOrder(req, res, next) {
  try {
    const { id } = req.params
    const { password } = req.body
    if (!password) return res.status(400).json({ error: 'La contraseña es requerida' })

    const [adminRows] = await pool.query('SELECT password_hash FROM admins WHERE id = ?', [req.admin.sub])
    const admin = adminRows[0]
    const passwordMatches = admin && (await bcrypt.compare(password, admin.password_hash))
    // 403, not 401 — the admin's session token is fine (that's what 401 means
    // to the admin client, which logs out on it); this is just a failed
    // re-auth check for one destructive action.
    if (!passwordMatches) return res.status(403).json({ error: 'Contraseña incorrecta' })

    const [orderRows] = await pool.query('SELECT * FROM orders WHERE id = ?', [id])
    if (orderRows.length === 0) return res.status(404).json({ error: 'Order not found' })
    if (orderRows[0].status !== 'confirmed') {
      return res.status(400).json({ error: 'Solo se puede cancelar así una venta confirmada' })
    }

    const [items] = await pool.query('SELECT * FROM order_items WHERE order_id = ?', [id])
    for (const item of items.filter((i) => i.variant_id != null)) {
      const [variantRows] = await pool.query('SELECT stock FROM product_variants WHERE id = ?', [item.variant_id])
      if (variantRows.length === 0) continue
      const nextStock = variantRows[0].stock + item.quantity
      await pool.query('UPDATE product_variants SET stock = ? WHERE id = ?', [nextStock, item.variant_id])
      await pool.query(
        'INSERT INTO stock_movements (variant_id, delta, resulting_stock, admin_email, order_id) VALUES (?, ?, ?, ?, ?)',
        [item.variant_id, item.quantity, nextStock, req.admin?.email ?? null, id]
      )
    }

    await pool.query("UPDATE orders SET status = 'cancelled' WHERE id = ?", [id])

    const [rows] = await pool.query(
      `SELECT o.*, c.name AS customer_name, c.phone AS customer_phone
       FROM orders o LEFT JOIN customers c ON c.id = o.customer_id
       WHERE o.id = ?`,
      [id]
    )
    const [order] = await attachItems(rows)
    res.json(order)
  } catch (err) {
    next(err)
  }
}
