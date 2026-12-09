import sharp from 'sharp'

/** Difference hash (dHash): resize to a tiny 9x8 greyscale grid and record,
 * for each row, whether each pixel is darker than the one right after it —
 * 8 bits x 8 rows = 64 bits, fitting a MySQL BIGINT UNSIGNED exactly. Robust
 * to re-encoding/resizing/minor lighting changes (it's a coarse gradient
 * shape, not exact pixels), which is what lets it catch the same garment
 * photographed again, not just the same file re-uploaded byte-for-byte —
 * two hashes are "similar" when BIT_COUNT(a ^ b) (Hamming distance) is low.
 */
export async function computeDHash(buffer) {
  const { data } = await sharp(buffer)
    .rotate()
    .greyscale()
    .resize(9, 8, { fit: 'fill' })
    .raw()
    .toBuffer({ resolveWithObject: true })

  let hash = 0n
  for (let row = 0; row < 8; row++) {
    for (let col = 0; col < 8; col++) {
      const left = data[row * 9 + col]
      const right = data[row * 9 + col + 1]
      hash = (hash << 1n) | (left < right ? 1n : 0n)
    }
  }
  return hash
}
