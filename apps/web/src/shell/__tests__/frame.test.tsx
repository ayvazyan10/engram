import { afterEach, describe, expect, it, vi } from 'vitest';
import { useRef } from 'react';
import { render, screen } from '@testing-library/react';
import { useFreeArea } from '../frame.js';

/** Where each part stands, as [left, top, width, height] in its parent. */
function layOut(boxes: Record<string, [number, number, number, number]>) {
  (['offsetLeft', 'offsetTop', 'offsetWidth', 'offsetHeight'] as const).forEach((side, i) => {
    vi.spyOn(HTMLElement.prototype, side, 'get').mockImplementation(function (this: HTMLElement) {
      return boxes[this.className]?.[i] ?? 0;
    });
  });
}

function Frame({ phone, dock = true }: { phone: boolean; dock?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const area = useFreeArea(ref, phone, String(dock));
  return (
    <div ref={ref} className="shell" data-testid="shell">
      <div className="fr-top" />
      <div className="fr-left" />
      <div className="fr-right">
        <div className="list" />
      </div>
      {dock && <div className="fr-dock" />}
      <div className="fr-state" />
      <output>{JSON.stringify(area)}</output>
    </div>
  );
}

const area = () => JSON.parse(screen.getByRole('status').textContent!);

afterEach(() => vi.restoreAllMocks());

describe('useFreeArea', () => {
  it('leaves the map what the bar, the columns and the days strip do not cover', () => {
    layOut({ shell: [0, 0, 1440, 900], 'fr-top': [0, 0, 1440, 56], 'fr-left': [0, 56, 268, 816], 'fr-right': [1124, 56, 316, 816], 'fr-dock': [280, 750, 832, 110], 'fr-state': [0, 872, 1440, 28] });
    const { rerender } = render(<Frame phone={false} />);
    expect(area()).toEqual({ left: 268, top: 104, right: 1124, bottom: 750 });
    rerender(<Frame phone={false} dock={false} />);
    expect(area()).toEqual({ left: 268, top: 104, right: 1124, bottom: 872 });
  });

  it('on a phone ends at the list, and says how high the list stands', () => {
    layOut({ shell: [0, 0, 390, 844], 'fr-top': [0, 0, 390, 100], 'fr-left': [0, 100, 390, 676], 'fr-right': [0, 100, 390, 676], list: [0, 365, 390, 311] });
    render(<Frame phone dock={false} />);
    expect(area()).toEqual({ left: 0, top: 148, right: 390, bottom: 465 });
    expect(screen.getByTestId('shell').style.getPropertyValue('--list')).toBe('311px');
  });
});
