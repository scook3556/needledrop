import fs from 'node:fs';
import path from 'node:path';

const JSON_PATH = path.resolve('data/songs.json');
const CSV_PATH = path.resolve('master-songs.csv');
const HEADERS = ['id', 'title', 'artist', 'year', 'decade', 'genre', 'category', 'difficulty', 'itunesTrackId'];
const VALID_GENRES = new Set(['Rock', 'Pop', 'Alt-Rock', 'Hip-Hop/R&B', 'Country', 'Classics']);

function escapeCsvCell(value) {
  if (value === null || value === undefined) return '';
  const str = String(value);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

/**
 * Full RFC 4180 CSV parser supporting quoted fields, embedded commas, newlines, and "" escapes.
 */
function parseCsv(text) {
  const clean = text.replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    const next = clean[i + 1];

    if (inQuotes) {
      if (ch === '"' && next === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\r' && next === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
      i++;
    } else if (ch === '\n' || ch === '\r') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }

  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }

  return rows.filter((r) => r.some((v) => v.trim().length > 0));
}

function exportCsv() {
  const songs = JSON.parse(fs.readFileSync(JSON_PATH, 'utf8'));
  const lines = [HEADERS.join(',')];

  for (const song of songs) {
    lines.push(HEADERS.map((key) => escapeCsvCell(song[key])).join(','));
  }

  // UTF-8 BOM ensures accented artist/song names (Beyoncé, Måneskin, ROSÉ) load cleanly in Sheets/Excel
  fs.writeFileSync(CSV_PATH, '\uFEFF' + lines.join('\r\n') + '\r\n', 'utf8');
  console.log(`Exported ${songs.length} songs to ${CSV_PATH}`);
}

function importCsv() {
  if (!fs.existsSync(CSV_PATH)) {
    throw new Error(`CSV file not found at ${CSV_PATH}`);
  }

  const rows = parseCsv(fs.readFileSync(CSV_PATH, 'utf8'));
  if (rows.length < 2) {
    throw new Error('CSV appears empty or missing song rows.');
  }

  const headerMap = new Map(rows[0].map((h, i) => [h.trim().toLowerCase(), i]));
  const get = (row, key) => {
    const idx = headerMap.get(key.toLowerCase());
    return idx === undefined ? '' : String(row[idx] ?? '').trim();
  };

  const songs = [];
  const usedIds = new Set();
  const seenPairs = new Set();
  const warnings = [];
  let nextNum = 1;

  for (let r = 1; r < rows.length; r++) {
    const row = rows[r];
    const rowLabel = `Row ${r + 1}`;
    const title = get(row, 'title');
    const artist = get(row, 'artist');

    if (!title || !artist) {
      warnings.push(`${rowLabel}: skipped (missing title or artist)`);
      continue;
    }

    const pair = `${title}|${artist}`.toLowerCase();
    if (seenPairs.has(pair)) {
      warnings.push(`${rowLabel}: skipped duplicate "${title}" — ${artist}`);
      continue;
    }
    seenPairs.add(pair);

    const yearRaw = get(row, 'year');
    const year = parseInt(yearRaw, 10);
    if (!Number.isFinite(year) || year < 1900 || year > 2099) {
      warnings.push(`${rowLabel}: invalid year "${yearRaw}" for "${title}" — skipping`);
      continue;
    }

    const derivedDecade = `${Math.floor(year / 10) * 10}s`;
    const decade = get(row, 'decade') || derivedDecade;
    if (decade !== derivedDecade) {
      warnings.push(`${rowLabel}: adjusted decade for "${title}" (${year}) from "${decade}" to "${derivedDecade}"`);
    }

    const genre = get(row, 'genre') || 'Pop';
    if (!VALID_GENRES.has(genre)) {
      warnings.push(`${rowLabel}: non-standard genre "${genre}" on "${title}"`);
    }

    const categoryRaw = get(row, 'category');
    const category = categoryRaw.length > 0 ? categoryRaw : null;

    const diffRaw = parseInt(get(row, 'difficulty'), 10);
    const difficulty = Number.isFinite(diffRaw) ? Math.max(1, Math.min(5, diffRaw)) : 3;

    const trackRaw = get(row, 'itunesTrackId');
    const itunesTrackId = trackRaw.length > 0 ? (Number.isFinite(Number(trackRaw)) ? Number(trackRaw) : trackRaw) : null;

    let id = get(row, 'id');
    if (!id || usedIds.has(id)) {
      while (usedIds.has(`s${String(nextNum).padStart(3, '0')}`)) nextNum++;
      id = `s${String(nextNum).padStart(3, '0')}`;
    }
    usedIds.add(id);

    songs.push({
      id,
      title,
      artist,
      year,
      decade: derivedDecade,
      genre,
      category,
      difficulty,
      itunesTrackId
    });
  }

  fs.writeFileSync(JSON_PATH, JSON.stringify(songs, null, 2) + '\n', 'utf8');
  console.log(`Imported ${songs.length} songs into ${JSON_PATH}`);
  if (warnings.length > 0) {
    console.log(`Warnings (${warnings.length}):\n- ${warnings.join('\n- ')}`);
  }
}

const command = process.argv[2];
if (command === 'export') {
  exportCsv();
} else if (command === 'import') {
  importCsv();
} else {
  console.log('Usage:\n  node scripts/csv-sync.mjs export   (data/songs.json -> master-songs.csv)\n  node scripts/csv-sync.mjs import   (master-songs.csv -> data/songs.json)');
  process.exitCode = 1;
}
