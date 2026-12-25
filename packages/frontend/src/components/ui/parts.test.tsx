import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { IconCheck } from '@tabler/icons-react';
import type { ComponentProps } from 'react';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { expectStates, part, parts, shows } from '@/tests/theme-parts';
import { Alert, AlertDescription, AlertHeading, AlertIcon } from './Alert/Alert';
import { Button } from './Button';
import { Checkbox } from './Checkbox/Checkbox';
import { ColourPicker } from './ColourPicker/ColourPicker';
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from './ContextMenu/ContextMenu';
import { DataGrid } from './DataGrid/DataGrid';
import { DataGridItem } from './DataGrid/DataGridItem';
import { AnchoredDialogContent } from './Dialog/AnchoredDialogContent';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from './Dialog/Dialog';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from './DropdownMenu/DropdownMenu';
import { Input } from './Input';
import { OtpInput } from './OtpInput/OtpInput';
import { PasswordInput } from './PasswordInput/PasswordInput';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './Select/Select';
import { SelectionGroup } from './SelectionGroup/SelectionGroup';
import { Switch } from './Switch/Switch';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from './Table/Table';
import { TablePagination } from './TablePagination/TablePagination';
import { Tabs, TabsContent, TabsList, TabsTrigger } from './tabs/tabs';
import { TimeField, useTimeField } from './TimeField/TimeField';

vi.mock('@/desktop/preferences', () => ({ useDesktopDisplay: () => ({ preferences: { preset: 'frost' }, resolvedMode: 'dark' }) }));
vi.mock('@/desktop/motion-preferences', () => ({ useReducedMotion: () => true }));

beforeAll(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  Element.prototype.scrollIntoView = () => undefined;
  Element.prototype.hasPointerCapture = () => false;
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
});
afterEach(cleanup);

it('button, button.icon and button.label', () => {
  const view = render(
    <Button>
      <IconCheck size={18} /> Save
    </Button>,
  );
  expectStates('button', part('button'));
  expect(part('button.icon').tagName).toBe('svg');
  expect(part('button.label').textContent).toContain('Save');
  view.rerender(<Button intent="primary">Save</Button>);
  expectStates('button', part('button'), 'primary');
  expect(parts('button.label')).toHaveLength(0);
  view.rerender(<Button intent="danger">Remove</Button>);
  expectStates('button', part('button'), 'danger');
  view.rerender(<Button disabled>Save</Button>);
  expectStates('button', part('button'), 'disabled');
  view.rerender(<Button loading>Save</Button>);
  expectStates('button', part('button'), 'busy', 'disabled');
  view.rerender(<Button aria-pressed>Save</Button>);
  expectStates('button', part('button'), 'selected');
  view.rerender(<Button aria-expanded>Save</Button>);
  expectStates('button', part('button'), 'open');
  view.rerender(
    <Button asChild>
      <a href="/x">
        <IconCheck size={18} />
        <span>Open</span>
      </a>
    </Button>,
  );
  expect(part('button').tagName).toBe('A');
  expect(part('button.icon').tagName).toBe('svg');
  expect(part('button.label').textContent).toBe('Open');
});

it('link', () => {
  render(<Button variant="link">Forgot it?</Button>);
  expect(part('link').textContent).toBe('Forgot it?');
  expect(parts('button')).toHaveLength(0);
});

it('notice, notice.icon, notice.title and notice.text', () => {
  const notice = (variant: ComponentProps<typeof Alert>['variant']) => (
    <Alert variant={variant}>
      <AlertIcon>
        <IconCheck size={18} />
      </AlertIcon>
      <AlertHeading>Title</AlertHeading>
      <AlertDescription>Text</AlertDescription>
    </Alert>
  );
  const view = render(notice('success'));
  expectStates('notice', part('notice'), 'success');
  expect(part('notice.icon').querySelector('svg')).toBeTruthy();
  expect(part('notice.title').textContent).toBe('Title');
  expect(part('notice.text').textContent).toBe('Text');
  view.rerender(notice('warning'));
  expectStates('notice', part('notice'), 'warning');
  view.rerender(notice('danger'));
  expectStates('notice', part('notice'), 'error');
  view.rerender(notice('info'));
  expectStates('notice', part('notice'));
});

