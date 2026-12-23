'use strict';
const zlib = require('zlib');
const { displayPhone } = require('../utils/phone');

// Excel keeps only 15 digits of a number, so an 18-digit Ad ID in a CSV turns into
// 1.20E+17 and its last digits are lost for good. In a real workbook every such value
// is a text cell, exactly as stored in the CRM.
//
// The file is written straight to compressed XML, a few hundred rows at a time: the xlsx
// package builds every cell in memory first and needs 700 MB+ for a full export.

const MAX_CELL = 32767;                      // Excel's limit for one cell
const EXCEL_EPOCH = Date.UTC(1899, 11, 30);
const DAY = 86400000, MANILA = 8 * 3600000;
const CHUNK = 500;                           // rows per write

// Index of each style in STYLES_XML's cellXfs
const STYLE = { text: 1, date: 2, datetime: 3, money: 4, header: 5 };
const KINDS = {
  created_at: 'datetime', booking_date: 'date', appointment_date: 'date', follow_up_date: 'date',
  age: 'number', companion_age: 'number', total_price: 'money', phone: 'phone', companion_phone: 'phone',
};
const WIDTHS = {
  record_id: 23, created_at: 17, branch: 14, booking_status: 20, first_name: 18, last_name: 18,
  phone: 16, companion_phone: 16, email: 28, social_media: 22, treatment: 20, promo: 16,
  ad_interacted: 24, booking_details: 40, remarks: 40, purchase_details: 40,
};

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
const xml = (v) => String(v)
  .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '')   // not allowed in XML
  .slice(0, MAX_CELL).replace(/[&<>"]/g, c => ESC[c]);

const colName = (i) => (i >= 26 ? colName(Math.floor(i / 26) - 1) : '') + String.fromCharCode(65 + (i % 26));

const textCell = (ref, v, style = STYLE.text) =>
  `<c r="${ref}" s="${style}" t="inlineStr"><is><t xml:space="preserve">${xml(v)}</t></is></c>`;
const numCell = (ref, n, style) => `<c r="${ref}"${style ? ` s="${style}"` : ''}><v>${n}</v></c>`;

function cell(ref, key, v) {
  if (v === null || v === undefined || v === '') return '';
  if (typeof v === 'boolean') return `<c r="${ref}" t="b"><v>${v ? 1 : 0}</v></c>`;
  const kind = KINDS[key];
  if (!kind) return textCell(ref, v);
  if (kind === 'phone') return textCell(ref, displayPhone(v));
  let n;
  if (kind === 'datetime')  n = (new Date(v).getTime() + MANILA - EXCEL_EPOCH) / DAY;
  // DATE columns arrive as midnight UTC, so the UTC day is the stored day
  else if (kind === 'date') n = Math.round((new Date(v).getTime() - EXCEL_EPOCH) / DAY);
  else                      n = Number(v);
  return Number.isFinite(n) ? numCell(ref, n, STYLE[kind]) : textCell(ref, v);
}

const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const NS = 'http://schemas.openxmlformats.org';
const STATIC_FILES = {
  '[Content_Types].xml': `${HEAD}<Types xmlns="${NS}/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`,
  '_rels/.rels': `${HEAD}<Relationships xmlns="${NS}/package/2006/relationships"><Relationship Id="rId1" Type="${NS}/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
  'xl/_rels/workbook.xml.rels': `${HEAD}<Relationships xmlns="${NS}/package/2006/relationships"><Relationship Id="rId1" Type="${NS}/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${NS}/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`,
  'xl/workbook.xml': `${HEAD}<workbook xmlns="${NS}/spreadsheetml/2006/main" xmlns:r="${NS}/officeDocument/2006/relationships"><sheets><sheet name="Bookings" sheetId="1" r:id="rId1"/></sheets></workbook>`,
  'xl/styles.xml': `${HEAD}<styleSheet xmlns="${NS}/spreadsheetml/2006/main"><numFmts count="2"><numFmt numFmtId="164" formatCode="yyyy\\-mm\\-dd"/><numFmt numFmtId="165" formatCode="yyyy\\-mm\\-dd\\ hh:mm"/></numFmts><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="6"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="49" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="4" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`,
};

function* sheetXml(rows, cols) {
  const names = cols.map((_, i) => colName(i));
  const last = `${names[names.length - 1]}${rows.length + 1}`;
  yield `${HEAD}<worksheet xmlns="${NS}/spreadsheetml/2006/main"><dimension ref="A1:${last}"/>`
    + '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>'
    + `<cols>${cols.map(([h, k], i) => `<col min="${i + 1}" max="${i + 1}" width="${WIDTHS[k] || Math.max(12, h.length + 2)}" customWidth="1"/>`).join('')}</cols>`
    + `<sheetData><row r="1">${cols.map(([h], i) => textCell(`${names[i]}1`, h, STYLE.header)).join('')}</row>`;
  for (let i = 0; i < rows.length; i += CHUNK) {
    let out = '';
    for (let j = i; j < Math.min(i + CHUNK, rows.length); j++) {
      // Fixed height: a multi-line note must not stretch its row down the screen
      out += `<row r="${j + 2}" ht="15" customHeight="1">`;
      for (let c = 0; c < cols.length; c++) out += cell(`${names[c]}${j + 2}`, cols[c][1], rows[j][cols[c][1]]);
      out += '</row>';
    }
    yield out;
  }
  yield `</sheetData><autoFilter ref="A1:${last}"/></worksheet>`;
}

const CRC = Array.from({ length: 256 }, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xEDB88320 ^ (n >>> 1) : n >>> 1; return n >>> 0; });
const crc32 = (buf, crc) => { for (let i = 0; i < buf.length; i++) crc = CRC[(crc ^ buf[i]) & 0xFF] ^ (crc >>> 8); return crc; };

async function deflate(parts) {
  const z = zlib.createDeflateRaw({ level: 5 });
  const chunks = [];
  z.on('data', c => chunks.push(c));
  const ended = new Promise((ok, fail) => { z.on('end', ok); z.on('error', fail); });
  let crc = 0xFFFFFFFF, size = 0;
  for (const part of parts) {
    const buf = Buffer.from(part, 'utf8');
    crc = crc32(buf, crc); size += buf.length;
    // Waiting for each piece keeps memory flat and lets other requests run in between
    await new Promise((ok, fail) => z.write(buf, e => (e ? fail(e) : ok())));
  }
  z.end();
  await ended;
  return { data: Buffer.concat(chunks), crc: (crc ^ 0xFFFFFFFF) >>> 0, size };
}

// rows: bookings; cols: [[header, column], ...]  → xlsx Buffer
async function bookingsWorkbook(rows, cols) {
  const files = [...Object.entries(STATIC_FILES).map(([n, x]) => [n, [x]]), ['xl/worksheets/sheet1.xml', sheetXml(rows, cols)]];
  const out = [], directory = [];
  let offset = 0;
  for (const [name, parts] of files) {
    const { data, crc, size } = await deflate(parts);
    const n = Buffer.from(name);
    const info = Buffer.alloc(26);             // fields shared by the local and central headers
    info.writeUInt16LE(20, 0);                 // version needed
    info.writeUInt16LE(8, 4);                  // deflate
    info.writeUInt16LE(0x21, 8);               // 1980-01-01
    info.writeUInt32LE(crc, 10); info.writeUInt32LE(data.length, 14); info.writeUInt32LE(size, 18);
    info.writeUInt16LE(n.length, 22);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(offset, 10);
    directory.push(Buffer.from('PK\x01\x02\x14\x00', 'latin1'), info, tail, n);
    out.push(Buffer.from('PK\x03\x04', 'latin1'), info, n, data);
    offset += 30 + n.length + data.length;
  }
  const dir = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.write('PK\x05\x06', 0, 'latin1');
  end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(dir.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...out, dir, end]);
}

module.exports = { bookingsWorkbook };
