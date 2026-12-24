import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import StoreMemoryModal from '../StoreMemoryModal.js';
import ModalShell from '../ModalShell.js';
import { api } from '../../../lib/api.js';
import { useMemoryStore } from '../../../store/memoryStore.js';

vi.mock('../../../lib/api.js', () => ({ api: { storeMemory: vi.fn(), stats: vi.fn().mockResolvedValue({ total: 1, byType: {}, bySource: {} }) } }));

let sheet: HTMLStyleElement;
beforeEach(() => {
  vi.mocked(api.storeMemory).mockReset();
  sheet = document.createElement('style');
  sheet.textContent = readFileSync(join(__dirname, '../ui.css'), 'utf-8') + readFileSync(join(__dirname, '../../../styles/global.css'), 'utf-8');
  document.head.append(sheet);
});
afterEach(() => sheet.remove());

describe('StoreMemoryModal drag-select close bug (W7)', () => {
  it('does not close when a text selection drag starts inside the modal and the mouseup lands on the overlay', () => {
    const onClose = vi.fn();
    render(<StoreMemoryModal onClose={onClose} onStored={vi.fn()} />);

    const textarea = screen.getByPlaceholderText(/what do you want to remember/i);
    const overlay = textarea.closest('[role="dialog"]')!.parentElement!;

    // Simulates dragging a text selection from inside the textarea and
    // releasing outside the modal — mousedown target is the textarea,
    // mouseup/click target is the overlay itself.
    fireEvent.mouseDown(textarea);
    fireEvent.click(overlay, { target: overlay });

    expect(onClose).not.toHaveBeenCalled();
  });

  it('closes on a genuine click on the overlay background (mousedown and click both on the overlay)', () => {
    const onClose = vi.fn();
    render(<StoreMemoryModal onClose={onClose} onStored={vi.fn()} />);

    const textarea = screen.getByPlaceholderText(/what do you want to remember/i);
    const overlay = textarea.closest('[role="dialog"]')!.parentElement!;

    fireEvent.mouseDown(overlay, { target: overlay });
    fireEvent.click(overlay, { target: overlay });

    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('StoreMemoryModal unsaved text (D-13)', () => {
  it('asks before a click beside it or Escape would drop typed text', () => {
    const onClose = vi.fn();
    render(<StoreMemoryModal onClose={onClose} onStored={vi.fn()} />);
    const textarea = screen.getByPlaceholderText(/what do you want to remember/i);
    fireEvent.change(textarea, { target: { value: 'A long thought' } });
    const overlay = textarea.closest('[role="dialog"]')!.parentElement!;
    fireEvent.mouseDown(overlay);
    fireEvent.click(overlay);
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent('This memory is not stored yet.');

    fireEvent.click(screen.getByRole('button', { name: 'Keep writing' }));
    expect(textarea).toHaveValue('A long thought');
    expect(textarea).toHaveFocus();

    fireEvent.keyDown(document, { key: 'Escape' });
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('StoreMemoryModal project (D-04)', () => {
  it.each([
    [undefined, {}, /^Global/],
    [null, { namespace: null }, /^Global/],
    ['/work/alpha', { namespace: '/work/alpha' }, /working in alpha/],
  ] as const)('stores under the scope on screen (%s) and names it', async (scope, sent, hint) => {
    useMemoryStore.setState({ projectFilter: scope });
    vi.mocked(api.storeMemory).mockResolvedValue({} as never);
    const { container } = render(<StoreMemoryModal onClose={vi.fn()} onStored={vi.fn()} />);
    expect(container.querySelector('.ui-hint')).toHaveTextContent(hint);
    fireEvent.change(screen.getByPlaceholderText(/what do you want to remember/i), { target: { value: 'x' } });
    fireEvent.click(screen.getByRole('button', { name: 'Store Memory' }));
    await screen.findByText('Engram returned an invalid memory.');
    expect(JSON.parse(JSON.stringify(vi.mocked(api.storeMemory).mock.calls[0]![0]))).toMatchObject({ content: 'x', ...sent });
    useMemoryStore.setState({ projectFilter: undefined });
  });
});

describe('StoreMemoryModal accessibility (W7)', () => {
  it('exposes dialog semantics: role, aria-modal, and a label pointing at the visible title', () => {
    render(<StoreMemoryModal onClose={vi.fn()} onStored={vi.fn()} />);
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    const labelledBy = dialog.getAttribute('aria-labelledby');
    expect(labelledBy).toBeTruthy();
    expect(document.getElementById(labelledBy!)).toHaveTextContent('Store Memory');
  });

  it('closes on Escape', () => {
    const onClose = vi.fn();
    render(<StoreMemoryModal onClose={onClose} onStored={vi.fn()} />);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('every field has a label associated via htmlFor/id', () => {
    render(<StoreMemoryModal onClose={vi.fn()} onStored={vi.fn()} />);
    expect(screen.getByLabelText(/type/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/importance/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/concept/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/tags/i)).toBeInTheDocument();
  });

  it('gives the icon-only close button an accessible name', () => {
    render(<StoreMemoryModal onClose={vi.fn()} onStored={vi.fn()} />);
    expect(screen.getByRole('button', { name: /close/i })).toBeInTheDocument();
  });

  it('traps Tab focus inside the dialog rather than letting it escape to the background', () => {
    render(<StoreMemoryModal onClose={vi.fn()} onStored={vi.fn()} />);
    const dialog = screen.getByRole('dialog');
    const focusables = dialog.querySelectorAll<HTMLElement>(
      'button:not(:disabled), [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'
    );
    const first = focusables[0]!;
    const last = focusables[focusables.length - 1]!;

    last.focus();
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(document.activeElement).toBe(first);

    first.focus();
    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(last);
  });
});

describe('StoreMemoryModal fields (M5, M9)', () => {
  it('shows importance as a percentage, like every other surface (M9)', () => {
    render(<StoreMemoryModal onClose={vi.fn()} onStored={vi.fn()} />);
    expect(screen.getByText('70%')).toBeInTheDocument();
    expect(screen.queryByText('0.7')).not.toBeInTheDocument();
  });

  it('steps the importance slider finely enough to express the values the API returns', () => {
    render(<StoreMemoryModal onClose={vi.fn()} onStored={vi.fn()} />);
    expect(screen.getByLabelText(/importance/i)).toHaveAttribute('step', '0.05');
  });

  it('makes every form control inherit the body font — the select and both inputs did not (M5)', () => {
    render(<StoreMemoryModal onClose={vi.fn()} onStored={vi.fn()} />);
    for (const field of [
      screen.getByLabelText(/type/i),
      screen.getByLabelText(/concept/i),
      screen.getByLabelText(/tags/i),
      screen.getByPlaceholderText(/what do you want to remember/i),
    ]) {
      expect(getComputedStyle(field).fontFamily).toBe('inherit');
    }
  });

  it('strips the native chrome off the select, which stayed light inside a dark panel (M5)', () => {
    render(<StoreMemoryModal onClose={vi.fn()} onStored={vi.fn()} />);
    const select = screen.getByLabelText(/type/i);
    expect(select.className).toContain('ec-select');
    // The field colour must preserve the shared select caret image.
    expect(getComputedStyle(select).backgroundColor).toBe('var(--raised)');
    expect(getComputedStyle(select).backgroundImage).toContain('linear-gradient');

  });
});

describe('StoreMemoryModal keyboard submit', () => {
  it('stores on Cmd/Ctrl+Enter from the text field; a plain Enter does not', async () => {
    const memory = {
      id: 'new', type: 'semantic', content: 'remember this', importance: 0.7, source: 'dashboard',
      concept: null, tags: '[]', createdAt: '2026-01-01T00:00:00.000Z', summary: null,
    };
    vi.mocked(api.storeMemory).mockResolvedValue({ memory });
    const onStored = vi.fn();
    render(<StoreMemoryModal onClose={vi.fn()} onStored={onStored} />);

    const textarea = screen.getByPlaceholderText(/what do you want to remember/i);
    fireEvent.change(textarea, { target: { value: 'remember this' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(api.storeMemory).not.toHaveBeenCalled();

    fireEvent.keyDown(textarea, { key: 'Enter', ctrlKey: true });
    await waitFor(() => expect(onStored).toHaveBeenCalledWith(expect.objectContaining({ id: 'new' })));

    fireEvent.keyDown(textarea, { key: 'Enter', metaKey: true });
    await waitFor(() => expect(api.storeMemory).toHaveBeenCalledTimes(2));
  });
});


it('moves focus into a dialog without autofocus, recovers escaped focus, and returns to its opener', () => {
  const opener = document.createElement('button');
  document.body.append(opener);
  opener.focus();
  const { unmount } = render(<ModalShell title="Confirm" onClose={vi.fn()}><button disabled>Unavailable</button><button>Continue</button></ModalShell>);
  expect(screen.getByRole('button', { name: 'Close' })).toHaveFocus();
  opener.focus();
  fireEvent.keyDown(document, { key: 'Tab', shiftKey: true });
  expect(screen.getByRole('button', { name: 'Continue' })).toHaveFocus();
  fireEvent.keyDown(document, { key: 'Tab' });
  expect(screen.getByRole('button', { name: 'Close' })).toHaveFocus();
  unmount();
  expect(opener).toHaveFocus();
  opener.remove();
});
