// =====================================================================
// STUDENT INTAKE BOT — asosiy webhook server
// Mavjud staff bot (executiveAI) patterniga asoslangan: Express +
// raw https (Telegram API) + googleapis (Sheets). Alohida Coolify
// deployment, alohida BOT_TOKEN, staff botga hech qanday ta'sir qilmaydi.
//
// KERAKLI ENV VARIABLES:
//   STUDENT_BOT_TOKEN        - @BotFather'dan olingan yangi token
//   GOOGLE_SERVICE_ACCOUNT_KEY - staff bot bilan bir xil bo'lishi mumkin
//                                 (agar shu Sheet'ga Editor huquqi berilgan bo'lsa)
//   SHEET_ID                 - 16Tuujram-hINyHcpUvEeO76Yhih53ylBspjVvkxaCho
//   PORT                     - default 3000
//
// SHEET TAB NOMI: "Draft_Student_Info" deb faraz qilindi — agar boshqacha
// nomlangan bo'lsa, DRAFT_SHEET nomini quyida o'zgartiring.
// =====================================================================

const express = require('express');
const https = require('https');
const { google } = require('googleapis');
const { STUDENT_STEPS, findResumeStep, CURRENT_STEP_COLUMN, FIRST_STEP } = require('./studentSteps');
const {
  getMissingDocs, markDocReceived, isComplete,
  buildDocumentMenuKeyboard, buildBankStatementSubmenu, buildMissingDocsText,
  sendDocumentToGroup, DOCUMENT_TYPES, REQUIRED_DOCS, VISA_STAGE_DOCS,
  PARENT_INCOME_CODES, MULTI_UPLOAD_CODES, MULTI_UPLOAD_MAX, NO_FILE_CODES,
  buildParentIncomeSubmenu, buildMoreFilesKeyboard, NON_BLOCKING_CODES,
  DOCUMENT_GROUP_CHAT_ID, DOCUMENT_TOPIC_ID,
} = require('./documentCollection');
const { createProfileService, normalizeStatus } = require('./profileReport');
const { resolveDbColumns, mergeStudent, DB_LAST_COL, norm: normHeader } = require('./studentData');
const { formatStaffProfile } = require('./staffProfile');

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3000;
const BOT_TOKEN = process.env.STUDENT_BOT_TOKEN;
const SHEET_ID = process.env.SHEET_ID;
const DRAFT_SHEET = 'DRAFT';
const DB_SHEET = 'DB'; // asosiy ma'lumot ombori (journey/status manbai)
const DOCUMENTS_LOG_SHEET = 'DOCUMENT_LOG';
const FAQ_SHEET = 'FAQ';            // A:№ B:SAVOL C:JAVOB D:KIM KIRITDI
const BRANCHES_SHEET = 'LOCATION';  // A:BRANCH NAME B:ADRESS C:LATITUDE D:LONGITUDE
const CONTACTS_SHEET = 'CONTACTS';  // A:NAME B:POSITION C:PHONE
const COMPLAINTS_SHEET = 'COMPLAINTS'; // A:№ B:DATE C:ID D:NAME E:USERNAME F:MATN
const ZIP_ARCHIVE_SHEET = 'ZIP_ARCHIVE'; // A:CONTRACT_ID B:FILE_ID C:FILE_NAME D:SANA E:KIM_YUKLADI

// "Hujjat arxiv" topic — talabaning to'liq hujjatlar to'plami (ZIP)
// shu topic'ga saqlanadi. Agar sozlanmasa, "Supervisors" guruhining
// o'zi ishlatiladi (DOCUMENT_GROUP_CHAT_ID), faqat topic ID beriladi.
const ARCHIVE_GROUP_CHAT_ID = process.env.ARCHIVE_GROUP_CHAT_ID || DOCUMENT_GROUP_CHAT_ID;
const ARCHIVE_TOPIC_ID = process.env.ARCHIVE_TOPIC_ID ? Number(process.env.ARCHIVE_TOPIC_ID) : undefined;
const DOC_SAMPLES_SHEET = 'DOC_SAMPLES'; // A:KOD B:TALAB/TAVSIF C:NAMUNA_FILE_ID D:TUR
const FORM_SAMPLES_SHEET = 'FORM_SAMPLES'; // A:STEP_KEY B:FILE_ID C:TUR — forma savoli namunasi (masalan zagran passport)
const DOC_GUIDE_SHEET = 'DOC_GUIDE';   // A:№ B:DOC_CODE C:TALAB D:NAMUNA_FILE_ID E:NAMUNA_TURI // A:timestamp B:contractId C:docCode D:fileType E:fileId

const credentials = JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT_KEY);
const auth = new google.auth.GoogleAuth({
  credentials,
  scopes: ['https://www.googleapis.com/auth/spreadsheets'],
});

// chatId -> { row, contractId, mode, editing }
const userStates = new Map();

// promptMessageId -> { chatId, threadId } — guruhda "/hujjat" so'ralganda,
// hodim shu xabarga REPLY qilib shartnoma raqamini yozadi.
const pendingGroupRequests = new Map();

// promptMessageId -> { studentChatId, contractId, fullName } — talaba
// "Yordam" so'raganda guruhga yuboriladigan xabarga bog'lanadi.
// Hodim shu xabarga REPLY qilsa, javob talabaga to'g'ridan-to'g'ri
// yetkaziladi (alohida yozishuv ochish shart emas).
const pendingHelpReplies = new Map();

// Hujjatlar bo'limiga birinchi marta kirgan talabalarni kuzatish —
// ularga bir marta (faqat birinchi marta) hujjat yuborish bo'yicha
// video ko'rsatiladi.
const docsVideoShownSet = new Set();
const DOCS_VIDEO_FILE_ID = process.env.DOCS_VIDEO_FILE_ID; // hujjatlarni qanday yuborish bo'yicha video

// Ustun harfini rowData obyekt kalitiga aylantirish uchun mos ustun
// diapazoni (A dan AP gacha).
const COLUMN_RANGE = 'A:AR';
const LAST_COLUMN_INDEX = 49; // AW = 49-ustun

const TELEGRAM_CHAT_ID_COLUMN = 'AU'; // raqamli chat_id (proaktiv xabar yuborish uchun)
const LAST_DOC_REMINDER_COLUMN = 'AV'; // oxirgi eslatma yuborilgan sana+soat

function colIndexToLetter(idx) {
  // 1-based index -> 'A', 'B', ... 'Z', 'AA', 'AB' ...
  let letter = '';
  while (idx > 0) {
    const rem = (idx - 1) % 26;
    letter = String.fromCharCode(65 + rem) + letter;
    idx = Math.floor((idx - 1) / 26);
  }
  return letter;
}

const ALL_COLUMNS = Array.from({ length: LAST_COLUMN_INDEX }, (_, i) => colIndexToLetter(i + 1));

// ---------------------------------------------------------------------
// GOOGLE SHEETS FUNKSIYALARI (staff bot patterni asosida)
// ---------------------------------------------------------------------

/**
 * Google xatosi vaqtinchalikmi (qayta urinsa bo'ladimi)? Google ba'zan
 * "Internal error encountered." (500) yoki "The service is currently
 * unavailable." (503) qaytaradi — bular bir necha soniyada o'zi tuzaladi.
 * Xato kodi turli shaklda kelishi mumkin (son, satr, response.status),
 * shuning uchun hammasi tekshiriladi.
 */
function getRetriableCode(err) {
  if (!err) return 0;
  const candidates = [err.code, err.status, err.response && err.response.status];
  for (const c of candidates) {
    const n = Number(c);
    if (n === 429 || n === 500 || n === 502 || n === 503 || n === 504) return n;
  }
  const netCodes = ['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND', 'ECONNREFUSED', 'EPIPE'];
  if (netCodes.includes(String(err.code))) return 503;
  const msg = String(err.message || '');
  if (/Internal error encountered|service is currently unavailable|backend error|socket hang up|network/i.test(msg)) return 500;
  if (/quota|rate limit/i.test(msg)) return 429;
  return 0;
}

// O'QISH ham endi qayta urinish bilan. Avval faqat YOZISH qayta
// urinilardi — o'qishdagi bitta vaqtinchalik Google xatosi talabaga
// "texnik xatolik", adminga "Internal error encountered." bo'lib chiqardi.
async function readSheetRange(range) {
  let lastErr;
  for (let i = 0; i < 4; i++) {
    try {
      const client = await auth.getClient();
      const sheets = google.sheets({ version: 'v4', auth: client });
      const res = await sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range });
      return res.data.values;
    } catch (err) {
      lastErr = err;
      const code = getRetriableCode(err);
      if (!code || i === 3) break;
      const waitMs = code === 429 ? 4000 * (i + 1) : 500 * Math.pow(2, i);
      console.warn(`readSheetRange(${range}): ${code} xatosi, ${waitMs}ms dan keyin qayta urinish (${i + 1}/4)`);
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
  throw lastErr;
}

/**
 * Sheets amalini qayta urinish bilan bajaradi. Google Sheets API
 * kvota limitiga urilganda (429) yoki vaqtinchalik server xatosida
 * (5xx) darhol taslim bo'lmasdan, kutib qayta uriniladi.
 * Bu tuzatishdan oldin: bir vaqtda ko'p talaba hujjat yuborsa,
 * kvota tugab, hujjat guruhga ketardi-yu, DOCUMENT_LOG'ga
 * yozilmasdan qolardi.
 */
// =====================================================================
// YOZISH TEZLIGINI OLDINDAN CHEKLASH (proaktiv rate-limit)
// Google Sheets API standart kvotasi: bitta xizmat hisobi uchun
// daqiqasiga ~60 ta YOZISH so'rovi. Ko'p talaba bir vaqtda forma
// to'ldirsa, bu limitga tez yetib borishi mumkin. Xatoga uchragandan
// keyin qayta urinish o'rniga, biz OLDINDAN o'z yozish tezligimizni
// xavfsiz chegaradan (45/daqiqa) pastda ushlab turamiz — bu kvota
// xatosining o'zini kamaytiradi.
// =====================================================================
const WRITE_RATE_LIMIT = 45;
const WRITE_WINDOW_MS = 60000;
const writeTimestamps = [];

async function throttleWrite() {
  for (;;) {
    const now = Date.now();
    while (writeTimestamps.length && now - writeTimestamps[0] > WRITE_WINDOW_MS) {
      writeTimestamps.shift();
    }
    if (writeTimestamps.length < WRITE_RATE_LIMIT) {
      writeTimestamps.push(now);
      return;
    }
    const waitMs = Math.max(WRITE_WINDOW_MS - (now - writeTimestamps[0]) + 50, 50);
    await new Promise((r) => setTimeout(r, waitMs));
  }
}

async function withRetry(fn, label, attempts = 3) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      await throttleWrite();
      return await fn();
    } catch (err) {
      lastErr = err;
      const code = getRetriableCode(err);
      if (!code || i === attempts - 1) break;

      // MUHIM: 429 (kvota) — bu DAQIQALIK limit, shuning uchun
      // millisekundlik kutish foydasiz. Haqiqiy kutish kerak.
      // 500/502/503 esa vaqtinchalik server xatosi — tez tuzaladi.
      const waitMs = code === 429 ? 4000 * (i + 1) : 500 * Math.pow(2, i);
      console.warn(`${label}: ${code} xatosi, ${waitMs}ms dan keyin qayta urinish (${i + 1}/${attempts})`);
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
  throw lastErr;
}

async function appendRow(range, values) {
  return withRetry(async () => {
    const client = await auth.getClient();
    const sheets = google.sheets({ version: 'v4', auth: client });
    return sheets.spreadsheets.values.append({
      spreadsheetId: SHEET_ID,
      range,
      valueInputOption: 'USER_ENTERED',
      insertDataOption: 'OVERWRITE',
      resource: { values: [values] },
    });
  }, `appendRow(${range})`);
}

async function updateCell(range, value) {
  // Kvota/vaqtinchalik xatolarda avtomatik qayta uriniladi —
  // aks holda ma'lumot jimgina yo'qolib ketishi mumkin.
  return withRetry(async () => {
    const client = await auth.getClient();
    const sheets = google.sheets({ version: 'v4', auth: client });
    return sheets.spreadsheets.values.update({
      spreadsheetId: SHEET_ID,
      range,
      valueInputOption: 'USER_ENTERED',
      resource: { values: [[value]] },
    });
  }, `updateCell(${range})`);
}

/**
 * Shartnoma ID (D ustuni) bo'yicha qatorni topadi.
 * @returns {number|null} qator raqami (1-based, header bilan) yoki null
 */
async function findRowByContractId(contractId) {
  const rows = await readSheetRange(`${DRAFT_SHEET}!H2:H2000`);
  if (!rows) return null;
  // Ko'rinmas belgilarni (NBSP, zero-width space) ham tozalaymiz —
  // Sheets'dan nusxalanganda bunday belgilar tez-tez kelib qoladi.
  const clean = (v) => String(v).replace(/[ ​﻿]/g, '').trim().toUpperCase();
  const normalizedInput = clean(contractId);
  for (let i = 0; i < rows.length; i++) {
    if (rows[i] && clean(rows[i][0]) === normalizedInput) {
      return i + 2; // header hisobga olinadi
    }
  }
  return null;
}

/**
 * Butun qatorni o'qib, { A: '...', B: '...', ... AP: '...' } obyektiga
 * aylantiradi.
 */
async function getRowData(rowNum) {
  // ILDIZ HIMOYA: agar rowNum noto'g'ri (undefined/null/0) bo'lsa,
  // darhol ANIQ xato bilan to'xtaymiz — aks holda Sheets'ga
  // "A undefined:AW undefined" kabi buzilgan diapazon yuborilib,
  // tushunarsiz "Unable to parse range" xatosi chiqadi. Bu xato
  // odatda sessiyada "row" saqlanmagan holatda (masalan talaba hali
  // shartnoma ID kiritmasdan boshqa funksiya chaqirganda) yuz beradi.
  if (!rowNum || typeof rowNum !== 'number') {
    const err = new Error(`getRowData: yaroqsiz rowNum qiymati (${JSON.stringify(rowNum)}). Chaqiruvchi kodda session.row tekshirilmagan bo'lishi mumkin.`);
    console.error(err.message, new Error().stack);
    throw err;
  }
  const range = `${DRAFT_SHEET}!A${rowNum}:AW${rowNum}`;
  const result = await readSheetRange(range);
  const row = (result && result[0]) || [];
  const data = {};
  ALL_COLUMNS.forEach((letter, idx) => {
    data[letter] = row[idx] || '';
  });
  return data;
}

async function writeStepValue(rowNum, sheetCol, value) {
  if (!sheetCol) return; // buttons-only step, sheetga yozilmaydi
  await updateCell(`${DRAFT_SHEET}!${sheetCol}${rowNum}`, value);
}

async function writeCurrentStep(rowNum, stepKey) {
  await updateCell(`${DRAFT_SHEET}!${CURRENT_STEP_COLUMN}${rowNum}`, stepKey);
}

/**
 * PERFORMANS: bitta qadam javobini yozganda odatda IKKITA yozuv kerak
 * bo'ladi — javobning o'zi (masalan F.I.SH) va CURRENT_STEP ko'rsatkichi.
 * Bu ikkalasini ALOHIDA-ALOHIDA emas, BITTA Google Sheets so'rovida
 * (batchUpdate) yozish orqali har bir qadamdagi tarmoq so'rovlari sonini
 * ikki barobar kamaytiramiz — bu botning "sekin javob berishi"ning
 * asosiy sabablaridan biri edi (har bir savol ~3 ta ketma-ket Sheets
 * so'rovi talab qilardi: o'qish + 2 ta yozish).
 */
async function writeValueAndStep(rowNum, sheetCol, value, stepKey) {
  const data = [{ range: `${DRAFT_SHEET}!${CURRENT_STEP_COLUMN}${rowNum}`, values: [[stepKey]] }];
  if (sheetCol) {
    data.push({ range: `${DRAFT_SHEET}!${sheetCol}${rowNum}`, values: [[value]] });
  }
  return withRetry(async () => {
    const client = await auth.getClient();
    const sheets = google.sheets({ version: 'v4', auth: client });
    return sheets.spreadsheets.values.batchUpdate({
      spreadsheetId: SHEET_ID,
      resource: { valueInputOption: 'USER_ENTERED', data },
    });
  }, `writeValueAndStep(${sheetCol || '-'},${stepKey})`);
}

// ---------------------------------------------------------------------
// HUJJATLAR JURNALI — har bir muvaffaqiyatli forward qilingan hujjat
// shu yerga yoziladi, keyinchalik hodim so'roviga javob berish uchun.
// ---------------------------------------------------------------------

async function logDocument(contractId, docCode, fileType, fileId) {
  const now = new Date().toISOString();
  // appendRow o'zi ichida qayta urinadi (withRetry)
  await appendRow(`${DOCUMENTS_LOG_SHEET}!A:E`, [now, contractId, docCode, fileType, fileId]);
}

// Belgilangan hodimga (masalan @murodil_oke) talabaning barcha
// hujjatlarini FULL holda qayta yuboradi — hujjatlar to'liq bo'lganda
// bir marta chaqiriladi.
const ADMIN_NOTIFY_CHAT_ID = process.env.ADMIN_NOTIFY_CHAT_ID; // /adminid orqali olinadi
const BOSS_CHAT_ID = process.env.BOSS_CHAT_ID; // hisobot ko'ra oladigan rahbar

// Loyiha egalari — barcha admin va rahbariyat buyruqlariga to'liq ruxsat.
// Coolify env: OWNER_CHAT_IDS=123456789 (bir nechta bo'lsa vergul bilan)
const OWNER_CHAT_IDS = String(process.env.OWNER_CHAT_IDS || '')
  .split(',').map((s) => s.trim()).filter(Boolean);

function isOwner(chatId) {
  return OWNER_CHAT_IDS.includes(String(chatId));
}
function isAdmin(chatId) {
  return isOwner(chatId) || (!!ADMIN_NOTIFY_CHAT_ID && String(chatId) === String(ADMIN_NOTIFY_CHAT_ID));
}
function isBoss(chatId) {
  return isOwner(chatId) || (!!BOSS_CHAT_ID && String(chatId) === String(BOSS_CHAT_ID));
}

/** Ruxsat yo'q xabari — foydalanuvchiga o'z ID'sini ham ko'rsatadi (sozlash oson bo'lsin). */
function denyText(userId, anonymous) {
  if (anonymous) return 'Bu buyruq faqat hodimlar uchun.';
  return 'Bu buyruq faqat hodimlar uchun.\n\n'
    + `Sizning Telegram ID: ${userId}`;
}

// E'tiroz va shikoyatlar yuboriladigan guruh/topic.
// Coolify env: COMPLAINT_GROUP_CHAT_ID va COMPLAINT_TOPIC_ID
const COMPLAINT_GROUP_CHAT_ID = process.env.COMPLAINT_GROUP_CHAT_ID || '';
const COMPLAINT_TOPIC_ID = process.env.COMPLAINT_TOPIC_ID || '';

// Supervisorlar — vergul bilan ajratilgan chat_id ro'yxati.
// Masalan: SUPERVISOR_CHAT_IDS=123456,789012
const SUPERVISOR_CHAT_IDS = String(process.env.SUPERVISOR_CHAT_IDS || '')
  .split(',').map((s) => s.trim()).filter(Boolean);

function isSupervisor(chatId) {
  return SUPERVISOR_CHAT_IDS.includes(String(chatId));
}
// Faqat ma'lumot KO'RISH huquqiga ega boshqa hodimlar (menejer, call-markaz
// va h.k.). Coolify env: STAFF_CHAT_IDS=111,222
const STAFF_CHAT_IDS = String(process.env.STAFF_CHAT_IDS || '')
  .split(',').map((s) => s.trim()).filter(Boolean);

/** Talaba profilini ko'rish huquqi: admin, boss, supervisor yoki STAFF_CHAT_IDS */
function canViewStudent(userId) {
  if (!userId) return false;
  return isAdmin(userId) || isBoss(userId) || isSupervisor(userId) || STAFF_CHAT_IDS.includes(String(userId));
}

/** FAQ tahrirlash huquqi: supervisor, admin yoki boss */
function canEditFaq(chatId) {
  return isSupervisor(chatId) || isAdmin(chatId) || isBoss(chatId);
}
const WELCOME_VIDEO_FILE_ID = process.env.WELCOME_VIDEO_FILE_ID; // /setvideo orqali olinadi
const GUIDE_VIDEO_FILE_ID = process.env.GUIDE_VIDEO_FILE_ID; // botdan qanday foydalanish bo'yicha qo'llanma video

async function sendFullDocumentSetToAdmin(contractId) {
  if (!ADMIN_NOTIFY_CHAT_ID) {
    console.error('ADMIN_NOTIFY_CHAT_ID env variable o\'rnatilmagan — FULL hujjat to\'plami yuborilmadi.');
    return;
  }
  const docs = await getDocumentsForContract(contractId);
  if (docs.length === 0) return;
  await sendMessage(ADMIN_NOTIFY_CHAT_ID, `Shartnoma ${contractId} — barcha hujjatlar to'liq yig'ildi (${docs.length} ta). Yuborilmoqda...`);
  for (const doc of docs) {
    await sendFileTo(ADMIN_NOTIFY_CHAT_ID, null, doc.fileType, doc.fileId, `${contractId}_${doc.docCode}`);
  }
}

// Yangi talabaga tanishtiruv videosini yuboradi. Video hali
// sozlanmagan bo'lsa (WELCOME_VIDEO_FILE_ID yo'q), jim o'tkazib
// yuboriladi (talaba formasini davom ettirishga to'sqinlik qilmaydi).
async function sendVideoWithButton(chatId, fileId, caption, buttonText, callbackData) {
  if (!fileId) {
    console.error('Video file_id sozlanmagan — video yuborilmadi.');
    return;
  }
  const payload = {
    chat_id: chatId, video: fileId,
    reply_markup: buttonText ? { inline_keyboard: [[{ text: buttonText, callback_data: callbackData }]] } : undefined,
  };
  // MUHIM: caption kaliti faqat haqiqiy matn bo'lsagina qo'shiladi.
  // Avval `caption: null` yuborilardi — bu Telegram API'da videoning
  // captioni sifatida so'zma-so'z "null" matni ko'rinishiga sabab
  // bo'lgan edi.
  if (caption) payload.caption = caption;
  const data = JSON.stringify(payload);
  const options = {
    hostname: 'api.telegram.org',
    path: `/bot${BOT_TOKEN}/sendVideo`,
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
  };
  await new Promise((resolve) => {
    const req = https.request(options, (res) => { res.on('data', () => {}); res.on('end', resolve); });
    req.on('error', resolve);
    req.write(data);
    req.end();
  });
}

// =====================================================================
// ZIP ARXIV — admin/supervisor talabaning to'liq hujjatlar to'plamini
// (ZIP fayl) botga yuboradi, bot uni "Hujjat arxiv" topic'iga saqlaydi
// va CONTRACT_ID bo'yicha keshlaydi. Keyinchalik istalgan vaqtda
// shu shartnoma bo'yicha ZIP qayta so'ralishi mumkin.
// =====================================================================

function isZipFile(document) {
  if (!document) return false;
  const name = String(document.file_name || '').toLowerCase();
  const mime = String(document.mime_type || '').toLowerCase();
  return name.endsWith('.zip') || mime.includes('zip');
}

/** Xabar matni/caption ichidan shartnoma ID'ga o'xshash matnni topadi. */
function extractContractIdGuess(text) {
  if (!text) return null;
  const m = String(text).trim().match(/\b(?=[A-Za-z0-9-]*\d)[A-Za-z0-9]{2,12}(?:-[A-Za-z0-9]{1,12})?\b/);
  return m ? m[0].toUpperCase() : null;
}

async function findZipArchiveRow(contractId) {
  const rows = await readSheetRange(`${ZIP_ARCHIVE_SHEET}!A2:E2000`) || [];
  const normalized = String(contractId).trim().toUpperCase();
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (r && String(r[0] || '').trim().toUpperCase() === normalized) {
      return { row: i + 2, fileId: r[1], fileName: r[2] || 'hujjatlar.zip' };
    }
  }
  return null;
}

async function saveZipArchive(contractId, fileId, fileName, uploaderLabel) {
  const existing = await findZipArchiveRow(contractId);
  const now = new Date().toISOString();
  if (existing) {
    await updateCell(`${ZIP_ARCHIVE_SHEET}!B${existing.row}`, fileId);
    await updateCell(`${ZIP_ARCHIVE_SHEET}!C${existing.row}`, fileName || '');
    await updateCell(`${ZIP_ARCHIVE_SHEET}!D${existing.row}`, now);
    await updateCell(`${ZIP_ARCHIVE_SHEET}!E${existing.row}`, uploaderLabel || '');
  } else {
    await appendRow(`${ZIP_ARCHIVE_SHEET}!A:E`, [
      String(contractId).trim().toUpperCase(), fileId, fileName || '', now, uploaderLabel || '',
    ]);
  }
}

/**
 * Qabul qilingan ZIP faylni yakunlaydi: Sheet'ga saqlaydi, arxiv
 * topic'iga forward qiladi, hodimga tasdiq beradi.
 */
async function finalizeZipArchive(chatId, contractId, fileId, fileName, uploaderLabel) {
  const rowNum = await findRowByContractId(contractId);
  if (!rowNum) {
    await sendMessage(chatId, `"${contractId}" — bunday shartnoma DRAFT sahifasida topilmadi. Qayta urinib ko'ring.`);
    return false;
  }

  try {
    await saveZipArchive(contractId, fileId, fileName, uploaderLabel);
  } catch (e) {
    console.error('ZIP_ARCHIVE ga yozishda xato:', e);
    await sendMessage(chatId, 'Sheets\'ga yozishda texnik xatolik yuz berdi, lekin fayl arxiv guruhiga baribir yuboriladi.');
  }

  await telegramApi('sendDocument', {
    chat_id: ARCHIVE_GROUP_CHAT_ID,
    message_thread_id: ARCHIVE_TOPIC_ID,
    document: fileId,
    caption: `📦 To'liq hujjatlar arxivi\nShartnoma: ${contractId}\nYukladi: ${uploaderLabel || '-'}`,
  });

  await sendMessage(chatId, `✅ "${contractId}" uchun ZIP arxivga saqlandi va guruhga yuborildi.`, keyboardForUser(chatId));
  return true;
}

async function getDocumentsForContract(contractId) {
  const rows = await readSheetRange(`${DOCUMENTS_LOG_SHEET}!A2:E5000`);
  if (!rows) return [];
  const normalized = String(contractId).trim().toUpperCase();
  return rows
    .filter((r) => r && String(r[1]).trim().toUpperCase() === normalized)
    .map((r) => ({ timestamp: r[0], docCode: r[2], fileType: r[3], fileId: r[4] }));
}

// Fayl yuborish — istalgan chat/topic'ga (guruh so'rovi uchun umumiy)
function sendFileTo(chatId, threadId, fileType, fileId, caption) {
  return new Promise((resolve) => {
    const method = fileType === 'photo' ? 'sendPhoto' : 'sendDocument';
    const fieldName = fileType === 'photo' ? 'photo' : 'document';
    const payload = { chat_id: chatId, [fieldName]: fileId };
    if (threadId) payload.message_thread_id = threadId;
    if (caption) payload.caption = caption;
    const data = JSON.stringify(payload);
    const options = {
      hostname: 'api.telegram.org',
      path: `/bot${BOT_TOKEN}/${method}`,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
    };
    const req = https.request(options, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => { try { resolve(JSON.parse(body)); } catch (e) { resolve({ ok: false }); } });
    });
    req.on('error', () => resolve({ ok: false }));
    req.write(data);
    req.end();
  });
}

// ---------------------------------------------------------------------
// TELEGRAM API (staff bot patterni bilan bir xil)
// ---------------------------------------------------------------------

