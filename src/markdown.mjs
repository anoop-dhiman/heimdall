export function safeHref(href) {
  const value = String(href || '').trim();
  if (!/^https?:\/\//i.test(value)) return '';
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    return url.href;
  } catch {
    return '';
  }
}

function isFence(line) {
  return /^```/.test(line);
}

function isHeading(line) {
  return /^#{1,6}\s+\S/.test(line);
}

function isQuote(line) {
  return /^>\s?/.test(line);
}

function isRule(line) {
  return /^([-*_])\1{2,}\s*$/.test(line.trim());
}

function listMatch(line) {
  const match = line.match(/^(\s*)([-*+]|\d+\.)\s+(.*)$/);
  if (!match) return null;
  return {
    indent: match[1].length,
    ordered: /^\d+\./.test(match[2]),
    text: match[3],
  };
}

function isTableRow(line) {
  const trimmed = line.trim();
  if (!trimmed.includes('|')) return false;
  const cells = splitRow(trimmed);
  return cells.length >= 2;
}

function isTableRule(line) {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  const parts = trimmed.split('|').map((part) => part.trim());
  return parts.length >= 2 && parts.every((part) => /^:?-{3,}:?$/.test(part));
}

function splitRow(line) {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1);
  return trimmed.split('|').map((cell) => cell.trim());
}

function boundaryBefore(text, index) {
  if (index <= 0) return true;
  return /[\s([{]/.test(text[index - 1]);
}

function boundaryAfter(text, index) {
  if (index >= text.length) return true;
  return /[\s.,:;!?)\]}]/.test(text[index]);
}

export function parseInlines(text) {
  const nodes = [];
  let buffer = '';
  let i = 0;

  function flush() {
    if (!buffer) return;
    nodes.push({ type: 'text', text: buffer });
    buffer = '';
  }

  while (i < text.length) {
    if (text[i] === '`') {
      const end = text.indexOf('`', i + 1);
      if (end !== -1) {
        flush();
        nodes.push({ type: 'code', text: text.slice(i + 1, end) });
        i = end + 1;
        continue;
      }
    }

    if (text.startsWith('**', i) || text.startsWith('__', i)) {
      const mark = text.slice(i, i + 2);
      const end = text.indexOf(mark, i + 2);
      if (end !== -1 && boundaryBefore(text, i)) {
        flush();
        nodes.push({ type: 'strong', children: parseInlines(text.slice(i + 2, end)) });
        i = end + 2;
        continue;
      }
    }

    if ((text[i] === '*' || text[i] === '_') && text[i + 1] !== text[i] && boundaryBefore(text, i)) {
      const mark = text[i];
      const end = text.indexOf(mark, i + 1);
      if (end > i + 1 && boundaryAfter(text, end + 1)) {
        flush();
        nodes.push({ type: 'em', children: parseInlines(text.slice(i + 1, end)) });
        i = end + 1;
        continue;
      }
    }

    if (text[i] === '[') {
      LINK.lastIndex = i;
      const match = LINK.exec(text);
      if (match) {
        flush();
        nodes.push({ type: 'link', text: match[1], href: match[2] });
        i += match[0].length;
        continue;
      }
    }

    if (text[i] === '\n') {
      flush();
      nodes.push({ type: 'br' });
      i += 1;
      continue;
    }

    buffer += text[i];
    i += 1;
  }

  flush();
  return nodes;
}

function paragraphLines(lines, start) {
  const body = [];
  let i = start;
  while (i < lines.length) {
    const line = lines[i];
    if (line.trim() === '') break;
    if (
      isFence(line) ||
      isHeading(line) ||
      isQuote(line) ||
      isRule(line) ||
      listMatch(line) ||
      (isTableRow(line) && i + 1 < lines.length && isTableRule(lines[i + 1]))
    ) {
      break;
    }
    body.push(line);
    i += 1;
  }
  return { text: body.join('\n'), next: i };
}

// Link labels and targets have a length limit so a run of "[" cannot make every one scan to the end.
const LINK = /\[([^\]\n]{1,300})\]\(([^)\s]{1,2000})\)/y;
const MAX_MARKDOWN_CHARS = 200_000;
const MAX_QUOTE_DEPTH = 8;

// Reply text can be shaped by whatever Claude read (a file, a log, a web page), so rendering it
// must not be able to hang or crash the page. Oversized or pathological input is shown as plain text.
export function parseMarkdown(source) {
  const text = String(source || '');
  const plain = () => [{ type: 'paragraph', inlines: [{ type: 'text', text }] }];
  if (text.length > MAX_MARKDOWN_CHARS) return plain();
  try {
    return parseBlocks(text, 0);
  } catch {
    return plain();
  }
}

function parseBlocks(source, depth) {
  const lines = String(source || '').replace(/\r\n/g, '\n').split('\n');
  const blocks = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (line.trim() === '') {
      i += 1;
      continue;
    }

    if (isFence(line)) {
      const lang = line.replace(/^```/, '').trim();
      const body = [];
      i += 1;
      while (i < lines.length && !lines[i].startsWith('```')) {
        body.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push({ type: 'code', lang, text: body.join('\n') });
      continue;
    }

    if (isHeading(line)) {
      const match = line.match(/^(#{1,6})\s+(.*)$/);
      blocks.push({
        type: 'heading',
        level: match[1].length,
        inlines: parseInlines(match[2].trim()),
      });
      i += 1;
      continue;
    }

    if (isRule(line)) {
      blocks.push({ type: 'hr' });
      i += 1;
      continue;
    }

    if (isQuote(line)) {
      const quote = [];
      while (i < lines.length && isQuote(lines[i])) {
        quote.push(lines[i].replace(/^>\s?/, ''));
        i += 1;
      }
      const inner = quote.join('\n');
      blocks.push({
        type: 'quote',
        blocks: depth >= MAX_QUOTE_DEPTH ? [{ type: 'paragraph', inlines: [{ type: 'text', text: inner }] }] : parseBlocks(inner, depth + 1),
      });
      continue;
    }

    if (isTableRow(line) && i + 1 < lines.length && isTableRule(lines[i + 1])) {
      const header = splitRow(line).map((cell) => parseInlines(cell));
      i += 2;
      const rows = [];
      while (i < lines.length && isTableRow(lines[i]) && !isTableRule(lines[i])) {
        rows.push(splitRow(lines[i]).map((cell) => parseInlines(cell)));
        i += 1;
      }
      blocks.push({ type: 'table', header, rows });
      continue;
    }

    const item = listMatch(line);
    if (item && item.indent === 0) {
      const ordered = item.ordered;
      const items = [];
      while (i < lines.length) {
        const current = listMatch(lines[i]);
        if (!current || current.indent > 0 || current.ordered !== ordered) break;
        const pieces = [current.text];
        i += 1;
        while (i < lines.length && /^\s+\S/.test(lines[i]) && !listMatch(lines[i])) {
          pieces.push(lines[i].trim());
          i += 1;
        }
        items.push(parseInlines(pieces.join(' ')));
      }
      blocks.push({ type: 'list', ordered, items });
      continue;
    }

    const paragraph = paragraphLines(lines, i);
    if (paragraph.next === i) {
      blocks.push({ type: 'paragraph', inlines: parseInlines(line) });
      i += 1;
      continue;
    }
    blocks.push({ type: 'paragraph', inlines: parseInlines(paragraph.text) });
    i = paragraph.next;
  }

  return blocks;
}
