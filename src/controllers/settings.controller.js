import { pool } from '../config/db.js'

const NUMERIC_FIELDS = [
  'labelWidthMm',
  'labelHeightMm',
  'lowStockThreshold',
  'bestsellerMinQty',
  'bestsellerLimit',
]

const BOOLEAN_FIELDS = ['lowStockEnabled', 'outOfStockEnabled', 'redirectRailwayDomain']

const FIELD_TO_COLUMN = {
  labelWidthMm: 'label_width_mm',
  labelHeightMm: 'label_height_mm',
  lowStockThreshold: 'low_stock_threshold',
  bestsellerMinQty: 'bestseller_min_qty',
  bestsellerLimit: 'bestseller_limit',
  lowStockEnabled: 'low_stock_enabled',
  outOfStockEnabled: 'out_of_stock_enabled',
  redirectRailwayDomain: 'redirect_railway_domain',
}

export async function getSettings(req, res, next) {
  try {
    const [rows] = await pool.query('SELECT * FROM app_settings WHERE id = 1')
    res.json(rows[0])
  } catch (err) {
    next(err)
  }
}

// Unauthenticated on purpose — the frontend's own static server (serve.js)
// polls this (no login of its own) to decide whether a visitor landing on
// its raw *.up.railway.app address should be redirected to the real
// domain. Just the one flag, not the full settings row (label dimensions,
// bestseller thresholds, etc. have no reason to be public).
export async function getPublicSettings(req, res, next) {
  try {
    const [rows] = await pool.query('SELECT redirect_railway_domain FROM app_settings WHERE id = 1')
    res.json({ redirectRailwayDomain: !!rows[0]?.redirect_railway_domain })
  } catch (err) {
    next(err)
  }
}

export async function updateSettings(req, res, next) {
  try {
    const fields = []
    const params = []
    for (const key of NUMERIC_FIELDS) {
      const value = req.body[key]
      if (value === undefined) continue
      if (!Number.isInteger(value) || value < 1) {
        return res.status(400).json({ error: `${key} debe ser un entero positivo` })
      }
      fields.push(`${FIELD_TO_COLUMN[key]} = ?`)
      params.push(value)
    }
    for (const key of BOOLEAN_FIELDS) {
      const value = req.body[key]
      if (value === undefined) continue
      if (typeof value !== 'boolean') {
        return res.status(400).json({ error: `${key} debe ser verdadero o falso` })
      }
      fields.push(`${FIELD_TO_COLUMN[key]} = ?`)
      params.push(value ? 1 : 0)
    }

    if (fields.length > 0) {
      await pool.query(`UPDATE app_settings SET ${fields.join(', ')} WHERE id = 1`, params)
    }

    const [rows] = await pool.query('SELECT * FROM app_settings WHERE id = 1')
    res.json(rows[0])
  } catch (err) {
    next(err)
  }
}