function sendMessage(chatId, text, replyMarkup, threadId, parseMode) {
  return new Promise((resolve, reject) => {
    const payload = { chat_id: chatId, text };
    if (replyMarkup) payload.reply_markup = replyMarkup;
    if (threadId) payload.message_thread_id = threadId;
    if (parseMode) payload.parse_mode = parseMode;
    const data = JSON.stringify(payload);
    const options = {
      hostname: 'api.telegram.org',
      path: `/bot${BOT_TOKEN}/sendMessage`,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
    };
    const req = https.request(options, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => {
        try { resolve(JSON.parse(body)); } catch (e) { resolve(null); }
      });
    });
    req.setTimeout(15000, () => req.destroy(new Error('sendMessage timeout')));
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

function answerCallbackQuery(callbackQueryId, text, showAlert) {
  const data = JSON.stringify({ callback_query_id: callbackQueryId, text: text || '', show_alert: !!showAlert });
  const options = {
    hostname: 'api.telegram.org',
    path: `/bot${BOT_TOKEN}/answerCallbackQuery`,
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
  };
  const req = https.request(options, (res) => { res.on('data', () => {}); res.on('end', () => {}); });
  req.on('error', (e) => console.error('answerCallback xato:', e));
  req.write(data);
  req.end();
}

function editMessageText(chatId, messageId, text, replyMarkup) {
  const payload = { chat_id: chatId, message_id: messageId, text };
  if (replyMarkup) payload.reply_markup = replyMarkup;
  const data = JSON.stringify(payload);
  const options = {
    hostname: 'api.telegram.org',
    path: `/bot${BOT_TOKEN}/editMessageText`,
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
  };
  const req = https.request(options, (res) => { res.on('data', () => {}); res.on('end', () => {}); });
  req.on('error', (e) => console.error('editMessageText xato:', e));
  req.write(data);
  req.end();
}

function editMessageReplyMarkup(chatId, messageId, replyMarkup) {  const data = JSON.stringify({ chat_id: chatId, message_id: messageId, reply_markup: replyMarkup });
  const options = {
    hostname: 'api.telegram.org',
    path: `/bot${BOT_TOKEN}/editMessageReplyMarkup`,
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
  };
  const req = https.request(options, (res) => { res.on('data', () => {}); res.on('end', () => {}); });
  req.on('error', (e) => console.error('editMarkup xato:', e));
  req.write(data);
  req.end();
}

// ---------------------------------------------------------------------
// TUGMA QURUVCHILAR
// ---------------------------------------------------------------------

function buildStepKeyboard(step) {
  const rows = step.options.map((o) => [{ text: o.text, callback_data: `ans:${o.value}` }]);
  return { inline_keyboard: rows };
}

function buildConfirmSummaryKeyboard() {
  return {
    inline_keyboard: [[
      { text: 'Tasdiqlash ✅', callback_data: 'confirm:yes' },
      { text: 'Tahrirlash ✏️', callback_data: 'confirm:edit' },
    ]],
  };
}

// ---------------------------------------------------------------------
// DB SAHIFASI — asosiy ma'lumot ombori. /status va statistika shu
// yerdan o'qiydi (DRAFT emas).
// Ustunlar: A:№ B:PAYMENT C:DOCUMENT_STATUS D:STATUS E:SUPERVISOR
//   F:ID G:FULL NAME H:UNIVERSITY 1 I:UNIVERSITY 2 J:AGREEMENT
//   K:CERT STATUS L:CERTIFICATE M:SCORE N:BRANCH O:AGREEMENT COMPANY
//   ... AP:MISSING DOCS AQ:MUHIM IZOH
// ---------------------------------------------------------------------

const DB_COL = {
  NUM: 0, PAYMENT: 1, DOCUMENT_STATUS: 2, STATUS: 3, SUPERVISOR: 4,
  ID: 5, FULL_NAME: 6, UNIVERSITY_1: 7, UNIVERSITY_2: 8, AGREEMENT: 9,
  CERT_STATUS: 10, CERTIFICATE: 11, SCORE: 12,
  BRANCH: 13, PHONE: 18, MISSING_DOCS: 41, IZOH: 42, CHAT_ID: 43,
  // Bot oxirgi xabar bergan STATUS endi "STATUS_LOG" sarlavhali ustunda
  // (hozir BE) — u sarlavha nomi bo'yicha topiladi, bu yerda indeks yo'q.
};

// ---------------------------------------------------------------------
// BOSS HISOBOTI — DB sahifasi bo'yicha to'liq analitika
// ---------------------------------------------------------------------

function countBy(rows, colIndex, transform) {
  const counts = {};
  for (const row of rows) {
    if (!row) continue;
    let val = String(row[colIndex] || '').trim();
    if (transform) val = transform(val);
    if (!val) val = '(bo\'sh)';
    counts[val] = (counts[val] || 0) + 1;
  }
  return counts;
}

function formatCounts(counts, total, limit) {
  const entries = Object.entries(counts).sort((a, b) => b[1] - a[1]);
  const shown = limit ? entries.slice(0, limit) : entries;
  return shown.map(([k, v]) => {
    const pct = total > 0 ? Math.round((v / total) * 100) : 0;
    return `  ${k}: ${v} ta (${pct}%)`;
  }).join('\n');
}

async function buildBossReport() {
  const rows = (await readSheetRange(`${DB_SHEET}!A2:AR3000`) || [])
    .filter((r) => r && String(r[DB_COL.ID] || '').trim());

  const total = rows.length;
  if (total === 0) return ['DB sahifasida ma\'lumot topilmadi.'];

  const messages = [];

  // ---- 1. UMUMIY + STATUS bo'yicha ----
  const statusCounts = countBy(rows, DB_COL.STATUS, (v) => v.toUpperCase());
  // "QABUL QILINDI 1/2", "TOPSHIRILD" kabi yozilishlar yagona kalitga keltiriladi
  const normCounts = countBy(rows, DB_COL.STATUS, (v) => normalizeStatus(v).key);
  let m1 = `📊 UMUMIY HISOBOT\n\nJami talabalar: ${total} ta\n\n`;
  m1 += `━━ BOSQICHLAR (STATUS) ━━\n${formatCounts(statusCounts, total)}`;

  // Muhim yig'ma ko'rsatkichlar
  const g = (key) => normCounts[key] || 0;
  const docReady = g('HUJJAT TAYYOR') + g('HUJJAT TO\'LIQ');
  const submitted = g('UNIVERSITY 1 TOPSHIRILDI') + g('UNIVERSITY 2 TOPSHIRILDI');
  const accepted = g('QABUL QILINDI');
  const rejected = g('QABUL QILINMADI');
  const visaOk = g('VIZA TASDIQLANDI');
  const visaNo = g('VIZA RAD QILINDI');
  const cancelled = g('SHARTNOMA BEKOR QILDI') + g('MUZLATDI');
  const visaStage = g("KONTRAKT TO'LADI") + g('KDB') + g('ELCHIXONA HUJJATLAR') + g('COA OLDI') + g('VISAGA TOPSHIRILDI');
  const noDocs = g('HUJJATI YOQ');

  m1 += `\n\n━━ ASOSIY KO'RSATKICHLAR ━━\n`;
  m1 += `  Hujjati tayyor: ${docReady} ta\n`;
  m1 += `  Universitetga topshirilgan: ${submitted} ta\n`;
  m1 += `  Qabul qilingan: ${accepted} ta (1-uni: ${statusCounts['QABUL QILINDI 1'] || 0}, 2-uni: ${statusCounts['QABUL QILINDI 2'] || 0})\n`;
  m1 += `  Viza bosqichida: ${visaStage} ta\n`;
  m1 += `  Qabul qilinmagan: ${rejected} ta\n`;
  m1 += `  Viza tasdiqlangan: ${visaOk} ta\n`;
  m1 += `  Viza rad etilgan: ${visaNo} ta\n`;
  m1 += `  Bekor/muzlatilgan: ${cancelled} ta\n`;
  m1 += `  Hujjati yo'q: ${noDocs} ta`;

  if (accepted + rejected > 0) {
    const rate = Math.round((accepted / (accepted + rejected)) * 100);
    m1 += `\n\n  Qabul foizi: ${rate}% (${accepted}/${accepted + rejected})`;
  }
  if (visaOk + visaNo > 0) {
    const vrate = Math.round((visaOk / (visaOk + visaNo)) * 100);
    m1 += `\n  Viza foizi: ${vrate}% (${visaOk}/${visaOk + visaNo})`;
  }
  messages.push(m1);

  // ---- 2. SERTIFIKAT tahlili ----
  const certStatusCounts = countBy(rows, DB_COL.CERT_STATUS, (v) => v.toUpperCase());
  const certTypeCounts = countBy(
    rows.filter((r) => String(r[DB_COL.CERTIFICATE] || '').trim()),
    DB_COL.CERTIFICATE, (v) => v.toUpperCase()
  );

  let m2 = `🎓 SERTIFIKAT TAHLILI\n\n━━ HOLAT ━━\n${formatCounts(certStatusCounts, total)}`;
  m2 += `\n\n━━ SERTIFIKAT TURI ━━\n`;
  const certTotal = Object.values(certTypeCounts).reduce((a, b) => a + b, 0);
  m2 += formatCounts(certTypeCounts, certTotal) || '  (ma\'lumot yo\'q)';

  // Har bir sertifikat turi uchun ball taqsimoti
  const byType = {};
  for (const row of rows) {
    if (!row) continue;
    const type = String(row[DB_COL.CERTIFICATE] || '').trim().toUpperCase();
    const score = String(row[DB_COL.SCORE] || '').trim();
    if (!type || !score) continue;
    if (!byType[type]) byType[type] = {};
    byType[type][score] = (byType[type][score] || 0) + 1;
  }

  for (const [type, scores] of Object.entries(byType)) {
    const typeTotal = Object.values(scores).reduce((a, b) => a + b, 0);
    m2 += `\n\n━━ ${type} BALLARI ━━\n${formatCounts(scores, typeTotal)}`;
  }
  messages.push(m2);

  // ---- 3. FILIAL va UNIVERSITETLAR ----
  const branchCounts = countBy(rows, DB_COL.BRANCH, (v) => v.toUpperCase());
  let m3 = `🏢 FILIAL BO'YICHA SOTUV\n\n${formatCounts(branchCounts, total)}`;

  const uniCounts = {};
  for (const row of rows) {
    if (!row) continue;
    for (const col of [DB_COL.UNIVERSITY_1, DB_COL.UNIVERSITY_2]) {
      const uni = String(row[col] || '').trim();
      if (!uni) continue;
      uniCounts[uni] = (uniCounts[uni] || 0) + 1;
    }
  }
  const uniTotal = Object.values(uniCounts).reduce((a, b) => a + b, 0);
  m3 += `\n\n🏛 UNIVERSITETLAR (jami ${uniTotal} ta ariza)\n`;
  m3 += formatCounts(uniCounts, uniTotal, 15) || '  (ma\'lumot yo\'q)';

  // To'lov holati
  const payCounts = countBy(rows, DB_COL.PAYMENT, (v) => v.toUpperCase());
  m3 += `\n\n💰 TO'LOV HOLATI\n${formatCounts(payCounts, total)}`;
  messages.push(m3);

  return messages;
}


/**
 * DB sahifasidan shartnoma ID bo'yicha qatorni topadi.
 * @returns {Array|null} qator massivi yoki null
 */
// DB ID ustuni keshi — /status har safar 3000 qatorni to'liq
// yuklamasligi uchun. Faqat ID ustuni (bitta ustun) keshlanadi,
// keyin kerakli QATORgina alohida so'rov bilan olinadi.
// Bu javob vaqtini sezilarli qisqartiradi.
let dbIdIndexCache = null;      // { 'ID': rowNumber }
let dbIdIndexCacheAt = 0;
const DB_ID_CACHE_TTL = 3 * 60 * 1000; // 3 daqiqa

async function getDbIdIndex() {
  const now = Date.now();
  if (dbIdIndexCache && (now - dbIdIndexCacheAt) < DB_ID_CACHE_TTL) {
    return dbIdIndexCache;
  }
  // Faqat F ustuni (ID) — 44 ta ustun o'rniga bittasi
  const col = await readSheetRange(`${DB_SHEET}!F2:F3000`) || [];
  const index = {};
  for (let i = 0; i < col.length; i++) {
    const v = col[i] && col[i][0] ? String(col[i][0]).trim().toUpperCase() : '';
    if (v) index[v] = i + 2; // haqiqiy Sheet qator raqami
  }
  dbIdIndexCache = index;
  dbIdIndexCacheAt = now;
  return index;
}

// =====================================================================
// HODIMLAR UCHUN TALABA PROFILI (/talaba ID) — DB asosiy manba, bo'sh
// kataklar DRAFT'dan to'ldiriladi va 🔺 bilan belgilanadi.
// =====================================================================
let dbHeaderCache = null;
let dbHeaderCacheAt = 0;
async function getDbColumnMap() {
  if (!dbHeaderCache || Date.now() - dbHeaderCacheAt > 10 * 60 * 1000) {
    const h = await readSheetRange(`${DB_SHEET}!A1:${DB_LAST_COL}1`);
    dbHeaderCache = resolveDbColumns((h && h[0]) || []);
    dbHeaderCacheAt = Date.now();
  }
  return dbHeaderCache;
}

// Shartnoma raqami: N021, L272, J385, 2703-B0106 ... Katta-kichik harf farqi
// yo'q. Kamida bitta raqam bo'lishi shart — shunda "Sharipov" kabi familiya
// ID deb adashtirilmaydi.
const CONTRACT_ID_RE = /^(?=[A-Za-z0-9-]*\d)[A-Za-z0-9]{2,12}(?:-[A-Za-z0-9]{1,12})?$/;

/** Talabaning to'liq profilini yig'adi. @returns {{msgs: string[]}|{error: string}} */
async function buildStaffProfile(contractId, viewerId) {
  const id = String(contractId || '').trim().toUpperCase();
  const cols = await getDbColumnMap();
  const index = await getDbIdIndex();
  let dbRowNum = index[id];
  if (!dbRowNum) { dbIdIndexCache = null; dbRowNum = (await getDbIdIndex())[id]; }
  let dbRow = null;
  if (dbRowNum) {
    const res = await readSheetRange(`${DB_SHEET}!A${dbRowNum}:${DB_LAST_COL}${dbRowNum}`);
    dbRow = (res && res[0]) || null;
  }
  const draftRowNum = await findRowByContractId(id);
  const draft = draftRowNum ? await getRowData(draftRowNum) : null;
  if (!dbRow && !draft) return { error: `"${id}" — DB va DRAFT sahifalarida topilmadi.` };

  const { values, fromDraft } = mergeStudent(dbRow, cols.idx, draft);
  if (!values.id) values.id = id;

  // Yetishmayotgan hujjatlar: kodlar bo'lsa nomiga aylantiramiz
  let missingDocLabels = null;
  if (values.missingDocs) {
    const tokens = fromDraft.has('missingDocs')
      ? getMissingDocs(values.missingDocs, draft && draft.AJ, draft && draft.AM)
      : values.missingDocs.split(/[,;\n]+/).map((t) => t.trim()).filter(Boolean);
    missingDocLabels = tokens.map((t) => {
      const d = DOCUMENT_TYPES.find((x) => x.code === String(t).toUpperCase());
      return d ? d.label : t;
    });
  }

  let supervisorPhone = '';
  if (values.supervisor) {
    try {
      const contacts = await getContacts();
      const sv = values.supervisor.toLowerCase();
      const c = contacts.find((x) => x.name.toLowerCase() === sv)
        || contacts.find((x) => x.name.toLowerCase().includes(sv) || sv.includes(x.name.toLowerCase()));
      if (c) supervisorPhone = c.phone;
    } catch (e) { /* kontaktsiz ham davom etamiz */ }
  }

  let docsCount = 0;
  try { docsCount = (await getDocumentsForContract(id)).filter((d) => d.fileId && d.fileId !== '-').length; } catch (e) { /* jim */ }

  const columnWarnings = [];
  if (isAdmin(viewerId) || isBoss(viewerId)) {
    if (cols.moved.length) columnWarnings.push(`DB ustunlari surilgan (avtomatik topildi): ${cols.moved.join(', ')}`);
    if (cols.missing.length) columnWarnings.push(`DB'da topilmagan sarlavhalar: ${cols.missing.join(', ')}`);
  }

  const msgs = formatStaffProfile({
    values, fromDraft, today: new Date(), supervisorPhone, docsCount,
    missingDocLabels, inDb: !!dbRow, columnWarnings,
  });
  return { msgs };
}

/** Ism yoki ID bo'yicha qidiruv (DB). @returns {Array<{id, name}>} */
async function searchStudents(query) {
  const q = String(query || '').trim().toLowerCase();
  if (q.length < 2) return [];
  const cols = await getDbColumnMap();
  const idCol = cols.idx.id;
  const nameCol = cols.idx.fullName;
  const toL = (i) => { let s = ''; let n = i + 1; while (n > 0) { const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); } return s; };
  const from = toL(Math.min(idCol, nameCol));
  const to = toL(Math.max(idCol, nameCol));
  const rows = await readSheetRange(`${DB_SHEET}!${from}2:${to}3000`) || [];
  const off = Math.min(idCol, nameCol);
  const words = q.split(/\s+/).filter(Boolean);
  const out = [];
  for (const r of rows) {
    if (!r) continue;
    const id = String(r[idCol - off] || '').trim();
    const name = String(r[nameCol - off] || '').trim();
    if (!id) continue;
    const hay = `${id} ${name}`.toLowerCase();
    if (words.every((w) => hay.includes(w))) out.push({ id: id.toUpperCase(), name });
    if (out.length >= 30) break;
  }
  return out;
}

/**
 * /profil so'rovini bajaradi. arg: "N021" (oldindan ko'rish — PDF
 * so'ragan hodimga/guruhga) yoki "N021 yubor" (talabaning o'ziga).
 */
async function runProfilCommand(chatId, arg, threadId, viewerId, trusted = false) {
  const parts = String(arg || '').trim().split(/\s+/);
  const pid = (parts[0] || '').toUpperCase();
  const sendToStudent = /^(yubor|send)$/i.test(parts[1] || '');
  if (!CONTRACT_ID_RE.test(pid)) {
    await sendMessage(chatId, `"${parts[0] || ''}" — shartnoma raqami formatiga mos emas. Masalan: N021`, null, threadId);
    return;
  }
  try {
    if (sendToStudent) {
      if (!trusted && !(isAdmin(viewerId) || isBoss(viewerId) || isSupervisor(viewerId))) {
        await sendMessage(chatId, 'Talabaga yuborish faqat supervisor va rahbariyat uchun.', null, threadId);
        return;
      }
      const r = await profileService.sendNow(pid);
      await sendMessage(chatId, r.ok ? `✅ ${pid} — hisobot talabaga yuborildi.` : `❌ ${pid}: ${r.error}`, null, threadId);
      return;
    }
    const r = await profileService.buildForContract(pid);
    if (r.error) { await sendMessage(chatId, `❌ ${r.error}`, null, threadId); return; }
    await profileService.sendPdfToTelegram(chatId, r.pdf, `Hisobot_${pid}.pdf`,
      `👁 Oldindan ko'rish (talabaga yuborilmadi) · ${pid}`, threadId);
  } catch (e) {
    console.error('/profil xatosi:', e);
    await sendMessage(chatId, 'Xatolik: ' + e.message, null, threadId);
  }
}

/** /talaba so'rovini bajaradi: ID bo'lsa profil, aks holda qidiruv natijasi. */
async function handleStudentLookup(chatId, query, threadId, viewerId) {
  const q = String(query || '').trim();
  try {
    if (CONTRACT_ID_RE.test(q)) {
      const r = await buildStaffProfile(q, viewerId);
      if (!r.error) {
        for (const m of r.msgs) await sendMessage(chatId, m, null, threadId, 'HTML');
        return;
      }
    }
    const found = await searchStudents(q);
    if (found.length === 0) {
      await sendMessage(chatId, `"${q}" bo'yicha talaba topilmadi. Shartnoma ID yoki familiyani tekshiring.`, null, threadId);
      return;
    }
    if (found.length === 1) {
      const r = await buildStaffProfile(found[0].id, viewerId);
      if (r.error) { await sendMessage(chatId, r.error, null, threadId); return; }
      for (const m of r.msgs) await sendMessage(chatId, m, null, threadId, 'HTML');
      return;
    }
    const shown = found.slice(0, 10);
    const kb = { inline_keyboard: shown.map((f) => [{ text: `${f.id} — ${f.name}`.slice(0, 60), callback_data: `tinfo:${f.id}` }]) };
    await sendMessage(chatId,
      `"${q}" bo'yicha ${found.length}${found.length >= 30 ? '+' : ''} ta talaba topildi${found.length > 10 ? ' (birinchi 10 tasi)' : ''}. Tanlang:`,
      kb, threadId);
  } catch (e) {
    console.error('Talaba profili xatosi:', e);
    await sendMessage(chatId, 'Ma\'lumotni olishda xatolik: ' + e.message, null, threadId);
  }
}

async function findDbRowByContractId(contractId) {
  const normalized = String(contractId).trim().toUpperCase();
  const index = await getDbIdIndex();
  const rowNum = index[normalized];
  if (!rowNum) {
    // Kesh eskirgan bo'lishi mumkin (yangi talaba qo'shilgan) —
    // bir marta majburan yangilab, qayta tekshiramiz
    dbIdIndexCache = null;
    const fresh = await getDbIdIndex();
    const r2 = fresh[normalized];
    if (!r2) return null;
    const res2 = await readSheetRange(`${DB_SHEET}!A${r2}:AR${r2}`);
    return (res2 && res2[0]) || null;
  }
  const res = await readSheetRange(`${DB_SHEET}!A${rowNum}:AR${rowNum}`);
  return (res && res[0]) || null;
}

/**
 * Talabaning raqamli chat_id'sini topadi. Avval DB!AR ustunidan
 * qidiriladi (asosiy manba), topilmasa DRAFT!AQ dan olinadi.
 */
async function findStudentChatId(contractId) {
  const dbRow = await findDbRowByContractId(contractId);
  if (dbRow && dbRow[DB_COL.CHAT_ID]) return String(dbRow[DB_COL.CHAT_ID]).trim();
  const rowNum = await findRowByContractId(contractId);
  if (!rowNum) return null;
  const rowData = await getRowData(rowNum);
  return rowData[TELEGRAM_CHAT_ID_COLUMN] || null;
}


// talabaga tushunarli matn ko'rinishida qaytaradi.
// Kelajakda DB sahifasidan o'qishga o'tkaziladi (journey map to'liq
// bosqichlari bilan) — hozircha DRAFT!B yetarli.
// ---------------------------------------------------------------------

// STATUS matnlari — DB!D ustunidagi har bir qiymat uchun talabaga
// ko'rsatiladigan xabar. Kalitlar KATTA HARF bilan.
// ESLATMA: bu matnlarni BOSS o'zi yakuniy tahrirlaydi — quyidagilar
// dastlabki variant, o'zgartirish uchun faqat shu ro'yxatni tahrirlang.
const STATUS_MESSAGES = {
  'SHARTNOMA QILDI': 'Siz biz bilan shartnoma tuzdingiz. Keyingi bosqichga o\'tish uchun boshlang\'ich to\'lovni amalga oshirishingiz kerak.',
  "TO'LOV QILMADI": '🎓 Keyingi bosqichga o‘tishga tayyormisiz?\n\n'
    + 'Hurmatli mijoz, sizning ma’lumotlaringiz qabul qilindi va endi universitetlarga '
    + 'hujjat topshirish jarayonining keyingi bosqichiga o‘tish vaqti keldi. 🚀\n\n'
    + 'Siz tanlagan universitetlarga hujjatlaringizni tayyorlash va topshirish jarayonini '
    + 'boshlashimiz uchun boshlang‘ich to‘lovni amalga oshirishingiz kerak.\n\n'
    + '💳 To‘lov amalga oshirilgach:\n'
    + '✅ Hujjatlaringizni tayyorlash jarayoni boshlanadi\n'
    + '✅ Tanlagan universitetlaringiz bo‘yicha ishlar davom ettiriladi\n'
    + '✅ Keyingi bosqichlarga o‘tasiz\n'
    + '✅ Maqsadingiz — xorijda ta’lim olishga yana bir qadam yaqinlashasiz! 🎓🌏\n\n'
    + '⏳ Muhim: boshlang‘ich to‘lov amalga oshirilmaguncha hujjatlarni '
    + 'tayyorlash jarayoni boshlanmaydi.\n\n'
    + 'Bugun bir qadam tashlang — ertangi natijangizni bugundan boshlang! 🔥',
  "TO'LOV QILDI": 'Sizning boshlang\'ich to\'lovingiz amalga oshirilgan. Keyingi bosqichga darhol o\'tishimiz uchun hujjatlaringizni to\'liq taqdim qilishingiz kerak!',
  "HUJJAT YIG'ILMOQDA": '🇰🇷 Koreyada o‘qish maqsadingiz sari navbatdagi qadam — '
    + 'hujjatlaringizni to‘liq topshirish!\n\n'
    + 'Siz jarayonni boshladingiz. Endi eng muhim vazifa — hujjatlarni imkon qadar tezroq '
    + 'yig‘ib, bizga yuborish. 📑🚀\n\n'
    + 'Har bir yuborilgan hujjat sizni universitetga topshirish bosqichiga bir qadam yaqinlashtiradi.\n\n'
    + '🔥 Hujjatlaringiz to‘liq bo‘lsa:\n'
    + '✅ Hujjatlaringizni tayyorlashni boshlaymiz\n'
    + '✅ Tanlagan universitetlaringizga topshirish jarayonini boshlaymiz\n'
    + '✅ Siz keyingi bosqichga o‘tasiz\n\n'
    + '⏳ Vaqtni cho‘zmasdan, yetishmayotgan hujjatlarni bugunoq yuboring.\n\n'
    + 'Bugun yuborgan bitta hujjatingiz — ertangi katta maqsadingizga qo‘yilgan yana bir qadam. 🇰🇷🎓\n\n'
    + '👉 Hujjatlarni yuborishni boshlang va Koreyadagi ta’lim sari yo‘lingizni tezlashtiring!',
  "HUJJAT TO'LIQ": 'Barcha hujjatlaringiz qabul qilindi. Mutaxassislarimiz ularni tekshirmoqda.',
  'HUJJAT TAYYOR': 'Hujjatlaringiz universitetga topshirishga tayyorlandi.',
  'UNIVERSITY 1 TOPSHIRILDI': 'Hujjatlaringiz birinchi universitetga topshirildi. Natijani kutmoqdamiz.',
  'UNIVERSITY 2 TOPSHIRILDI': 'Hujjatlaringiz ikkinchi universitetga topshirildi. Natijani kutmoqdamiz.',
  'QABUL QILINDI': '🎉🎓 TABRIKLAYMIZ!\n\nSiz universitetga qabul qilindingiz! 🇰🇷\n\n'
    + 'Bu — sizning mehnatingiz, sabr-toqatingiz va to‘g‘ri tanlovingiz natijasi. '
    + 'Koreyadagi talabalik hayotingiz endi juda yaqin! ✨\n\n'
    + 'Keyingi qadam — kontrakt to‘lovi va viza hujjatlari. Supervisoringiz tez orada siz bilan bog‘lanadi. '
    + 'Bu yo‘lda biz har doim yoningizdamiz! 💪',
  'QABUL QILINMADI': 'Afsuski, bu safar qabul qilinmadingiz. Mas\'ul hodimimiz siz bilan bog\'lanib, keyingi imkoniyatlarni muhokama qiladi.',
  "KONTRAKT TO'LADI": 'Kontrakt to\'lovingiz qabul qilindi. Endi viza hujjatlarini tayyorlash bosqichiga o\'tamiz.',
  // Viza bosqichi tartibi: KONTRAKT TO'LADI -> KDB -> ELCHIXONA HUJJATLAR -> COA OLDI -> VISAGA TOPSHIRILDI
  'KDB': 'KDB bosqichi bajarildi. Endi elchixona uchun hujjatlaringiz tayyorlanmoqda.',
  'ELCHIXONA HUJJATLAR': 'Elchixona uchun hujjatlaringiz tayyor. Keyingi qadam — universitetdan taklifnoma xati (COA) olish.',
  'COA OLDI': 'Universitetdan taklifnoma xati (COA) olindi! Bu viza uchun eng muhim hujjat. Endi hujjatlaringizni elchixonaga topshiramiz.',
  'HUJJATI YOQ': '⏳ Hujjatlaringiz hali bizga yetib kelmadi.\n\n'
    + 'Hujjatlar to‘liq bo‘lmaguncha ularni tayyorlash va universitetga topshirish boshlanmaydi. '
    + 'Universitetlarning qabul muddatlari esa cheklangan — har bir kechikkan kun imkoniyatni kamaytiradi.\n\n'
    + '👉 Hujjatlaringizni bugunoq /hujjatlar buyrug‘i orqali yuboring. Savol bo‘lsa, supervisoringizga murojaat qiling.',
  // TODO: Boss aniq matnni tayyorlaganda shu joyni yangilang.
  "VISAGA TOPSHIRILDI": 'Hujjatlaringiz elchixonaga topshirildi. Ko\'rib chiqish jarayoni odatda 2 hafta bilan 1 oy oralig\'ida davom etadi. Natija chiqishi bilan sizga xabar beramiz.',
  'VIZA TASDIQLANDI': '🎉✈️ TABRIKLAYMIZ! VIZANGIZ TASDIQLANDI!\n\n'
    + 'Koreya sizni kutmoqda! 🇰🇷 Shuncha mehnat, kutish va hayajonlar ortda qoldi — endi orzuingiz haqiqatga aylanmoqda. ✨\n\n'
    + 'Keyingi qadam — aviabilet va jo‘nashga tayyorgarlik. Supervisoringiz har bir qadamda yoningizda bo‘ladi. 💪',
  'VIZA RAD QILINDI': 'Afsuski, viza rad etildi. Mas\'ul hodimimiz siz bilan bog\'lanib, keyingi qadamlarni muhokama qiladi.',
  'SHARTNOMA BEKOR QILDI': 'Shartnomangiz bekor qilingan. Savollaringiz bo\'lsa, filialingizga murojaat qiling.',
  'MUZLATDI': 'Jarayoningiz vaqtincha to\'xtatilgan. Qayta boshlash uchun filialingizga murojaat qiling.',
};

/**
 * DB!STATUS qiymati uchun talabaga yuboriladigan matn. "QABUL QILINDI 1/2"
 * kabi yozilishlar normallashtiriladi; qabul bo'lsa universitet nomi bilan
 * alohida tabrik matni tuziladi.
 */
function statusMessageFor(status, dbRow) {
  const norm = normalizeStatus(status);
  if (norm.key === 'QABUL QILINDI' && dbRow) {
    const uniCols = [DB_COL.UNIVERSITY_1, DB_COL.UNIVERSITY_2];
    const uni = String(dbRow[uniCols[norm.acceptedIdx || 0]] || dbRow[DB_COL.UNIVERSITY_1] || '').trim();
    if (uni) {
      return `🎉🎓 TABRIKLAYMIZ!\n\nSiz ${uni}ga qabul qilindingiz! 🇰🇷\n\n`
        + 'Bu — sizning mehnatingiz, sabr-toqatingiz va to‘g‘ri tanlovingiz natijasi. '
        + 'Koreyadagi talabalik hayotingiz endi juda yaqin! ✨\n\n'
        + 'Keyingi qadam — kontrakt to‘lovi va viza hujjatlari. Supervisoringiz tez orada siz bilan bog‘lanadi. '
        + 'Bu yo‘lda biz har doim yoningizdamiz! 💪';
    }
  }
  return STATUS_MESSAGES[norm.key] || null;
}

/**
 * Talabaga joriy holatini yuboradi. Ma'lumot DB sahifasidan olinadi
 * (DRAFT emas). Agar DB'da qator topilmasa — talaba hali DB'ga
 * o'tkazilmagan, DRAFT bosqichida ekani aytiladi.
 */
async function sendStudentStatus(chatId, contractId, draftRowNum) {
  const dbRow = await findDbRowByContractId(contractId);

  if (!dbRow) {
    // DB'da hali yo'q — DRAFT bosqichida
    let text = `Shartnoma: ${contractId}\n\n`;
    text += 'Ma\'lumotlaringiz hali tekshiruvdan o\'tmoqda. ';
    if (draftRowNum) {
      try {
        const d = await getRowData(draftRowNum);
        const missing = getMissingDocs(d.AN, d.AF, d.AI);
        if (!isComplete(missing)) {
          text += `\n\nYetishmayotgan hujjatlar: ${missing.length} ta. Ularni yuborish uchun /hujjatlar buyrug'ini yuboring.`;
        } else {
          text += 'Barcha hujjatlaringiz qabul qilingan.';
        }
      } catch (e) { /* jim o'tkazamiz */ }
    }
    await sendMessage(chatId, text);
    return;
  }

  const status = String(dbRow[DB_COL.STATUS] || '').trim();
  const payment = String(dbRow[DB_COL.PAYMENT] || '').trim().toUpperCase();
  const fullName = dbRow[DB_COL.FULL_NAME] || '';
  const uni1 = dbRow[DB_COL.UNIVERSITY_1] || '';
  const uni2 = dbRow[DB_COL.UNIVERSITY_2] || '';
  const branch = dbRow[DB_COL.BRANCH] || '';

  let statusText = statusMessageFor(status, dbRow);
  if (!statusText) {
    statusText = status
      ? `Joriy bosqich: ${status}`
      : 'Holatingiz hali belgilanmagan. Savolingiz bo\'lsa, filialingizga murojaat qiling.';
  }

  let text = `Shartnoma: ${contractId}\n`;
  if (fullName) text += `Ism: ${fullName}\n`;
  if (branch) text += `Filial: ${branch}\n`;
  text += `\n${statusText}\n`;

  if (uni1 || uni2) {
    text += '\nUniversitetlar:';
    if (uni1) text += `\n1) ${uni1}`;
    if (uni2) text += `\n2) ${uni2}`;
    text += '\n';
  }

  if (payment === 'DEBT') {
    text += '\nTo\'lov holati: qisman to\'langan (qarzdorlik mavjud).';
  } else if (payment === 'FULL') {
    text += '\nTo\'lov holati: to\'liq to\'langan.';
  } else if (payment === 'NOT PAID') {
    text += '\nTo\'lov holati: hali to\'lov qilinmagan.';
  }

  await sendMessage(chatId, text);
}


// ---------------------------------------------------------------------
// DOIMIY TUGMALAR (Reply Keyboard) — ekran pastida turadi, har doim
// ko'rinadi. Inline tugmalardan farqli, yo'qolib ketmaydi.
// Tugma bosilganda oddiy MATN yuboriladi — shuning uchun quyidagi
// yorliqlar handler ichida matn sifatida tekshiriladi.
// ---------------------------------------------------------------------

