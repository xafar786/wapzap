// Reads an uploaded contact list (Excel .xlsx or CSV) for the number checker.
// More forgiving than the campaign CSV: it finds the phone number column by
// itself, and the name column and header row are optional.
import { parse } from 'csv-parse/sync';
import { readSheet } from 'read-excel-file/node';
import { normaliseNumber } from './csv.js';

export const MAX_ROWS = 10000;

const NUMBER_HEADER = /phone|mobile|number|whats\s*app|\bcell|\btel|contact|\bno\b/i;
const NAME_HEADER = /name|contact|business|company|customer|client/i;
const SAMPLE_ROWS = 200;

function decodeText(buffer) {
  if (buffer[0] === 0xff && buffer[1] === 0xfe) return new TextDecoder('utf-16le').decode(buffer);
  if (buffer[0] === 0xfe && buffer[1] === 0xff) return new TextDecoder('utf-16be').decode(buffer);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    return new TextDecoder('windows-1252').decode(buffer); // what Excel writes on many Windows PCs
  }
}

// Excel separates "CSV" columns with ; or tabs in some countries.
function guessDelimiter(text) {
  const firstLine = text.split(/\r?\n/).find((l) => l.trim()) || '';
  return [',', ';', '\t'].map((d) => [d, firstLine.split(d).length]).sort((a, b) => b[1] - a[1])[0][0];
}

// Returns the file as rows of trimmed strings: [{ row: 1, cells: [...] }].
async function readTable(buffer) {
  let table;
  if (buffer[0] === 0x50 && buffer[1] === 0x4b) {
    try {
      table = await readSheet(buffer);
    } catch {
      throw new Error('Could not read this Excel file. Save it again as .xlsx or CSV and retry.');
    }
  } else if (buffer[0] === 0xd0 && buffer[1] === 0xcf) {
    throw new Error('This is an old .xls (or password-protected) Excel file. Save it as a normal .xlsx or CSV and upload that.');
  } else if (buffer.subarray(0, 4).toString('latin1') === '%PDF') {
    throw new Error('This is a PDF. Upload an Excel (.xlsx) or CSV file.');
  } else {
    const text = decodeText(buffer);
    try {
      table = parse(text, { bom: true, delimiter: guessDelimiter(text), relax_column_count: true, relax_quotes: true });
    } catch (err) {
      throw new Error('Could not read the file: ' + err.message);
    }
  }
  return table
    .map((cells, i) => ({ row: i + 1, cells: cells.map((c) => String(c ?? '').trim()) }))
    .filter((r) => r.cells.some(Boolean));
}

// 923001234567 shown as 9.23E+11: the real digits may be gone, so never guess.
const isShortened = (text) => /^\d+([.,]\d+)?E\+?\d+$/i.test(text);

// A cell normally holds one number, but may list several: "0300 1234567 / 0321 7654321".
function numbersIn(text) {
  if (!text || isShortened(text)) return [];
  const parts = text.split(/[,;/|\n]+/).map((p) => normaliseNumber(p)).filter(Boolean);
  if (parts.length > 1) return parts;
  const whole = normaliseNumber(text);
  return whole ? [whole] : parts;
}

// Which column has the numbers, which has the names, and is there a header row?
function findColumns(table) {
  const first = table[0].cells;
  const body = table.slice(1, SAMPLE_ROWS + 1);
  const width = Math.max(...table.slice(0, SAMPLE_ROWS + 1).map((r) => r.cells.length));

  let numberCol = -1;
  let best = 0;
  for (let col = 0; col < width; col++) {
    const hits = [table[0], ...body].filter((r) => numbersIn(r.cells[col]).length).length;
    if (!hits) continue;
    // A fitting title beats a column that merely looks like numbers (IDs, prices).
    const score = hits + (NUMBER_HEADER.test(first[col] || '') ? 1e6 : 0);
    if (score > best) {
      best = score;
      numberCol = col;
    }
  }
  if (numberCol < 0) throw new Error('No phone numbers were found in this file.');

  // A header is a title such as "Phone": text without digits above the numbers.
  const top = first[numberCol] || '';
  const hasHeader = !numbersIn(top).length && !/\d{4}/.test(top);
  const others = [...Array(width).keys()].filter((c) => c !== numberCol);
  let nameCol = -1;
  if (hasHeader) {
    nameCol =
      others.find((c) => /^(full\s*)?name$/i.test(first[c] || '')) ??
      others.find((c) => /name/i.test(first[c] || '')) ??
      others.find((c) => NAME_HEADER.test(first[c] || '') && !NUMBER_HEADER.test(first[c] || '')) ??
      -1;
  } else {
    nameCol = others.find((c) => /\p{L}/u.test(first[c] || '')) ?? -1;
  }
  return { numberCol, nameCol, hasHeader };
}

// Returns { rows: [{ row, name, raw, number, display, status, reason }], numberColumn, nameColumn }.
// status: pending (to be checked) | invalid | duplicate
export async function parseSheet(buffer) {
  const table = await readTable(buffer);
  if (!table.length) throw new Error('The file is empty.');
  if (table.length > MAX_ROWS + 1) {
    throw new Error(`This file has ${table.length} rows. The limit is ${MAX_ROWS} per file, so split it into smaller files.`);
  }

  const { numberCol, nameCol, hasHeader } = findColumns(table);
  const seen = new Map(); // number -> first row it appeared in
  const rows = [];
  for (const { row, cells } of hasHeader ? table.slice(1) : table) {
    const raw = cells[numberCol] || '';
    const base = { row, name: (nameCol >= 0 && cells[nameCol]) || '', raw, number: null, display: null };
    const found = numbersIn(raw);
    if (!found.length) {
      const reason = !raw
        ? 'Missing number'
        : isShortened(raw)
          ? 'Excel shortened this number. Format the column as Text and save again'
          : 'Not a valid phone number';
      rows.push({ ...base, status: 'invalid', reason });
      continue;
    }
    for (const { number, display } of found) {
      const earlier = seen.get(number);
      if (earlier === undefined) seen.set(number, row);
      rows.push({
        ...base,
        number,
        display,
        status: earlier === undefined ? 'pending' : 'duplicate',
        reason: earlier === undefined ? null : `Same number as row ${earlier}`,
      });
    }
  }

  const title = (col) => (col < 0 ? null : (hasHeader && table[0].cells[col]) || `Column ${col + 1}`);
  return { rows, numberColumn: title(numberCol), nameColumn: title(nameCol) };
}
