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

console.log('✅ Markdown parser tests passed');