const BTN = {
  DOCS: '📄 Hujjatlarim',
  STATUS: '📊 Mening holatim',
  HELP: '🆘 Yordam kerak',
  RESTART: '🔄 Qaytadan boshlash',
  GUIDE: '📖 Qo\'llanma',
  FAQ: '❓ Savol-javob',
  BRANCHES: '📍 Filiallarimiz',
  CONTACTS: '☎️ Aloqa',
  FAQ_EDIT: '✏️ FAQ tahrirlash',
  COMPLAINT: '📣 E\'tiroz va shikoyatlar',
  HIDE: '⌨️ Tugmalarni yashirish',
  // Admin
  RETURN_DOC: '♻️ Hujjatni qaytarish',
  GET_DOCS: '📥 Talaba hujjatlari',
  VISA: '🛂 Viza bosqichi',
  // Boss
  REPORT: '📊 To\'liq hisobot',
  SUMMARY: '🌙 Kunlik xulosa',
  ANNOUNCE: '📢 E\'lon yuborish',
};

function studentReplyKeyboard() {
  return {
    keyboard: [
      [{ text: BTN.DOCS }, { text: BTN.STATUS }],
      [{ text: BTN.FAQ }, { text: BTN.HELP }],
      [{ text: BTN.BRANCHES }, { text: BTN.CONTACTS }],
      [{ text: BTN.COMPLAINT }],
      [{ text: BTN.GUIDE }, { text: BTN.RESTART }],
      [{ text: BTN.HIDE }],
    ],
    resize_keyboard: true,
    is_persistent: true,
  };
}

function adminReplyKeyboard() {
  return {
    keyboard: [
      [{ text: BTN.RETURN_DOC }, { text: BTN.GET_DOCS }],
      [{ text: BTN.VISA }, { text: BTN.REPORT }],
      [{ text: BTN.SUMMARY }, { text: BTN.FAQ_EDIT }],
      [{ text: BTN.ANNOUNCE }],
      [{ text: BTN.BRANCHES }, { text: BTN.CONTACTS }],
      [{ text: BTN.GUIDE }, { text: BTN.HIDE }],
    ],
    resize_keyboard: true,
    is_persistent: true,
  };
}

function bossReplyKeyboard() {
  return {
    keyboard: [
      [{ text: BTN.REPORT }, { text: BTN.SUMMARY }],
      [{ text: BTN.GET_DOCS }, { text: BTN.FAQ_EDIT }],
      [{ text: BTN.ANNOUNCE }],
      [{ text: BTN.BRANCHES }],
      [{ text: BTN.HIDE }],
    ],
    resize_keyboard: true,
    is_persistent: true,
  };
}

function supervisorReplyKeyboard() {
  return {
    keyboard: [
      [{ text: BTN.FAQ_EDIT }, { text: BTN.GET_DOCS }],
      [{ text: BTN.ANNOUNCE }],
      [{ text: BTN.BRANCHES }, { text: BTN.CONTACTS }],
      [{ text: BTN.FAQ }, { text: BTN.GUIDE }],
      [{ text: BTN.HIDE }],
    ],
    resize_keyboard: true,
    is_persistent: true,
  };
}

function keyboardForUser(chatId) {
  if (isBoss(chatId)) return bossReplyKeyboard();
  if (isAdmin(chatId)) return adminReplyKeyboard();
  if (isSupervisor(chatId)) return supervisorReplyKeyboard();
  return studentReplyKeyboard();
}

// ---------------------------------------------------------------------
// TELEGRAM "Menu" TUGMASI — xabar maydonining chap tomonidagi ko'k
// tugma. setMyCommands orqali ro'yxatdan o'tkaziladi. Foydalanuvchi
// uni bosganda buyruqlar ro'yxati chiqadi.
// ---------------------------------------------------------------------

const STUDENT_COMMANDS = [
  { command: 'start', description: 'Botni ishga tushirish' },
  { command: 'hujjatlar', description: 'Hujjatlarni yuborish va holatini ko\'rish' },
  { command: 'status', description: 'Jarayondagi joriy bosqichim' },
  { command: 'yordam', description: 'Mas\'ul hodimga savol yuborish' },
  { command: 'shikoyat', description: 'E\'tiroz va shikoyat bildirish' },
  { command: 'filiallar', description: 'Filiallarimiz manzillari' },
  { command: 'aloqa', description: 'Hodimlar telefon raqamlari' },
  { command: 'savollar', description: 'Ko\'p so\'raladigan savollar' },
  { command: 'qollanma', description: 'Botdan qanday foydalanish' },
  { command: 'menu', description: 'Tugmalarni qayta ko\'rsatish' },
];

const ADMIN_COMMANDS = [
  { command: 'start', description: 'Botni ishga tushirish' },
  { command: 'qaytar', description: 'Talabaga hujjatni qayta so\'rash' },
  { command: 'viza', description: 'Talabani viza bosqichiga o\'tkazish' },
  { command: 'hisobot', description: 'To\'liq analitik hisobot' },
  { command: 'xulosa', description: 'Kunlik xulosa' },
  { command: 'namuna', description: 'Hujjat namunasi/talabini sozlash' },
  { command: 'savolnamuna', description: 'Forma savoliga namuna rasm biriktirish' },
  { command: 'savolnamuna_royxat', description: 'Namunali savollarni korish/ozgartirish' },
  { command: 'arxiv', description: 'Talabaning toliq ZIP hujjatlar arxivini olish' },
  { command: 'profil', description: 'Talabaning PDF hisobotini korish: /profil ID' },
  { command: 'talaba', description: 'Talaba haqida barcha malumot: /talaba ID yoki familiya' },
  { command: 'qollanma', description: 'Funksiyalar bo\'yicha yo\'riqnoma' },
  { command: 'menu', description: 'Tugmalarni qayta ko\'rsatish' },
];

function telegramApi(method, payload) {
  return new Promise((resolve) => {
    const data = JSON.stringify(payload);
    const options = {
      hostname: 'api.telegram.org',
      path: `/bot${BOT_TOKEN}/${method}`,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
    };
    const req = https.request(options, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => { try { resolve(JSON.parse(body)); } catch (e) { resolve(null); } });
    });
    req.on('error', () => resolve(null));
    req.write(data);
    req.end();
  });
}

/** Umumiy (barcha foydalanuvchilar uchun) buyruqlar ro'yxati */
async function registerDefaultCommands() {
  const r = await telegramApi('setMyCommands', {
    commands: STUDENT_COMMANDS,
    scope: { type: 'default' },
  });
  console.log('setMyCommands (default):', r && r.ok ? 'OK' : JSON.stringify(r));

  // Guruhlar uchun alohida ro'yxat — u yerda faqat guruhda
  // haqiqatan ishlaydigan buyruqlar ko'rsatiladi.
  const GROUP_COMMANDS = [
    { command: 'hujjat', description: 'Talaba hujjatlarini so\'rash' },
    { command: 'talaba', description: 'Talaba ma\'lumotlari (hodimlar uchun)' },
    { command: 'profil', description: 'Talabaning PDF hisoboti (hodimlar uchun)' },
    { command: 'profil', description: 'Talabaning PDF hisoboti (hodimlar uchun)' },
    { command: 'savollar', description: 'Ko\'p so\'raladigan savollar' },
    { command: 'filiallar', description: 'Filiallarimiz manzillari' },
    { command: 'aloqa', description: 'Hodimlar telefon raqamlari' },
    { command: 'hisobot', description: 'To\'liq hisobot (hodimlar uchun)' },
    { command: 'xulosa', description: 'Kunlik xulosa (hodimlar uchun)' },
    { command: 'menu', description: 'Guruh funksiyalari' },
  ];
  const g = await telegramApi('setMyCommands', {
    commands: GROUP_COMMANDS,
    scope: { type: 'all_group_chats' },
  });
  console.log('setMyCommands (groups):', g && g.ok ? 'OK' : JSON.stringify(g));
}

/** Admin/Boss uchun shaxsiy chatda kengaytirilgan ro'yxat */
async function registerAdminCommands(chatId) {
  await telegramApi('setMyCommands', {
    commands: ADMIN_COMMANDS,
    scope: { type: 'chat', chat_id: chatId },
  });
}

// ---------------------------------------------------------------------
// QO'LLANMA — har bir funksiya nima qilishini tushuntiradi
// ---------------------------------------------------------------------

const STUDENT_GUIDE = `📖 BOTDAN FOYDALANISH QO'LLANMASI

Bu bot orqali siz ma'lumotlaringizni topshirasiz, hujjatlaringizni yuborasiz va jarayondagi holatingizni kuzatasiz.

━━ TUGMALAR ━━

📄 Hujjatlarim
Kerakli hujjatlar ro'yxatini ko'rsatadi. Qaysi hujjat yetishmayotganini bilib, o'sha tugmani bosib faylni yuborasiz. Yuborilgan hujjat darhol mutaxassislarimizga yetib boradi.

📊 Mening holatim
Jarayonning qaysi bosqichida ekaningizni ko'rsatadi: hujjat yig'ish, universitetga topshirish, natija kutish, viza va boshqalar. To'lov holatingiz ham shu yerda ko'rinadi.

🆘 Yordam kerak
Savolingiz bo'lsa yoki biror joyda qiynalsangiz, shu tugmani bosib savolingizni yozing. Savolingiz mas'ul hodimimizga yetkaziladi va u siz bilan bog'lanadi.

🔄 Qaytadan boshlash
Shartnoma raqamini qayta kiritish uchun. Masalan boshqa qurilmadan kirsangiz kerak bo'ladi.

━━ MUHIM ━━

• Ism-familyangizni ZAGRAN pasportdagidek kiriting — bu ma'lumot viza uchun ishlatiladi, xato bo'lsa muammo chiqadi.
• Hujjatlarni istalgan tartibda yuborishingiz mumkin.
• Bot sizga kuniga 2 marta (10:00 va 16:00) yetishmayotgan hujjatlar haqida eslatib turadi.
• Ma'lumot kiritishni yarim yo'lda to'xtatsangiz, keyingi safar to'xtagan joyingizdan davom etasiz.`;

const ADMIN_GUIDE = `📖 ADMIN QO'LLANMASI

━━ TUGMALAR ━━

♻️ Hujjatni qaytarish
Talaba yuborgan hujjat noto'g'ri yoki sifatsiz bo'lsa ishlatiladi. Shartnoma raqamini kiritasiz, keyin qaysi hujjat(lar) qayta so'ralishini belgilaysiz. Talabaga darhol xabar boradi va eslatma tsikli qayta ishga tushadi.

📥 Talaba hujjatlari
Muayyan talabaning barcha yuborgan hujjatlarini qayta olish uchun. Shartnoma raqamini kiritsangiz, bot barcha fayllarni sizga yuboradi.

🛂 Viza bosqichi
Talaba universitetga qabul qilinib, kontraktni to'lagandan keyin ishlatiladi. Bu tugma bosilgach, botdan talabadan KDB va ota-ona bank statement hujjatlari so'raladi. Bir nechta talabani vergul bilan ajratib kiritish mumkin.

🔎 /talaba ID yoki /talaba Familiya
Talaba haqidagi barcha ma'lumot (DB asosida). Guruhda ham ishlaydi. 🔺 belgisi — ma'lumot DB'da yo'q, DRAFT'dan olingan.

📊 To'liq hisobot
Barcha talabalar bo'yicha analitika: bosqichlar, sertifikat turlari va ballari, filiallar, universitetlar, to'lov holati.

🌙 Kunlik xulosa
Harakatsiz talabalar, hujjat yubormaganlar va to'lov qilmaganlar ro'yxati.

━━ MUHIM ━━

• Hujjatlar to'liq bo'lganda avtomatik ravishda sizga yuboriladi.
• Guruhda /hujjat buyrug'i orqali ham talaba hujjatlarini so'rash mumkin — javob shu topic'ga qaytadi.`;

const BOSS_GUIDE = `📖 RAHBARIYAT QO'LLANMASI

━━ TUGMALAR ━━

📊 To'liq hisobot
Barcha talabalar bo'yicha to'liq analitika:
• Bosqichlar bo'yicha taqsimot (18 ta status)
• Qabul foizi va viza foizi
• Sertifikat tahlili: bor/yo'q/TAKER, tur bo'yicha (IELTS, TOPIK, TOEFL, SKA) va har bir turdagi ball taqsimoti
• Filial bo'yicha sotuv reytingi
• Universitetlar bo'yicha ariza soni
• To'lov holati taqsimoti

🌙 Kunlik xulosa
Har kuni 18:00 da avtomatik keladi. Ichida:
• Bugun nechta talaba hujjat yuborgani
• 3+ kundan beri harakatsiz talabalar ro'yxati
• Umuman hujjat yubormaganlar
• To'lov qilmaganlar

📥 Talaba hujjatlari
Muayyan talabaning barcha hujjatlarini ko'rish uchun.

━━ AVTOMATIK ISHLAR ━━

• Talabalarga kuniga 2 marta (10:00, 16:00) hujjat eslatmasi
• Dushanba 10:00 da to'lov eslatmasi (faqat NOT PAID va DEBT holatidagilarga)
• Hujjatlar to'liq bo'lganda adminga avtomatik yuborish`;

function guideForUser(chatId) {
  if (isBoss(chatId)) return BOSS_GUIDE;
  if (isAdmin(chatId)) return ADMIN_GUIDE;
  return STUDENT_GUIDE;
}

// =====================================================================
// FAQ — ko'p so'raluvchi savollar. Manba: FAQ sahifasi (A:savol B:javob).
// Supervisorlar bot orqali yoki to'g'ridan-to'g'ri Sheet'da tahrirlaydi.
// =====================================================================

async function getFaqList() {
  // FAQ ustunlari: A:№ B:SAVOL C:JAVOB D:KIM KIRITDI
  const rows = await readSheetRange(`${FAQ_SHEET}!A2:D200`) || [];
  const list = [];
  // MUHIM: haqiqiy Sheet qator raqamini saqlaymiz (bo'sh qatorlar
  // o'tkazib yuborilganda ham). Aks holda o'chirishda noto'g'ri
  // qator tozalanadi.
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (!r || !String(r[1] || '').trim()) continue; // B = SAVOL
    list.push({
      row: i + 2,
      question: String(r[1]).trim(),
      answer: String(r[2] || '').trim(), // C = JAVOB
      author: String(r[3] || '').trim(), // D = KIM KIRITDI
    });
  }
  return list;
}

function buildFaqKeyboard(faqs) {
  const rows = faqs.slice(0, 30).map((f, i) => [{
    text: f.question.length > 60 ? f.question.slice(0, 57) + '...' : f.question,
    callback_data: `faq:${i}`,
  }]);
  return { inline_keyboard: rows };
}

// =====================================================================
// FILIALLAR — manzil + lokatsiya. Manba: BRANCHES sahifasi.
// =====================================================================

async function getBranches() {
  const rows = await readSheetRange(`${BRANCHES_SHEET}!A2:D50`) || [];
  return rows
    .filter((r) => r && String(r[0] || '').trim())
    .map((r) => ({
      name: String(r[0]).trim(),
      address: String(r[1] || '').trim(),
      lat: parseFloat(String(r[2] || '').replace(',', '.')),
      lng: parseFloat(String(r[3] || '').replace(',', '.')),
    }));
}

function buildBranchesKeyboard(branches) {
  return {
    inline_keyboard: branches.slice(0, 20).map((b, i) => [{ text: b.name, callback_data: `branch:${i}` }]),
  };
}

function sendLocation(chatId, lat, lng) {
  return telegramApi('sendLocation', { chat_id: chatId, latitude: lat, longitude: lng });
}

// =====================================================================
// ALOQA — hodimlar telefon raqamlari. Manba: CONTACTS sahifasi.
// =====================================================================

async function getContacts() {
  const rows = await readSheetRange(`${CONTACTS_SHEET}!A2:C100`) || [];
  return rows
    .filter((r) => r && String(r[0] || '').trim())
    .map((r) => ({
      name: String(r[0]).trim(),
      role: String(r[1] || '').trim(),
      phone: String(r[2] || '').trim(),
    }));
}

function buildContactsKeyboard(contacts) {
  return {
    inline_keyboard: contacts.slice(0, 30).map((c, i) => [{
      text: c.role ? `${c.name} — ${c.role}` : c.name,
      callback_data: `contact:${i}`,
    }]),
  };
}

// =====================================================================
// HUJJAT NAMUNALARI VA TALABLARI
// Manba: DOC_SAMPLES sahifasi (A:KOD B:TAVSIF C:NAMUNA_FILE_ID D:TUR)
// Supervisorlar /namuna buyrug'i orqali yoki to'g'ridan-to'g'ri
// Sheet'da yangilay oladi.
// =====================================================================

async function getDocSamples() {
  const rows = await readSheetRange(`${DOC_SAMPLES_SHEET}!A2:D100`) || [];
  const map = {};
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (!r || !String(r[0] || '').trim()) continue;
    map[String(r[0]).trim().toUpperCase()] = {
      row: i + 2,
      description: String(r[1] || '').trim(),
      fileId: String(r[2] || '').trim(),
      fileType: String(r[3] || 'photo').trim().toLowerCase(),
    };
  }
  return map;
}

/**
 * Forma savollari uchun namunalar (masalan: "Zagran passportda ism
 * qayerda yozilgan" degan rasmni ko'rsatish). STUDENT_STEPS kaliti
 * (masalan 'full_name') bo'yicha saqlanadi.
 */
async function getFormSamples() {
  const rows = await readSheetRange(`${FORM_SAMPLES_SHEET}!A2:C100`) || [];
  const map = {};
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (!r || !String(r[0] || '').trim()) continue;
    map[String(r[0]).trim()] = {
      row: i + 2,
      fileId: String(r[1] || '').trim(),
      fileType: String(r[2] || 'photo').trim().toLowerCase(),
    };
  }
  return map;
}

async function saveFormSample(stepKey, fileId, fileType) {
  const samples = await getFormSamples();
  const existing = samples[stepKey];
  if (existing) {
    await updateCell(`${FORM_SAMPLES_SHEET}!B${existing.row}`, fileId);
    await updateCell(`${FORM_SAMPLES_SHEET}!C${existing.row}`, fileType);
  } else {
    await appendRow(`${FORM_SAMPLES_SHEET}!A:C`, [stepKey, fileId, fileType]);
  }
}

/**
 * Savol matnidan OLDIN, agar shu step uchun namuna fayl belgilangan
 * bo'lsa, uni yuboradi (masalan zagran passportdagi ism namunasi).
 */
async function sendFormSampleIfAny(chatId, stepKey) {
  try {
    const samples = await getFormSamples();
    const s = samples[stepKey];
    if (!s || !s.fileId) return;
    const method = s.fileType === 'document' ? 'sendDocument' : 'sendPhoto';
    const field = s.fileType === 'document' ? 'document' : 'photo';
    await telegramApi(method, { chat_id: chatId, [field]: s.fileId, caption: 'NAMUNA' });
  } catch (e) {
    console.error('sendFormSampleIfAny xatosi:', e && e.message);
  }
}

/**
 * Hujjat so'rashdan OLDIN talabga qo'yiladigan talablar va namunani
 * yuboradi. Sheet'da ma'lumot bo'lmasa, umumiy talablar ko'rsatiladi.
 */
async function sendDocRequirements(chatId, docCode) {
  const doc = DOCUMENT_TYPES.find((d) => d.code === docCode);
  const label = doc ? doc.label : docCode;

  let samples = {};
  try { samples = await getDocSamples(); } catch (e) { console.error('DOC_SAMPLES o\'qishda xato:', e); }
  const s = samples[String(docCode).toUpperCase()];

  let text = `📎 ${label}\n\n`;
  if (s && s.description) {
    text += s.description;
  } else {
    text += 'Umumiy talablar:\n'
      + '• Hujjat to\'liq ko\'rinishda, chetlari kesilmagan bo\'lsin\n'
      + '• Matn aniq o\'qiladigan, xira emas\n'
      + '• Yorug\'lik yetarli, soya va yorqin dog\' bo\'lmasin\n'
      + '• Rangli holda (qora-oq emas)';
  }
  text += '\n\nShu talablarga mos faylni yuboring:';

  // Avval namuna rasmi (agar bo'lsa), keyin matn
  if (s && s.fileId) {
    const method = s.fileType === 'document' ? 'sendDocument' : 'sendPhoto';
    const field = s.fileType === 'document' ? 'document' : 'photo';
    await telegramApi(method, { chat_id: chatId, [field]: s.fileId, caption: `NAMUNA: ${label}` });
  }
  await sendMessage(chatId, text);
}




function buildAdminMenuKeyboard() {
  return {
    inline_keyboard: [
      [{ text: '♻️ Hujjatni qaytarish', callback_data: 'menu:qaytar' }],
      [{ text: '📄 Talaba hujjatlarini olish', callback_data: 'menu:gethujjat' }],
      [{ text: '🛂 Viza bosqichiga o\'tkazish (KDB)', callback_data: 'menu:viza' }],
      [{ text: '📊 To\'liq hisobot', callback_data: 'menu:hisobot' }],
    ],
  };
}

function buildAdminDocSelectKeyboard(selectedCodes) {
  const rows = DOCUMENT_TYPES.map((d) => {
    const checked = selectedCodes.includes(d.code);
    return [{ text: `${checked ? '✅' : '⚪️'} ${d.label}`, callback_data: `adret:${d.code}` }];
  });
  rows.push([
    { text: 'Bekor qilish', callback_data: 'adret:cancel' },
    { text: 'Tayyor ✔️', callback_data: 'adret:confirm' },
  ]);
  return { inline_keyboard: rows };
}

// Bular alohida tahrirlash menyusida ko'rsatilmaydi — sababi: barchasi
// bitta ustunga (K) yozadi, shuning uchun ro'yxatda faqat bittasi
// chiqib qolardi va chalkashtirardi. "Sertifikat turi"ni tahrirlash
// bularni avtomatik qayta so'raydi (EDIT_EXIT_KEYS zanjiri orqali).
const EXCLUDE_FROM_EDIT_MENU = new Set([
  'cert_score_ielts', 'cert_score_topik', 'cert_score_toefl', 'cert_score_ska',
]);

function buildEditFieldKeyboard() {
  const seen = new Set();
  const rows = [];
  for (const [key, s] of Object.entries(STUDENT_STEPS)) {
    if (!s.sheetCol || s.type === 'skip') continue;
    if (EXCLUDE_FROM_EDIT_MENU.has(key)) continue;
    if (seen.has(s.sheetCol)) continue;
    seen.add(s.sheetCol);
    rows.push([{ text: s.label || key, callback_data: `edit:${key}` }]);
  }
  rows.push([{ text: '← Bekor qilish', callback_data: 'edit:cancel' }]);
  return { inline_keyboard: rows };
}

// ---------------------------------------------------------------------
// STEP RENDER — savolni foydalanuvchiga yuborish
// ---------------------------------------------------------------------

// Tahrirlash zanjiri paytida, quyidagi steplarga yetib kelinsa —
// demak lokal filial (branch) tugagan, tasdiqlashga qaytiladi (bu
// steplar qayta so'ralmaydi, chunki ular boshqa bo'limga tegishli).
const EDIT_EXIT_KEYS = new Set([
  'full_name_warning', // zagran_status filiali tugadi
  'asosiy_maqsad',      // sertifikat filiali tugadi
  'mother_status',      // otasi filiali tugadi
  'address',             // onasi filiali tugadi
  'preferred_region',    // bitiruvchi/GPA filiali tugadi (Master emas)
  'master_major_gate',   // bitiruvchi/GPA filiali tugadi (Master gate)
  'school_name',         // viza rad tarixi filiali tugadi
]);

// Ildiz-step tahrirlanganda, eski javobga tegishli ustunlarni
// tozalash kerak (aks holda yangi yo'l ularga tegmasa, eski qiymat
// qolib ketadi).
const EDIT_ROOT_CLEAR_COLS = {
  zagran_status: ['R'],           // eski N -> yangi R (PASSPORT №)
  certificate_status: ['N', 'O', 'AG', 'AH'], // eski J,K,AC,AD -> yangi N,O,AG,AH
  certificate_type: ['O', 'AG', 'AH'],
  certificate_type_taker: ['O', 'AG', 'AH'],
  rejection_history: ['AI'],      // eski AE -> yangi AI
};

// ---------------------------------------------------------------------
// XAVFSIZLIK TO'SIG'I: STUDENT_STEPS[key] har doim TOPILADI deb
// FARAZ QILINMAYDI. Agar Sheet'dagi CURRENT_STEP ustuni endi mavjud
// bo'lmagan/o'chirilgan/qayta nomlangan step kalitini saqlab qolgan
// bo'lsa, bu funksiya "Cannot read properties of undefined (reading
// 'type')" turidagi tushunarsiz XATO O'RNIGA — jim tarzda FIRST_STEP'ga
// qaytaradi, adminga xabar beradi va Sheet'dagi ko'rsatkichni tuzatadi.
function warnUnknownStep(stepKey, rowNum, where) {
  console.error(`NOMA'LUM STEP KALITI: "${stepKey}" (qator ${rowNum}, joy: ${where}). FIRST_STEP'ga qaytarilmoqda.`);
  if (ADMIN_NOTIFY_CHAT_ID) {
    sendMessage(ADMIN_NOTIFY_CHAT_ID,
      `⚠️ BOT: noma'lum STUDENT_STEPS kaliti\n\nQator: ${rowNum}\nKalit: "${stepKey}"\nJoyi: ${where}\n\nFIRST_STEP'ga avtomatik qaytarildi.`)
      .catch(() => {});
  }
}

/** null / undefined / "null" / "" — forma oxiri belgisi */
function isTerminalStepKey(stepKey) {
  return stepKey === null || stepKey === undefined
    || String(stepKey).trim() === '' || String(stepKey).trim().toLowerCase() === 'null';
}

/**
 * QATOR SILJISHI HIMOYASI: sessiyadagi qator raqami RAM'da saqlanadi.
 * Agar kimdir DRAFT sahifasida qator qo'shsa/o'chirsa/saralasa, bot
 * BOSHQA talabaning qatoriga yozib yuborishi mumkin (AT ustunida "38"
 * kabi begona qiymatlar shundan paydo bo'ladi). Shu sababli har safar
 * H ustunidagi shartnoma ID sessiyadagi ID bilan solishtiriladi; mos
 * kelmasa — qator ID bo'yicha qayta topiladi.
 * @returns {Object|null} to'g'ri qatorning rowData'si yoki null
 */
async function verifySessionRow(session, rowData) {
  const clean = (v) => String(v || '').replace(/[ ​﻿]/g, '').trim().toUpperCase();
  if (!session.contractId || clean(rowData.H) === clean(session.contractId)) return rowData;
  console.error(`QATOR SILJIGAN: sessiya qatori ${session.row} da ID "${rowData.H}", kutilgan "${session.contractId}". Qayta qidirilmoqda.`);
  const newRow = await findRowByContractId(session.contractId);
  if (!newRow) return null;
  // Adminga xabar yuborilmaydi — jamoa qatorlarni doimiy siljitadi,
  // bu odatiy holat; bot uni jim tuzatadi.
  session.row = newRow;
  return getRowData(newRow);
}

/**
 * HAR BIR YANGILANISH BOSHIDA QATORNI TEKSHIRISH.
 * Jamoa DRAFT sahifasida qatorlarni doimiy qo'shadi/o'chiradi/saralaydi,
 * shuning uchun RAM'dagi session.row ga ishonib bo'lmaydi. Bu funksiya
 * sessiyadagi qatorning H ustunini (shartnoma ID) o'qiydi — bitta kichik
 * so'rov. ID mos kelsa, hech narsa o'zgarmaydi; mos kelmasa, qator ID
 * bo'yicha qayta topilib, session.row yangilanadi. Shu tufayli keyingi
 * BARCHA yozuvlar (forma, hujjat, tasdiqlash) to'g'ri qatorga tushadi.
 * @returns {boolean} false — talabaning qatori umuman topilmadi
 */
async function ensureSessionRow(chatId, session) {
  if (!session || !session.row || !session.contractId) return true;
  const clean = (v) => String(v || '').replace(/[ ​﻿]/g, '').trim().toUpperCase();
  const res = await readSheetRange(`${DRAFT_SHEET}!H${session.row}:H${session.row}`);
  const idAtRow = res && res[0] && res[0][0];
  if (clean(idAtRow) === clean(session.contractId)) return true;

  const newRow = await findRowByContractId(session.contractId);
  if (!newRow) {
    console.error(`Sessiya ID ${session.contractId} DRAFT'da topilmadi (chat ${chatId}).`);
    return false;
  }
  console.log(`Qator yangilandi: ${session.contractId} ${session.row} -> ${newRow}`);
  session.row = newRow;
  userStates.set(chatId, session);
  return true;
}

async function renderStep(chatId, rowNum, stepKey, sessionData, isEditingChain) {
  let step = STUDENT_STEPS[stepKey];

  // "null"/bo'sh kalit — bu xato emas, balki "forma yakunlandi" belgisi
  // (confirm.next() null qaytaradi). Talabani 1-savolga qaytarish
  // o'rniga tasdiqlash sahifasiga yuboramiz — ma'lumotlari saqlanib qoladi.
  if (isTerminalStepKey(stepKey)) {
    await writeCurrentStep(rowNum, 'confirm');
    return renderStep(chatId, rowNum, 'confirm', {});
  }

  if (!step) {
    warnUnknownStep(stepKey, rowNum, 'renderStep');
    if (stepKey === FIRST_STEP) {
      console.error('FIRST_STEP ham STUDENT_STEPS ichida topilmadi — renderStep to\'xtatildi.');
      return;
    }
    await writeCurrentStep(rowNum, FIRST_STEP);
    return renderStep(chatId, rowNum, FIRST_STEP, {}, false);
  }

  // 'skip' turdagi steplar avtomatik yoziladi, savol so'ralmaydi
  if (step.type === 'skip') {
    await writeStepValue(rowNum, step.sheetCol, step.autoValue);
    const nextKey = step.next(sessionData);
    if (isEditingChain && EDIT_EXIT_KEYS.has(nextKey)) {
      await writeCurrentStep(rowNum, 'confirm');
      return renderStep(chatId, rowNum, 'confirm', {});
    }
    await writeCurrentStep(rowNum, nextKey);
    return renderStep(chatId, rowNum, nextKey, sessionData, isEditingChain);
  }

  // 'skip_multi' — bitta qiymatni bir nechta ustunga bir vaqtda yozadi
  // (masalan ota/ona "DEAD"/"DIVORCED" — ism, kasb, telefon ustunlariga)
  if (step.type === 'skip_multi') {
    const value = typeof step.autoValue === 'function' ? step.autoValue(sessionData) : step.autoValue;
    for (const col of step.sheetCols) {
      await writeStepValue(rowNum, col, value);
    }
    const nextKey = step.next(sessionData);
    if (isEditingChain && EDIT_EXIT_KEYS.has(nextKey)) {
      await writeCurrentStep(rowNum, 'confirm');
      return renderStep(chatId, rowNum, 'confirm', {});
    }
    await writeCurrentStep(rowNum, nextKey);
    return renderStep(chatId, rowNum, nextKey, sessionData, isEditingChain);
  }

  // 'branch_by_sheet' — savol so'ramasdan, Sheet'dagi boshqa ustun
  // qiymatiga qarab keyingi qadamni tanlaydi (masalan: PROGRAM
  // ustunida "MAGISTRATURA" bo'lsa — Master sohasi so'raladi, aks
  // holda o'tkazib yuboriladi).
  if (step.type === 'branch_by_sheet') {
    const rowData = await getRowData(rowNum);
    const checkValue = rowData[step.sheetColToCheck];
    const nextKey = checkValue === step.matchValue ? step.ifMatchNext : step.ifNoMatchNext;
    if (isEditingChain && EDIT_EXIT_KEYS.has(nextKey)) {
      await writeCurrentStep(rowNum, 'confirm');
      return renderStep(chatId, rowNum, 'confirm', {});
    }
    await writeCurrentStep(rowNum, nextKey);
    return renderStep(chatId, rowNum, nextKey, sessionData, isEditingChain);
  }

  if (step.type === 'confirm_summary') {
    const rowData = await getRowData(rowNum);
    // Har bir maydon: tartib raqam + savol nomi + javob.
    // Bir xil ustunga yozadigan variantlar (masalan IELTS/TOPIK ball)
    // takrorlanmasligi uchun ustun bo'yicha filtrlanadi.
    // K ustuni (sertifikat balli) uchun umumiy nom ishlatiladi —
    // aks holda doim "IELTS ball" chiqib qolardi, hatto TOPIK/TOEFL/
    // SKA bo'lsa ham.
    const COLUMN_LABEL_OVERRIDE = { K: 'Sertifikat ball' };
    const seenCols = new Set();
    const lines = [];
    let n = 1;
    for (const [key, s] of Object.entries(STUDENT_STEPS)) {
      if (!s.sheetCol || s.type === 'skip') continue;
      if (seenCols.has(s.sheetCol)) continue;
      const val = String(rowData[s.sheetCol] || '').trim();
      if (!val) continue; // bo'sh maydonlar ko'rsatilmaydi
      seenCols.add(s.sheetCol);
      const label = COLUMN_LABEL_OVERRIDE[s.sheetCol] || s.label || key;
      lines.push(`${n}. ${label}: ${val}`);
      n++;
    }
    await sendMessage(chatId,
      'Barcha ma\'lumotlaringizni tekshiring:\n\n' + lines.join('\n')
      + '\n\nHammasi to\'g\'rimi?',
      buildConfirmSummaryKeyboard());
    return;
  }

  const questionText = typeof step.question === 'function' ? step.question(sessionData) : step.question;

  // Agar shu savol uchun namuna fayl belgilangan bo'lsa (masalan
  // "Zagran passportda ism qayerda yozilgan"), savol matnidan OLDIN
  // yuboriladi — talaba avval rasmni ko'radi, keyin savolni o'qiydi.
  await sendFormSampleIfAny(chatId, stepKey);

  if (step.type === 'buttons' || step.type === 'buttons_then_text') {
    await sendMessage(chatId, questionText, buildStepKeyboard(step), null, step.parseMode);
  } else {
    await sendMessage(chatId, questionText, null, null, step.parseMode);
  }
}

