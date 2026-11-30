import { pool } from '../config/db.js'

/** `data` comes back from mysql2 already parsed for a JSON column on recent
 * driver versions, but as a raw string on older ones — handle both (same
 * pattern as cashCuts.controller.js's by_source). */
function parseRow(row) {
  const data = typeof row.data === 'string' ? JSON.parse(row.data) : row.data
  return { id: row.id, label: row.label, ...data }
}

export async function listHeldSales(req, res, next) {
  try {
    const [rows] = await pool.query('SELECT * FROM held_sales ORDER BY created_at ASC')
    res.json(rows.map(parseRow))
  } catch (err) {
    next(err)
  }
}

export async function createHeldSale(req, res, next) {
  try {
    const { id, label, ...data } = req.body
    if (!id || !label) {
      return res.status(400).json({ error: 'id y label son requeridos' })
    }
    await pool.query(
      'INSERT INTO held_sales (id, label, data, admin_email) VALUES (?, ?, ?, ?)',
      [id, label, JSON.stringify(data), req.admin?.email ?? null]
    )
    res.status(201).json({ id, label, ...data })
  } catch (err) {
    next(err)
  }
}

export async function deleteHeldSale(req, res, next) {
  try {
    await pool.query('DELETE FROM held_sales WHERE id = ?', [req.params.id])
    res.status(204).send()
  } catch (err) {
    next(err)
  }
}
