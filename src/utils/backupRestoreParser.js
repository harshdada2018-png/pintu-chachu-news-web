/**
 * Zero-dependency browser ZIP/JSON parser for PublicSpark Disaster Recovery Backups.
 * Supports:
 * - PublicSpark_5Day_Backup.zip (extracts 1_backup_summary.txt + inner 2_database_backup.zip)
 * - 2_database_backup.zip or local server/data backup .zip
 * - Raw JSON export payload ({ datasets: { ... } })
 */

const KNOWN_DATASET_KEYS = new Set([
  'articles',
  'categories',
  'translations',
  'settings',
  'presets',
  'poll',
  'staff',
  'confidential_tips',
  'grievances',
  'ad_history',
  'media_library'
]);

async function inflateRawBytes(compressedBytes) {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('This browser does not support DecompressionStream for .zip extraction.');
  }
  const ds = new DecompressionStream('deflate-raw');
  const writer = ds.writable.getWriter();
  writer.write(compressedBytes);
  writer.close();
  const ab = await new Response(ds.readable).arrayBuffer();
  return new Uint8Array(ab);
}

function findEocdOffset(view) {
  const minOffset = Math.max(0, view.byteLength - 65557);
  for (let i = view.byteLength - 22; i >= minOffset; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      return i;
    }
  }
  return -1;
}

export async function extractZipEntries(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocdOffset = findEocdOffset(view);
  if (eocdOffset < 0) {
    throw new Error('Invalid or corrupted ZIP archive (EOCD signature not found).');
  }

  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);
  const decoder = new TextDecoder('utf-8');
  const entries = {};

  let ptr = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    if (ptr + 46 > bytes.length || view.getUint32(ptr, true) !== 0x02014b50) {
      break;
    }
    const method = view.getUint16(ptr + 10, true);
    const compSize = view.getUint32(ptr + 20, true);
    const nameLen = view.getUint16(ptr + 28, true);
    const extraLen = view.getUint16(ptr + 30, true);
    const commentLen = view.getUint16(ptr + 32, true);
    const localHeaderOffset = view.getUint32(ptr + 42, true);
    const name = decoder.decode(bytes.subarray(ptr + 46, ptr + 46 + nameLen));
    ptr += 46 + nameLen + extraLen + commentLen;

    if (name.endsWith('/')) continue;

    const lfhNameLen = view.getUint16(localHeaderOffset + 26, true);
    const lfhExtraLen = view.getUint16(localHeaderOffset + 28, true);
    const dataStart = localHeaderOffset + 30 + lfhNameLen + lfhExtraLen;
    const rawSlice = bytes.subarray(dataStart, dataStart + compSize);

    if (method === 0) {
      entries[name] = rawSlice;
    } else if (method === 8) {
      entries[name] = await inflateRawBytes(rawSlice);
    } else {
      throw new Error(`Unsupported ZIP compression method (${method}) for ${name}.`);
    }
  }
  return entries;
}

function mapJsonEntriesToDatasets(entries, decoder) {
  const datasets = {};
  for (const [entryName, rawBytes] of Object.entries(entries)) {
    const baseName = entryName.split('/').pop() || '';
    if (!baseName.toLowerCase().endsWith('.json')) continue;
    let key = baseName.slice(0, -5);
    if (key === 'newsroom_staff') key = 'staff';
    if (!KNOWN_DATASET_KEYS.has(key)) continue;
    const text = decoder.decode(rawBytes);
    datasets[key] = JSON.parse(text);
  }
  return datasets;
}

export async function parseBackupArchiveFile(file) {
  if (!file) throw new Error('No backup file selected.');
  const fileName = String(file.name || '').toLowerCase();
  const decoder = new TextDecoder('utf-8');

  if (fileName.endsWith('.json')) {
    const parsed = JSON.parse(await file.text());
    const datasets = parsed?.datasets && typeof parsed.datasets === 'object' ? parsed.datasets : parsed;
    return { summaryText: '', datasets };
  }

  if (!fileName.endsWith('.zip')) {
    throw new Error('Please select a valid .zip or .json backup file.');
  }

  const buffer = await file.arrayBuffer();
  const outerEntries = await extractZipEntries(buffer);
  let summaryText = '';
  if (outerEntries['1_backup_summary.txt']) {
    summaryText = decoder.decode(outerEntries['1_backup_summary.txt']);
  }

  let datasets = {};
  const innerZipEntry = Object.keys(outerEntries).find((k) => k.toLowerCase().endsWith('2_database_backup.zip'));
  if (innerZipEntry) {
    const innerEntries = await extractZipEntries(outerEntries[innerZipEntry]);
    datasets = mapJsonEntriesToDatasets(innerEntries, decoder);
  } else {
    datasets = mapJsonEntriesToDatasets(outerEntries, decoder);
  }

  if (Object.keys(datasets).length === 0) {
    throw new Error('No valid database JSON datasets found inside the backup archive.');
  }

  return { summaryText, datasets };
}