// ---------------------------------------------------------------------
// JAVOBNI QAYTA ISHLASH (text yoki button)
// ---------------------------------------------------------------------

// Bu qadamlarda: 1-marta noto'g'ri formatda kiritilsa — tushuntirish
// bilan qayta so'raladi. 2-marta ham noto'g'ri bo'lsa — TALABA
// KIRITGAN QIYMAT SHUNCHAKI QABUL QILINADI (talabani cheksiz
// "qayta kiriting" tsiklida ushlab qolmaslik uchun).
const RETRY_BYPASS_STEPS = new Set(['address', 'full_name']);

async function handleStepAnswer(chatId, rowNum, stepKey, answerValue, session) {
  const step = STUDENT_STEPS[stepKey];
  const trimmedValue = typeof answerValue === 'string' ? answerValue.trim() : answerValue;

  if (!step) {
    warnUnknownStep(stepKey, rowNum, 'handleStepAnswer');
    await writeCurrentStep(rowNum, FIRST_STEP);
    await sendMessage(chatId, 'Kechirasiz, texnik nosozlik tufayli qaytadan boshlashga to\'g\'ri keldi.');
    return renderStep(chatId, rowNum, FIRST_STEP, {}, false);
  }

  if (step.validate && !step.validate(trimmedValue)) {
    if (RETRY_BYPASS_STEPS.has(stepKey) && session.retryBypassStep === stepKey) {
      // IKKINCHI marta ham format mos kelmadi — baribir qabul qilamiz,
      // pastga (oddiy oqimga) tushamiz.
      session.retryBypassStep = null;
      userStates.set(chatId, session);
    } else {
      if (RETRY_BYPASS_STEPS.has(stepKey)) {
        session.retryBypassStep = stepKey;
        userStates.set(chatId, session);
      }
      await sendMessage(chatId, step.errorMsg || 'Format noto\'g\'ri, qayta kiriting.');
      return;
    }
  } else if (session.retryBypassStep === stepKey) {
    // To'g'ri kiritildi — bayroqni tozalaymiz
    session.retryBypassStep = null;
    userStates.set(chatId, session);
  }

  // XAVFSIZLIK/MANTIQ TEKSHIRUVI: telefon raqamlari takrorlanmasligi
  // kerak — talaba, otasi va onasi uchun uchta ALOHIDA raqam bo'lishi
  // shart.
  if (stepKey === 'phone' || stepKey === 'father_phone' || stepKey === 'mother_phone') {
    const rowData = await getRowData(rowNum);
    const digits = (v) => String(v || '').replace(/\D/g, '');
    const entered = digits(trimmedValue);

    // Har bir maydon uchun: qaysi boshqa ustunlar bilan solishtiriladi
    const compareMap = {
      phone: [
        { col: 'AK', label: 'otangizning raqami' },
        { col: 'AN', label: 'onangizning raqami' },
      ],
      father_phone: [
        { col: 'U', label: 'sizning raqamingiz' },
        { col: 'AN', label: 'onangizning raqami' },
      ],
      mother_phone: [
        { col: 'U', label: 'sizning raqamingiz' },
        { col: 'AK', label: 'otangizning raqami' },
      ],
    };

    for (const { col, label } of compareMap[stepKey]) {
      const existing = digits(rowData[col]);
      if (existing && existing === entered) {
        await sendMessage(chatId, `Bu raqam ${label} bilan bir xil. Har bir shaxs uchun ALOHIDA telefon raqami kiritilishi kerak. Boshqa raqam kiriting:`);
        return;
      }
    }
  }

  const sessionData = { [stepKey]: trimmedValue };
  let nextKey = step.next ? step.next(sessionData) : null;
  // ILDIZ TUZATISH: next() null qaytarsa (forma oxiri), Sheet'ga "null"
  // satri YOZILMAYDI — tasdiqlash sahifasiga o'tiladi.
  if (isTerminalStepKey(nextKey)) nextKey = 'confirm';

  // Tahrirlash rejimida bo'lsa: agar shu step biror filialning ILDIZI
  // bo'lsa (masalan sertifikat holati), eski javobga tegishli ustunlar
  // tozalanadi — aks holda yangi yo'l ularga tegmasa, eski qiymat
  // Sheet'da qolib ketadi.
  if (session.editing) {
    // "OTHER" — bu texnik qiymat (erkin matn so'rashga o'tish uchun),
    // Sheet'ga yozilmaydi. Haqiqiy qiymat keyingi qadamda yoziladi.
    if (trimmedValue !== 'OTHER') {
      await writeStepValue(rowNum, step.sheetCol, trimmedValue);
    }

    const clearCols = EDIT_ROOT_CLEAR_COLS[stepKey];
    if (clearCols) {
      for (const col of clearCols) await writeStepValue(rowNum, col, '');
    }

    if (EDIT_EXIT_KEYS.has(nextKey)) {
      // Lokal filial tugadi — tasdiqlash sahifasiga qaytamiz.
      session.editing = false;
      await writeCurrentStep(rowNum, 'confirm');
      return renderStep(chatId, rowNum, 'confirm', {});
    }

    // Filial hali davom etmoqda — keyingi ICHKI savol so'raladi,
    // "editing" holati saqlanib qoladi (butun filial tugagunicha).
    await writeCurrentStep(rowNum, nextKey);
    return renderStep(chatId, rowNum, nextKey, sessionData, true);
  }

  // ODDIY (tahrirlanmayotgan) YO'L — bu eng ko'p ishlatiladigan holat,
  // ya'ni formani BIRINCHI marta to'ldirish. PERFORMANS UCHUN: javob
  // qiymati va CURRENT_STEP ko'rsatkichi ALOHIDA emas, BITTA so'rovda
  // (batchUpdate) yoziladi — bu har bir savol uchun Sheets'ga ketadigan
  // tarmoq so'rovlari sonini kamaytirib, javob tezligini oshiradi.
  await writeValueAndStep(rowNum, trimmedValue !== 'OTHER' ? step.sheetCol : null, trimmedValue, nextKey);
  await renderStep(chatId, rowNum, nextKey, sessionData);
}

// ---------------------------------------------------------------------
// WEBHOOK
// ---------------------------------------------------------------------

// =====================================================================
// PARALEL ISH BAJARISH MUAMMOSINI OLDINI OLISH (root-cause fix)
// Muammo: talaba tugmani tez-tez ikki marta bossa yoki tarmoq
// sekinlashsa, Telegram bir xil yoki ketma-ket ikkita yangilanish
// yuborishi mumkin. Bular deyarli bir vaqtda qayta ishlansa, ikkinchi
// so'rov birinchisi hali Sheets'ga yozib ulgurmagan ESKI holatni
// o'qiydi — natijada javoblar bir-birining ustiga yozilib, noto'g'ri
// ustunga tushib qoladi (masalan yordam so'rovi shaklida guruhga
// ketishi, yoki bir xil telefon raqami tekshiruvdan o'tib ketishi).
//
// Yechim ikki qatlamli:
//  1) Telegram update_id bo'yicha DUBLIKATNI olib tashlash.
//  2) Har bir chat_id uchun so'rovlarni KETMA-KET (bittadan) qayta
//     ishlash — ikkinchi so'rov birinchisi tugagunicha kutadi.
// =====================================================================

const processedUpdateIds = new Set();
const MAX_TRACKED_UPDATE_IDS = 5000;

function isDuplicateUpdate(updateId) {
  if (updateId === undefined || updateId === null) return false;
  if (processedUpdateIds.has(updateId)) return true;
  processedUpdateIds.add(updateId);
  if (processedUpdateIds.size > MAX_TRACKED_UPDATE_IDS) {
    // Eng eski yozuvlarni tozalash (Set — kiritish tartibida saqlaydi)
    const it = processedUpdateIds.values();
    for (let i = 0; i < 1000; i++) processedUpdateIds.delete(it.next().value);
  }
  return false;
}

// chatId -> oxirgi so'rovning Promise'i. Keyingi so'rov shu Promise
// tugashini kutib, keyin boshlanadi.
const chatQueues = new Map();

function getUpdateChatId(body) {
  if (body.callback_query) return body.callback_query.message.chat.id;
  if (body.message) return body.message.chat.id;
  return null;
}

// So'rov navbatda cheksiz "osilib qolmasligi" uchun vaqt chegarasi.
// Agar bitta so'rov shu vaqtdan uzoq davom etsa, navbat DAVOM ETADI
// (keyingi so'rovlar kutib qolmaydi) — garchi eski so'rovning o'zi
// fonda hali tugamagan bo'lsa ham.
// MUHIM: Telegram'ga allaqachon darhol 200 OK javob berilgan (webhook
// handlerida), shuning uchun bu yerda HTTP muhlati xavfi YO'Q — limitni
// keng qo'yish xavfsiz. Oldin 8000ms edi, bu Sheets qayta-urinish
// mexanizmi (429 xatosida 1s+2s+4s=7s gacha kutish) bilan birga ikkita
// ketma-ket Sheets so'rovi bo'lganda (masalan hujjat so'ralganda:
// getRowData + getDocSamples) osongina oshib ketardi — natijada
// foydalanuvchi HECH QANDAY javob olmasdan qolardi.
const CHAT_TASK_TIMEOUT_MS = 25000; // 25 soniya

// MUHIM TUZATISH: avvalgi versiya timeout paytida navbatni "ochib
// yuborardi" (resolve chaqirilardi) — lekin asl vazifa (Sheets so'rovi)
// FONDA ishlashda davom etardi. Natijada, agar foydalanuvchi shu orada
// qayta urinsa, ikkita mustaqil ijro bir-biriga aralashib, BIR XIL
// savol IKKI MARTA chiqishi kabi xatolarga sabab bo'lardi.
//
// Endi: timeout faqat foydalanuvchiga BIR MARTA ogohlantirish yuboradi
// ("so'rovingiz davom etmoqda, kuting"), lekin navbat ASL VAZIFA
// haqiqatan tugagunicha OCHILMAYDI. Bu sekinlikni yashirmaydi (agar
// Sheets sekin javob bersa, foydalanuvchi baribir kutadi), lekin
// noto'g'ri, chalkash natijalarning oldini oladi.
function withTimeout(promise, ms, label, onSlow) {
  let notified = false;
  const timer = setTimeout(() => {
    if (notified) return;
    notified = true;
    console.error(`Sekin vazifa (${ms}ms dan oshdi): ${label} — hali kutilmoqda, bekor qilinmaydi.`);
    if (onSlow) { try { onSlow(); } catch (e) { /* jim */ } }
  }, ms);

  return promise
    .then((result) => { clearTimeout(timer); return result; })
    .catch((err) => {
      clearTimeout(timer);
      console.error(`Navbatdagi vazifa xatosi (${label}):`, err);
      // Xatoni yutamiz (navbat davom etishi uchun), lekin logga yozamiz.
      return undefined;
    });
}

async function enqueueForChat(chatId, task) {
  const prev = chatQueues.get(chatId) || Promise.resolve();
  // Sekin bo'lsa ham, foydalanuvchi JIM QOLMASIN — lekin "qayta urinib
  // ko'ring" demaymiz, chunki bu ularni qayta urinishga undab, tizimga
  // qo'shimcha yuk qo'shardi va aynan shu sabab ikki karra javoblarga
  // olib kelardi. Endi shunchaki kutishni so'raymiz.
  const onSlow = () => {
    sendMessage(chatId, '⏳ So\'rovingiz biroz uzoq davom etmoqda, iltimos biroz kuting — qayta urinmang.')
      .catch(() => {});
  };
  const runner = () => withTimeout(task(), CHAT_TASK_TIMEOUT_MS, `chat ${chatId}`, onSlow);
  const next = prev.then(runner, runner);
  // Xotira sizib chiqmasligi uchun, navbat bo'sh bo'lgach tozalaymiz
  chatQueues.set(chatId, next.catch(() => {}));
  return next;
}

app.post('/webhook', (req, res) => {
  // MUHIM: Telegram'ga DARHOL javob beramiz (200 OK), keyin qayta
  // ishlashni fonda davom ettiramiz. Bu tuzatishdan oldin javob
  // umuman yuborilmasdi — Telegram timeout kutib, xabarni QAYTA
  // jo'natishi mumkin edi (dublikat ishlov berish xavfi).
  res.sendStatus(200);

  (async () => {
    try {
      // 1-qatlam: bir xil update_id qayta kelsa — e'tiborsiz qoldiramiz
      if (isDuplicateUpdate(req.body.update_id)) return;

      const chatId = getUpdateChatId(req.body);
      if (chatId === null) return;

      // 2-qatlam: shu chat uchun navbatga qo'yamiz — oldingi so'rov
      // TUGAMAGUNCHA, keyingisi boshlanmaydi.
      await enqueueForChat(chatId, () => processUpdate(req.body));
    } catch (err) {
      console.error('Webhook tashqi xatosi:', err);
    }
  })();
});

/**
 * Talaba faylni "to'g'ri" deb tasdiqlagandan keyin haqiqiy qabul
 * qilish jarayoni: guruhga forward, jurnalga yozish, ro'yxatni
 * yangilash.
 */
async function acceptDocumentUpload(chatId, session, fileId, fileType) {
  const docCode = session.docCode;
  const contractId = session.contractId;

  const forwardResult = await sendDocumentToGroup(fileType, fileId, contractId, docCode);

  if (!forwardResult || !forwardResult.ok) {
    console.error(`Hujjat forward xatosi (${docCode}, shartnoma ${contractId}):`, forwardResult);
    await sendMessage(chatId, 'Kechirasiz, hujjatni yuborishda texnik xatolik yuz berdi. Iltimos, qayta urinib ko\'ring yoki administratorga murojaat qiling.');
    return;
  }

  try {
    await logDocument(contractId, docCode, fileType, fileId);
  } catch (logErr) {
    console.error(`DOCUMENT_LOG YOZILMADI (${contractId}/${docCode}):`, logErr && logErr.message);
    if (ADMIN_NOTIFY_CHAT_ID) {
      await sendMessage(ADMIN_NOTIFY_CHAT_ID,
        `⚠️ DIQQAT: hujjat guruhga yuborildi, lekin DOCUMENT_LOG'ga YOZILMADI.\n\n`
        + `Shartnoma: ${contractId}\nHujjat: ${docCode}\nTuri: ${fileType}\n`
        + `file_id: ${fileId}\n\n`
        + `Iltimos, shu qatorni DOCUMENT_LOG sahifasiga qo'lda qo'shing.`);
    }
  }

  try {
    if (MULTI_UPLOAD_CODES.includes(docCode)) {
      session.multiCount = (session.multiCount || 0) + 1;
      userStates.set(chatId, session);
      if (session.multiCount >= MULTI_UPLOAD_MAX) {
        await sendMessage(chatId, `Qabul qilindi (${session.multiCount}/${MULTI_UPLOAD_MAX}). Chegaraga yetdingiz.`,
          buildMoreFilesKeyboard(docCode));
      } else {
        await sendMessage(chatId, `Qabul qilindi (${session.multiCount}/${MULTI_UPLOAD_MAX}). Yana fayl yuborasizmi?`,
          buildMoreFilesKeyboard(docCode));
      }
      return;
    }

    const markCode = PARENT_INCOME_CODES.includes(docCode) ? 'PARENT_INCOME' : docCode;

    const rowData = await getRowData(session.row);
    const missing = getMissingDocs(rowData.AR, rowData.AJ, rowData.AM);
    const { updatedList, cellValue } = markDocReceived(missing, markCode);
    await updateCell(`${DRAFT_SHEET}!AR${session.row}`, cellValue);

    if (isComplete(updatedList)) {
      await updateCell(`${DRAFT_SHEET}!B${session.row}`, "HUJJATLAR TO'LIQ");
      await sendFullDocumentSetToAdmin(contractId);
      await sendMessage(chatId,
        'Barcha hujjatlaringiz muvaffaqiyatli qabul qilindi!\n\n' +
        'Hujjatlaringiz tez orada tekshirib chiqiladi. Agar xato yoki kamchilik bo\'lsa, ' +
        'mas\'ul hodimimiz siz bilan bog\'lanadi.');
    } else {
      await sendMessage(chatId, 'Hujjat qabul qilindi.\n\n' + buildMissingDocsText(updatedList),
        buildDocumentMenuKeyboard(updatedList));
    }
  } catch (sheetErr) {
    console.error('Hujjat qabul qilingandan keyingi Sheets xatosi:', sheetErr);
    await sendMessage(chatId,
      'Hujjatingiz qabul qilindi, lekin ro\'yxatni yangilashda texnik nosozlik yuz berdi. ' +
      'Hujjatlar holatini ko\'rish uchun /hujjatlar buyrug\'ini yuboring.');
  }
}

