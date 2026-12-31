import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import { InlineMarkdown } from '../web/ui/InlineMarkdown.js';

function render(text: string): string {
  return renderToStaticMarkup(InlineMarkdown({ text }));
}

test('InlineMarkdown renders emphasis, bold, strike, and inline code without raw markers', () => {
  const input =
    'Crossing inside *Chōsetsu-an* (`聽雪庵`, midnight *Kakizome*), **Ryuuge Kisaki** and **Lee Nayun** shared *Himehajime* (`姫始め`).';
  const html = render(input);
  expect(html).toContain('<em>Chōsetsu-an</em>');
  expect(html).toContain('<code>聽雪庵</code>');
  expect(html).toContain('<em>Kakizome</em>');
  expect(html).toContain('<strong>Ryuuge Kisaki</strong>');
  expect(html).toContain('<strong>Lee Nayun</strong>');
  expect(html).toContain('<em>Himehajime</em>');
  expect(html).toContain('<code>姫始め</code>');
  expect(html).not.toContain('**');
  expect(html).not.toContain('`');
});

test('InlineMarkdown handles nested formatting, snake_case, escapes, and raw HTML safely', () => {
  expect(render('***bold italic*** and ~~gone~~')).toBe(
    '<strong><em>bold italic</em></strong> and <s>gone</s>'
  );
  expect(render('snake_case_identifier stays _italic_')).toBe(
    'snake_case_identifier stays <em>italic</em>'
  );
  expect(render('literal \\*star\\* and 2 * 3 = 6')).toBe('literal *star* and 2 * 3 = 6');
  expect(render('<script>alert(1)</script> **safe**')).toBe(
    '&lt;script&gt;alert(1)&lt;/script&gt; <strong>safe</strong>'
  );
  expect(render('`**not bold inside code**`')).toBe('<code>**not bold inside code**</code>');
});
