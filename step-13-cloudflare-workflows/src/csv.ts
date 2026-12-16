/**
 * Small CSV reader for the bulk import feature.
 *
 * It keeps the header names as the learner wrote them (`customerId`, not
 * `customerid`) and returns them separately, so a caller can check that the
 * required columns exist before reading rows. Quoted fields, escaped quotes and
 * a leading byte-order mark are handled; a field that spans several lines is
 * not, because an order CSV has one order per line.
 */

export interface ParsedCsv {
  /** The header row, trimmed and in file order. Empty when there is no header. */
  headers: string[];
  /** One object per data row, keyed by the header names. */
  rows: Record<string, string>[];
}

export function parseCsv(csvText: string): ParsedCsv {
  // A spreadsheet export often starts with a byte-order mark, which would hide
  // the first header behind an invisible character.
  const text = csvText.replace(/^\uFEFF/, "").trim();
  if (text.length === 0) return { headers: [], rows: [] };

  const lines = text.split(/\r?\n/);
  const headers = parseCsvLine(lines[0]).map((header) => header.trim());
  if (headers.length === 0 || headers.every((header) => header.length === 0)) {
    return { headers: [], rows: [] };
  }

  const rows: Record<string, string>[] = [];
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line.length === 0) continue; // Skip blank lines between rows.

    const values = parseCsvLine(line);
    if (values.length !== headers.length) {
      // Pad or truncate so a stray comma cannot shift every later column.
      if (values.length < headers.length) {
        values.push(...new Array(headers.length - values.length).fill(""));
      } else {
        values.splice(headers.length);
      }
    }

    const row: Record<string, string> = {};
    for (let j = 0; j < headers.length; j++) {
      row[headers[j]] = values[j];
    }
    rows.push(row);
  }

  return { headers, rows };
}

/**
 * Reads a column without caring about the header's capitalisation, so
 * `customerId`, `customerid` and `CustomerID` all work.
 */
export function getCsvField(
  row: Record<string, string>,
  name: string,
): string | undefined {
  const direct = row[name];
  if (direct !== undefined) return direct;

  const key = Object.keys(row).find(
    (header) => header.toLowerCase() === name.toLowerCase(),
  );
  return key === undefined ? undefined : row[key];
}

/** Parses a single CSV line, respecting quoted fields and escaped quotes. */
function parseCsvLine(line: string): string[] {
  const result: string[] = [];
  let current = "";
  let inQuotes = false;
  let i = 0;

  while (i < line.length) {
    const char = line[i];

    if (char === '"') {
      if (inQuotes) {
        // Two quotes inside a quoted field mean one literal quote.
        if (i + 1 < line.length && line[i + 1] === '"') {
          current += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
      } else {
        inQuotes = true;
      }
    } else if (char === "," && !inQuotes) {
      result.push(current);
      current = "";
    } else {
      current += char;
    }
    i++;
  }

  result.push(current);
  return result;
}
