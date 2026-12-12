/**
 * Simple CSV parser for the bulk import feature.
 * Handles quoted fields, escaped quotes, and standard CSV format.
 * Returns array of objects with column headers as keys.
 */

export function parseCsv(csvText: string): Record<string, string>[] {
  const lines = csvText.trim().split(/\r?\n/);
  if (lines.length < 2) return [];

  // Parse header
  const headers = parseCsvLine(lines[0]);
  if (headers.length === 0) return [];

  const result: Record<string, string>[] = [];

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue; // Skip empty lines

    const values = parseCsvLine(line);
    if (values.length !== headers.length) {
      // Pad or truncate to match headers
      if (values.length < headers.length) {
        values.push(...new Array(headers.length - values.length).fill(""));
      } else {
        values.splice(headers.length);
      }
    }

    const row: Record<string, string> = {};
    for (let j = 0; j < headers.length; j++) {
      row[headers[j].toLowerCase().trim()] = values[j];
    }
    result.push(row);
  }

  return result;
}

/**
 * Parses a single CSV line respecting quoted fields.
 */
function parseCsvLine(line: string): string[] {
  const result: string[] = [];
  let current = "";
  let inQuotes = false;
  let i = 0;

  while (i < line.length) {
    const char = line[i];

    if (char === '"') {
      if (inQuotes) {
        // Check for escaped quote
        if (i + 1 < line.length && line[i + 1] === '"') {
          current += '"';
          i += 2;
          continue;
        }
        // End of quoted field
        inQuotes = false;
      } else {
        // Start of quoted field
        inQuotes = true;
      }
    } else if (char === ',' && !inQuotes) {
      // Field separator
      result.push(current);
      current = "";
    } else {
      current += char;
    }
    i++;
  }

  // Add last field
  result.push(current);

  return result;
}