import { readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const MIGRATIONS_DIR = join(__dirname, 'scripts/../migrations');

const content = readFileSync(join(MIGRATIONS_DIR, '0001_z_reconcile_step06_baseline.sql'), 'utf-8');

// The splitStatements function from migrateLib.ts
function splitStatements(content) {
  const normalized = content.replace(/\r\n/g, '\n');
  const statements = [];

  let current = '';
  let state = 'normal';
  let blockDepth = 0;
  let dollarTag = '';
  let hasCode = false;

  for (let i = 0; i < normalized.length; i++) {
    const char = normalized[i];
    const next = normalized[i + 1];

    if (state === 'lineComment') {
      current += char;
      if (char === '\n') state = 'normal';
      continue;
    }

    if (state === 'blockComment') {
      current += char;
      if (char === '/' && next === '*') {
        blockDepth++;
        current += next;
        i++;
      } else if (char === '*' && next === '/') {
        blockDepth--;
        current += next;
        i++;
        if (blockDepth === 0) state = 'normal';
      }
      continue;
    }

    if (state === 'singleQuote') {
      current += char;
      if (char === "'" && next === "'") {
        current += next;
        i++;
      } else if (char === "'") {
        state = 'normal';
      }
      continue;
    }

    if (state === 'doubleQuote') {
      current += char;
      if (char === '"' && next === '"') {
        current += next;
        i++;
      } else if (char === '"') {
        state = 'normal';
      }
      continue;
    }

    if (state === 'dollarQuote') {
      if (normalized.startsWith(dollarTag, i)) {
        current += dollarTag;
        i += dollarTag.length - 1;
        state = 'normal';
      } else {
        current += char;
      }
      continue;
    }

    if (char === '-' && next === '-') {
      state = 'lineComment';
      current += char + next;
      i++;
      continue;
    }
    if (char === '/' && next === '*') {
      state = 'blockComment';
      blockDepth = 1;
      current += char + next;
      i++;
      continue;
    }
    if (char === "'") {
      state = 'singleQuote';
      current += char;
      hasCode = true;
      continue;
    }
    if (char === '"') {
      state = 'doubleQuote';
      current += char;
      hasCode = true;
      continue;
    }
    if (char === '$') {
      if (next === '$') {
        state = 'dollarQuote';
        dollarTag = '$$';
        current += '$$';
        i++;
        hasCode = true;
        continue;
      }
      const tag = /^\$[A-Za-z_][A-Za-z0-9_]*\$/.exec(normalized.slice(i));
      if (tag) {
        dollarTag = tag[0];
        state = 'dollarQuote';
        current += dollarTag;
        i += dollarTag.length - 1;
        hasCode = true;
        continue;
      }
    }

    current += char;
    if (char === ';') {
      if (hasCode && current.trim().length > 0) statements.push(current.trim());
      current = '';
      hasCode = false;
      continue;
    }
    if (!/\s/.test(char)) hasCode = true;
  }

  if (hasCode && current.trim().length > 0) statements.push(current.trim());
  return statements;
}

const statements = splitStatements(content);
console.log('Number of split statements:', statements.length);
statements.forEach((s, i) => {
  console.log(`\nStatement ${i+1} (len: ${s.length}):`);
  console.log(s.substring(0, 200));
});