it('checkbox with form.row and form.label', () => {
  const view = render(<Checkbox label="Remember" checked={false} />);
  expectStates('checkbox', part('checkbox'));
  expectStates('form.row', part('form.row'));
  expect(part('form.label').textContent).toBe('Remember');
  view.rerender(<Checkbox label="Remember" checked />);
  expectStates('checkbox', part('checkbox'), 'checked');
  view.rerender(<Checkbox label="Remember" checked={false} disabled />);
  expectStates('checkbox', part('checkbox'), 'disabled');
  expectStates('form.row', part('form.row'), 'disabled');
  view.rerender(<Checkbox label="Remember" checked={false} aria-invalid />);
  expectStates('checkbox', part('checkbox'), 'invalid');
  view.rerender(<Checkbox aria-label="Bare" checked={false} />);
  expect(parts('form.row')).toHaveLength(0);
});

it('switch and switch.thumb', () => {
  const view = render(<Switch label="Updates" checked={false} />);
  expectStates('switch', part('switch'));
  expect(part('switch').contains(part('switch.thumb'))).toBe(true);
  expect(part('form.label').textContent).toBe('Updates');
  view.rerender(<Switch label="Updates" checked />);
  expectStates('switch', part('switch'), 'checked');
  view.rerender(<Switch label="Updates" checked={false} disabled />);
  expectStates('switch', part('switch'), 'disabled');
  expectStates('form.row', part('form.row'), 'disabled');
});

it('field and form.problem', () => {
  const view = render(<Input label="Name" name="name" />);
  expectStates('field', part('field'));
  expectStates('form.row', part('form.row'));
  expect(part('form.label').textContent).toBe('Name');
  view.rerender(<Input label="Name" name="name" error="Too short" />);
  expectStates('field', part('field'), 'invalid');
  expectStates('form.row', part('form.row'), 'invalid');
  expect(part('form.problem').textContent).toBe('Too short');
  view.rerender(<Input label="Name" name="name" disabled />);
  expectStates('field', part('field'), 'disabled');
  expectStates('form.row', part('form.row'), 'disabled');
  view.rerender(<Input label="Name" name="name" readOnly />);
  expectStates('field', part('field'), 'readonly');
});

it('names the fields of passwords, codes and times', () => {
  const Time = () => {
    const control = useTimeField({ value: null, onChange: () => undefined });
    return <TimeField control={control} label="At" id="at" />;
  };
  const view = render(<PasswordInput label="Password" name="password" />);
  expect(part('field').getAttribute('type')).toBe('password');
  expect(part('button').contains(part('button.icon'))).toBe(true);
  view.rerender(<OtpInput value="" valueLength={6} invalid onChange={() => undefined} />);
  expect(parts('field')).toHaveLength(6);
  for (const digit of parts('field')) expectStates('field', digit, 'invalid');
  view.rerender(<Time />);
  expect(parts('field')).toHaveLength(2);
  expect(part('form.label').tagName).toBe('LEGEND');
});

it('select with its menu', () => {
  const select = (props: { open?: boolean; error?: string; disabled?: boolean }) => (
    <Select value="b" open={props.open} disabled={props.disabled}>
      <SelectTrigger label="Theme" error={props.error}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="a">A</SelectItem>
        <SelectItem value="b">B</SelectItem>
        <SelectItem value="c" disabled>
          C
        </SelectItem>
      </SelectContent>
    </Select>
  );
  const view = render(select({}));
  expectStates('select', part('select'));
  expect(part('form.label').textContent).toBe('Theme');
  view.rerender(select({ error: 'Choose one' }));
  expectStates('select', part('select'), 'invalid');
  expectStates('form.row', part('form.row'), 'invalid');
  expect(part('form.problem').textContent).toBe('Choose one');
  view.rerender(select({ disabled: true }));
  expectStates('select', part('select'), 'disabled');
  expectStates('form.row', part('form.row'), 'disabled');
  view.rerender(select({ open: true }));
  expectStates('select', part('select'), 'open');
  expect(document.body.contains(part('menu')) && !view.container.contains(part('menu'))).toBe(true);
  const [first, second, third] = parts('menu.item');
  if (!first || !second || !third) throw new Error('Three choices belong in the menu.');
  expect(shows(first, 'checked')).toBe(false);
  expect(shows(second, 'checked')).toBe(true);
  expect(shows(third, 'disabled')).toBe(true);
  expect(part('menu.item.label', first).textContent).toBe('A');
});

