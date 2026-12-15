import { renderToStaticMarkup } from 'react-dom/server';
import { ThemeProvider } from '@mui/material/styles';
import { darkTheme, lightTheme } from '@kinvolk/headlamp-plugin/lib/components/App/defaultAppThemes';
import { createMuiTheme } from '@kinvolk/headlamp-plugin/lib/lib/themes';
import { describe, expect, it } from 'vitest';
import type { NodeStatus as LegacyNodeStatus } from '../trace/rollup';
import type { NodeStatus } from '../trace/status';
import { statusRank } from '../trace/status';
import { renderWithTheme, type ColorScheme } from '../testing/headlamp-fakes';
import { STALE_TITLE, STATUSES_WORST_FIRST, StatusBadge, StatusIcon, modelStatus, statusInk } from './StatusBadge';

/** Headlamp's own MUI theme for `scheme`, as its page applies it. */
function headlampTheme(scheme: ColorScheme) {
  return createMuiTheme(scheme === 'dark' ? darkTheme : lightTheme);
}

const MODEL_STATUSES: readonly NodeStatus[] = ['Missing', 'Forbidden', 'Paused', 'Deleting', 'Failing', 'Stuck', 'Progressing', 'Ready', 'Unknown'];

describe('StatusBadge', () => {
  it.each(MODEL_STATUSES)('shows %s with its name and a currentColor icon', (status) => {
    const markup = renderToStaticMarkup(<StatusBadge status={status} />);

    expect(markup).toContain(`data-status="${status}"`);
    expect(markup).toContain(`data-model-status="${status}"`);
    expect(markup).toContain(`>${status}</span></span>`);
    expect(markup).toContain('stroke="currentColor" stroke-width="1.5"');
    expect(markup).toContain('fill="none"');
    // No colour is spelled in the markup: the badge is styled by the theme through its class.
    expect(markup).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  });

  it('gives every state its own icon, so two states of one colour are still told apart', () => {
    const icons = new Set(MODEL_STATUSES.map((status) => renderToStaticMarkup(<StatusIcon status={status} />)));
    expect(icons.size).toBe(MODEL_STATUSES.length);
  });

  it.each([
    ['ready', 'Ready'],
    ['failing', 'Failing'],
    ['missing', 'Missing'],
    ['not-readable', 'Forbidden'],
    ['unknown', 'Unknown'],
  ] as const)('still accepts the v0.1 status %s, which the trace and the map pass, and names the model state it means', (legacy, model) => {
    const markup = renderToStaticMarkup(<StatusBadge status={legacy} />);

    expect(markup).toContain(`data-status="${legacy}"`);
    expect(markup).toContain(`data-model-status="${model}"`);
    expect(modelStatus(legacy)).toBe(model);
    expect(modelStatus(model)).toBe(model);
  });

  it('shows a count before the label, accepts another label, and marks a stale status', () => {
    expect(renderToStaticMarkup(<StatusBadge status="Failing" count={2} />)).toContain('>2 Failing</span>');
    expect(renderToStaticMarkup(<StatusBadge status="Unknown" label="pending" />)).toContain('>pending</span>');
    const stale = renderToStaticMarkup(<StatusBadge status="Ready" stale />);
    expect(stale).toContain('data-stale="true"');
    expect(stale).toContain('>stale</span>');
    expect(stale).toContain(`title="${STALE_TITLE}"`);
    expect(renderToStaticMarkup(<StatusBadge status="Ready" />)).not.toContain('stale');
  });

  it('lists the nine states worst first, as the status model ranks them', () => {
    expect([...STATUSES_WORST_FIRST].sort((a, b) => statusRank(a) - statusRank(b))).toEqual([...STATUSES_WORST_FIRST]);
    expect(STATUSES_WORST_FIRST[0]).toBe('Missing');
    expect(STATUSES_WORST_FIRST.at(-1)).toBe('Ready');
  });
});

describe('statusInk', () => {
  const light = headlampTheme('light');
  const dark = headlampTheme('dark');

  it('takes its colours from the theme palette, so the same status is drawn differently in light and dark mode', () => {
    expect(statusInk(light, 'Ready')).toBe(light.palette.success.main);
    expect(statusInk(dark, 'Ready')).toBe(dark.palette.success.main);
    expect(statusInk(light, 'Ready')).not.toBe(statusInk(dark, 'Ready'));
  });

  it('falls back to the light shade of a colour whose main shade has too little contrast on the surface', () => {
    // Headlamp keeps the same dark red for `error.main` in both themes; on a dark surface the badge takes `error.light`.
    expect(dark.palette.error.main).toBe(light.palette.error.main);
    expect(statusInk(light, 'Failing')).toBe(light.palette.error.main);
    expect(statusInk(dark, 'Failing')).toBe(dark.palette.error.light);
  });

  it('draws the neutral states in the text colour, and reads the v0.1 statuses the same way', () => {
    for (const status of ['Deleting', 'Paused', 'Unknown'] as const) {
      expect(statusInk(light, status)).toBe(light.palette.text.primary);
      expect(statusInk(dark, status)).toBe(dark.palette.text.primary);
    }
    expect(statusInk(dark, 'not-readable' satisfies LegacyNodeStatus)).toBe(statusInk(dark, 'Forbidden'));
    expect(statusInk(dark, 'ready' satisfies LegacyNodeStatus)).toBe(statusInk(dark, 'Ready'));
  });
});

describe('StatusBadge in Headlamp themes', () => {
  it.each(['light', 'dark'] as const)('renders every state with its name under the %s theme', (scheme) => {
    const theme = headlampTheme(scheme);
    const { container } = renderWithTheme(
      <ThemeProvider theme={theme}>
        {MODEL_STATUSES.map((status) => (
          <StatusBadge key={status} status={status} />
        ))}
      </ThemeProvider>,
      scheme
    );
    const badges = [...container.querySelectorAll('[data-status]')];
    expect(badges.map((badge) => badge.getAttribute('data-status'))).toEqual(MODEL_STATUSES);
    for (const badge of badges) {
      expect(badge.textContent).toContain(badge.getAttribute('data-status'));
      expect(badge.querySelector('svg')).not.toBeNull();
    }
  });
});
