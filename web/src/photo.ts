const MAX_SIDE = 960 // sharp enough across a whole phone, about 100 kB
const MAX_BYTES = 400 * 1024 // what the server takes

/** A picture from the phone, made small enough to send and to show. Phones take ones of many megabytes. */
export async function shrinkPhoto(file: File): Promise<Blob> {
  let image: ImageBitmap
  try {
    image = await createImageBitmap(file, { imageOrientation: 'from-image' })
  } catch {
    throw new Error('เปิดรูปนี้ไม่ได้ ลองใช้รูป JPEG หรือ PNG')
  }
  const scale = Math.min(1, MAX_SIDE / Math.max(image.width, image.height))
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(image.width * scale))
  canvas.height = Math.max(1, Math.round(image.height * scale))
  const ctx = canvas.getContext('2d')!
  ctx.fillStyle = '#fff' // JPEG has no transparency; without this it turns black
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.drawImage(image, 0, 0, canvas.width, canvas.height)
  image.close()
  for (const quality of [0.8, 0.6, 0.4]) {
    const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, 'image/jpeg', quality))
    if (blob && blob.size <= MAX_BYTES) return blob
  }
  throw new Error('รูปนี้ใหญ่เกินไป ลองใช้รูปอื่น')
}
