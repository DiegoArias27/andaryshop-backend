import { gzipSync } from 'node:zlib'
import { PutObjectCommand, HeadObjectCommand, ListObjectsV2Command, DeleteObjectCommand } from '@aws-sdk/client-s3'
import { pool } from '../config/db.js'
import { r2Client } from '../config/r2.js'
import { env } from '../config/env.js'

const CHECK_INTERVAL_MS = 60 * 60 * 1000 // hourly check, same shape as cashCutScheduler
const SHOP_TIMEZONE = 'America/Mexico_City'
// Runs during this Mexico-time hour (low-traffic overnight) — not exact-
// minute critical like the cash cut, so there's no need for its slot/catch-
// up machinery: whichever hourly tick lands inside this hour does it, and
// the "does today's backup already exist" check below makes a slightly
// late run (a redeploy landed awkwardly, etc.) harmless either way.
const BACKUP_HOUR = 3
const RETENTION_DAYS = 30
const BACKUP_PREFIX = 'backups/'

function wallClockDateParts(date, timeZone) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hourCycle: 'h23',
  })
  const parts = Object.fromEntries(fmt.formatToParts(date).map((p) => [p.type, p.value]))
  return { year: parts.year, month: parts.month, day: parts.day, hour: Number(parts.hour) }
}

/** A single value as a MySQL literal — written by hand instead of trusting
 * mysql2's own pool.escape() for every possible column type (in particular
 * JSON columns, which some mysql2 versions hand back already parsed into a
 * plain JS object/array rather than a string, and escape()'s handling of a
 * plain object is NOT "stringify it" in every version — it's meant for a
 * different SET-style usage). Dates/timestamps are skipped here since
 * pool.js's own dateStrings: true already reads those back as plain
 * strings, not JS Date objects, so the string branch below handles them
 * correctly as-is. */
function sqlLiteral(value) {
  if (value === null || value === undefined) return 'NULL'
  if (Buffer.isBuffer(value)) return `X'${value.toString('hex')}'`
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'NULL'
  if (typeof value === 'boolean') return value ? '1' : '0'
  if (typeof value === 'object') return quoteString(JSON.stringify(value))
  return quoteString(String(value))
}

function quoteString(str) {
  const escaped = str
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\x00/g, '\\0')
    .replace(/\x1a/g, '\\Z')
  return `'${escaped}'`
}

// Batches this many rows per INSERT statement — keeps the dump from being
// one enormous single-row-per-statement file without adding real
// complexity (still just one statement per batch, comma-joined tuples).
const INSERT_BATCH_SIZE = 100

/** A plain-SQL dump of the whole database — every table's CREATE TABLE
 * (via SHOW CREATE TABLE, so it keeps real column types/keys/auto_increment/
 * engine/charset) plus every row as INSERT statements, wrapped in
 * SET FOREIGN_KEY_CHECKS=0/1 so table/row order never has to account for FK
 * dependencies (same trick mysqldump itself uses). Written by hand in pure
 * JS rather than shelling out to the `mysqldump` CLI binary, which Railway's
 * plain Node.js deploy image has no guarantee of actually having installed. */
export async function dumpDatabase() {
  const [tableRows] = await pool.query('SHOW TABLES')
  if (tableRows.length === 0) return '-- (no tables)\n'
  const tableKey = Object.keys(tableRows[0])[0]
  const tables = tableRows.map((r) => r[tableKey])

  let sql = `-- ANDARY SHOP database backup\n-- Generated ${new Date().toISOString()}\n\nSET FOREIGN_KEY_CHECKS=0;\n\n`

  for (const table of tables) {
    const [createRows] = await pool.query(`SHOW CREATE TABLE \`${table}\``)
    const createStatement = createRows[0]['Create Table']
    sql += `DROP TABLE IF EXISTS \`${table}\`;\n${createStatement};\n\n`

    const [rows] = await pool.query(`SELECT * FROM \`${table}\``)
    if (rows.length === 0) continue
    const columns = Object.keys(rows[0])
    const columnList = columns.map((c) => `\`${c}\``).join(', ')

    for (let i = 0; i < rows.length; i += INSERT_BATCH_SIZE) {
      const batch = rows.slice(i, i + INSERT_BATCH_SIZE)
      const tuples = batch.map((row) => `(${columns.map((c) => sqlLiteral(row[c])).join(', ')})`)
      sql += `INSERT INTO \`${table}\` (${columnList}) VALUES\n${tuples.join(',\n')};\n`
    }
    sql += '\n'
  }

  sql += 'SET FOREIGN_KEY_CHECKS=1;\n'
  return sql
}

async function backupAlreadyExists(key) {
  try {
    await r2Client.send(new HeadObjectCommand({ Bucket: env.r2.bucketName, Key: key }))
    return true
  } catch (err) {
    if (err?.$metadata?.httpStatusCode === 404 || err?.name === 'NotFound') return false
    throw err
  }
}

/** Deletes any backup object older than RETENTION_DAYS — keeps this from
 * growing R2 storage forever while still giving a full month's worth of
 * daily recovery points to go back to. */
async function cleanupOldBackups() {
  const cutoff = Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000
  let continuationToken
  do {
    const resp = await r2Client.send(
      new ListObjectsV2Command({ Bucket: env.r2.bucketName, Prefix: BACKUP_PREFIX, ContinuationToken: continuationToken })
    )
    for (const obj of resp.Contents ?? []) {
      if (obj.Key && obj.LastModified && obj.LastModified.getTime() < cutoff) {
        await r2Client.send(new DeleteObjectCommand({ Bucket: env.r2.bucketName, Key: obj.Key }))
      }
    }
    continuationToken = resp.IsTruncated ? resp.NextContinuationToken : undefined
  } while (continuationToken)
}

async function checkAndBackup() {
  const parts = wallClockDateParts(new Date(), SHOP_TIMEZONE)
  if (parts.hour !== BACKUP_HOUR) return

  const dateStr = `${parts.year}-${parts.month}-${parts.day}`
  const key = `${BACKUP_PREFIX}andary-shop-${dateStr}.sql.gz`

  try {
    if (await backupAlreadyExists(key)) return

    const sql = await dumpDatabase()
    const compressed = gzipSync(Buffer.from(sql, 'utf-8'))
    await r2Client.send(
      new PutObjectCommand({ Bucket: env.r2.bucketName, Key: key, Body: compressed, ContentType: 'application/gzip' })
    )
    console.log(`[dbBackupScheduler] Backup created: ${key} (${(compressed.length / 1024 / 1024).toFixed(2)} MB)`)

    await cleanupOldBackups()
  } catch (err) {
    console.error('[dbBackupScheduler] Backup failed:', err)
  }
}

/** Started once at server boot, same pattern as cashCutScheduler/
 * notificationScheduler/mediaCleanupScheduler — a single in-process interval
 * is plenty here. */
export function startDbBackupScheduler() {
  checkAndBackup()
  setInterval(checkAndBackup, CHECK_INTERVAL_MS)
}
