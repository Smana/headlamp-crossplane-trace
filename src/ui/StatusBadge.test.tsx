import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { StatusBadge } from './StatusBadge';

describe('StatusBadge', () => {
  it.each([
    ['ready', 'background:#ecfdf5', 'color:#047857', 'border-color:#a7f3d0'],
    ['failing', 'background:#fef2f2', 'color:#b91c1c', 'border-color:#fecaca'],
    ['missing', 'background:#fffbeb', 'color:#b45309', 'border-color:#fde68a'],
    ['not-readable', 'background:#f5f3ff', 'color:#6d28d9', 'border-color:#ddd6fe'],
    ['unknown', 'background:#f1f5f9', 'color:#475569', 'border-color:#cbd5e1'],
  ] as const)('shows %s in its soft tint with a currentColor icon', (status, bg, text, border) => {
    const markup = renderToStaticMarkup(<StatusBadge status={status} />);

    expect(markup).toContain(`data-status="${status}"`);
    expect(markup).toContain(bg);
    expect(markup).toContain(text);
    expect(markup).toContain(border);
    expect(markup).toContain('stroke="currentColor" stroke-width="1.5"');
    expect(markup).toContain('fill="none"');
    expect(markup).toContain('border-radius:9999px');
    expect(markup).toMatch(new RegExp(`>${status}</span></span>$`));
  });

  it('shows a count before the label, and accepts another label', () => {
    expect(renderToStaticMarkup(<StatusBadge status="failing" count={2} />)).toContain('>2 failing</span>');
    expect(renderToStaticMarkup(<StatusBadge status="unknown" label="pending" />)).toContain('>pending</span>');
  });
});