async function processUpdate(body) {
  try {
    if (body.callback_query) {
      await handleCallback(body.callback_query);
      return;
    }

    const message = body.message;
    if (!message || !message.chat) return;

    // --- Guruh xabarlari — butunlay boshqa oqim (hodim hujjat so'rovi) ---
    if (message.chat.type === 'group' || message.chat.type === 'supergroup') {
      await handleGroupMessage(message);
      return;
    }

    // Guruhga a'zolik o'zgarishi, va boshqa shaxsiy bo'lmagan hodisalar
    // e'tiborsiz qoldiriladi.
    if (!message.text && !message.document && !message.photo && !message.video) return;

    const chatId = message.chat.id;
    let text = (message.text || '').trim();
    const username = message.from.username || '';

    // QATOR SILJISHI HIMOYASI — har bir xabarda bir marta.
    if (text !== '/start') {
      const pre = userStates.get(chatId);
      if (pre && !(await ensureSessionRow(chatId, pre))) {
        userStates.set(chatId, { mode: 'awaiting_id' });
        await sendMessage(chatId, 'Ma\'lumotlaringiz topilmadi. Iltimos, shartnoma raqamingizni qaytadan kiriting:');
        return;
      }
    }

    // --- ADMIN: /viza — talaba viza bosqichiga o'tdi, endi KDB va
    // ota-ona bank statement hujjatlari talab qilinadi. Faqat shu
    // buyruqdan keyin ular ro'yxatga qo'shiladi va eslatma boshlanadi.
    if (text === '/viza') {
      if (!isAdmin(chatId) && !isBoss(chatId)) {
        await sendMessage(chatId, 'Bu buyruq faqat administrator uchun.');
        return;
      }
      userStates.set(chatId, { mode: 'admin_visa_awaiting_id' });
      await sendMessage(chatId, 'Qaysi talaba viza bosqichiga o\'tdi? Shartnoma raqamini kiriting:\n\n(Bir nechta talaba bo\'lsa, vergul bilan ajratib yozing)');
      return;
    }

    // --- ADMIN: /qaytar — hujjatlardan birortasi to'g'ri bo'lmasa,
    // Murodil shu buyruq orqali qaysi hujjat(lar) qayta so'ralishini
    // belgilaydi. Faqat ADMIN_NOTIFY_CHAT_ID'dan ishlaydi.
    if (text === '/qaytar') {
      if (!isAdmin(chatId) && !isBoss(chatId)) {
        await sendMessage(chatId, 'Bu buyruq faqat administrator uchun.');
        return;
      }
      userStates.set(chatId, { mode: 'admin_return_awaiting_id' });
      await sendMessage(chatId, 'Qaysi talabaning hujjatlarini qaytarish kerak? Shartnoma raqamini kiriting:');
      return;
    }

    // --- /xulosa: kunlik xulosani darhol ko'rish (sinov uchun ham) ---
    if (text === '/xulosa') {
      if (!isBoss(chatId) && !isAdmin(chatId)) {
        await sendMessage(chatId, 'Bu buyruq faqat rahbariyat uchun.');
        return;
      }
      await sendMessage(chatId, 'Xulosa tayyorlanmoqda...');
      try {
        const summary = await buildDailySummary();
        if (summary.length <= 4000) {
          await sendMessage(chatId, summary);
        } else {
          for (let i = 0; i < summary.length; i += 4000) {
            await sendMessage(chatId, summary.slice(i, i + 4000));
          }
        }
      } catch (e) {
        console.error('Xulosa xatosi:', e);
        await sendMessage(chatId, 'Xulosa tayyorlashda xatolik: ' + e.message);
      }
      return;
    }

    // --- /talaba ID | /talaba Familiya | /ID — hodimlar uchun talaba
    // profili (DB asosida, oddiy matn) ---
    {
      const mTalaba = text.match(/^\/(talaba|info)(?:@\w+)?(?:\s+([\s\S]+))?$/i);
      const mDirect = text.match(/^\/((?=[A-Za-z0-9-]*\d)[A-Za-z0-9]{2,12}(?:-[A-Za-z0-9]{1,12})?)(?:@\w+)?(?:\s+profile)?$/i);
      if (mTalaba || mDirect) {
        if (!canViewStudent(chatId)) {
          await sendMessage(chatId, denyText(chatId));
          return;
        }
        const query = mDirect ? mDirect[1] : (mTalaba[2] || '').trim();
        if (!query) {
          userStates.set(chatId, { ...(userStates.get(chatId) || {}), mode: 'awaiting_talaba_query' });
          await sendMessage(chatId, 'Talabaning shartnoma ID sini yoki familiyasini yozing:');
          return;
        }
        await handleStudentLookup(chatId, query, null, chatId);
        return;
      }
    }

    // --- /profil ID [yubor]: talabaning shaxsiy PDF hisobotini
    // oldindan ko'rish (hodimning o'ziga) yoki talabaga darhol yuborish ---
    if (/^\/profil(@\w+)?(\s|$)/i.test(text)) {
      if (!canViewStudent(chatId)) {
        await sendMessage(chatId, denyText(chatId));
        return;
      }
      const arg = text.replace(/^\/profil(@\w+)?/i, '').trim();
      if (!arg) {
        userStates.set(chatId, { ...(userStates.get(chatId) || {}), mode: 'awaiting_profil_id' });
        await sendMessage(chatId, 'Qaysi talabaning PDF hisoboti kerak? Shartnoma raqamini yozing:\n\n(Talabaning o\'ziga yuborish uchun: N021 yubor)');
        return;
      }
      await runProfilCommand(chatId, arg, null, chatId);
      return;
    }

    // --- /hisobot: Boss uchun to'liq analitika (DB sahifasidan) ---
    if (text === '/hisobot') {
      if (!isBoss(chatId) && !isAdmin(chatId)) {
        await sendMessage(chatId, 'Bu buyruq faqat rahbariyat uchun.');
        return;
      }
      await sendMessage(chatId, 'Hisobot tayyorlanmoqda, biroz kuting...');
      try {
        const parts = await buildBossReport();
        for (const part of parts) {
          await sendMessage(chatId, part);
        }
      } catch (e) {
        console.error('Hisobot xatosi:', e);
        await sendMessage(chatId, 'Hisobot tayyorlashda xatolik yuz berdi: ' + e.message);
      }
      return;
    }

    // --- /yordam: talaba yordam so'raydi, supervisor guruhiga signal ---
    if (text === '/yordam') {
      const s = userStates.get(chatId);
      userStates.set(chatId, { ...(s || {}), mode: 'awaiting_help_text', helpPrev: s ? s.mode : null });
      await sendMessage(chatId, 'Savolingizni yoki muammoingizni yozing — mas\'ul hodimimizga yetkazamiz:');
      return;
    }

    // --- Funksiya menyusi (rol asosida farqlanadi) ---
    // --- Matnli buyruqlar tugma yorliqlariga yo'naltiriladi ---
    if (text === '/shikoyat') text = BTN.COMPLAINT;
    else if (text === '/filiallar') text = BTN.BRANCHES;
    else if (text === '/aloqa') text = BTN.CONTACTS;
    else if (text === '/savollar' || text === '/faq') text = BTN.FAQ;

    // --- /namuna: hujjat namunasi va talablarini sozlash (supervisor) ---
    if (text === '/namuna') {
      if (!canEditFaq(chatId)) {
        await sendMessage(chatId, 'Bu funksiya faqat supervisorlar uchun.');
        return;
      }
      const rows = DOCUMENT_TYPES.map((d) => [{ text: d.label, callback_data: `smpl:${d.code}` }]);
      await sendMessage(chatId, 'Qaysi hujjat uchun namuna/talab sozlaysiz?', { inline_keyboard: rows });
      return;
    }

    // --- /savolnamuna: FORMA SAVOLIGA namuna biriktirish (masalan
    // "Zagran passportda ism qayerda yozilgan" rasmi) ---
    if (text === '/savolnamuna') {
      if (!canEditFaq(chatId)) {
        await sendMessage(chatId, 'Bu funksiya faqat supervisorlar uchun.');
        return;
      }
      // Faqat matn kiritiladigan (text) savollar ro'yxatga olinadi —
      // bular talaba noto'g'ri formatda javob berishi mumkin bo'lgan
      // joylar (ism, sana, passport raqami va h.k.). Allaqachon
      // namuna biriktirilgan savollar ro'yxatdan OLIB TASHLANADI —
      // aks holda ro'yxat cheksiz o'sib, qaysi savol hali
      // sozlanmaganini topish qiyinlashardi.
      const existingSamples = await getFormSamples();
      const textSteps = Object.entries(STUDENT_STEPS)
        .filter(([key, s]) => s.type === 'text' && s.label && !existingSamples[key]);

      if (textSteps.length === 0) {
        await sendMessage(chatId, 'Barcha savollarga namuna biriktirilgan ✅\n\nO\'zgartirish uchun /savolnamuna_royxat buyrug\'idan foydalaning.');
        return;
      }

      const rows = textSteps.map(([key, s]) => [{ text: s.label, callback_data: `stepsmpl:${key}` }]);
      await sendMessage(chatId,
        `Qaysi savol uchun namuna rasm biriktirasiz?\n\n(${Object.keys(existingSamples).length} ta savolga allaqachon biriktirilgan, ular ro'yxatda ko'rsatilmayapti)`,
        { inline_keyboard: rows });
      return;
    }

    // --- /savolnamuna_royxat: allaqachon namuna biriktirilgan
    // savollarni ko'rish va xohlasa qayta sozlash uchun ---
    if (text === '/savolnamuna_royxat') {
      if (!canEditFaq(chatId)) {
        await sendMessage(chatId, 'Bu funksiya faqat supervisorlar uchun.');
        return;
      }
      const existingSamples = await getFormSamples();
      const keys = Object.keys(existingSamples);
      if (keys.length === 0) {
        await sendMessage(chatId, 'Hozircha hech qanday savolga namuna biriktirilmagan.');
        return;
      }
      const rows = keys.map((key) => {
        const stepDef = STUDENT_STEPS[key];
        return [{ text: `♻️ ${stepDef ? stepDef.label : key}`, callback_data: `stepsmpl:${key}` }];
      });
      await sendMessage(chatId, 'Namuna biriktirilgan savollar (qayta sozlash uchun tanlang):', { inline_keyboard: rows });
      return;
    }

    // --- /arxiv: talabaning to'liq ZIP hujjatlar to'plamini olib berish ---
    if (text === '/arxiv') {
      if (!isAdmin(chatId) && !isBoss(chatId) && !isSupervisor(chatId)) {
        await sendMessage(chatId, 'Bu funksiya faqat hodimlar uchun.');
        return;
      }
      userStates.set(chatId, { ...(userStates.get(chatId) || {}), mode: 'awaiting_arxiv_contract_id' });
      await sendMessage(chatId, 'Qaysi talabaning to\'liq hujjatlar arxivi kerak? Shartnoma raqamini kiriting:');
      return;
    }

    // --- /qollanma: funksiyalar bo'yicha yo'riqnoma ---
    if (text === '/qollanma' || text === '/yoriqnoma') {
      await sendMessage(chatId, guideForUser(chatId), keyboardForUser(chatId));
      return;
    }

    if (text === '/menu') {
      // Doimiy tugmalarni (reply keyboard) qayta ko'rsatadi.
      // Foydalanuvchi tugmalarni yashirib qo'ygan bo'lsa, shu bilan
      // qaytariladi.
      let label = 'Funksiyalar quyida:';
      if (isBoss(chatId)) label = 'Rahbariyat funksiyalari quyida:';
      else if (isAdmin(chatId)) label = 'Admin funksiyalari quyida:';
      await sendMessage(chatId, label, keyboardForUser(chatId));
      return;
    }

    // --- /status: talabaning joriy bosqichi (DB!STATUS ustunidan) ---
    if (text === '/status') {
      const s = userStates.get(chatId);
      if (!s || !s.row) {
        await sendMessage(chatId, 'Avval shartnoma raqamingizni kiriting (/start).');
        return;
      }
      await sendStudentStatus(chatId, s.contractId, s.row);
      return;
    }

    // --- Admin ID olish uchun texnik buyruq (har doim ishlaydi,
    // sessiyadan qat'iy nazar) ---
    if (text === '/adminid') {
      await sendMessage(chatId, `Sizning chat_id: ${chatId}\nUsername: @${username}`);
      return;
    }

    // --- Video yuborilsa, uning file_id'sini qaytaradi (WELCOME_VIDEO_FILE_ID
    // sozlash uchun — video shaxsiy chatga bir marta yuboriladi, chiqqan
    // ID Coolify environment variable'ga qo'yiladi). Faqat hodimlar
    // uchun — aks holda talaba tasodifan video yuborsa chalkashadi.
    if (message.video && canEditFaq(chatId)) {
      await sendMessage(chatId, `Video file_id:\n${message.video.file_id}\n\nBuni WELCOME_VIDEO_FILE_ID environment variable sifatida saqlang.`);
      return;
    }

    // --- Hodim ZIP fayl yuborsa (talaba uchun to'liq hujjatlar
    // to'plami) — avval bu talabaning shartnoma ID'sini aniqlashga
    // harakat qilamiz (caption ichidan), topilmasa so'raymiz. ---
    if (message.document && isZipFile(message.document) && (isAdmin(chatId) || isBoss(chatId) || isSupervisor(chatId))) {
      const fileId = message.document.file_id;
      const fileName = message.document.file_name || 'hujjatlar.zip';
      const uploaderLabel = username ? `@${username}` : String(chatId);

      const guessedId = extractContractIdGuess(message.caption);
      if (guessedId) {
        const ok = await finalizeZipArchive(chatId, guessedId, fileId, fileName, uploaderLabel);
        if (ok) return;
        // Topilmasa ham, pastga tushib qo'lda ID so'raymiz
      }

      userStates.set(chatId, {
        ...(userStates.get(chatId) || {}),
        mode: 'awaiting_zip_contract_id',
        pendingZip: { fileId, fileName, uploaderLabel },
      });
      await sendMessage(chatId, 'Bu ZIP qaysi talabaga tegishli? Shartnoma raqamini kiriting:');
      return;
    }

    // --- /start: shartnoma ID so'raladi ---
    if (text === '/start') {
      // Admin/Boss uchun kengaytirilgan buyruqlar ro'yxatini
      // ro'yxatdan o'tkazamiz (ko'k "Menu" tugmasi ostida chiqadi)
      if (isAdmin(chatId) || isBoss(chatId)) {
        await registerAdminCommands(chatId);
      }
      userStates.set(chatId, { mode: 'awaiting_id' });
      await sendMessage(chatId,
        'Assalom alaykum hurmatli mijoz sizni Bright Future kompaniyasi bilan '
        + 'shartnoma imzolaganingiz bilan tabriklaymiz! 🎉 '
        + 'Bu — katta maqsad sari tashlangan muhim qadam. 🎓\n\n'
        + 'Ma\'lumotlaringizni taqdim qilshni boshlash uchun biz bilan qilgan '
        + 'shartnoma raqamingizni kiriting:',
        keyboardForUser(chatId));
      return;
    }

    // =================================================================
    // DOIMIY TUGMALAR — matn sifatida keladi. Bu blok forma
    // mantig'idan OLDIN turadi, chunki talaba forma to'ldirayotganda
    // ham tugmani bosishi mumkin.
    // =================================================================
    {
      const s = userStates.get(chatId) || {};

      // ---- CHEKLOV: ma'lumot hali tasdiqlanmagan bo'lsa, faqat forma
      // javoblari, "Yordam kerak" va "Tugmalarni yashirish" ishlaydi.
      // Boshqa barcha funksiyalar (Hujjatlarim, Holatim, Savol-javob,
      // Filiallar, Aloqa, Shikoyat, Qo'llanma, Qaytadan boshlash)
      // faqat ma'lumot TASDIQLANGANDAN keyin (hujjat yuborish bosqichi
      // boshlangach) ochiladi. Bu — talabalar hali forma to'ldirib
      // ulgurmasdan boshqa tugmalarni bosib, chalkashib ketishining
      // oldini oladi.
      const RESTRICTED_UNTIL_CONFIRMED = new Set([
        BTN.DOCS, BTN.STATUS, BTN.FAQ, BTN.BRANCHES, BTN.CONTACTS,
        BTN.COMPLAINT, BTN.GUIDE, BTN.RESTART,
      ]);
      const isStaffUser = isAdmin(chatId) || isBoss(chatId) || isSupervisor(chatId);

      if (!isStaffUser && RESTRICTED_UNTIL_CONFIRMED.has(text) && s.row) {
        let confirmed = false;
        try {
          const rd = await getRowData(s.row);
          confirmed = !!(rd.B && String(rd.B).trim());
        } catch (e) { /* xato bo'lsa, xavfsizlik uchun cheklovni saqlaymiz */ }

        if (!confirmed) {
          await sendMessage(chatId,
            '⚠️ Iltimos, avval ma\'lumotlaringizni TO\'LIQ kiriting va tasdiqlang.\n\n'
            + 'Boshqa funksiyalar (hujjatlar, holat, savol-javob va h.k.) '
            + 'ma\'lumotlaringiz tasdiqlangandan keyin, hujjat yuborish '
            + 'bosqichida ochiladi.');
          return;
        }
      }

      if (text === BTN.HIDE) {
        // Reply keyboard'ni yig'ish. Qaytarish uchun /menu yoki
        // xabar maydonining o'ng tomonidagi ⊞ belgisi.
        await sendMessage(chatId,
          'Tugmalar yashirildi.\n\nQaytarish uchun /menu buyrug\'ini yuboring.',
          { remove_keyboard: true });
        return;
      }

      if (text === BTN.COMPLAINT) {
        const s2 = userStates.get(chatId) || {};
        userStates.set(chatId, { ...s2, mode: 'awaiting_complaint', complaintPrev: s2.mode || null });
        await sendMessage(chatId,
          'Bu bildiradigan bizning kompaniyamiz haqidagi har qanday o\'rinli e\'tiroz va '
          + 'shikoyatlarni albatta ko\'rib chiqamiz va qoniqarli hal qilishga harakat qilamiz!\n\n'
          + 'E\'tiroz yoki shikoyatingizni yozing:');
        return;
      }

      if (text === BTN.FAQ) {
        const faqs = await getFaqList();
        if (faqs.length === 0) {
          await sendMessage(chatId, 'Hozircha savol-javob ro\'yxati bo\'sh.', keyboardForUser(chatId));
          return;
        }
        await sendMessage(chatId, 'Ko\'p so\'raladigan savollar — qiziqtirgan savolni tanlang:', buildFaqKeyboard(faqs));
        return;
      }

      if (text === BTN.BRANCHES) {
        const branches = await getBranches();
        if (branches.length === 0) {
          await sendMessage(chatId, 'Filiallar ro\'yxati hozircha kiritilmagan.', keyboardForUser(chatId));
          return;
        }
        await sendMessage(chatId, 'Filiallarimiz — kerakli filialni tanlang:', buildBranchesKeyboard(branches));
        return;
      }

      if (text === BTN.CONTACTS) {
        const contacts = await getContacts();
        if (contacts.length === 0) {
          await sendMessage(chatId, 'Aloqa ma\'lumotlari hozircha kiritilmagan.', keyboardForUser(chatId));
          return;
        }
        await sendMessage(chatId, 'Kimga bog\'lanmoqchisiz? Tanlang:', buildContactsKeyboard(contacts));
        return;
      }

      if (text === BTN.ANNOUNCE) {
        if (!canEditFaq(chatId)) {
          await sendMessage(chatId, 'Bu funksiya faqat supervisorlar uchun.');
          return;
        }
        userStates.set(chatId, { mode: 'announce_awaiting_text' });
        await sendMessage(chatId, 'E\'lon matnini yozing:');
        return;
      }

      if (text === BTN.FAQ_EDIT) {
        if (!canEditFaq(chatId)) {
          await sendMessage(chatId, 'Bu funksiya faqat supervisorlar uchun.');
          return;
        }
        const faqs = await getFaqList();
        let listText = `FAQ ro'yxati (${faqs.length} ta savol):\n\n`;
        listText += faqs.map((f, i) => `${i + 1}. ${f.question}`).join('\n') || '(bo\'sh)';
        await sendMessage(chatId, listText, {
          inline_keyboard: [
            [{ text: '➕ Yangi savol qo\'shish', callback_data: 'faqedit:add' }],
            [{ text: '🗑 Savolni o\'chirish', callback_data: 'faqedit:del' }],
          ],
        });
        return;
      }

      if (text === BTN.GUIDE) {
        await sendMessage(chatId, guideForUser(chatId), keyboardForUser(chatId));
        return;
      }

      if (text === BTN.RESTART) {
        userStates.set(chatId, { mode: 'awaiting_id' });
        await sendMessage(chatId,
          'Assalom alaykum hurmatli mijoz sizni Bright Future kompaniyasi bilan '
          + 'shartnoma imzolaganingiz bilan tabriklaymiz! 🎉 '
          + 'Bu — katta maqsad sari tashlangan muhim qadam. 🎓\n\n'
          + 'Ma\'lumotlaringizni taqdim qilshni boshlash uchun biz bilan qilgan '
          + 'shartnoma raqamingizni kiriting:',
          keyboardForUser(chatId));
        return;
      }

      if (text === BTN.HELP) {
        userStates.set(chatId, { ...s, mode: 'awaiting_help_text', helpPrev: s.mode || null });
        await sendMessage(chatId, 'Savolingizni yoki muammoingizni yozing — mas\'ul hodimimizga yetkazamiz:');
        return;
      }

      if (text === BTN.DOCS) {
        // Sessiya RAM'da yo'q bo'lsa (server restart) — Sheet'dan tiklaymiz
        const ds = s.row ? s : await getOrRestoreSession(chatId);
        if (!ds || !ds.row) {
          await sendMessage(chatId, 'Avval shartnoma raqamingizni kiriting.', keyboardForUser(chatId));
          return;
        }

        // Birinchi marta "Hujjatlarim" bosilganda — avval hujjat
        // yuborish bo'yicha video ko'rsatiladi (xuddi ma'lumot
        // so'rash bosqichidagidek), talaba tasdiqlagandan keyingina
        // hujjatlar ro'yxati chiqadi.
        if (!docsVideoShownSet.has(chatId) && DOCS_VIDEO_FILE_ID) {
          docsVideoShownSet.add(chatId);
          userStates.set(chatId, { ...ds, mode: 'awaiting_docs_video_ack' });
          await sendVideoWithButton(chatId, DOCS_VIDEO_FILE_ID,
            'Hujjatlaringizni qanday to\'g\'ri yuborish kerakligi shu videoda ko\'rsatilgan. '
            + 'Videoni to\'liq ko\'rib chiqishingizni so\'raymiz.',
            '✅ Videoni ko\'rib chiqdim', 'docsvideoack:seen');
          return;
        }

        const rowData = await getRowData(ds.row);
        const missing = getMissingDocs(rowData.AR, rowData.AJ, rowData.AM);
        await sendMessage(chatId, buildMissingDocsText(missing), buildDocumentMenuKeyboard(missing));
        return;
      }

      if (text === BTN.STATUS) {
        const ss = s.contractId ? s : await getOrRestoreSession(chatId);
        if (!ss || !ss.contractId) {
          await sendMessage(chatId, 'Avval shartnoma raqamingizni kiriting.', keyboardForUser(chatId));
          return;
        }
        await sendStudentStatus(chatId, ss.contractId, ss.row);
        return;
      }

      // ---- Admin / Boss tugmalari ----
      if (text === BTN.REPORT || text === BTN.SUMMARY) {
        if (!isBoss(chatId) && !isAdmin(chatId)) {
          await sendMessage(chatId, 'Bu funksiya faqat rahbariyat uchun.');
          return;
        }
        await sendMessage(chatId, 'Tayyorlanmoqda, biroz kuting...');
        try {
          if (text === BTN.REPORT) {
            const parts = await buildBossReport();
            for (const p of parts) await sendMessage(chatId, p);
          } else {
            const sum = await buildDailySummary();
            if (sum.length <= 4000) await sendMessage(chatId, sum);
            else for (let i = 0; i < sum.length; i += 4000) await sendMessage(chatId, sum.slice(i, i + 4000));
          }
        } catch (e) {
          console.error('Hisobot/xulosa xatosi:', e);
          await sendMessage(chatId, 'Xatolik: ' + e.message);
        }
        return;
      }

      if (text === BTN.RETURN_DOC) {
        if (!isAdmin(chatId) && !isBoss(chatId)) {
          await sendMessage(chatId, 'Bu funksiya faqat administrator uchun.');
          return;
        }
        userStates.set(chatId, { mode: 'admin_return_awaiting_id' });
        await sendMessage(chatId, 'Qaysi talabaning hujjatlarini qaytarish kerak? Shartnoma raqamini kiriting:');
        return;
      }

      if (text === BTN.GET_DOCS) {
        if (!isAdmin(chatId) && !isBoss(chatId)) {
          await sendMessage(chatId, 'Bu funksiya faqat rahbariyat uchun.');
          return;
        }
        userStates.set(chatId, { mode: 'admin_get_docs_awaiting_id' });
        await sendMessage(chatId, 'Qaysi talabaning hujjatlari kerak? Shartnoma raqamini kiriting:');
        return;
      }

      if (text === BTN.VISA) {
        if (!isAdmin(chatId) && !isBoss(chatId)) {
          await sendMessage(chatId, 'Bu funksiya faqat administrator uchun.');
          return;
        }
        userStates.set(chatId, { mode: 'admin_visa_awaiting_id' });
        await sendMessage(chatId, 'Qaysi talaba viza bosqichiga o\'tdi? Shartnoma raqamini kiriting:\n\n(Bir nechta bo\'lsa, vergul bilan ajrating)');
        return;
      }
    }


    // --- Yordam matni kutilmoqda ---
    const session = userStates.get(chatId);
    // --- /profil: shartnoma raqami kutilmoqda ---
    if (session && session.mode === 'awaiting_profil_id' && text) {
      userStates.set(chatId, { ...session, mode: null });
      await runProfilCommand(chatId, text, null, chatId);
      return;
    }

    // --- /talaba: ID yoki familiya kutilmoqda ---
    if (session && session.mode === 'awaiting_talaba_query' && text) {
      userStates.set(chatId, { ...session, mode: null });
      await handleStudentLookup(chatId, text, null, chatId);
      return;
    }

    // --- ZIP arxiv uchun shartnoma ID kutilmoqda ---
    if (session && session.mode === 'awaiting_zip_contract_id' && session.pendingZip) {
      const { fileId, fileName, uploaderLabel } = session.pendingZip;
      const contractId = text.trim().toUpperCase();
      const ok = await finalizeZipArchive(chatId, contractId, fileId, fileName, uploaderLabel);
      if (ok) {
        userStates.set(chatId, { ...session, mode: null, pendingZip: null });
      }
      return;
    }

    // --- /arxiv: shartnoma ID kutilmoqda ---
    if (session && session.mode === 'awaiting_arxiv_contract_id') {
      const contractId = text.trim().toUpperCase();
      const archive = await findZipArchiveRow(contractId);
      userStates.set(chatId, { ...session, mode: null });
      if (!archive) {
        await sendMessage(chatId, `"${contractId}" uchun ZIP arxiv topilmadi. Hali yuklanmagan bo'lishi mumkin.`, keyboardForUser(chatId));
        return;
      }
      await telegramApi('sendDocument', { chat_id: chatId, document: archive.fileId, caption: `📦 ${contractId} — to'liq hujjatlar arxivi` });
      return;
    }

    if (session && session.mode === 'awaiting_help_text') {
      const helpText = text;
      let contractId = session.contractId || 'noma\'lum';
      let fullName = '';
      let stage = '';

      if (session.row) {
        try {
          const rowData = await getRowData(session.row);
          fullName = rowData.I || '';
          stage = rowData[CURRENT_STEP_COLUMN] || rowData.B || '';
        } catch (e) { console.error('Yordam: qator o\'qishda xato', e); }
      }

      const msg = `🆘 TALABA YORDAM SO'RADI\n\n`
        + `Shartnoma: ${contractId}\n`
        + (fullName ? `Ism: ${fullName}\n` : '')
        + (stage ? `Bosqich: ${stage}\n` : '')
        + `Telegram: @${username || 'username yo\'q'}\n\n`
        + `Savol: ${helpText}`;

      // "💬 Javob yozish" tugmasi — hodim bosib, shu xabarga REPLY
      // qilib javob yozsa, javob talabaga TO'G'RIDAN-TO'G'RI yetadi.
      // Bu tuzatishdan oldin: hodim talabaga alohida yozishuv ochib,
      // uning username'ini qidirib topishga majbur edi.
      const helpKeyboard = { inline_keyboard: [[{ text: '💬 Javob yozish', callback_data: `replyhelp:${chatId}` }]] };
      const sentMsg = await sendMessage(DOCUMENT_GROUP_CHAT_ID, msg, helpKeyboard);

      if (sentMsg && sentMsg.result && sentMsg.result.message_id) {
        pendingHelpReplies.set(sentMsg.result.message_id, {
          studentChatId: chatId,
          contractId,
          fullName,
          answeredBy: null, // birinchi javob bergan hodim shu yerga yoziladi
          forceAcknowledgedBy: new Set(), // ogohlantirishni "tan olgan" hodimlar
        });
      }

      // Oldingi rejimga qaytarish (forma davom etsin)
      userStates.set(chatId, { ...session, mode: session.helpPrev || (session.row ? 'in_form' : 'awaiting_id') });
      await sendMessage(chatId, 'Savolingiz mas\'ul hodimimizga yuborildi. Tez orada siz bilan bog\'lanishadi.');
      return;
    }

    // --- FAQ tahrirlash oqimi (supervisor) ---
    if (session && session.mode === 'faq_add_question') {
      userStates.set(chatId, { ...session, mode: 'faq_add_answer', pendingQuestion: text });
      await sendMessage(chatId, 'Endi shu savolga JAVOBNI yozing:');
      return;
    }
    if (session && session.mode === 'faq_add_answer') {
      try {
        const faqs = await getFaqList();
        const nextNum = faqs.length + 1;
        const author = username ? `@${username}` : String(chatId);
        // A:№ B:SAVOL C:JAVOB D:KIM KIRITDI
        await appendRow(`${FAQ_SHEET}!A:D`, [nextNum, session.pendingQuestion, text, author]);
        userStates.set(chatId, { ...session, mode: null, pendingQuestion: null });
        await sendMessage(chatId, 'Yangi savol-javob qo\'shildi ✅', keyboardForUser(chatId));
      } catch (e) {
        console.error('FAQ qo\'shish xatosi:', e);
        await sendMessage(chatId, 'Saqlashda xatolik: ' + e.message);
      }
      return;
    }
    if (session && session.mode === 'faq_delete_number') {
      const idx = parseInt(text.trim(), 10);
      const faqs = await getFaqList();
      if (isNaN(idx) || idx < 1 || idx > faqs.length) {
        await sendMessage(chatId, `Noto'g'ri raqam. 1 dan ${faqs.length} gacha son kiriting.`);
        return;
      }
      try {
        const target = faqs[idx - 1];
        // Qatorni bo'shatamiz (o'chirish o'rniga tozalash — boshqa
        // qatorlar siljimasligi uchun xavfsizroq)
        for (const col of ['A', 'B', 'C', 'D']) {
          await updateCell(`${FAQ_SHEET}!${col}${target.row}`, '');
        }
        userStates.set(chatId, { ...session, mode: null });
        await sendMessage(chatId, `"${target.question}" o'chirildi ✅`, keyboardForUser(chatId));
      } catch (e) {
        console.error('FAQ o\'chirish xatosi:', e);
        await sendMessage(chatId, 'O\'chirishda xatolik: ' + e.message);
      }
      return;
    }

    // --- E'tiroz va shikoyat matni kutilmoqda ---
    if (session && session.mode === 'awaiting_complaint') {
      const complaintText = text;
      let contractId = session.contractId || '';
      let fullName = '';
      if (session.row) {
        try {
          const rowData = await getRowData(session.row);
          fullName = rowData.I || '';
        } catch (e) { /* jim */ }
      }

      // 1) Sheet'ga yozib qo'yamiz (tahlil uchun)
      // Ustunlar: A:№ B:DATE C:ID D:NAME E:USERNAME F:MATN
      try {
        const existing = await readSheetRange(`${COMPLAINTS_SHEET}!B2:B2000`) || [];
        const nextNum = existing.filter((r) => r && String(r[0] || '').trim()).length + 1;
        const now = new Date();
        const tashkent = new Date(now.getTime() + 5 * 3600000);
        const dateStr = tashkent.toISOString().slice(0, 16).replace('T', ' ');
        await appendRow(`${COMPLAINTS_SHEET}!A:F`, [
          nextNum, dateStr, contractId, fullName,
          username ? `@${username}` : String(chatId), complaintText,
        ]);
      } catch (e) {
        console.error('Shikoyat yozishda xato (sheet):', e);
      }

      // 2) Rahbariyatga darhol yuboramiz
      const notice = `📣 E'TIROZ / SHIKOYAT\n\n`
        + (contractId ? `Shartnoma: ${contractId}\n` : '')
        + (fullName ? `Ism: ${fullName}\n` : '')
        + `Telegram: @${username || 'yo\'q'}\n\n`
        + `Matn: ${complaintText}`;
      // 1-manzil: "BF Family" guruhidagi "E'tirozlar" topic'i
      if (COMPLAINT_GROUP_CHAT_ID) {
        await sendMessage(COMPLAINT_GROUP_CHAT_ID, notice, null,
          COMPLAINT_TOPIC_ID ? Number(COMPLAINT_TOPIC_ID) : undefined);
      }
      // 2-manzil: rahbariyat va supervisorlarga shaxsiy (zaxira)
      if (BOSS_CHAT_ID) await sendMessage(BOSS_CHAT_ID, notice);
      if (ADMIN_NOTIFY_CHAT_ID && String(ADMIN_NOTIFY_CHAT_ID) !== String(BOSS_CHAT_ID)) {
        await sendMessage(ADMIN_NOTIFY_CHAT_ID, notice);
      }
      // Supervisorlarga ham yuboriladi (ular mijoz bilan bevosita
      // ishlaydi, shuning uchun tezroq javob bera oladi)
      for (const supId of SUPERVISOR_CHAT_IDS) {
        if (String(supId) === String(BOSS_CHAT_ID)) continue;
        if (String(supId) === String(ADMIN_NOTIFY_CHAT_ID)) continue;
        await sendMessage(supId, notice);
      }

      userStates.set(chatId, { ...session, mode: session.complaintPrev || (session.row ? 'in_form' : 'awaiting_id') });
      await sendMessage(chatId,
        'Murojaatingiz qabul qilindi. Rahbariyatimizga yetkazildi — albatta ko\'rib chiqamiz.',
        keyboardForUser(chatId));
      return;
    }

    // --- E'lon: matn kutilmoqda ---
    if (session && session.mode === 'announce_awaiting_text') {
      session.announceText = text;
      session.mode = 'announce_awaiting_targets';
      userStates.set(chatId, session);
      await sendMessage(chatId,
        'Kimlarga yuborilsin?\n\n'
        + 'Barchaga yuborish uchun "ALL" deb yozing.\n'
        + 'Muayyan talabalarga yuborish uchun shartnoma ID\'larini vergul bilan ajratib yozing.\n\n'
        + 'Misol: N021, L272');
      return;
    }

    // --- E'lon: qabul qiluvchilar kutilmoqda ---
    if (session && session.mode === 'announce_awaiting_targets') {
      const targetText = text.trim();
      userStates.set(chatId, { ...session, mode: null });
      await sendMessage(chatId, 'E\'lon yuborilmoqda...');

      try {
        let chatIds = [];
        if (targetText.toUpperCase() === 'ALL') {
          const rows = await readSheetRange(`${DB_SHEET}!A2:AR3000`) || [];
          chatIds = rows
            .filter((r) => r && String(r[DB_COL.CHAT_ID] || '').trim())
            .map((r) => String(r[DB_COL.CHAT_ID]).trim());
        } else {
          const ids = targetText.split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
          for (const id of ids) {
            const cid = await findStudentChatId(id);
            if (cid) chatIds.push(cid);
          }
        }

        chatIds = Array.from(new Set(chatIds)); // takrorlanmasin
        let sent = 0;
        for (const cid of chatIds) {
          await sendMessage(cid, `📢 E'LON\n\n${session.announceText}`);
          sent++;
        }
        await sendMessage(chatId, `E'lon ${sent} ta talabaga yuborildi.`, keyboardForUser(chatId));
      } catch (e) {
        console.error('E\'lon yuborishda xato:', e);
        await sendMessage(chatId, 'Xatolik: ' + e.message);
      }
      return;
    }

    // --- Namuna sozlash: talab matni kutilmoqda ---
    if (session && session.mode === 'sample_awaiting_desc') {
      session.sampleDesc = text;
      session.mode = 'sample_awaiting_photo';
      userStates.set(chatId, session);
      await sendMessage(chatId,
        'Talablar saqlandi.\n\nEndi NAMUNA rasmini yuboring (talaba shu rasmni ko\'radi), '
        + 'yoki rasmsiz saqlash uchun tugmani bosing.',
        { inline_keyboard: [[{ text: 'Rasmsiz saqlash ➡️', callback_data: 'smplsave:nofile' }]] });
      return;
    }

    // --- Namuna sozlash: rasm kutilmoqda ---
    if (session && session.mode === 'sample_awaiting_photo' && (message.photo || message.document)) {
      let fid, ftype;
      if (message.document) { fid = message.document.file_id; ftype = 'document'; }
      else { fid = message.photo[message.photo.length - 1].file_id; ftype = 'photo'; }
      await saveDocSample(chatId, session, fid, ftype);
      return;
    }

    // --- Forma savoli namunasi: rasm kelmoqda ---
    if (session && session.mode === 'stepsample_awaiting_photo' && (message.photo || message.document)) {
      let fid, ftype;
      if (message.document) { fid = message.document.file_id; ftype = 'document'; }
      else { fid = message.photo[message.photo.length - 1].file_id; ftype = 'photo'; }
      try {
        await saveFormSample(session.stepSampleKey, fid, ftype);
        const stepDef = STUDENT_STEPS[session.stepSampleKey];
        await sendMessage(chatId,
          `"${stepDef ? stepDef.label : session.stepSampleKey}" savoli uchun namuna saqlandi ✅\n\n`
          + 'Endi talabalar shu savolga yetganda avval ushbu rasmni ko\'radi.',
          keyboardForUser(chatId));
      } catch (e) {
        console.error('saveFormSample xatosi:', e);
        await sendMessage(chatId, 'Saqlashda xatolik: ' + e.message);
      }
      userStates.set(chatId, { ...session, mode: null, stepSampleKey: null });
      return;
    }

    // --- ADMIN: hujjat qaytarish sababi kutilmoqda ---
    if (session && session.mode === 'admin_return_awaiting_reason') {
      session.returnReason = text;
      session.mode = 'admin_return_awaiting_sample';
      userStates.set(chatId, session);
      await sendMessage(chatId,
        'Sabab qabul qilindi.\n\nEndi NAMUNA rasm yuborishingiz mumkin '
        + '(talabaga to\'g\'ri ko\'rinishni ko\'rsatish uchun), yoki namunasiz '
        + 'yuborish uchun "Namunasiz yuborish" tugmasini bosing.',
        { inline_keyboard: [[{ text: 'Namunasiz yuborish ➡️', callback_data: 'adret:nosample' }]] });
      return;
    }

    // --- ADMIN: qaytarish uchun namuna rasm kutilmoqda ---
    if (session && session.mode === 'admin_return_awaiting_sample'
        && (message.photo || message.document)) {
      let fid, ftype;
      if (message.document) { fid = message.document.file_id; ftype = 'document'; }
      else { fid = message.photo[message.photo.length - 1].file_id; ftype = 'photo'; }
      await finalizeDocReturn(chatId, session, fid, ftype);
      return;
    }

    // --- Admin oqimi: viza bosqichi uchun shartnoma ID(lar) kutilmoqda ---
    if (session && session.mode === 'admin_visa_awaiting_id') {
      userStates.delete(chatId);
      const ids = text.split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
      const results = [];

      for (const id of ids) {
        const rowNum = await findRowByContractId(id);
        if (!rowNum) { results.push(`${id} — topilmadi`); continue; }

        const rowData = await getRowData(rowNum);
        const currentMissing = getMissingDocs(rowData.AR, rowData.AJ, rowData.AM);
        const newMissing = Array.from(new Set([...currentMissing, ...VISA_STAGE_DOCS]));
        await updateCell(`${DRAFT_SHEET}!AR${rowNum}`, newMissing.join(', '));
        await updateCell(`${DRAFT_SHEET}!B${rowNum}`, 'VIZA BOSQICHI');

        const studentChatId = rowData[TELEGRAM_CHAT_ID_COLUMN];
        if (studentChatId) {
          await sendMessage(studentChatId,
            'Tabriklaymiz! Siz viza olish bosqichiga o\'tdingiz.\n\n' +
            'Endi quyidagi hujjatlarni taqdim qilishingiz kerak:\n' +
            '• KDB\n• Ota-ona Bank statement (Elchixona uchun)\n\n' +
            'Hujjatlarni yuborish uchun quyidagi tugmalardan foydalaning.',
            buildDocumentMenuKeyboard(newMissing));
          results.push(`${id} — bajarildi, talabaga xabar berildi`);
        } else {
          results.push(`${id} — bajarildi, lekin talaba bot bilan bog'lanmagan`);
        }
      }

      await sendMessage(chatId, 'Natija:\n\n' + results.join('\n'));
      return;
    }

    if (session && session.mode === 'admin_get_docs_awaiting_id') {
      const docs = await getDocumentsForContract(text);
      userStates.delete(chatId);
      if (docs.length === 0) {
        await sendMessage(chatId, `Shartnoma ${text.toUpperCase()} uchun hech qanday hujjat topilmadi.`);
        return;
      }
      const normalizedId = text.trim().toUpperCase();
      await sendMessage(chatId, `${docs.length} ta hujjat topildi, yuborilmoqda...`);
      for (const doc of docs) {
        await sendFileTo(chatId, null, doc.fileType, doc.fileId, `${normalizedId}_${doc.docCode}`);
      }
      return;
    }

    if (session && session.mode === 'admin_return_awaiting_id') {
      const rowNum = await findRowByContractId(text);
      if (!rowNum) {
        await sendMessage(chatId,
          `"${text.trim()}" — bunday shartnoma DRAFT sahifasida topilmadi.\n\n`
          + 'Tekshiring:\n'
          + '• Shartnoma raqami DRAFT sahifasining D ustunida borligini\n'
          + '• Katta/kichik harf muammo emas, lekin belgilar (chiziqcha, bo\'sh joy) aniq mos kelishi kerak\n'
          + '• Agar bu talaba allaqachon DB\'ga ko\'chirilgan bo\'lsa, DRAFT\'da qatori qolmagan bo\'lishi mumkin\n\n'
          + 'Qayta kiriting:');
        return;
      }
      userStates.set(chatId, { mode: 'admin_return_selecting_docs', row: rowNum, contractId: text.trim().toUpperCase(), selectedCodes: [] });
      await sendMessage(chatId, 'Qaysi hujjat(lar) qayta so\'ralsin? Tanlang (bir nechtasini belgilash mumkin):', buildAdminDocSelectKeyboard([]));
      return;
    }

    if (!session) {
      await sendMessage(chatId, 'Sessiya topilmadi. Iltimos /start bosing.');
      return;
    }

    // XAVFSIZLIK TO'SIG'I: ba'zi rejimlar (in_form, awaiting_phone_verify,
    // hujjat yuklash) session.row borligiga tayanadi — getRowData shu
    // qiymat asosida Sheet qatorini o'qiydi. Agar negadir row yo'qolgan
    // bo'lsa (masalan xotiradagi sessiya qisman holatda qolib ketgan
    // bo'lsa), "getRowData: yaroqsiz rowNum qiymati (undefined)" turidagi
    // tushunarsiz xato o'rniga — avval Sheet'dan tiklashga urinamiz,
    // bo'lmasa foydalanuvchini xavfsiz holatga (shartnoma ID so'rash)
    // qaytaramiz.
    const ROW_REQUIRED_MODES = new Set(['in_form', 'awaiting_phone_verify', 'awaiting_document', 'awaiting_document_confirm']);
    if (ROW_REQUIRED_MODES.has(session.mode) && !session.row) {
      console.error(`Sessiya qatorsiz holatda (chat ${chatId}, mode: ${session.mode}) — tiklanmoqda.`);
      const restored = await getOrRestoreSession(chatId);
      if (restored && restored.row) {
        session.row = restored.row;
        session.contractId = session.contractId || restored.contractId;
      } else {
        userStates.set(chatId, { mode: 'awaiting_id' });
        await sendMessage(chatId, 'Sessiyangiz topilmadi. Iltimos, shartnoma raqamingizni qaytadan kiriting:');
        return;
      }
    }

    // --- Video tasdiqlash bosqichlarida talaba matn yozsa —
    // tugmani bosishini eslatamiz (video hali to'liq ko'rilmagan) ---
    if (session.mode === 'awaiting_onboarding_ack' || session.mode === 'awaiting_guide_ack') {
      await sendMessage(chatId, 'Iltimos, avval videoni to\'liq ko\'rib chiqib, "✅ Videoni ko\'rib chiqdim" tugmasini bosing.');
      return;
    }
    if (session.mode === 'awaiting_ready_ack') {
      await sendMessage(chatId, 'Iltimos, "Tayyorman" tugmasini bosing.');
      return;
    }
    if (session.mode === 'awaiting_docs_video_ack') {
      await sendMessage(chatId, 'Iltimos, avval videoni to\'liq ko\'rib chiqib, "✅ Videoni ko\'rib chiqdim" tugmasini bosing.');
      return;
    }

    // --- Shartnoma ID tekshiruvi + XAVFSIZLIK NAZORATI ---
    if (session.mode === 'awaiting_id') {
      const rowNum = await findRowByContractId(text);
      if (!rowNum) {
        await sendMessage(chatId, 'Bunday shartnoma raqami topilmadi. Qayta kiriting yoki administratorga murojaat qiling.');
        return;
      }
      const rowData = await getRowData(rowNum);

      // XAVFSIZLIK: agar bu qator allaqachon boshqa Telegram username
      // tomonidan "egallangan" bo'lsa (U ustuni to'ldirilgan va hozirgi
      // username bilan mos kelmasa) — telefon raqami oxirgi 4 raqami
      // orqali tasdiqlash talab qilinadi. Yangi/bo'sh qator uchun
      // (hali hech kim kirmagan) tekshiruv shart emas — sizib chiqadigan
      // ma'lumot hali yo'q.
      if (rowData.Y && rowData.Y !== username) {
        userStates.set(chatId, {
          mode: 'awaiting_phone_verify',
          row: rowNum,
          contractId: text.trim().toUpperCase(),
          pendingUsername: username,
        });
        await sendMessage(chatId, 'Xavfsizlik uchun, ushbu shartnomada ro\'yxatdan o\'tgan telefon raqamining OXIRGI 4 ta raqamini kiriting:');
        return;
      }

      if (!rowData.Y && username) {
        await updateCell(`${DRAFT_SHEET}!Y${rowNum}`, username);
        await updateCell(`${DRAFT_SHEET}!${TELEGRAM_CHAT_ID_COLUMN}${rowNum}`, String(chatId));
      }

      const stepKey = findResumeStep(rowData);
      const contractIdUpper = text.trim().toUpperCase();

      // BIRINCHI marta kirgan talaba — avval ikkita video (tanishtiruv
      // + qo'llanma) ko'rsatiladi, har biridan keyin talaba "ko'rib
      // chiqdim" deb tasdiqlashi kerak. Forma savollari FAQAT ikkala
      // video ham tasdiqlangandan keyin boshlanadi.
      if (stepKey === FIRST_STEP) {
        userStates.set(chatId, {
          mode: 'awaiting_onboarding_ack',
          row: rowNum, contractId: contractIdUpper, stepKey, editing: false,
        });
        await sendMessage(chatId, 'Siz bizning kompaniyamiz bilan keyingi bosqichga o\'tganingiz bilan tabriklayman! 🎉');
        await sendVideoWithButton(chatId, WELCOME_VIDEO_FILE_ID, 'Videoni to\'liq ko\'rib chiqing!',
          '✅ Videoni ko\'rib chiqdim', 'onboardingack:seen');
        return;
      }

      // QAYTGAN talaba (forma allaqachon boshlangan) — video ko'rsatilmaydi,
      // to'g'ridan-to'g'ri davom etadi.
      userStates.set(chatId, { mode: 'in_form', row: rowNum, contractId: contractIdUpper, editing: false });
      await sendMessage(chatId,
        'Shartnomangiz muvaffaqiyatli tasdiqlandi. Endi esa hujjatlaringiz bo‘yicha '
        + 'ma’lumotlarni kiritish va keyingi jarayonlarni boshlashga kirishamiz. 📑\n\n'
        + 'Keyingi bosqichlarda taqdim qiladigan ma\'lumotlaringiz va hujjatlaringiz '
        + 'universitetga topshirish bosqichi va elchixonadan viza olish bosqichlarida '
        + 'foydalaniladi, shuning uchun ma\'lumotlaringizni to\'g\'ri taqdim qilishingiz '
        + 'muhim ahamiyat kasb etadi.\n\n'
        + 'ESLATMA: Noto\'g\'ri taqdim qilgan ma\'lumotlar salbiy natijalarga olib kelishi '
        + 'mumkin. Iltimos e\'tiborli bo\'ling❗️',
        keyboardForUser(chatId));
      await renderStep(chatId, rowNum, stepKey, {});
      return;
    }

    // --- Telefon raqami oxirgi 4 raqami orqali tasdiqlash ---
    if (session.mode === 'awaiting_phone_verify') {
      const rowData = await getRowData(session.row);
      const storedPhone = String(rowData.U || '').trim();
      const enteredLast4 = text.replace(/\D/g, '').slice(-4);
      const storedLast4 = storedPhone.slice(-4);

      if (!storedPhone || enteredLast4.length !== 4 || enteredLast4 !== storedLast4) {
        await sendMessage(chatId, 'Ma\'lumotlar mos kelmadi. Bu shartnoma raqami sizga tegishli emas yoki xato kiritildi. Administratorga murojaat qiling.');
        userStates.delete(chatId);
        return;
      }

      // Tasdiqlandi — username yangilanadi (masalan talaba yangi
      // qurilma/akkaunt ishlatayotgan bo'lishi mumkin)
      await updateCell(`${DRAFT_SHEET}!Y${session.row}`, session.pendingUsername);
      await updateCell(`${DRAFT_SHEET}!${TELEGRAM_CHAT_ID_COLUMN}${session.row}`, String(chatId));
      const stepKey = findResumeStep(rowData);
      userStates.set(chatId, { mode: 'in_form', row: session.row, contractId: session.contractId, editing: false });
      await sendMessage(chatId, 'Tasdiqlandi. Davom etamiz.');
      await renderStep(chatId, session.row, stepKey, {});
      return;
    }

    // --- Hujjatlar buyrug'i ---
    if (text === '/hujjatlar' && session.mode === 'in_form') {
      const rowData = await getRowData(session.row);
      const missing = getMissingDocs(rowData.AR, rowData.AJ, rowData.AM);
      await sendMessage(chatId, buildMissingDocsText(missing), buildDocumentMenuKeyboard(missing));
      return;
    }

    // --- Fayl yuborilganda (hujjat rejimida) ---
    // MUHIM: fayl DARHOL qabul qilinmaydi — avval talabaga "shu faylni
    // [hujjat nomi] sifatida yubordingiz, to'g'rimi?" deb tasdiqlash
    // so'raladi (fayl namunasini qaytarib ko'rsatib). Shunda talaba
    // noto'g'ri tugma bosib, boshqa hujjat yuborib qo'yган bo'lsa,
    // ADMIN ARALASHUVISIZ, DARHOL o'zi tuzata oladi.
    if ((message.document || message.photo) && session.mode === 'awaiting_document') {
      let fileId, fileType;
      if (message.document) { fileId = message.document.file_id; fileType = 'document'; }
      else { const photos = message.photo; fileId = photos[photos.length - 1].file_id; fileType = 'photo'; }

      const doc = DOCUMENT_TYPES.find((d) => d.code === session.docCode);
      const label = doc ? doc.label : session.docCode;

      session.mode = 'awaiting_document_confirm';
      session.pendingFile = { fileId, fileType };
      userStates.set(chatId, session);

      const method = fileType === 'document' ? 'sendDocument' : 'sendPhoto';
      const field = fileType === 'document' ? 'document' : 'photo';
      await telegramApi(method, {
        chat_id: chatId, [field]: fileId,
        caption: `Siz shu faylni "${label}" sifatida yubordingiz.\n\nTo'g'rimi?`,
        reply_markup: {
          inline_keyboard: [[
            { text: '✅ Ha, to\'g\'ri', callback_data: 'docconfirm:yes' },
            { text: '❌ Yo\'q, xato yubordim', callback_data: 'docconfirm:no' },
          ]],
        },
      });
      return;
    }

    // --- Oddiy matn javobi (forma bosqichida) ---
    if (session.mode === 'in_form' && text) {
      const rowData = await verifySessionRow(session, await getRowData(session.row));
      if (!rowData) {
        userStates.set(chatId, { mode: 'awaiting_id' });
        await sendMessage(chatId, 'Ma\'lumotlaringiz topilmadi. Iltimos, shartnoma raqamingizni qaytadan kiriting:');
        return;
      }
      userStates.set(chatId, session);
      const currentStepKey = rowData[CURRENT_STEP_COLUMN] || FIRST_STEP;
      const step = STUDENT_STEPS[currentStepKey];

      if (isTerminalStepKey(currentStepKey)) {
        await writeCurrentStep(session.row, 'confirm');
        await renderStep(chatId, session.row, 'confirm', {});
        return;
      }

      if (!step) {
        warnUnknownStep(currentStepKey, session.row, 'processUpdate:in_form matn');
        await writeCurrentStep(session.row, FIRST_STEP);
        await sendMessage(chatId, 'Kechirasiz, texnik nosozlik tufayli qaytadan boshlashga to\'g\'ri keldi.');
        await renderStep(chatId, session.row, FIRST_STEP, {}, false);
        return;
      }

      if (step.type === 'text') {
        await handleStepAnswer(chatId, session.row, currentStepKey, text, session);
      } else if (step.type === 'buttons_then_text' && session.awaitingFollowUp) {
        await handleStepAnswer(chatId, session.row, currentStepKey, text, session);
        session.awaitingFollowUp = false;
      } else {
        await sendMessage(chatId, 'Iltimos, tugmalardan birini tanlang.');
      }
      return;
    }

    return;
  } catch (err) {
    console.error('processUpdate xatosi:', err && err.stack ? err.stack : err);
    // MUHIM: xato yashirilmaydi — talabaga ko'rinadigan javob beriladi,
    // aks holda u botni "javob bermayapti" deb his qiladi.
    try {
      const cid = body.message && body.message.chat && body.message.chat.id;
      if (cid) {
        await sendMessage(cid, 'Kechirasiz, texnik xatolik yuz berdi. Iltimos, qayta urinib ko\'ring yoki /yordam orqali murojaat qiling.');
      }
    } catch (e2) { /* jim */ }
    if (ADMIN_NOTIFY_CHAT_ID) {
      try {
        const m0 = body.message || {};
        const where = String((err && err.stack) || '').split('\n').slice(1, 4).map((l) => l.trim()).join('\n');
        await sendMessage(ADMIN_NOTIFY_CHAT_ID,
          `⚠️ BOT XATOSI (message)\nChat: ${m0.chat && m0.chat.id}\nMatn: ${String(m0.text || (m0.document ? '[fayl]' : m0.photo ? '[rasm]' : '')).slice(0, 80)}\n\n${(err && err.message) || err}\n\n${where}`);
      } catch (e3) { /* jim */ }
    }
  }
}


