import { checkTemplate } from '@runtipi/common/schemas/theme/template';
import type { ViewNode } from '@runtipi/common/schemas/template-view';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import type { TemplateHost } from '@/modules/widgets/template-view';
import { drawBarPart, MenuRow } from './bar-parts';
import type { Part } from './shell-parts';

afterEach(cleanup);
const { nodes, messages } = checkTemplate(
  `<part name="menubar.item">File<part name="menu"><part name="menu.item" action="refresh"><part name="menu.item.label">New</part></part></part></part>
   <part name="menubar.item">View<part name="menu"><part name="menu.item" action="refresh"><part name="menu.item.label">Refresh</part></part></part></part>`,
  'page.monitor',
);
const run = vi.fn();
const host = { format: String, asset: () => undefined, part: () => undefined } as unknown as TemplateHost;

test('the pointer moves from an open menu to its neighbour', async () => {
  expect(messages).toEqual([]);
  const parts = (nodes as unknown as ViewNode[]).filter((node): node is Part => node.type === 'part');
  render(
    <MenuRow>
      {parts.map((node) => (
        <div key={parts.indexOf(node)}>{drawBarPart(node, host, () => ({ run }))}</div>
      ))}
    </MenuRow>,
  );
  const [file, view] = screen.getAllByRole('button') as [HTMLElement, HTMLElement];
  fireEvent.pointerDown(file, { button: 0, ctrlKey: false });
  await screen.findByRole('menu');
  fireEvent.pointerEnter(view);
  await waitFor(() => expect(view.getAttribute('aria-expanded')).toBe('true'));
  await new Promise((done) => setTimeout(done, 50));
  expect(file.getAttribute('aria-expanded')).toBe('false');
  expect(view.getAttribute('aria-expanded')).toBe('true');
});
