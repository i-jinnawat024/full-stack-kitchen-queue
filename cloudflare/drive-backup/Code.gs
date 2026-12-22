// Saves the shop's backup to Google Drive every night, and sends an email when the shop is down. Runs in the owner's own
// Google account (script.google.com), so no computer has to stay on.
// How to set it up: "สำรองอัตโนมัติลง Google Drive" in cloudflare/README.md.
//
// Project Settings > Script Properties needs:
//   SHOP_URL    https://order.<account>.workers.dev
//   BACKUP_KEY  the same value as in cloudflare/secrets.env; it can only download backups

const KEEP_DAYS = 30
const FILE_NAME = /^shop-backup-\d{4}-\d\d-\d\d_\d{4}\.jsonl$/

const CHECK_EVERY_MIN = 5
const FAILS_BEFORE_ALERT = 2 // one failed check is often only a hiccup on the way

/** Run this one by hand, once, and again after changing this file. It makes the folder and the schedules, and takes a backup. */
function setup() {
  const props = PropertiesService.getScriptProperties()
  if (!props.getProperty('FOLDER_ID')) {
    props.setProperty('FOLDER_ID', DriveApp.createFolder('ไฟล์สำรองร้าน (ห้ามแชร์)').getId())
  }
  const name = saveBackup()
  ScriptApp.getProjectTriggers().forEach((t) => ScriptApp.deleteTrigger(t))
  // Some time between 4 and 5 in the morning, before the shop's day turns over at 5.
  ScriptApp.newTrigger('nightly').timeBased().everyDays(1).atHour(4).inTimezone('Asia/Bangkok').create()
  ScriptApp.newTrigger('checkShop').timeBased().everyMinutes(CHECK_EVERY_MIN).create()
  console.log(`Saved ${name}. The next one is tonight. The shop is checked every ${CHECK_EVERY_MIN} minutes.`)
}

/** What the schedule runs. */
function nightly() {
  try {
    saveBackup()
  } catch (e) {
    email('สำรองข้อมูลร้านไม่สำเร็จ',
      `คืนนี้ไม่ได้ไฟล์สำรอง ไฟล์เก่าใน Drive ยังอยู่ครบ\n\nสาเหตุ: ${e.message}\n\nระบบจะลองใหม่คืนพรุ่งนี้ ระหว่างนี้กดดาวน์โหลดเองได้ที่หน้า /shop แท็บร้าน`)
    throw e // so it also shows as failed in the list of executions
  }
}

/** Runs every few minutes. One email when the shop goes down, one when it is back; nothing in between. */
function checkShop() {
  const props = PropertiesService.getScriptProperties()
  const fails = Number(props.getProperty('FAILS') || 0)
  const problem = whatIsWrong()
  if (problem) {
    if (fails === 0) props.setProperty('DOWN_SINCE', timeNow())
    if (fails < FAILS_BEFORE_ALERT) props.setProperty('FAILS', String(fails + 1)) // stops counting once told
    if (fails + 1 === FAILS_BEFORE_ALERT) {
      email('⚠️ ร้านล่ม ลูกค้าอาจสั่งอาหารไม่ได้',
        `เริ่มมีปัญหาราว ${props.getProperty('DOWN_SINCE')} น.\nสาเหตุที่เห็น: ${problem}\n\nระหว่างนี้ให้รับออเดอร์ในแชท LINE OA\nวิธีแก้อยู่ใน cloudflare/README.md หัวข้อ "ถ้าร้านล่ม"\n\nระบบเช็คให้ต่อเนื่อง และจะส่งอีเมลเมื่อร้านกลับมา`)
    }
  } else if (fails > 0) {
    props.deleteProperty('FAILS')
    if (fails >= FAILS_BEFORE_ALERT) {
      email('✅ ร้านกลับมาแล้ว', `ร้านตอบปกติแล้วเมื่อ ${timeNow()} น. (มีปัญหาตั้งแต่ราว ${props.getProperty('DOWN_SINCE')} น.)\n\nเปิดหน้า /shop ดูว่ามีออเดอร์ค้างไหม`)
    }
  }
}

/** '' when the shop answers and its database works. */
function whatIsWrong() {
  try {
    const res = UrlFetchApp.fetch(`${shopUrl()}/healthz`, { followRedirects: false, muteHttpExceptions: true })
    const text = res.getContentText()
    return res.getResponseCode() === 200 && text.includes('"ok"') ? '' : `ร้านตอบ ${res.getResponseCode()}: ${text.slice(0, 300)}`
  } catch (e) {
    return `ติดต่อร้านไม่ได้ (${e.message})`
  }
}

const shopUrl = () => (PropertiesService.getScriptProperties().getProperty('SHOP_URL') || '').trim().replace(/\/+$/, '')
const timeNow = () => Utilities.formatDate(new Date(), 'Asia/Bangkok', 'HH:mm')
const email = (subject, body) => MailApp.sendEmail(Session.getEffectiveUser().getEmail(), subject, body)

function saveBackup() {
  const props = PropertiesService.getScriptProperties()
  const url = shopUrl()
  const key = (props.getProperty('BACKUP_KEY') || '').trim()
  if (!url.startsWith('https://') || !key) throw new Error('ใส่ SHOP_URL (ขึ้นต้นด้วย https://) และ BACKUP_KEY ใน Script Properties ก่อน')

  const res = UrlFetchApp.fetch(`${url}/api/shop/backup`, {
    headers: { Authorization: `Bearer ${key}` }, followRedirects: false, muteHttpExceptions: true,
  })
  if (res.getResponseCode() !== 200) {
    throw new Error(`ร้านตอบ ${res.getResponseCode()}: ${res.getContentText().slice(0, 300)}`)
  }
  const text = res.getContentText('UTF-8')
  if (!isComplete(text)) throw new Error('ไฟล์มาไม่ครบ จึงไม่ได้บันทึก')

  const folder = DriveApp.getFolderById(props.getProperty('FOLDER_ID'))
  const name = `shop-backup-${Utilities.formatDate(new Date(), 'Asia/Bangkok', 'yyyy-MM-dd_HHmm')}.jsonl`
  folder.createFile(name, text, 'application/jsonl')
  removeOld(folder) // only after a good new one: if backups stop working, the old ones stay
  return name
}

/** The shop writes the "end" line last, so a file that was cut off does not have it. */
function isComplete(text) {
  const lines = text.trimEnd().split('\n')
  try {
    return JSON.parse(lines[0]).kind === 'backup' && JSON.parse(lines[lines.length - 1]).kind === 'end'
  } catch {
    return false
  }
}

/** Moves this script's own files to the trash after KEEP_DAYS. Anything else in the folder is left alone. */
function removeOld(folder) {
  const oldest = Date.now() - KEEP_DAYS * 24 * 60 * 60 * 1000
  const files = folder.getFiles()
  while (files.hasNext()) {
    const f = files.next()
    if (FILE_NAME.test(f.getName()) && f.getDateCreated().getTime() < oldest) f.setTrashed(true)
  }
}