/**
 * DOC_SAMPLES sahifasiga hujjat talablari va namunasini saqlaydi.
 * Mavjud yozuv bo'lsa yangilanadi, bo'lmasa yangi qator qo'shiladi.
 */
async function saveDocSample(chatId, session, fileId, fileType) {
  try {
    const code = String(session.sampleCode).toUpperCase();
    const samples = await getDocSamples();
    const existing = samples[code];

    if (existing) {
      await updateCell(`${DOC_SAMPLES_SHEET}!B${existing.row}`, session.sampleDesc);
      if (fileId) {
        await updateCell(`${DOC_SAMPLES_SHEET}!C${existing.row}`, fileId);
        await updateCell(`${DOC_SAMPLES_SHEET}!D${existing.row}`, fileType);
      }
    } else {
      await appendRow(`${DOC_SAMPLES_SHEET}!A:D`, [
        code, session.sampleDesc, fileId || '', fileType || '',
      ]);
    }

    const doc = DOCUMENT_TYPES.find((d) => d.code === session.sampleCode);
    await sendMessage(chatId,
      `"${doc ? doc.label : code}" uchun talablar${fileId ? ' va namuna' : ''} saqlandi ✅\n\n`
      + 'Endi talabalar shu hujjatni yuborishdan oldin buni ko\'radi.',
      keyboardForUser(chatId));
  } catch (e) {
    console.error('saveDocSample xatosi:', e);
    await sendMessage(chatId, 'Saqlashda xatolik: ' + e.message);
  }
  const s = userStates.get(chatId) || {};
  userStates.set(chatId, { ...s, mode: null, sampleCode: null, sampleDesc: null });
}

/**
 * Hujjat qaytarish jarayonini yakunlaydi: ro'yxatni yangilaydi va
 * talabaga SABAB + (ixtiyoriy) NAMUNA bilan birga xabar yuboradi.
 */
async function finalizeDocReturn(adminChatId, session, sampleFileId, sampleFileType) {
  try {
    const rowData = await getRowData(session.row);
    const currentMissing = getMissingDocs(rowData.AR, rowData.AJ, rowData.AM);
    const newMissing = Array.from(new Set([...currentMissing, ...session.selectedCodes]));
    await updateCell(`${DRAFT_SHEET}!AR${session.row}`, newMissing.join(', '));
    await updateCell(`${DRAFT_SHEET}!B${session.row}`, 'MA\'LUMOT TASDIQLANDI');

    const studentChatId = rowData[TELEGRAM_CHAT_ID_COLUMN];
    if (studentChatId) {
      const labels = session.selectedCodes.map((code) => {
        const doc = DOCUMENT_TYPES.find((d) => d.code === code);
        return `• ${doc ? doc.label : code}`;
      }).join('\n');

      let msg = `⚠️ HUJJAT QAYTA SO'RALMOQDA\n\n`
        + `Quyidagi hujjat(lar) qabul qilinmadi:\n${labels}\n\n`
        + `SABABI:\n${session.returnReason}\n\n`;

      if (sampleFileId) {
        msg += 'Pastda to\'g\'ri namunani ko\'rasiz. Shu ko\'rinishda qayta yuboring.';
      } else {
        msg += 'Iltimos, yuqoridagi ko\'rsatmaga amal qilib qayta yuboring.';
      }

      await sendMessage(studentChatId, msg);

      if (sampleFileId) {
        const method = sampleFileType === 'document' ? 'sendDocument' : 'sendPhoto';
        const field = sampleFileType === 'document' ? 'document' : 'photo';
        await telegramApi(method, {
          chat_id: studentChatId, [field]: sampleFileId,
          caption: 'NAMUNA — shu ko\'rinishda yuboring',
        });
      }

      await sendMessage(studentChatId, 'Hujjatni qayta yuborish uchun tugmani bosing:',
        buildDocumentMenuKeyboard(newMissing));
    }

    await sendMessage(adminChatId,
      `Shartnoma ${session.contractId} uchun ${session.selectedCodes.length} ta hujjat qaytarildi.\n`
      + `Talabaga sabab${sampleFileId ? ' va namuna' : ''} bilan xabar berildi.`,
      keyboardForUser(adminChatId));
  } catch (e) {
    console.error('finalizeDocReturn xatosi:', e);
    await sendMessage(adminChatId, 'Xatolik: ' + e.message);
  }
  userStates.delete(adminChatId);
}

// =====================================================================
// GURUH OQIMI — hodim "/hujjat" buyrug'i orqali talaba hujjatlarini
// qayta so'raydi. Reply-based: bot o'z xabariga REPLY qilingan javobni
// kutadi — bu Telegram'ning privacy mode cheklovidan mustaqil ishlaydi.
// =====================================================================

async function handleGroupMessage(message) {
  const chatId = message.chat.id;
  const rawText = (message.text || '').trim();
  const threadId = message.message_thread_id;
  const userId = message.from ? message.from.id : null;
  const username = message.from ? (message.from.username || '') : '';
  // Guruh egasi/admini "anonim" yozsa, Telegram haqiqiy ID o'rniga guruhning
  // o'zini (sender_chat) yuboradi. Anonim yozish faqat guruh adminlariga
  // ruxsat etilgani uchun bunday xabar egasi hodim deb hisoblanadi.
  const isAnonAdmin = !!(message.sender_chat && String(message.sender_chat.id) === String(chatId));
  const staffSender = isAnonAdmin || canViewStudent(userId);
  const fullStaffSender = isAnonAdmin || !!(userId && (isAdmin(userId) || isBoss(userId) || isSupervisor(userId)));

  // Diagnostika: guruhdan kelgan har bir buyruq logga yoziladi. Agar
  // buyruq yozilgan-u, bu qator logda bo'lmasa — Telegram xabarni botga
  // umuman yetkazmagan (BotFather'dagi privacy mode).
  if (rawText.startsWith('/')) console.log(`Guruh buyrug'i: chat ${chatId}, user ${userId}, "${rawText.slice(0, 40)}"`);

  // Guruhda buyruq "@bot_nomi" bilan kelishi mumkin — uni ajratamiz
  const text = rawText.split('@')[0].trim();

  // ---- YORDAM SO'ROVIGA JAVOB: hodim tugma bosgan xabarga REPLY
  // qilsa, javob talabaga to'g'ridan-to'g'ri yetkaziladi. ----
  if (message.reply_to_message && pendingHelpReplies.has(message.reply_to_message.message_id) && rawText) {
    const helpInfo = pendingHelpReplies.get(message.reply_to_message.message_id);
    const staffLabel = username ? `@${username}` : (message.from ? message.from.first_name : 'Xodim');

    // MUHIM: bu tekshiruv tugma orqali kirilganmi yoki to'g'ridan-to'g'ri
    // xabarga REPLY qilinganmi — farqi yo'q, har ikkala holatda ham
    // ishlaydi. Aks holda hodim tugmani chetlab o'tib, ogohlantirishsiz
    // javob yozib qo'yishi mumkin edi.
    const alreadyAnswered = helpInfo.answeredBy && helpInfo.answeredBy !== staffLabel;
    const acknowledged = helpInfo.forceAcknowledgedBy.has(staffLabel);

    if (alreadyAnswered && !acknowledged) {
      await sendMessage(chatId,
        `⚠️ ${staffLabel}, bu yordam talabi bo'yicha ${helpInfo.answeredBy} allaqachon ko'mak bergan!\n\n`
        + 'Agar baribir qo\'shimcha javob yozmoqchi bo\'lsangiz, tugmani bosing, keyin ASL XABARGA qayta REPLY qiling:',
        { inline_keyboard: [[{ text: 'Ogohlantirildim, baribir yozaman', callback_data: `replyhelp_force:${message.reply_to_message.message_id}` }]] },
        threadId);
      return;
    }

    await sendMessage(helpInfo.studentChatId,
      `💬 Sizning savolingizga javob:\n\n${rawText}\n\n— Bright Future jamoasi`);

    // Birinchi javob berilgan hodimni eslab qolamiz — boshqa hodim
    // shu so'rovga javob yozmoqchi bo'lsa, ogohlantiriladi.
    if (!helpInfo.answeredBy) helpInfo.answeredBy = staffLabel;
    pendingHelpReplies.set(message.reply_to_message.message_id, helpInfo);

    await sendMessage(chatId, `✅ Javob talabaga (${helpInfo.contractId || helpInfo.studentChatId}) yuborildi. (${staffLabel})`, null, threadId);
    return;
  }

  // ---- Hujjat so'rash (guruhga xos, reply asosida) ----
  if (text === '/menu') {
    await sendMessage(chatId, 'Hodimlar uchun funksiyalar:', {
      inline_keyboard: [[{ text: '📄 Hujjat so\'rash', callback_data: 'groupmenu:hujjat' }]],
    }, threadId);
    return;
  }

  if (text === '/hujjat') {
    const result = await sendMessage(chatId, 'Qaysi talabaning hujjatlari kerak? Shartnoma raqamini SHU XABARGA REPLY qilib yozing.', null, threadId);
    if (result && result.result && result.result.message_id) {
      pendingGroupRequests.set(result.result.message_id, { chatId, threadId, type: 'hujjat' });
    }
    return;
  }

  // --- /talaba ID | /talaba Familiya | /ID — guruhda ham ishlaydi,
  // faqat hodimlar (ruxsat yuboruvchining shaxsiy ID'si bo'yicha) ---
  {
    const cmd = rawText.replace(/^(\/[\w-]+)@\w+/, '$1');
    const mTalaba = cmd.match(/^\/(talaba|info)(?:\s+([\s\S]+))?$/i);
    const mDirect = cmd.match(/^\/((?=[A-Za-z0-9-]*\d)[A-Za-z0-9]{2,12}(?:-[A-Za-z0-9]{1,12})?)(?:\s+profile)?$/i);
    if (mTalaba || mDirect) {
      if (!staffSender) {
        await sendMessage(chatId, denyText(userId, isAnonAdmin), null, threadId);
        return;
      }
      const query = mDirect ? mDirect[1] : (mTalaba[2] || '').trim();
      if (!query) {
        const result = await sendMessage(chatId, 'Qaysi talaba? Shartnoma ID yoki familiyani SHU XABARGA REPLY qilib yozing.', null, threadId);
        if (result && result.result && result.result.message_id) {
          pendingGroupRequests.set(result.result.message_id, { chatId, threadId, type: 'talaba' });
        }
        return;
      }
      await handleStudentLookup(chatId, query, threadId, userId);
      return;
    }
  }

  // --- /profil [ID] [yubor] — guruhda ham ishlaydi (faqat hodimlar).
  // ID yozilmasa — bot so'raydi, hodim shu xabarga REPLY qilib yozadi. ---
  {
    const cmd = rawText.replace(/^(\/[\w-]+)@\w+/, '$1');
    if (/^\/profil(\s|$)/i.test(cmd)) {
      if (!staffSender) {
        await sendMessage(chatId, denyText(userId, isAnonAdmin), null, threadId);
        return;
      }
      const arg = cmd.replace(/^\/profil/i, '').trim();
      if (!arg) {
        const result = await sendMessage(chatId, 'Qaysi talabaning PDF hisoboti kerak? Shartnoma raqamini SHU XABARGA REPLY qilib yozing.', null, threadId);
        if (result && result.result && result.result.message_id) {
          pendingGroupRequests.set(result.result.message_id, { chatId, threadId, type: 'profil' });
        }
        return;
      }
      await runProfilCommand(chatId, arg, threadId, userId, fullStaffSender);
      return;
    }
  }

  // --- /arxiv: talabaning to'liq ZIP hujjatlar arxivini olib berish ---
  // (faqat hodimlar — bu nozik, to'liq hujjatlar to'plami)
  if (text === '/arxiv') {
    if (!fullStaffSender) {
      await sendMessage(chatId, denyText(userId, isAnonAdmin), null, threadId);
      return;
    }
    const result = await sendMessage(chatId, 'Qaysi talabaning to\'liq ZIP arxivi kerak? Shartnoma raqamini SHU XABARGA REPLY qilib yozing.', null, threadId);
    if (result && result.result && result.result.message_id) {
      pendingGroupRequests.set(result.result.message_id, { chatId, threadId, type: 'arxiv' });
    }
    return;
  }

  // Reply orqali javob keldi
  if (message.reply_to_message && pendingGroupRequests.has(message.reply_to_message.message_id)) {
    const { chatId: reqChatId, threadId: reqThreadId, type } = pendingGroupRequests.get(message.reply_to_message.message_id);
    pendingGroupRequests.delete(message.reply_to_message.message_id);

    const contractId = text.trim().toUpperCase();

    if (type === 'profil') {
      if (!staffSender) {
        await sendMessage(reqChatId, denyText(userId, isAnonAdmin), null, reqThreadId);
        return;
      }
      await runProfilCommand(reqChatId, rawText, reqThreadId, userId, fullStaffSender);
      return;
    }

    if (type === 'talaba') {
      if (!staffSender) {
        await sendMessage(reqChatId, denyText(userId, isAnonAdmin), null, reqThreadId);
        return;
      }
      await handleStudentLookup(reqChatId, rawText, reqThreadId, userId);
      return;
    }

    if (type === 'arxiv') {
      const archive = await findZipArchiveRow(contractId);
      if (!archive) {
        await sendMessage(reqChatId, `"${contractId}" uchun ZIP arxiv topilmadi. Hali yuklanmagan bo'lishi mumkin.`, null, reqThreadId);
        return;
      }
      await telegramApi('sendDocument', {
        chat_id: reqChatId, message_thread_id: reqThreadId,
        document: archive.fileId, caption: `📦 ${contractId} — to'liq hujjatlar arxivi`,
      });
      return;
    }

    const docs = await getDocumentsForContract(contractId);

    if (docs.length === 0) {
      await sendMessage(reqChatId, `Shartnoma ${contractId} uchun hech qanday hujjat topilmadi.`, null, reqThreadId);
      return;
    }

    await sendMessage(reqChatId, `Shartnoma ${contractId} uchun ${docs.length} ta hujjat topildi, yuborilmoqda...`, null, reqThreadId);
    for (const doc of docs) {
      await sendFileTo(reqChatId, reqThreadId, doc.fileType, doc.fileId, `${contractId}_${doc.docCode}`);
    }
    return;
  }

  // ---- Umumiy (hammaga ochiq) ma'lumot buyruqlari ----
  // Guruhda ham ishlaydi, javob shu topic'ga qaytadi.
  if (text === '/savollar' || text === '/faq') {
    const faqs = await getFaqList();
    if (faqs.length === 0) {
      await sendMessage(chatId, 'Hozircha savol-javob ro\'yxati bo\'sh.', null, threadId);
      return;
    }
    await sendMessage(chatId, 'Ko\'p so\'raladigan savollar:', buildFaqKeyboard(faqs), threadId);
    return;
  }

  if (text === '/filiallar') {
    const branches = await getBranches();
    if (branches.length === 0) {
      await sendMessage(chatId, 'Filiallar ro\'yxati kiritilmagan.', null, threadId);
      return;
    }
    await sendMessage(chatId, 'Filiallarimiz:', buildBranchesKeyboard(branches), threadId);
    return;
  }

  if (text === '/aloqa') {
    const contacts = await getContacts();
    if (contacts.length === 0) {
      await sendMessage(chatId, 'Aloqa ma\'lumotlari kiritilmagan.', null, threadId);
      return;
    }
    await sendMessage(chatId, 'Kimga bog\'lanmoqchisiz?', buildContactsKeyboard(contacts), threadId);
    return;
  }

  // ---- Ruxsat talab qiladigan buyruqlar ----
  // MUHIM: guruhda chat_id — GURUHNIKI, shuning uchun ruxsat
  // xabar YUBORUVCHIning shaxsiy ID'si (message.from.id) bo'yicha
  // tekshiriladi. Avval bu qilinmagani sabab guruhda hech bir
  // buyruq ishlamas edi.
  const senderIsStaff = fullStaffSender;

  const STAFF_COMMANDS = ['/hisobot', '/xulosa', '/qaytar', '/viza', '/namuna', '/elon'];
  if (STAFF_COMMANDS.includes(text)) {
    if (!senderIsStaff) {
      await sendMessage(chatId, denyText(userId, isAnonAdmin), null, threadId);
      return;
    }

    // Hisobot va xulosa — natijani GURUHGA yuboramiz
    if (text === '/hisobot') {
      await sendMessage(chatId, 'Hisobot tayyorlanmoqda...', null, threadId);
      try {
        const parts = await buildBossReport();
        for (const p of parts) await sendMessage(chatId, p, null, threadId);
      } catch (e) {
        await sendMessage(chatId, 'Xatolik: ' + e.message, null, threadId);
      }
      return;
    }

    if (text === '/xulosa') {
      await sendMessage(chatId, 'Xulosa tayyorlanmoqda...', null, threadId);
      try {
        const sum = await buildDailySummary();
        if (sum.length <= 4000) await sendMessage(chatId, sum, null, threadId);
        else for (let i = 0; i < sum.length; i += 4000) await sendMessage(chatId, sum.slice(i, i + 4000), null, threadId);
      } catch (e) {
        await sendMessage(chatId, 'Xatolik: ' + e.message, null, threadId);
      }
      return;
    }

    // Ko'p bosqichli buyruqlar (qaytar/viza/namuna/elon) guruhda emas,
    // SHAXSIY chatda bajariladi — chunki ular sessiya talab qiladi va
    // guruhda bir nechta hodim bir vaqtda ishlatsa chalkashadi.
    await sendMessage(chatId,
      `@${username || 'hodim'}, bu buyruq shaxsiy chatda bajariladi.\n\n`
      + 'Botga shaxsiy yozing va o\'sha yerda tugmalardan foydalaning.',
      null, threadId);
    return;
  }

  // Boshqa guruh xabarlari — javob berilmaydi (spam qilmaslik uchun)
}

/**
 * Sessiya RAM'da (userStates) saqlanadi va server qayta ishga
 * tushganda yo'qoladi. Bu funksiya sessiyani DRAFT sahifasidan
 * chat_id bo'yicha AVTOMATIK tiklaydi — talaba qaytadan /start
 * bosishi shart emas.
 * @returns {Object|null} tiklangan sessiya yoki null
 */
async function restoreSessionByChatId(chatId) {
  try {
    // AU ustuni = TELEGRAM_CHAT_ID, H ustuni = shartnoma ID
    const rows = await readSheetRange(`${DRAFT_SHEET}!H2:H2000`);
    const chatCol = await readSheetRange(`${DRAFT_SHEET}!${TELEGRAM_CHAT_ID_COLUMN}2:${TELEGRAM_CHAT_ID_COLUMN}2000`);
    if (!chatCol) return null;
    const target = String(chatId).trim();
    for (let i = 0; i < chatCol.length; i++) {
      const v = chatCol[i] && chatCol[i][0] ? String(chatCol[i][0]).trim() : '';
      if (v !== target) continue;
      const rowNum = i + 2;
      const contractId = (rows && rows[i] && rows[i][0]) ? String(rows[i][0]).trim().toUpperCase() : '';
      if (!contractId) return null;
      const session = { mode: 'in_form', row: rowNum, contractId, editing: false };
      userStates.set(chatId, session);
      console.log(`Sessiya tiklandi: chat ${chatId} -> qator ${rowNum} (${contractId})`);
      return session;
    }
  } catch (e) {
    console.error('Sessiyani tiklashda xato:', e && e.message);
  }
  return null;
}

