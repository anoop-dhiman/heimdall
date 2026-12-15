import assert from 'node:assert';
import { parseMarkdown, safeHref } from '../src/markdown.mjs';

const doc = parseMarkdown(`## Pods

The **staging** namespace has _one_ crash.

- api
- worker

See [the docs](https://example.com/pods).

\`\`\`bash
kubectl get pods
\`\`\`

| Name | Ready |
| --- | --- |
| api | yes |

> quoted line
`);

assert.strictEqual(doc[0].type, 'heading');
assert.strictEqual(doc[0].level, 2);
assert.deepStrictEqual(doc[1].inlines.filter((node) => node.type === 'strong')[0].children[0].text, 'staging');
assert.strictEqual(doc[2].type, 'list');
assert.strictEqual(doc[2].items.length, 2);
assert.strictEqual(doc[3].inlines.find((node) => node.type === 'link').href, 'https://example.com/pods');
assert.strictEqual(doc[4].type, 'code');
assert.strictEqual(doc[4].lang, 'bash');
assert.ok(doc[4].text.includes('kubectl get pods'));
assert.strictEqual(doc[5].type, 'table');
assert.strictEqual(doc[5].rows.length, 1);
assert.strictEqual(doc[6].type, 'quote');

assert.strictEqual(safeHref('javascript:alert(1)'), '');
assert.strictEqual(safeHref('https://example.com/a'), 'https://example.com/a');

const partial = parseMarkdown('Hello `code`\n\n```\nnot closed');
assert.strictEqual(partial[1].type, 'code');
assert.strictEqual(partial[1].text, 'not closed');

// Hostile input cannot hang or crash rendering.
{
  const started = Date.now();
  parseMarkdown('['.repeat(100_000));
  parseMarkdown('[a'.repeat(50_000) + '](');
  assert.ok(Date.now() - started < 3000, 'runs of "[" are not quadratic');

  const deepQuote = parseMarkdown('> '.repeat(5000) + 'x');
  assert.strictEqual(deepQuote[0].type, 'quote');
  let depth = 0;
  for (let node = deepQuote[0]; node && node.type === 'quote'; node = node.blocks[0]) depth += 1;
  assert.ok(depth <= 9, 'quote nesting is capped');

  const nested = parseMarkdown('*a '.repeat(20_000) + 'a* '.repeat(20_000));
  assert.ok(Array.isArray(nested), 'deep emphasis never throws');

  const huge = parseMarkdown('x'.repeat(300_000));
  assert.strictEqual(huge.length, 1);
  assert.strictEqual(huge[0].type, 'paragraph');
}

console.log('✅ Markdown parser tests passed');