it('menu, menu.item, menu.item.icon, menu.item.label and menu.separator of a drop-down menu', () => {
  const view = render(
    <DropdownMenu open>
      <DropdownMenuTrigger>Open</DropdownMenuTrigger>
      <DropdownMenuContent>
        <DropdownMenuItem>
          <IconCheck size={18} />
          Edit
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem disabled>Copy</DropdownMenuItem>
        <DropdownMenuItem data-destructive>Delete</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>,
  );
  expect(view.container.contains(part('menu'))).toBe(false);
  const [edit, copy, remove] = parts('menu.item');
  if (!edit || !copy || !remove) throw new Error('Three entries belong in the menu.');
  expect(part('menu.item.icon', edit).tagName).toBe('svg');
  expect(part('menu.item.label', edit).textContent).toBe('Edit');
  expectStates('menu.item', edit);
  fireEvent.pointerMove(edit, { pointerType: 'mouse' });
  expectStates('menu.item', edit, 'highlighted');
  expectStates('menu.item', copy, 'disabled');
  expectStates('menu.item', remove, 'danger');
  expect(part('menu.separator').getAttribute('role')).toBe('separator');
});

it('menu and menu.item of a context menu', () => {
  const view = render(
    <ContextMenu>
      <ContextMenuTrigger>Here</ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuItem data-destructive>
          <IconCheck size={18} />
          <span>Delete</span>
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>,
  );
  expect(parts('menu')).toHaveLength(0);
  fireEvent.contextMenu(screen.getByText('Here'));
  expect(view.container.contains(part('menu'))).toBe(false);
  expectStates('menu.item', part('menu.item'), 'danger');
  expect(part('menu.item.icon').tagName).toBe('svg');
  expect(part('menu.item.label').textContent).toBe('Delete');
});

it('card, tab.list, tab and tab.panel', () => {
  const tabs = (value: string) => (
    <Tabs value={value}>
      <TabsList>
        <TabsTrigger value="a">A</TabsTrigger>
        <TabsTrigger value="b">B</TabsTrigger>
        <TabsTrigger value="c" disabled>
          C
        </TabsTrigger>
      </TabsList>
      <TabsContent value="a">First</TabsContent>
      <TabsContent value="b">Second</TabsContent>
    </Tabs>
  );
  const view = render(tabs('a'));
  const on = () => parts('tab').map((tab) => shows(tab, 'selected'));
  expect(part('card').contains(part('tab.list'))).toBe(true);
  expect(on()).toEqual([true, false, false]);
  expect(part('tab.panel').textContent).toBe('First');
  view.rerender(tabs('b'));
  expect(on()).toEqual([false, true, false]);
  expect(parts('tab').map((tab) => shows(tab, 'disabled'))).toEqual([false, false, true]);
});

it('names a group of buttons only when it is a row of tabs', () => {
  const view = render(<SelectionGroup role="tablist" />);
  expect(parts('tab.list')).toHaveLength(1);
  view.rerender(<SelectionGroup />);
  expect(parts('tab.list')).toHaveLength(0);
});

it('table, table.head, table.cell and row', () => {
  render(
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Name</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        <TableRow aria-selected>
          <TableCell>One</TableCell>
        </TableRow>
        <TableRow data-status="failed">
          <TableCell>Two</TableCell>
        </TableRow>
      </TableBody>
    </Table>,
  );
  expect(part('table').tagName).toBe('TABLE');
  expect(part('table.head').tagName).toBe('THEAD');
  expect(parts('table.cell').map((cell) => cell.textContent)).toEqual(['Name', 'One', 'Two']);
  const [one, two, ...rest] = parts('row');
  if (!one || !two || rest.length) throw new Error('Only the two rows of the body are rows.');
  expectStates('row', one, 'selected');
  expectStates('row', two, 'failed');
});

it('marks the current page as selected', () => {
  const view = render(
    <TablePagination totalPages={3} currentPage={1} onPageChange={() => undefined} onNext={() => undefined} onBack={() => undefined} />,
  );
  const current = () =>
    parts('button')
      .filter((button) => shows(button, 'selected'))
      .map((button) => button.textContent);
  expect(current()).toEqual(['1']);
  view.rerender(<TablePagination totalPages={3} currentPage={2} onPageChange={() => undefined} onNext={() => undefined} onBack={() => undefined} />);
  expect(current()).toEqual(['2']);
});

it('facts, facts.name and facts.value', () => {
  render(
    <DataGrid>
      <DataGridItem title="Version">1.0</DataGridItem>
    </DataGrid>,
  );
  expect(part('card').contains(part('facts'))).toBe(true);
  expect(part('facts.name').textContent).toBe('Version');
  expect(part('facts.value').textContent).toBe('1.0');
});