/**
 * Sessiyani oladi; RAM'da bo'lmasa Sheet'dan tiklashga urinadi.
 */
async function getOrRestoreSession(chatId) {
  const s = userStates.get(chatId);
  if (s && s.row) return s;
  const restored = await restoreSessionByChatId(chatId);
  if (restored && s) {
    // RAM'dagi vaqtinchalik holatlarni (masalan mode) saqlab qolamiz
    const merged = { ...restored, ...s, row: restored.row, contractId: restored.contractId };
    userStates.set(chatId, merged);
    return merged;
  }
  return restored;
}

async function handleCallback(callback) {
  const chatId0 = callback.message.chat.id;
  try {
    await handleCallbackInner(callback);
  } catch (err) {
    // MUHIM: bu tuzatishdan oldin, ichkarida chiqqan har qanday xato
    // faqat server logiga yozilib, talabaga HECH NARSA ko'rsatilmasdi —
    // u "hech qanday reaksiya yo'q" deb his qilardi. Endi xato ko'rinadi
    // va aniq matni menga (adminga) ham yuboriladi.
    console.error('handleCallback ICHKI XATOSI:', err && err.stack ? err.stack : err);
    try {
      await sendMessage(chatId0, 'Kechirasiz, texnik xatolik yuz berdi. Iltimos, qayta urinib ko\'ring yoki /yordam orqali murojaat qiling.');
    } catch (e2) { /* jim */ }
    if (ADMIN_NOTIFY_CHAT_ID) {
      try {
        await sendMessage(ADMIN_NOTIFY_CHAT_ID,
          `⚠️ BOT XATOSI (callback)\nChat: ${chatId0}\nData: ${callback.data}\n\n${(err && err.message) || err}`);
      } catch (e3) { /* jim */ }
    }
  }
}

async function handleCallbackInner(callback) {
  const chatId = callback.message.chat.id;
  const data = callback.data;
  const callbackId = callback.id;
  // Guruhda chat_id guruhniki bo'ladi — ruxsatni TUGMANI BOSGAN
  // odamning shaxsiy ID'si bo'yicha tekshiramiz.
  const actorId = callback.from ? callback.from.id : chatId;
  const isGroupChat = callback.message.chat.type === 'group' || callback.message.chat.type === 'supergroup';
  const threadId = callback.message.message_thread_id;

  // QATOR SILJISHI HIMOYASI — har bir tugma bosilishida bir marta.
  if (!isGroupChat) {
    const pre = userStates.get(chatId);
    if (pre && !(await ensureSessionRow(chatId, pre))) {
      answerCallbackQuery(callbackId, '');
      userStates.set(chatId, { mode: 'awaiting_id' });
      await sendMessage(chatId, 'Ma\'lumotlaringiz topilmadi. Iltimos, shartnoma raqamingizni qaytadan kiriting:');
      return;
    }
  }

  // --- Qidiruv natijasidan talaba tanlandi (hodimlar) ---
  if (data.startsWith('tinfo:')) {
    if (!canViewStudent(actorId)) { answerCallbackQuery(callbackId, 'Ruxsat yo\'q.'); return; }
    answerCallbackQuery(callbackId, '');
    await handleStudentLookup(chatId, data.substring(6), threadId, actorId);
    return;
  }

  // --- FAQ: savol tanlandi ---
  if (data.startsWith('faq:')) {
    const idx = parseInt(data.substring(4), 10);
    answerCallbackQuery(callbackId, '');
    const faqs = await getFaqList();
    const f = faqs[idx];
    if (!f) {
      await sendMessage(chatId, 'Savol topilmadi.');
      return;
    }
    await sendMessage(chatId, `❓ ${f.question}\n\n${f.answer || '(javob hali kiritilmagan)'}`, null, threadId);
    return;
  }

  // --- FAQ tahrirlash ---
  if (data === 'faqedit:add') {
    if (!canEditFaq(actorId)) { answerCallbackQuery(callbackId, 'Ruxsat yo\'q.'); return; }
    if (isGroupChat) { answerCallbackQuery(callbackId, 'Bu amal shaxsiy chatda bajariladi.'); return; }
    const s = userStates.get(chatId) || {};
    userStates.set(chatId, { ...s, mode: 'faq_add_question' });
    answerCallbackQuery(callbackId, '');
    await sendMessage(chatId, 'Yangi SAVOLNI yozing:');
    return;
  }
  if (data === 'faqedit:del') {
    if (!canEditFaq(actorId)) { answerCallbackQuery(callbackId, 'Ruxsat yo\'q.'); return; }
    if (isGroupChat) { answerCallbackQuery(callbackId, 'Bu amal shaxsiy chatda bajariladi.'); return; }
    const s = userStates.get(chatId) || {};
    userStates.set(chatId, { ...s, mode: 'faq_delete_number' });
    answerCallbackQuery(callbackId, '');
    await sendMessage(chatId, 'O\'chirmoqchi bo\'lgan savolning RAQAMINI yozing:');
    return;
  }

  // --- Filial tanlandi: manzil matn + lokatsiya ---
  if (data.startsWith('branch:')) {
    const idx = parseInt(data.substring(7), 10);
    answerCallbackQuery(callbackId, '');
    const branches = await getBranches();
    const b = branches[idx];
    if (!b) { await sendMessage(chatId, 'Filial topilmadi.', null, threadId); return; }
    await sendMessage(chatId, `📍 ${b.name}\n\n${b.address || 'Manzil kiritilmagan'}`, null, threadId);
    if (!isNaN(b.lat) && !isNaN(b.lng)) {
      await sendLocation(chatId, b.lat, b.lng);
    }
    return;
  }

  // --- Aloqa: hodim tanlandi ---
  if (data.startsWith('contact:')) {
    const idx = parseInt(data.substring(8), 10);
    answerCallbackQuery(callbackId, '');
    const contacts = await getContacts();
    const c = contacts[idx];
    if (!c) { await sendMessage(chatId, 'Ma\'lumot topilmadi.', null, threadId); return; }
    let t = `👤 ${c.name}`;
    if (c.role) t += `\n${c.role}`;
    t += `\n\n☎️ ${c.phone || 'raqam kiritilmagan'}`;
    await sendMessage(chatId, t, null, threadId);
    return;
  }

  // --- Namuna: rasmsiz saqlash ---
  if (data === 'smplsave:nofile') {
    const s = userStates.get(chatId);
    if (!s || s.mode !== 'sample_awaiting_photo') {
      answerCallbackQuery(callbackId, 'Sessiya topilmadi.');
      return;
    }
    answerCallbackQuery(callbackId, '');
    await saveDocSample(chatId, s, null, null);
    return;
  }

  // --- Namuna sozlash: hujjat tanlandi ---
  if (data.startsWith('smpl:')) {
    if (!canEditFaq(chatId)) { answerCallbackQuery(callbackId, 'Ruxsat yo\'q.'); return; }
    const code = data.substring(5);
    const s = userStates.get(chatId) || {};
    userStates.set(chatId, { ...s, mode: 'sample_awaiting_desc', sampleCode: code });
    answerCallbackQuery(callbackId, '');
    const doc = DOCUMENT_TYPES.find((d) => d.code === code);
    await sendMessage(chatId,
      `"${doc ? doc.label : code}" uchun TALABLARNI yozing.\n\n`
      + 'Talaba hujjat yuborishdan oldin shu matnni ko\'radi. '
      + 'Aniq va sodda yozing.\n\n'
      + 'Misol:\n"Passportning ma\'lumot sahifasini to\'liq suratga oling. '
      + 'Barcha 4 ta cheti ko\'rinsin, raqamlar aniq o\'qilsin, yorug\'lik yetarli bo\'lsin."');
    return;
  }

  // --- Forma savoli namunasi: savol tanlandi, rasm kutilmoqda ---
  if (data.startsWith('stepsmpl:')) {
    if (!canEditFaq(chatId)) { answerCallbackQuery(callbackId, 'Ruxsat yo\'q.'); return; }
    const stepKey = data.substring(9);
    const s = userStates.get(chatId) || {};
    userStates.set(chatId, { ...s, mode: 'stepsample_awaiting_photo', stepSampleKey: stepKey });
    answerCallbackQuery(callbackId, '');
    const stepDef = STUDENT_STEPS[stepKey];
    await sendMessage(chatId,
      `"${stepDef ? stepDef.label : stepKey}" savoli uchun NAMUNA rasm yuboring.\n\n`
      + 'Bu rasm talaba shu savolni ko\'rishidan OLDIN yuboriladi (masalan, '
      + 'zagran passportdagi ism-familya joyi belgilab ko\'rsatilgan rasm).');
    return;
  }

  // --- "💬 Javob yozish" tugmasi (yordam so'roviga) ---
  if (data.startsWith('replyhelp:')) {
    const messageId = callback.message.message_id;
    if (!pendingHelpReplies.has(messageId)) {
      answerCallbackQuery(callbackId, 'Bu so\'rov muddati o\'tgan yoki allaqachon yopilgan.', true);
      return;
    }
    const helpInfo = pendingHelpReplies.get(messageId);
    const actorLabel = callback.from
      ? (callback.from.username ? `@${callback.from.username}` : callback.from.first_name)
      : 'Hodim';

    // Boshqa hodim allaqachon javob bergan bo'lsa — ogohlantiramiz,
    // lekin taqiqlamaymiz. "Ogohlantirildim" tugmasi bosilgach
    // xohlagan hodim baribir yoza oladi.
    if (helpInfo.answeredBy && helpInfo.answeredBy !== actorLabel && !helpInfo.forceAcknowledgedBy.has(actorLabel)) {
      answerCallbackQuery(callbackId,
        `Diqqat: bu yordam talabi bo'yicha ${helpInfo.answeredBy} allaqachon ko'mak bergan!`,
        true);
      await sendMessage(chatId,
        `⚠️ ${actorLabel}, bu so'rov bo'yicha ${helpInfo.answeredBy} allaqachon javob bergan.\n\n`
        + 'Agar baribir qo\'shimcha javob yozmoqchi bo\'lsangiz, quyidagi tugmani bosing:',
        { inline_keyboard: [[{ text: 'Ogohlantirildim, baribir yozaman', callback_data: `replyhelp_force:${messageId}` }]] },
        threadId);
      return;
    }

    answerCallbackQuery(callbackId,
      'Javobingizni SHU XABARGA REPLY qilib yozing — talabaga to\'g\'ridan-to\'g\'ri yetadi.',
      true);
    return;
  }

  // --- Ogohlantirilgandan keyin ham javob yozishga ruxsat ---
  if (data.startsWith('replyhelp_force:')) {
    const helpMsgId = parseInt(data.substring(16), 10);
    if (!pendingHelpReplies.has(helpMsgId)) {
      answerCallbackQuery(callbackId, 'Bu so\'rov muddati o\'tgan.', true);
      return;
    }
    const helpInfo = pendingHelpReplies.get(helpMsgId);
    const actorLabel = callback.from
      ? (callback.from.username ? `@${callback.from.username}` : callback.from.first_name)
      : 'Hodim';
    helpInfo.forceAcknowledgedBy.add(actorLabel);
    pendingHelpReplies.set(helpMsgId, helpInfo);

    answerCallbackQuery(callbackId,
      'Yaxshi. Javobingizni ASL YORDAM XABARIGA (yuqoridagi 🆘 xabarga) REPLY qilib yozing.',
      true);
    return;
  }

  // --- Guruh menyusi: "Hujjat so'rash" tugmasi ---
  if (data === 'groupmenu:hujjat') {
    const groupChatId = callback.message.chat.id;
    const groupThreadId = callback.message.message_thread_id;
    answerCallbackQuery(callbackId, '');
    const result = await sendMessage(groupChatId, 'Qaysi talabaning hujjatlari kerak? Shartnoma raqamini SHU XABARGA REPLY qilib yozing.', null, groupThreadId);
    if (result && result.result && result.result.message_id) {
      pendingGroupRequests.set(result.result.message_id, { chatId: groupChatId, threadId: groupThreadId });
    }
    return;
  }

  // --- MENYU tugmalari — sessiyasiz ham ishlashi kerak ---
  if (data === 'menu:start') {
    userStates.set(chatId, { mode: 'awaiting_id' });
    answerCallbackQuery(callbackId, '');
    await sendMessage(chatId, 'Biz bilan qilgan shartnoma raqamingizni kiriting:');
    return;
  }
  if (data === 'menu:docs') {
    const s = await getOrRestoreSession(chatId);
    answerCallbackQuery(callbackId, '');
    if (!s || !s.row) {
      await sendMessage(chatId, 'Avval shartnoma raqamingizni kiriting (/start).');
      return;
    }
    const rowData = await getRowData(s.row);
    const missing = getMissingDocs(rowData.AR, rowData.AJ, rowData.AM);
    await sendMessage(chatId, buildMissingDocsText(missing), buildDocumentMenuKeyboard(missing));
    return;
  }

  if (data === 'menu:yordam') {
    const s = userStates.get(chatId) || {};
    userStates.set(chatId, { ...s, mode: 'awaiting_help_text', helpPrev: s.mode || null });
    answerCallbackQuery(callbackId, '');
    await sendMessage(chatId, 'Savolingizni yoki muammoingizni yozing — mas\'ul hodimimizga yetkazamiz:');
    return;
  }
  if (data === 'menu:status') {
    const s = await getOrRestoreSession(chatId);
    answerCallbackQuery(callbackId, '');
    if (!s || !s.row) {
      await sendMessage(chatId, 'Avval shartnoma raqamingizni kiriting (/start).');
      return;
    }
    await sendStudentStatus(chatId, s.contractId, s.row);
    return;
  }
  if (data === 'menu:xulosa') {
    if (!isBoss(chatId) && !isAdmin(chatId)) {
      answerCallbackQuery(callbackId, 'Ruxsat yo\'q.');
      return;
    }
    answerCallbackQuery(callbackId, '');
    await sendMessage(chatId, 'Xulosa tayyorlanmoqda...');
    try {
      const summary = await buildDailySummary();
      if (summary.length <= 4000) await sendMessage(chatId, summary);
      else for (let i = 0; i < summary.length; i += 4000) await sendMessage(chatId, summary.slice(i, i + 4000));
    } catch (e) {
      console.error('Xulosa xatosi:', e);
      await sendMessage(chatId, 'Xatolik: ' + e.message);
    }
    return;
  }
  if (data === 'menu:hisobot') {
    if (!isBoss(chatId) && !isAdmin(chatId)) {
      answerCallbackQuery(callbackId, 'Ruxsat yo\'q.');
      return;
    }
    answerCallbackQuery(callbackId, '');
    await sendMessage(chatId, 'Hisobot tayyorlanmoqda, biroz kuting...');
    try {
      const parts = await buildBossReport();
      for (const part of parts) await sendMessage(chatId, part);
    } catch (e) {
      console.error('Hisobot xatosi:', e);
      await sendMessage(chatId, 'Hisobot tayyorlashda xatolik: ' + e.message);
    }
    return;
  }
  if (data === 'menu:viza') {
    if (!isAdmin(chatId) && !isBoss(chatId)) {
      answerCallbackQuery(callbackId, 'Ruxsat yo\'q.');
      return;
    }
    userStates.set(chatId, { mode: 'admin_visa_awaiting_id' });
    answerCallbackQuery(callbackId, '');
    await sendMessage(chatId, 'Qaysi talaba viza bosqichiga o\'tdi? Shartnoma raqamini kiriting:\n\n(Bir nechta talaba bo\'lsa, vergul bilan ajratib yozing)');
    return;
  }
  if (data === 'menu:gethujjat') {
    if (!isAdmin(chatId) && !isBoss(chatId)) {
      answerCallbackQuery(callbackId, 'Ruxsat yo\'q.');
      return;
    }
    userStates.set(chatId, { mode: 'admin_get_docs_awaiting_id' });
    answerCallbackQuery(callbackId, '');
    await sendMessage(chatId, 'Qaysi talabaning hujjatlari kerak? Shartnoma raqamini kiriting:');
    return;
  }
  if (data === 'menu:qaytar') {
    if (!isAdmin(chatId) && !isBoss(chatId)) {
      answerCallbackQuery(callbackId, 'Ruxsat yo\'q.');
      return;
    }
    userStates.set(chatId, { mode: 'admin_return_awaiting_id' });
    answerCallbackQuery(callbackId, '');
    await sendMessage(chatId, 'Qaysi talabaning hujjatlarini qaytarish kerak? Shartnoma raqamini kiriting:');
    return;
  }

  // --- ADMIN: hujjat tanlash (qaytarish uchun) ---
  if (data.startsWith('adret:')) {
    const s = userStates.get(chatId);
    const action = data.substring(6);

    // 'nosample' — namuna bosqichida keladi, boshqa rejimda
    if (action === 'nosample') {
      if (!s || s.mode !== 'admin_return_awaiting_sample') {
        answerCallbackQuery(callbackId, 'Sessiya topilmadi.');
        return;
      }
      answerCallbackQuery(callbackId, '');
      await finalizeDocReturn(chatId, s, null, null);
      return;
    }

    if (!s || s.mode !== 'admin_return_selecting_docs') {
      answerCallbackQuery(callbackId, 'Sessiya topilmadi.');
      return;
    }

    if (action === 'cancel') {
      userStates.delete(chatId);
      answerCallbackQuery(callbackId, 'Bekor qilindi');
      await sendMessage(chatId, 'Bekor qilindi.');
      return;
    }

    if (action === 'confirm') {
      if (s.selectedCodes.length === 0) {
        answerCallbackQuery(callbackId, 'Kamida bitta hujjat tanlang');
        return;
      }
      answerCallbackQuery(callbackId, '');
      // Hujjatlarni darhol qaytarmasdan, avval SABABNI so'raymiz —
      // talaba nima uchun qabul qilinmaganini va qanday yuborish
      // kerakligini aniq bilishi kerak.
      s.mode = 'admin_return_awaiting_reason';
      userStates.set(chatId, s);
      const labels = s.selectedCodes.map((code) => {
        const doc = DOCUMENT_TYPES.find((d) => d.code === code);
        return `• ${doc ? doc.label : code}`;
      }).join('\n');
      await sendMessage(chatId,
        `Qaytariladigan hujjatlar:\n${labels}\n\n`
        + 'Endi SABABNI yozing — talaba nima uchun qabul qilinmaganini va '
        + 'qanday holatda qayta yuborishi kerakligini tushunadigan qilib '
        + 'tushuntiring.\n\n'
        + 'Misol: "Passport rasmi xira chiqqan, raqamlar o\'qilmayapti. '
        + 'Yorug\' joyda, soyasiz, to\'liq sahifani suratga oling."\n\n'
        + 'Sababni yozgandan keyin xohlasangiz NAMUNA rasm ham yuborishingiz mumkin.');
      return;
    }

    // Hujjat turi belgilash/bekor qilish (toggle)
    const idx = s.selectedCodes.indexOf(action);
    if (idx === -1) s.selectedCodes.push(action);
    else s.selectedCodes.splice(idx, 1);
    userStates.set(chatId, s);
    answerCallbackQuery(callbackId, '');
    // Tugmalarni yangilash
    const newKeyboard = buildAdminDocSelectKeyboard(s.selectedCodes);
    editMessageReplyMarkup(chatId, callback.message.message_id, newKeyboard);
    return;
  }

  let session = userStates.get(chatId);

  // Sessiya RAM'da yo'q (server qayta ishga tushgan) — Sheet'dan
  // avtomatik tiklashga urinamiz. Bu tuzatishdan oldin talaba
  // "Sessiya topilmadi" xabarini olib, qaytadan /start bosishga
  // majbur bo'lardi va hujjat tugmalari umuman ishlamasdi.
  if (!session || !session.row) {
    const restored = await getOrRestoreSession(chatId);
    if (restored) session = restored;
  }

  if (!session) {
    answerCallbackQuery(callbackId, 'Sessiya topilmadi, /start bosing.');
    return;
  }

  // --- Onboarding video ko'rib chiqildi — endi qo'llanma video ---
  if (data === 'onboardingack:seen') {
    if (session.mode !== 'awaiting_onboarding_ack') {
      answerCallbackQuery(callbackId, 'Bu tugma muddati o\'tgan.', true);
      return;
    }
    answerCallbackQuery(callbackId, '');
    session.mode = 'awaiting_guide_ack';
    userStates.set(chatId, session);
    await sendVideoWithButton(chatId, GUIDE_VIDEO_FILE_ID,
      'Bu video qo\'llanmada botdan qanday qilib to\'g\'ri va aniq foydalanish '
      + 'ko\'rsatilgan. Videoni to\'liq ko\'rib chiqishingizni so\'raymiz.',
      '✅ Videoni ko\'rib chiqdim', 'guideack:seen');
    return;
  }

  // --- Qo'llanma video ko'rib chiqildi — yakuniy tayyorlik so'raladi ---
  if (data === 'guideack:seen') {
    if (session.mode !== 'awaiting_guide_ack') {
      answerCallbackQuery(callbackId, 'Bu tugma muddati o\'tgan.', true);
      return;
    }
    answerCallbackQuery(callbackId, '');
    session.mode = 'awaiting_ready_ack';
    userStates.set(chatId, session);
    await sendMessage(chatId,
      'Videolarni ko\'rib chiqdingizmi, biz bilan birinchi qadamingizni boshlashga tayyormisiz?',
      { inline_keyboard: [[{ text: 'Tayyorman', callback_data: 'readyack:go' }]] });
    return;
  }

  // --- Talaba tayyor — forma boshlanadi ---
  if (data === 'readyack:go') {
    if (session.mode !== 'awaiting_ready_ack') {
      answerCallbackQuery(callbackId, 'Bu tugma muddati o\'tgan.', true);
      return;
    }
    answerCallbackQuery(callbackId, '');
    const { row: rowNum, contractId, stepKey } = session;
    userStates.set(chatId, { mode: 'in_form', row: rowNum, contractId, editing: false });
    await sendMessage(chatId,
      'Shartnomangiz muvaffaqiyatli tasdiqlandi. Endi esa hujjatlaringiz bo‘yicha '
      + 'ma’lumotlarni kiritish va keyingi jarayonlarni boshlashga kirishamiz. 📑\n\n'
      + 'Keyingi bosqichlarda taqdim qiladigan ma\'lumotlaringiz va hujjatlaringiz '
      + 'universitetga topshirish bosqichi va elchixonadan viza olish bosqichlarida '
      + 'foydalaniladi, shuning uchun ma\'lumotlaringizni to\'g\'ri taqdim qilishingiz '
      + 'muhim ahamiyat kasb etadi.\n\n'
      + 'ESLATMA: Noto\'g\'ri taqdim qilgan ma\'lumotlar salbiy natijalarga olib kelishi '
      + 'mumkin. Iltimos e\'tiborli bo\'ling❗️',
      keyboardForUser(chatId));
    await renderStep(chatId, rowNum, stepKey, {});
    return;
  }

  // --- Hujjat yuborish videosi ko'rib chiqildi — hujjatlar menyusi ---
  if (data === 'docsvideoack:seen') {
    if (session.mode !== 'awaiting_docs_video_ack') {
      answerCallbackQuery(callbackId, 'Bu tugma muddati o\'tgan.', true);
      return;
    }
    answerCallbackQuery(callbackId, '');
    session.mode = 'in_form';
    userStates.set(chatId, session);
    const rowData = await getRowData(session.row);
    const missing = getMissingDocs(rowData.AR, rowData.AJ, rowData.AM);
    await sendMessage(chatId, buildMissingDocsText(missing), buildDocumentMenuKeyboard(missing));
    return;
  }

  // --- Forma ichidagi tugma javoblari (ans:VALUE) ---
  if (data.startsWith('ans:')) {
    const value = data.substring(4);
    const rowData = await verifySessionRow(session, await getRowData(session.row));
    if (!rowData) {
      answerCallbackQuery(callbackId, '');
      userStates.set(chatId, { mode: 'awaiting_id' });
      await sendMessage(chatId, 'Ma\'lumotlaringiz topilmadi. Iltimos, shartnoma raqamingizni qaytadan kiriting:');
      return;
    }
    userStates.set(chatId, session);
    const currentStepKey = rowData[CURRENT_STEP_COLUMN] || FIRST_STEP;
    const step = STUDENT_STEPS[currentStepKey];
    const messageId = callback.message.message_id;
    const originalText = callback.message.text || '';

    if (isTerminalStepKey(currentStepKey)) {
      answerCallbackQuery(callbackId, '');
      await writeCurrentStep(session.row, 'confirm');
      await renderStep(chatId, session.row, 'confirm', {});
      return;
    }

    if (!step) {
      warnUnknownStep(currentStepKey, session.row, 'handleCallbackInner:ans');
      await writeCurrentStep(session.row, FIRST_STEP);
      answerCallbackQuery(callbackId, '');
      await sendMessage(chatId, 'Kechirasiz, texnik nosozlik tufayli qaytadan boshlashga to\'g\'ri keldi.');
      await renderStep(chatId, session.row, FIRST_STEP, {}, false);
      return;
    }

    // Tanlangan variantning ko'rinadigan nomini topamiz
    const chosen = (step.options || []).find((o) => o.value === value);
    const chosenLabel = chosen ? chosen.text : value;

    // ESKIRGAN TUGMA HIMOYASI (asosiy ildiz sabab): talaba yuqoriga
    // aylantirib, OLDINGI savolning hali bosilmagan tugmasini bossa,
    // avval bu qiymat JORIY savolning javobi sifatida yozilardi
    // (masalan "Erkak" -> otasining ismi ustuniga), tasdiqlash
    // bosqichida esa next() = null bo'lib, AT ga "null" yozilardi.
    // Endi: tugma joriy savolga tegishli bo'lmasa — qabul qilinmaydi.
    const isButtonStep = step.type === 'buttons' || step.type === 'buttons_then_text';
    if (!isButtonStep || !chosen) {
      answerCallbackQuery(callbackId,
        'Bu tugma eskirgan. Iltimos, oxirgi yuborilgan savolga javob bering.', true);
      editMessageReplyMarkup(chatId, messageId, { inline_keyboard: [] });
      await renderStep(chatId, session.row, currentStepKey, {});
      return;
    }

    // TANLOVNI QAYD ETISH: xabar matniga ✅ belgisi qo'shiladi va
    // qolgan tugmalar o'chiriladi — shunda talaba eski tugmalarni
    // qayta bosa olmaydi (bu avval xatolarga sabab bo'lgan).
    const markChosen = () => {
      editMessageText(chatId, messageId, `${originalText}\n\n✅ Tanlandi: ${chosenLabel}`, null);
    };

    // full_name_warning kabi "ack"-only steplar uchun maxsus holat:
    if (step.sheetCol === null && step.type === 'buttons' && step.options.length === 1) {
      markChosen();
      const nextKey = step.next({});
      await writeCurrentStep(session.row, nextKey);
      answerCallbackQuery(callbackId, '');
      await renderStep(chatId, session.row, nextKey, {});
      return;
    }

    if (step.type === 'buttons_then_text') {
      markChosen();
      // Birinchi tugma bosildi (KNOWN/UNKNOWN) — followUp savol yuboriladi
      session.awaitingFollowUp = true;
      session.followUpChoice = value;
      userStates.set(chatId, session);
      answerCallbackQuery(callbackId, '');
      await sendMessage(chatId, step.followUpQuestion[value]);
      return;
    }

    markChosen();
    answerCallbackQuery(callbackId, '');
    await handleStepAnswer(chatId, session.row, currentStepKey, value, session);
    return;
  }

  // --- Tasdiqlash sahifasi ---
  if (data === 'confirm:yes') {
    await updateCell(`${DRAFT_SHEET}!B${session.row}`, 'MA\'LUMOT TASDIQLANDI');
    answerCallbackQuery(callbackId, 'Tasdiqlandi');
    await sendMessage(chatId,
      'Ma\'lumotlaringiz tasdiqlandi!\n\nEndi kerakli hujjatlarni yuborishingiz kerak. '
      + 'Pastdagi "📄 Hujjatlarim" tugmasini bosing.',
      keyboardForUser(chatId));
    return;
  }
  if (data === 'confirm:edit') {
    answerCallbackQuery(callbackId, '');
    await sendMessage(chatId, 'Qaysi ma\'lumotni tahrirlaysiz?', buildEditFieldKeyboard());
    return;
  }
  if (data.startsWith('edit:')) {
    const key = data.substring(5);
    answerCallbackQuery(callbackId, '');
    if (key === 'cancel') {
      await renderStep(chatId, session.row, 'confirm', {});
      return;
    }
    session.editing = true;
    userStates.set(chatId, session);
    await writeCurrentStep(session.row, key);
    await renderStep(chatId, session.row, key, {});
    return;
  }

  // --- Ko'p faylli hujjat: "Yana yuboraman" / "Tugadi" ---
  if (data.startsWith('more:')) {
    const code = data.substring(5);
    const count = (session.multiCount || 0);
    if (count >= MULTI_UPLOAD_MAX) {
      answerCallbackQuery(callbackId, `Ko'pi bilan ${MULTI_UPLOAD_MAX} ta`);
      return;
    }
    session.mode = 'awaiting_document';
    session.docCode = code;
    userStates.set(chatId, session);
    answerCallbackQuery(callbackId, '');
    await sendMessage(chatId, `Keyingi faylni yuboring (${count + 1}/${MULTI_UPLOAD_MAX}):`);
    return;
  }
  if (data.startsWith('moredone:')) {
    answerCallbackQuery(callbackId, '');
    session.multiCount = 0;
    userStates.set(chatId, session);
    try {
      const rowData = await getRowData(session.row);
      const missing = getMissingDocs(rowData.AR, rowData.AJ, rowData.AM);
      const { updatedList, cellValue } = markDocReceived(missing, 'PARENT_INCOME');
      await updateCell(`${DRAFT_SHEET}!AR${session.row}`, cellValue);
      if (isComplete(updatedList)) {
        await updateCell(`${DRAFT_SHEET}!B${session.row}`, "HUJJATLAR TO'LIQ");
        await sendFullDocumentSetToAdmin(session.contractId);
        await sendMessage(chatId, 'Barcha hujjatlaringiz muvaffaqiyatli qabul qilindi!\n\nHujjatlaringiz tez orada tekshiriladi. Xato yoki kamchilik bo\'lsa, mas\'ul hodimimiz siz bilan bog\'lanadi.');
      } else {
        await sendMessage(chatId, 'Qabul qilindi.\n\n' + buildMissingDocsText(updatedList), buildDocumentMenuKeyboard(updatedList));
      }
    } catch (e) {
      console.error('moredone xatosi:', e);
      await sendMessage(chatId, 'Texnik nosozlik. /hujjatlar buyrug\'ini qayta yuboring.');
    }
    return;
  }

  // --- Hujjat menyusi ---
  // --- Hujjat yuklash tasdiqlash: "To'g'ri" / "Xato yubordim" ---
  if (data.startsWith('docconfirm:')) {
    const action = data.substring(11);

    if (!session.pendingFile) {
      answerCallbackQuery(callbackId, 'Bu so\'rov muddati o\'tgan.', true);
      return;
    }

    if (action === 'yes') {
      answerCallbackQuery(callbackId, '');
      const { fileId, fileType } = session.pendingFile;
      session.mode = 'in_form';
      session.pendingFile = null;
      userStates.set(chatId, session);
      await acceptDocumentUpload(chatId, session, fileId, fileType);
      return;
    }

    if (action === 'no') {
      answerCallbackQuery(callbackId, '');
      session.mode = 'in_form';
      session.pendingFile = null;
      userStates.set(chatId, session);
      try {
        const rowData = await getRowData(session.row);
        const missing = getMissingDocs(rowData.AR, rowData.AJ, rowData.AM);
        await sendMessage(chatId,
          'Yaxshi, bekor qilindi. Hech narsa saqlanmadi.\n\n'
          + 'Iltimos, to\'g\'ri faylni tanlab qayta yuboring:',
          buildDocumentMenuKeyboard(missing));
      } catch (e) {
        console.error('docconfirm:no xatosi:', e);
        await sendMessage(chatId, 'Bekor qilindi. /hujjatlar buyrug\'ini qayta yuboring.');
      }
      return;
    }
    return;
  }

  if (data.startsWith('doc:')) {
    const code = data.substring(4);
    answerCallbackQuery(callbackId, '');

    if (code === 'bank_menu') {
      const rowData = await getRowData(session.row);
      const missing = getMissingDocs(rowData.AR, rowData.AJ, rowData.AM);
      await sendMessage(chatId, 'Qaysi bank statement turini yuborasiz?', buildBankStatementSubmenu(missing));
      return;
    }
    // PARENT_INCOME tugmasi — ichki ierarxiya ochiladi (fayl so'ralmaydi)
    if (code === 'PARENT_INCOME') {
      await sendMessage(chatId, 'Ota-onangizning daromadi yoki mol-mulki bo\'yicha qaysi hujjatni yuborasiz?', buildParentIncomeSubmenu());
      return;
    }
    // "Daromad/mol-mulk yo'q" — fayl so'ralmaydi, darhol bajarilgan
    // deb belgilanadi.
    if (NO_FILE_CODES.includes(code)) {
      try {
        const rowData = await getRowData(session.row);
        const missing = getMissingDocs(rowData.AR, rowData.AJ, rowData.AM);
        const { updatedList, cellValue } = markDocReceived(missing, 'PARENT_INCOME');
        await updateCell(`${DRAFT_SHEET}!AR${session.row}`, cellValue);
        await logDocument(session.contractId, 'NO_ASSETS', 'none', '-');
        if (isComplete(updatedList)) {
          await updateCell(`${DRAFT_SHEET}!B${session.row}`, "HUJJATLAR TO'LIQ");
          await sendFullDocumentSetToAdmin(session.contractId);
          await sendMessage(chatId, 'Qabul qilindi. Barcha hujjatlaringiz to\'liq!\n\nHujjatlaringiz tez orada tekshiriladi. Xato yoki kamchilik bo\'lsa, mas\'ul hodimimiz siz bilan bog\'lanadi.');
        } else {
          await sendMessage(chatId, 'Qabul qilindi.\n\n' + buildMissingDocsText(updatedList), buildDocumentMenuKeyboard(updatedList));
        }
      } catch (e) {
        console.error('NO_ASSETS xatosi:', e);
        await sendMessage(chatId, 'Texnik nosozlik. /hujjatlar buyrug\'ini qayta yuboring.');
      }
      return;
    }
    if (code === 'status') {
      const rowData = await getRowData(session.row);
      const missing = getMissingDocs(rowData.AR, rowData.AJ, rowData.AM);
      await sendMessage(chatId, buildMissingDocsText(missing), buildDocumentMenuKeyboard(missing));
      return;
    }
    if (code === 'back') {
      const rowData = await getRowData(session.row);
      const missing = getMissingDocs(rowData.AR, rowData.AJ, rowData.AM);
      await sendMessage(chatId, buildMissingDocsText(missing), buildDocumentMenuKeyboard(missing));
      return;
    }

    session.mode = 'awaiting_document';
    session.docCode = code;
    userStates.set(chatId, session);
    // Talablar va namunani ko'rsatib, keyin fayl so'raymiz
    await sendDocRequirements(chatId, code);
    return;
  }

  answerCallbackQuery(callbackId, '');
}

