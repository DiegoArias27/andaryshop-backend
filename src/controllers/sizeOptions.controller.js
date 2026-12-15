import { pool } from '../config/db.js'

export async function listSizeOptions(req, res, next) {
  try {
    const [rows] = await pool.query('SELECT * FROM size_options ORDER BY sort_order ASC, name ASC')
    res.json(rows)
  } catch (err) {
    next(err)
  }
}

export async function createSizeOption(req, res, next) {
  try {
    const { name } = req.body
    if (!name || !name.trim()) return res.status(400).json({ error: 'name is required' })

    const [[{ maxOrder }]] = await pool.query('SELECT COALESCE(MAX(sort_order), -1) AS maxOrder FROM size_options')
    const [result] = await pool.query('INSERT INTO size_options (name, sort_order) VALUES (?, ?)', [
      name.trim(),
      maxOrder + 1,
    ])

    const [rows] = await pool.query('SELECT * FROM size_options WHERE id = ?', [result.insertId])
    res.status(201).json(rows[0])
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ error: 'Esa talla ya existe' })
    }
    next(err)
  }
}

export async function updateSizeOption(req, res, next) {
  try {
    const { id } = req.params
    const { name, sortOrder } = req.body

    // Partial update — a drag-reorder save only sends sortOrder, a rename
    // only sends name.
    const fields = []
    const values = []
    if (name !== undefined) {
      if (!name || !name.trim()) return res.status(400).json({ error: 'name is required' })
      fields.push('name = ?')
      values.push(name.trim())
    }
    if (sortOrder !== undefined) {
      fields.push('sort_order = ?')
      values.push(sortOrder)
    }
    if (fields.length === 0) return res.status(400).json({ error: 'No fields to update' })

    let result
    try {
      ;[result] = await pool.query(`UPDATE size_options SET ${fields.join(', ')} WHERE id = ?`, [...values, id])
    } catch (err) {
      if (err.code === 'ER_DUP_ENTRY') {
        return res.status(409).json({ error: 'Esa talla ya existe' })
      }
      throw err
    }

    if (result.affectedRows === 0) {
      return res.status(404).json({ error: 'Size option not found' })
    }

    const [rows] = await pool.query('SELECT * FROM size_options WHERE id = ?', [id])
    res.json(rows[0])
  } catch (err) {
    next(err)
  }
}

export async function deleteSizeOption(req, res, next) {
  try {
    const { id } = req.params
    const [result] = await pool.query('DELETE FROM size_options WHERE id = ?', [id])

    if (result.affectedRows === 0) {
      return res.status(404).json({ error: 'Size option not found' })
    }

    res.status(204).send()
  } catch (err) {
    next(err)
  }
}