it('slider, popover, popover.title and popover.body', () => {
  render(<ColourPicker value="#336699" onChange={() => undefined} />);
  expect(parts('popover')).toHaveLength(0);
  fireEvent.click(screen.getByRole('button'));
  expect(part('popover').contains(part('popover.title')) && part('popover').contains(part('popover.body'))).toBe(true);
  expect(parts('slider').length).toBeGreaterThan(1);
  for (const slider of parts('slider')) expect(slider.getAttribute('type')).toBe('range');
});

const dialog = (props: Partial<ComponentProps<typeof DialogContent>>) => (
  <Dialog open>
    <DialogContent aria-describedby={undefined} {...props}>
      <DialogHeader>
        <DialogTitle>Title</DialogTitle>
      </DialogHeader>
      <DialogDescription>Text</DialogDescription>
      <DialogDescription>
        <p>More text</p>
        <Switch label="Remove backups" />
      </DialogDescription>
      <DialogFooter>
        <Button>Yes</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
);

it('dialog with its pieces, dialog.close and dialog.backdrop', () => {
  const view = render(dialog({}));
  expect(view.container.contains(part('dialog'))).toBe(false);
  expectStates('dialog', part('dialog'));
  expect(part('dialog.title').textContent).toBe('Title');
  expect(parts('dialog.text').map((text) => text.textContent)).toEqual(['Text', 'More text']);
  expect(part('dialog.body').contains(part('switch'))).toBe(true);
  expect(part('dialog.actions').contains(part('button', part('dialog.actions')))).toBe(true);
  expect(part('dialog.close').getAttribute('aria-label')).toBe('Close dialog');
  expect(part('dialog').contains(part('dialog.backdrop'))).toBe(false);
  view.rerender(dialog({ type: 'success' }));
  expectStates('dialog', part('dialog'), 'success');
  view.rerender(dialog({ type: 'warning' }));
  expectStates('dialog', part('dialog'), 'warning');
  view.rerender(dialog({ type: 'danger' }));
  expectStates('dialog', part('dialog'), 'error');
});

it('question with its pieces', () => {
  const view = render(dialog({ kind: 'question' }));
  expect(parts('dialog')).toHaveLength(0);
  expectStates('question', part('question'));
  expect(part('question.title').textContent).toBe('Title');
  expect(parts('question.text').map((text) => text.textContent)).toEqual(['Text', 'More text']);
  for (const text of parts('question.text')) expect(text.contains(part('switch'))).toBe(false);
  expect(part('question.actions').textContent).toBe('Yes');
  view.rerender(dialog({ kind: 'question', type: 'danger' }));
  expectStates('question', part('question'), 'danger');
  view.rerender(dialog({ kind: 'question', closeDisabled: true }));
  expectStates('question', part('question'), 'busy');
  view.rerender(dialog({ kind: 'question', busy: true }));
  expectStates('question', part('question'), 'busy');
});

it('asks with a question beside a button, and keeps a form there a dialog', () => {
  const anchor = { current: document.body };
  const beside = (props: Partial<ComponentProps<typeof AnchoredDialogContent>>) => (
    <Dialog open>
      <AnchoredDialogContent anchor={anchor} aria-describedby={undefined} {...props}>
        <DialogTitle>Restart?</DialogTitle>
      </AnchoredDialogContent>
    </Dialog>
  );
  const view = render(beside({ action: true }));
  expect(part('question.title').textContent).toBe('Restart?');
  view.rerender(beside({ action: true, kind: 'dialog' }));
  expect(part('dialog.title').textContent).toBe('Restart?');
  view.rerender(beside({}));
  expect(parts('question')).toHaveLength(0);
});

it('menu.item that is a link names its icon and its label', () => {
  render(
    <DropdownMenu open>
      <DropdownMenuTrigger>Open</DropdownMenuTrigger>
      <DropdownMenuContent>
        <DropdownMenuItem asChild>
          <a href="/settings">
            <svg aria-hidden="true" />
            <span>Settings</span>
          </a>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>,
  );
  expect(part('menu.item').tagName).toBe('A');
  expect(part('menu.item.icon', part('menu.item')).tagName).toBe('svg');
  expect(part('menu.item.label', part('menu.item')).textContent).toBe('Settings');
});