app.get('/', (req, res) => res.send('Student bot server ishlayapti'));

// =====================================================================
// KUNIGA 2 MARTA ESLATMA — ertalab 10:00 va kechqurun 17:00 (Toshkent
// vaqti), hujjatlari hali TO'LIQ bo'lmagan talabalarga eslatma yuboradi.
// AR ustuni (LAST_DOC_REMINDER) orqali bir kunda ikki marta ortiqcha
// yuborilishining oldi olinadi.
// =====================================================================

function getTashkentHourAndDateKey() {
  const now = new Date();
  const tashkent = new Date(now.getTime() + 5 * 3600000);
  return {
    hour: tashkent.getUTCHours(),
    minute: tashkent.getUTCMinutes(),
    dateKey: tashkent.toISOString().slice(0, 10), // YYYY-MM-DD
  };
}

let reminderTickRunning = false;

// =====================================================================
// TO'LOV ESLATMASI — haftada BIR marta (dushanba 10:00, Toshkent).
// Manba: DB sahifasi (DRAFT emas).
//   PAYMENT = 'NOT PAID' -> boshlang'ich to'lov qilinmagan
//   PAYMENT = 'DEBT'     -> qisman to'lagan, qarzdorlik bor
//   PAYMENT = 'FULL' / 'OLD STUDENT' / 'REFUND' -> eslatma YO'Q
// Shovqin bo'lmasligi uchun: haftada 1 marta, yumshoq ohangda,
// ayblovsiz. To'lov holati o'zgarishi bilan avtomatik to'xtaydi.
// =====================================================================

const PAYMENT_MESSAGES = {
  'NOT PAID': 'Assalomu alaykum! Sizning shartnomangiz bo\'yicha boshlang\'ich to\'lov hali qayd etilmagan.\n\n'
    + 'Jarayonni boshlashimiz uchun to\'lovni amalga oshirishingiz kerak. '
    + 'Savollaringiz bo\'lsa yoki to\'lovni allaqachon qilgan bo\'lsangiz, filialingizga murojaat qiling.',
  'DEBT': 'Assalomu alaykum! Sizning shartnomangiz bo\'yicha qarzdorlik mavjud.\n\n'
    + 'Jarayonni kechiktirmaslik uchun qolgan summani to\'lashingizni so\'raymiz. '
    + 'Savollaringiz bo\'lsa, filialingizga murojaat qiling.',
};

let paymentTickRunning = false;

// =====================================================================
// STATUS O'ZGARISHI KUZATUVI — DB!D (STATUS) ustuni hodim tomonidan
// qo'lda o'zgartirilganda, bot buni avtomatik payqab, talabaga
// STATUS_MESSAGES'dagi mos matnni yuboradi. Har 5 daqiqada tekshiradi.
//
// BOT XOTIRASI — "STATUS_LOG" sarlavhali ustun (hozir BE). Avval AS
// ustuni edi. Bot shu ustunga talabaga oxirgi marta xabar qilingan
// statusni yozadi va keyingi safar D bilan solishtiradi.
//  • Ustun SARLAVHA NOMI bo'yicha topiladi — kimdir ustun qo'shsa yoki
//    o'chirsa ham bot to'g'ri ustunga yozadi.
//  • "STATUS_LOG" sarlavhasi topilmasa bot HECH QAYERGA yozmaydi va
//    adminga ogohlantirish yuboradi (boshqa ma'lumot ustidan yozib
//    yubormaslik uchun).
//  • Yozishdan oldin shu qatordagi ID qayta tekshiriladi — jamoa shu
//    paytda DB'ni saralagan bo'lsa, boshqa talabaning katagiga yozilmaydi.
// =====================================================================

const STATUS_LOG_HEADER = 'STATUS_LOG';
const STATUS_WATCH_LAST_COL = 'BZ';           // STATUS_LOG BF'dan o'ngga surilsa ham topilsin
const STATUS_LOG_WARN_EVERY_MS = 6 * 3600000; // adminni 6 soatda ko'pi bilan 1 marta ogohlantirish
let statusLogWarnedAt = 0;
let statusWatchTickRunning = false;

/** "STATUS_LOG", "status log", "Status_Log " — hammasi bir xil. */
function isStatusLogHeader(h) {
  return normHeader(h).replace(/[\s-]+/g, '_') === STATUS_LOG_HEADER;
}

async function runStatusWatchTick() {
  if (statusWatchTickRunning) return;
  statusWatchTickRunning = true;
  try {
    const all = await readSheetRange(`${DB_SHEET}!A1:${STATUS_WATCH_LAST_COL}3000`);
    if (!all || !all.length) return;
    const header = all[0] || [];

    const logIdx = header.findIndex(isStatusLogHeader);
    if (logIdx === -1) {
      console.error(`Status kuzatuv TO'XTATILDI: DB sahifasida "${STATUS_LOG_HEADER}" sarlavhali ustun topilmadi.`);
      if (ADMIN_NOTIFY_CHAT_ID && Date.now() - statusLogWarnedAt > STATUS_LOG_WARN_EVERY_MS) {
        statusLogWarnedAt = Date.now();
        sendMessage(ADMIN_NOTIFY_CHAT_ID,
          `⚠️ Status xabarlari to'xtab turibdi.\n\nDB sahifasida "${STATUS_LOG_HEADER}" sarlavhali ustun topilmadi. `
          + `BE1 katagiga aynan ${STATUS_LOG_HEADER} deb yozing — bot 5 daqiqa ichida o'zi ishga tushadi.`)
          .catch(() => {});
      }
      return;
    }

    const cols = resolveDbColumns(header).idx;
    const idIdx = cols.id;
    const stIdx = cols.status;
    const chatIdx = cols.chatId;
    if (idIdx < 0 || stIdx < 0 || chatIdx < 0) {
      console.error(`Status kuzatuv: DB'da ID/STATUS/CHAT_ID ustuni topilmadi (id=${idIdx}, status=${stIdx}, chat=${chatIdx}).`);
      return;
    }
    const logCol = colIndexToLetter(logIdx + 1);
    const idCol = colIndexToLetter(idIdx + 1);
    const up = (v) => String(v || '').replace(/[ ​﻿]/g, '').trim().toUpperCase();

    for (let i = 1; i < all.length; i++) {
      const row = all[i];
      if (!row) continue;
      const rowNum = i + 1;
      const contractId = String(row[idIdx] || '').trim();
      const status = String(row[stIdx] || '').trim();
      const chatId = String(row[chatIdx] || '').trim();
      const lastNotified = String(row[logIdx] || '').trim();

      if (!contractId || !status || !chatId) continue;
      if (status === lastNotified) continue; // o'zgarish yo'q

      // QATOR SILJISHI HIMOYASI: tick boshida o'qilgan qator raqami
      // hali shu talabanikimi? (Yozish daqiqasiga 45 ta bilan cheklangan,
      // ko'p o'zgarish bo'lsa tick bir necha daqiqa davom etadi.)
      const check = await readSheetRange(`${DB_SHEET}!${idCol}${rowNum}:${idCol}${rowNum}`);
      const idNow = check && check[0] && check[0][0];
      if (up(idNow) !== up(contractId)) {
        console.warn(`Status kuzatuv: qator ${rowNum} surilgan ("${contractId}" -> "${idNow || ''}"), keyingi tekshiruvda qayta ko'riladi.`);
        continue;
      }

      // Bu qator uchun birinchi tekshiruv (STATUS_LOG bo'sh) — xabar
      // YUBORILMAYDI, faqat asos o'rnatiladi. Aks holda yangi ustunga
      // o'tilgan kuni BARCHA talabalarga ortiqcha xabar ketardi.
      const isFirstCheck = lastNotified === '';
      await updateCell(`${DB_SHEET}!${logCol}${rowNum}`, status);
      if (isFirstCheck) continue;

      const msg = statusMessageFor(status, row);
      if (msg) {
        const isCelebration = ['QABUL QILINDI', 'VIZA TASDIQLANDI'].includes(normalizeStatus(status).key);
        await sendMessage(chatId, isCelebration ? msg : `📢 Holatingiz yangilandi:\n\n${msg}`);
        console.log(`Status xabari yuborildi: ${contractId} -> ${status}`);
      }
    }
  } catch (err) {
    console.error('Status kuzatuv xatosi:', err);
  } finally {
    statusWatchTickRunning = false;
  }
}

async function runPaymentReminderTick() {
  if (paymentTickRunning) return;
  paymentTickRunning = true;
  try {
    const now = new Date();
    const tashkent = new Date(now.getTime() + 5 * 3600000);
    const dayOfWeek = tashkent.getUTCDay(); // 1 = dushanba
    const hour = tashkent.getUTCHours();
    const minute = tashkent.getUTCMinutes();
    const dateKey = tashkent.toISOString().slice(0, 10);

    // Faqat dushanba 10:00-10:05 oralig'ida
    if (dayOfWeek !== 1 || hour !== 10 || minute >= 5) return;
    if (lastPaymentReminderDate === dateKey) return; // bugun allaqachon yuborilgan
    lastPaymentReminderDate = dateKey;

    const rows = await readSheetRange(`${DB_SHEET}!A2:AR3000`);
    if (!rows) return;

    let sent = 0;
    for (const row of rows) {
      if (!row) continue;
      const contractId = String(row[DB_COL.ID] || '').trim();
      const payment = String(row[DB_COL.PAYMENT] || '').trim().toUpperCase();
      const chatId = String(row[DB_COL.CHAT_ID] || '').trim();

      if (!contractId || !chatId) continue;
      const msg = PAYMENT_MESSAGES[payment];
      if (!msg) continue; // FULL / OLD STUDENT / REFUND / bo'sh — eslatma yo'q

      await sendMessage(chatId, msg);
      sent++;
    }
    console.log(`To'lov eslatmasi yuborildi: ${sent} ta talabaga (${dateKey})`);
  } catch (err) {
    console.error('To\'lov eslatmasi xatosi:', err);
  } finally {
    paymentTickRunning = false;
  }
}

// =====================================================================
// KUNLIK XULOSA — har kuni 18:00 (Toshkent) BOSS_CHAT_ID ga yuboriladi.
// "Harakatsiz talaba" DOCUMENT_LOG timestamp'lari orqali aniqlanadi
// (DB'da oxirgi harakat ustuni yo'q — shuning uchun shu yo'l).
// =====================================================================

const STALLED_DAYS = 3; // necha kundan beri harakatsiz bo'lsa signal

let lastDailySummaryDate = null;
let dailyTickRunning = false;

/**
 * DOCUMENT_LOG'dan har bir shartnoma uchun OXIRGI hujjat sanasini
 * qaytaradi: { '2609-M0001': Date, ... }
 */
async function getLastActivityMap() {
  const rows = await readSheetRange(`${DOCUMENTS_LOG_SHEET}!A2:E5000`) || [];
  const map = {};
  for (const r of rows) {
    if (!r || !r[1] || !r[0]) continue;
    const id = String(r[1]).trim().toUpperCase();
    const t = new Date(r[0]);
    if (isNaN(t.getTime())) continue;
    if (!map[id] || t > map[id]) map[id] = t;
  }
  return map;
}

async function buildDailySummary() {
  const rows = (await readSheetRange(`${DB_SHEET}!A2:AR3000`) || [])
    .filter((r) => r && String(r[DB_COL.ID] || '').trim());
  const activity = await getLastActivityMap();
  const now = new Date();
  const todayKey = new Date(now.getTime() + 5 * 3600000).toISOString().slice(0, 10);

  // Bugun hujjat yuborganlar
  const activeToday = new Set();
  for (const [id, t] of Object.entries(activity)) {
    const dayKey = new Date(t.getTime() + 5 * 3600000).toISOString().slice(0, 10);
    if (dayKey === todayKey) activeToday.add(id);
  }

  // Faol bosqichdagi talabalar (jarayoni davom etayotganlar)
  const ACTIVE_STATUSES = [
    "TO'LOV QILDI", "HUJJAT YIG'ILMOQDA", "HUJJAT TO'LIQ", 'HUJJAT TAYYOR',
    "KONTRAKT TO'LADI", 'KDB', 'ELCHIXONA HUJJATLAR', 'COA OLDI', 'HUJJATI YOQ',
  ];

  const stalled = [];   // uzoq vaqt harakatsiz
  const noActivity = []; // umuman hujjat yubormagan
  const notPaid = [];

  for (const row of rows) {
    const id = String(row[DB_COL.ID] || '').trim().toUpperCase();
    const status = String(row[DB_COL.STATUS] || '').trim().toUpperCase();
    const payment = String(row[DB_COL.PAYMENT] || '').trim().toUpperCase();
    const name = row[DB_COL.FULL_NAME] || '';
    const branch = row[DB_COL.BRANCH] || '';

    if (payment === 'NOT PAID') notPaid.push(`${id} — ${name} (${branch})`);

    if (!ACTIVE_STATUSES.includes(normalizeStatus(status).key)) continue;

    const last = activity[id];
    if (!last) {
      noActivity.push(`${id} — ${name} (${branch})`);
    } else {
      const days = Math.floor((now - last) / 86400000);
      if (days >= STALLED_DAYS) {
        stalled.push(`${id} — ${name} (${branch}) — ${days} kun`);
      }
    }
  }

  const statusCounts = countBy(rows, DB_COL.STATUS, (v) => normalizeStatus(v).key);
  const g = (k) => statusCounts[k] || 0;

  let text = `🌙 KUNLIK XULOSA — ${todayKey}\n\n`;
  text += `Jami talabalar: ${rows.length} ta\n`;
  text += `Bugun hujjat yuborganlar: ${activeToday.size} ta\n\n`;

  text += `━━ FAOL BOSQICHLAR ━━\n`;
  text += `  Hujjat yig'ilmoqda: ${g("HUJJAT YIG'ILMOQDA")} ta\n`;
  text += `  Hujjat to'liq: ${g("HUJJAT TO'LIQ")} ta\n`;
  text += `  Hujjat tayyor: ${g('HUJJAT TAYYOR')} ta\n`;
  text += `  Universitetda: ${g('UNIVERSITY 1 TOPSHIRILDI') + g('UNIVERSITY 2 TOPSHIRILDI')} ta\n`;
  text += `  Viza bosqichida: ${g("KONTRAKT TO'LADI") + g('KDB') + g('ELCHIXONA HUJJATLAR') + g('COA OLDI')} ta\n`;
  text += `  Elchixonada (viza kutilmoqda): ${g('VISAGA TOPSHIRILDI')} ta\n`;
  text += `  Hujjati yo'q: ${g('HUJJATI YOQ')} ta\n`;

  if (stalled.length > 0) {
    text += `\n⚠️ ${STALLED_DAYS}+ KUN HARAKATSIZ (${stalled.length} ta)\n`;
    text += stalled.slice(0, 20).map((s) => `  • ${s}`).join('\n');
    if (stalled.length > 20) text += `\n  ...va yana ${stalled.length - 20} ta`;
  }

  if (noActivity.length > 0) {
    text += `\n\n🔴 UMUMAN HUJJAT YUBORMAGAN (${noActivity.length} ta)\n`;
    text += noActivity.slice(0, 20).map((s) => `  • ${s}`).join('\n');
    if (noActivity.length > 20) text += `\n  ...va yana ${noActivity.length - 20} ta`;
  }

  if (notPaid.length > 0) {
    text += `\n\n💰 TO'LOV QILMAGANLAR (${notPaid.length} ta)\n`;
    text += notPaid.slice(0, 15).map((s) => `  • ${s}`).join('\n');
    if (notPaid.length > 15) text += `\n  ...va yana ${notPaid.length - 15} ta`;
  }

  if (stalled.length === 0 && noActivity.length === 0) {
    text += `\n\n✅ Harakatsiz talaba yo'q — barchasi jarayonda.`;
  }

  return text;
}

async function runDailySummaryTick() {
  if (dailyTickRunning) return;
  dailyTickRunning = true;
  try {
    if (!BOSS_CHAT_ID) return;
    const t = new Date(Date.now() + 5 * 3600000);
    const hour = t.getUTCHours();
    const minute = t.getUTCMinutes();
    const dateKey = t.toISOString().slice(0, 10);

    if (hour !== 18 || minute >= 5) return;
    if (lastDailySummaryDate === dateKey) return;
    lastDailySummaryDate = dateKey;

    const text = await buildDailySummary();
    // Telegram xabar chegarasi ~4096 belgi — kerak bo'lsa bo'linadi
    if (text.length <= 4000) {
      await sendMessage(BOSS_CHAT_ID, text);
    } else {
      for (let i = 0; i < text.length; i += 4000) {
        await sendMessage(BOSS_CHAT_ID, text.slice(i, i + 4000));
      }
    }
    console.log(`Kunlik xulosa yuborildi: ${dateKey}`);
  } catch (err) {
    console.error('Kunlik xulosa xatosi:', err);
  } finally {
    dailyTickRunning = false;
  }
}

let lastPaymentReminderDate = null;

async function runDocumentReminderTick() {
  if (reminderTickRunning) return;
  reminderTickRunning = true;
  try {
    const { hour, minute, dateKey } = getTashkentHourAndDateKey();
    const isReminderWindow = (hour === 10 || hour === 16) && minute < 5;
    if (!isReminderWindow) return;

    const reminderKey = `${dateKey}-${hour}`;
    const rows = await readSheetRange(`${DRAFT_SHEET}!A2:AW2000`);
    if (!rows) return;

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (!row) continue;
      const rowNum = i + 2;
      const status = row[1] || ''; // B
      const contractId = row[7] || ''; // H (ID)
      const missingCell = row[43] || ''; // AR (MISSING DOCS)
      const fatherName = row[35] || ''; // AJ (FATHER'S NAME)
      const motherName = row[38] || ''; // AM (MOTHER'S NAME)
      const chatId = row[46] || ''; // AU (CHAT_ID)
      const lastReminder = row[47] || ''; // AV (LAST_DOC_REMINDER)

      if (!contractId || !chatId) continue;
      // Eslatma faqat shu ikki holatda yuboriladi:
      //  - MA'LUMOT TASDIQLANDI: birinchi bosqich hujjatlari yig'ilmoqda
      //  - VIZA BOSQICHI: admin /viza orqali KDB va ota-ona statement
      //    talab qilgan, ular hali to'liq emas
      const st = String(status).toUpperCase();
      if (st !== 'MA\'LUMOT TASDIQLANDI' && st !== 'VIZA BOSQICHI') continue;
      if (lastReminder === reminderKey) continue; // shu oyna uchun allaqachon yuborilgan

      const missing = getMissingDocs(missingCell, fatherName, motherName);
      // MUHIM: bank statement (universitet) MAJBURIY emas — agar faqat
      // shu qolgan bo'lsa, isComplete() TRUE qaytaradi va kunlik
      // eslatma bu yerda to'xtaydi (haftalik eslatmaga o'tadi, pastda).
      if (isComplete(missing)) continue; // hammasi (majburiylari) topshirilgan

      await sendMessage(chatId, 'Eslatma: hujjatlaringiz hali to\'liq emas.\n\n' + buildMissingDocsText(missing), buildDocumentMenuKeyboard(missing));
      await updateCell(`${DRAFT_SHEET}!AV${rowNum}`, reminderKey);
    }
  } catch (err) {
    console.error('Eslatma tick xatosi:', err);
  } finally {
    reminderTickRunning = false;
  }
}

let bankReminderTickRunning = false;

/**
 * Bank statement (universitet uchun) MAJBURIY emas, shuning uchun
 * KUNLIK eslatmaga kirmaydi. Lekin agar talaba boshqa BARCHA
 * hujjatlarni jo'natib, faqat shu bittasi qolgan bo'lsa — HAFTADA
 * BIR MARTA (dushanba, 10:00) eslatib qo'yamiz, aks holda talaba
 * buni butunlay unutib qo'yishi mumkin.
 */
async function runBankStatementReminderTick() {
  if (bankReminderTickRunning) return;
  bankReminderTickRunning = true;
  try {
    const now = new Date();
    const tashkent = new Date(now.getTime() + 5 * 3600000);
    const dayOfWeek = tashkent.getUTCDay(); // 1 = dushanba
    const hour = tashkent.getUTCHours();
    const minute = tashkent.getUTCMinutes();
    const dateKey = tashkent.toISOString().slice(0, 10);

    if (dayOfWeek !== 1 || hour !== 10 || minute >= 5) return; // faqat dushanba, 10:00-10:05

    const reminderKey = `${dateKey}-BANK`;
    const rows = await readSheetRange(`${DRAFT_SHEET}!A2:AW2000`);
    if (!rows) return;

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (!row) continue;
      const rowNum = i + 2;
      const contractId = row[7] || ''; // H (ID)
      const missingCell = row[43] || ''; // AR (MISSING DOCS)
      const fatherName = row[35] || ''; // AJ (FATHER'S NAME)
      const motherName = row[38] || ''; // AM (MOTHER'S NAME)
      const chatId = row[46] || ''; // AU (CHAT_ID)
      const lastReminder = row[47] || ''; // AV (LAST_DOC_REMINDER)

      if (!contractId || !chatId) continue;
      if (lastReminder === reminderKey) continue;

      const missing = getMissingDocs(missingCell, fatherName, motherName);
      // Faqat shu holatda eslatamiz: bank statement (universitet)
      // hali yuborilmagan, LEKIN qolgan barcha hujjatlar topshirilgan.
      const onlyBankLeft = missing.includes('BANK_STATEMENT_UNIVERSITY')
        && missing.filter((c) => !NON_BLOCKING_CODES.includes(c)).length === 0;
      if (!onlyBankLeft) continue;

      await sendMessage(chatId,
        'Eslatma: universitet uchun bank statement hujjatingiz hali yetib kelmadi.\n\n'
        + 'Boshqa barcha hujjatlaringiz qabul qilingan — faqat shu bittasi qoldi. '
        + 'Iltimos, imkon qadar tezroq yuboring.',
        buildDocumentMenuKeyboard(missing));
      await updateCell(`${DRAFT_SHEET}!AV${rowNum}`, reminderKey);
    }
  } catch (err) {
    console.error('Bank statement eslatma xatosi:', err);
  } finally {
    bankReminderTickRunning = false;
  }
}

let preConfirmReminderTickRunning = false;

/**
 * Talaba botni ishga tushirib, shartnoma ID kiritgan (chat_id
 * yozilgan), LEKIN hali ma'lumotlarini TASDIQLAMAGAN (B ustuni
 * bo'sh) bo'lsa — bu eng xavfli holat: talaba forma o'rtasida
 * "yo'qolib qolgan". Shuning uchun kuniga 3 marta (10:00, 14:00,
 * 18:00) eslatib turamiz — bu hujjat yuborishga o'tishdagi ENG
 * MUHIM bosqich ekanini ta'kidlab.
 */
async function runPreConfirmReminderTick() {
  if (preConfirmReminderTickRunning) return;
  preConfirmReminderTickRunning = true;
  try {
    const { hour, minute, dateKey } = getTashkentHourAndDateKey();
    const isReminderWindow = (hour === 10 || hour === 14 || hour === 18) && minute < 5;
    if (!isReminderWindow) return;

    const reminderKey = `${dateKey}-PRE-${hour}`;
    const rows = await readSheetRange(`${DRAFT_SHEET}!A2:AW2000`);
    if (!rows) return;

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (!row) continue;
      const rowNum = i + 2;
      const status = row[1] || ''; // B (BOT_STATUS)
      const contractId = row[7] || ''; // H (ID)
      const chatId = row[46] || ''; // AU (CHAT_ID)
      const lastReminder = row[47] || ''; // AV (LAST_DOC_REMINDER)

      if (!contractId || !chatId) continue; // hali /start ham bosmagan
      if (String(status).trim()) continue; // B allaqachon to'ldirilgan — tasdiqlangan
      if (lastReminder === reminderKey) continue;

      await sendMessage(chatId,
        '❗️ Ma\'lumotlaringizni hali to\'liq kiritmagansiz.\n\n'
        + 'Bu — Koreyaga ketish yo\'lidagi ENG MUHIM bosqich: ma\'lumotlaringizni '
        + 'to\'liq taqdim qilib, hujjatlaringizni bizga jo\'natishingiz kerak. '
        + 'Shu bosqichsiz keyingi jarayonlar boshlanmaydi.\n\n'
        + 'Iltimos, davom eting.');
      await updateCell(`${DRAFT_SHEET}!AV${rowNum}`, reminderKey);
    }
  } catch (err) {
    console.error('Tasdiqlanmagan talaba eslatma xatosi:', err);
  } finally {
    preConfirmReminderTickRunning = false;
  }
}

// =====================================================================
// SHAXSIY PDF HISOBOT (profileReport.js) — har 10 kunda + status
// o'zgarganda. AVTOMATIK yuborish standart holatda YOQILGAN; Coolify'da
// PROFILE_AUTO_SEND=0 qo'yilsa to'xtaydi. /profil ID buyrug'i bilan
// istalgan talabaning hisobotini oldindan ko'rish mumkin.
// =====================================================================
// Standart holatda YOQILGAN. Favqulodda to'xtatish uchun: PROFILE_AUTO_SEND=0
const PROFILE_AUTO_SEND = process.env.PROFILE_AUTO_SEND !== '0';

/** Sahifa (tab) yo'q bo'lsa — yaratadi va sarlavha qatorini yozadi. */
async function ensureSheet(title, headers) {
  const client = await auth.getClient();
  const sheets = google.sheets({ version: 'v4', auth: client });
  const meta = await sheets.spreadsheets.get({ spreadsheetId: SHEET_ID, fields: 'sheets.properties.title' });
  const exists = (meta.data.sheets || []).some((sh) => sh.properties && sh.properties.title === title);
  if (exists) return;
  await sheets.spreadsheets.batchUpdate({
    spreadsheetId: SHEET_ID,
    resource: { requests: [{ addSheet: { properties: { title } } }] },
  });
  await sheets.spreadsheets.values.update({
    spreadsheetId: SHEET_ID, range: `${title}!A1`, valueInputOption: 'RAW', resource: { values: [headers] },
  });
  console.log(`"${title}" sahifasi yaratildi.`);
}

const profileService = createProfileService({
  readSheetRange, updateCell, appendRow, ensureSheet,
  getMissingDocs, isComplete, DOCUMENT_TYPES, NON_BLOCKING_CODES,
  botToken: BOT_TOKEN, autoSend: PROFILE_AUTO_SEND,
});

app.listen(PORT, () => {
  console.log(`Student bot ${PORT} portida ishga tushdi`);
  // Telegram "Menu" tugmasi uchun buyruqlar ro'yxatini ro'yxatdan
  // o'tkazamiz (bir marta, server ishga tushganda yetarli)
  registerDefaultCommands().catch((e) => console.error('setMyCommands xatosi:', e));
  setInterval(runDocumentReminderTick, 5 * 60 * 1000);
  setInterval(runPaymentReminderTick, 5 * 60 * 1000);
  setInterval(runStatusWatchTick, 5 * 60 * 1000);
  setInterval(runDailySummaryTick, 5 * 60 * 1000);
  setInterval(runBankStatementReminderTick, 5 * 60 * 1000);
  setInterval(runPreConfirmReminderTick, 5 * 60 * 1000);
  setInterval(() => profileService.runTick(), 5 * 60 * 1000);
  console.log(`Shaxsiy PDF hisobot: avtomatik yuborish ${PROFILE_AUTO_SEND ? 'YOQILGAN' : 'o\'chirilgan (/profil bilan sinash mumkin)'}`);
});

// Testlar uchun (ishlab chiqarishga ta'sir qilmaydi)
module.exports = { runStatusWatchTick };
