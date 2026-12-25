// CSV and XLSX generation.
// CSV: UTF-8 BOM + comma separated (AI friendly, opens in Excel).
// XLSX: styled sheet with links, autofilter and optional embedded product photos.

import ExcelJS from 'exceljs';
import { EXPORT_COLUMNS } from './normalize.js';

const URL_COLUMNS = new Set(['listing_url', 'image_url', 'seller_url']);

function csvEscape(value) {
  if (value === null || value === undefined) return '';
  let s = typeof value === 'string' ? value : String(value);
  // Guard against spreadsheet formula injection when the CSV is opened in Excel.
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  if (/[",\r\n]/.test(s) || /^\s|\s$/.test(s)) {
    return '"' + s.replace(/"/g, '""') + '"';
  }
  return s;
}

/** CSV string (with BOM) for export rows. */
export function buildCsv(rows) {
  const header = EXPORT_COLUMNS.map((c) => c.header).join(',');
  const lines = [header];
  for (const row of rows) {
    lines.push(EXPORT_COLUMNS.map((c) => csvEscape(row[c.key])).join(','));
  }
  return '\uFEFF' + lines.join('\r\n') + '\r\n';
}

function cellValue(row, column) {
  const v = row[column.key];
  if (v === null || v === undefined) return null;
  if (URL_COLUMNS.has(column.key) && typeof v === 'string' && /^https?:\/\//.test(v)) {
    return { text: v, hyperlink: v };
  }
  return v;
}

/**
 * Build an XLSX buffer.
 * @param {object[]} rows export rows (see buildExportRow)
 * @param {{ query?: string, filters?: object, imageBuffers?: Array<{buffer:Buffer, ext:string}|null> }} opts
 */
export async function buildXlsx(rows, { query = '', filters = {}, imageBuffers = null } = {}) {
  const embedImages = Array.isArray(imageBuffers);
  const wb = new ExcelJS.Workbook();
  wb.creator = 'BolhaScraper';
  wb.created = new Date();

  const ws = wb.addWorksheet('Listings', {
    views: [{ state: 'frozen', ySplit: 1 }],
  });
  const columns = EXPORT_COLUMNS.map((c) => ({
    header: c.header,
    key: c.key,
    width: Math.min(Math.max(c.width, 9), 61),
  }));
  if (embedImages) columns.push({ header: 'photo', key: 'photo', width: 22 });
  ws.columns = columns;

  const headerRow = ws.getRow(1);
  headerRow.height = 22;
  headerRow.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 11 };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F2937' } };
    cell.alignment = { vertical: 'middle', horizontal: 'left' };
    cell.border = { bottom: { style: 'thin', color: { argb: 'FFFF6B1A' } } };
  });
  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: columns.length } };

  const photoColIdx = EXPORT_COLUMNS.length; // 0-based index of appended photo column
  const wideCols = new Set(['description', 'attributes', 'photos']);
  const urlCols = new Set(['image_url', 'listing_url', 'seller_url']);
  const imageIds = [];

  if (embedImages) {
    for (let i = 0; i < imageBuffers.length; i++) {
      const ib = imageBuffers[i];
      if (!ib) {
        imageIds.push(null);
        continue;
      }
      try {
        const id = wb.addImage({ buffer: ib.buffer, extension: ib.ext });
        imageIds.push(id);
      } catch {
        imageIds.push(null);
      }
    }
  }

  rows.forEach((r, idx) => {
    const rowNumber = idx + 2;
    const row = ws.getRow(rowNumber);
    for (let c = 0; c < columns.length; c++) {
      const column = columns[c];
      if (!column.key || column.key === 'photo') continue;
      const val = cellValue(r, column);
      const cell = row.getCell(c + 1);
      cell.value = val;
      if (wideCols.has(column.key)) {
        cell.alignment = { vertical: 'top', wrapText: true };
      } else if (urlCols.has(column.key) && val) {
        cell.font = { color: { argb: 'FF0B63C5' }, underline: true };
        cell.alignment = { vertical: 'top' };
      } else {
        cell.alignment = { vertical: 'top' };
      }
    }
    if (embedImages && imageIds[idx] !== null && imageIds[idx] !== undefined) {
      try {
        ws.addImage(imageIds[idx], {
          tl: { col: photoColIdx + 0.08, row: idx + 1 + 0.08 },
          ext: { width: 112, height: 84 },
        });
        row.height = 68;
      } catch {}
    }
    if (!row.height) row.height = 18;
  });

  const info = wb.addWorksheet('Export info');
  info.columns = [{ width: 22 }, { width: 90 }];
  info.addRow(['Query', query || '']);
  info.addRow(['Filters', JSON.stringify(filters || {})]);
  info.addRow(['Generated at', new Date().toISOString()]);
  info.addRow(['Listings', rows.length]);
  info.addRow(['Source', 'https://www.bolha.com']);
  info.addRow([
    'Notes',
    'Prices are in EUR. image_url/photos are links to photos hosted on bolha.com (photos column = all photos, separated by " | "). detail_ok=no means detail fetch failed and only search-result fields are present.',
  ]);
  info.getColumn(1).font = { bold: true };

  const buf = await wb.xlsx.writeBuffer();
  return Buffer.from(buf);
}
