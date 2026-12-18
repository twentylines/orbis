import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { ResetChoices } from './system-reset';
test('reset choices put erasure first without preselecting either option', () => {
  const html = renderToStaticMarkup(<ResetChoices value={null} onChange={() => undefined} />);
  expect(html).not.toContain('Keep accounts');
  expect(html).toContain('system-reset-erase');
  expect(html).toContain('Erase data');
  expect(html.indexOf('Reset settings')).toBeGreaterThan(html.indexOf('Erase data'));
  expect(html).toContain('Keep apps and their data.');
  expect(html.match(/type="radio"/g)).toHaveLength(2);
  expect(html).not.toContain('checked=""');
  expect(renderToStaticMarkup(<ResetChoices recovery value={null} onChange={() => undefined} />)).toContain('Keep accounts');
});
