import type { ReactNode } from 'react';
import Box from '@mui/material/Box';
import { alpha, getContrastRatio, useTheme, type PaletteColor, type Theme } from '@mui/material/styles';
import type { NodeStatus as LegacyNodeStatus } from '../trace/rollup';
import type { NodeStatus } from '../trace/status';
import { fontSans, fontMono } from './theme';

/**
 * A soft tinted status pill: a hairline border, a `currentColor` outline icon
 * with a 1.5px stroke, and the status name. Optionally prefixed by how many
 * nodes have the status, and followed by a `stale` marker.
 *
 * The colours come from Headlamp's MUI theme, so the badge reads in light and
 * dark mode alike. Every state carries an icon and its name as text as well:
 * colour is never the only thing that tells two states apart.
 */

/** A status of the v0.2 model (`src/trace/status.ts`), or a v0.1 rollup status the trace and the map still pass. */
export type Status = NodeStatus | LegacyNodeStatus;

/** The v0.1 statuses mapped onto the v0.2 model. */
const LEGACY_STATUSES: Record<LegacyNodeStatus, NodeStatus> = {
  missing: 'Missing',
  'not-readable': 'Forbidden',
  failing: 'Failing',
  unknown: 'Unknown',
  ready: 'Ready',
};

/** The statuses worst first, the order the badges of a summary are listed in. */
export const STATUSES_WORST_FIRST: readonly NodeStatus[] = [
  'Missing',
  'Forbidden',
  'Failing',
  'Stuck',
  'Deleting',
  'Progressing',
  'Unknown',
  'Paused',
  'Ready',
];

/** `status` as the v0.2 model names it; a v0.1 status by what it means. */
export function modelStatus(status: Status): NodeStatus {
  // Both vocabularies are strings; only a v0.1 status is a key of the map.
  return LEGACY_STATUSES[status as LegacyNodeStatus] ?? (status as NodeStatus);
}

/** The palette colour of a status: one of MUI's semantic colours, or the text colour for a state that is neither good nor bad. */
type Tone = 'success' | 'error' | 'warning' | 'info' | 'neutral';

const TONES: Record<NodeStatus, Tone> = {
  Ready: 'success',
  Failing: 'error',
  Missing: 'warning',
  Forbidden: 'warning',
  Stuck: 'warning',
  Progressing: 'info',
  Deleting: 'neutral',
  Paused: 'neutral',
  Unknown: 'neutral',
};

/** The tone of a status. */
export function statusTone(status: Status): Tone {
  return TONES[modelStatus(status)];
}

/**
 * The colour a status is drawn in: text, icon and border. A semantic colour
 * of the theme whose `main` has too little contrast against the paper it sits
 * on (the dark red of `error.main` on a dark surface, for example) is drawn
 * with its `light` shade instead. A neutral state takes the theme's text
 * colour, which every theme sets for its own background.
 */
export function statusInk(theme: Theme, status: Status): string {
  const tone = statusTone(status);
  const paper = theme.palette.background.paper;
  const color: PaletteColor | undefined = {
    success: theme.palette.success,
    error: theme.palette.error,
    warning: theme.palette.warning,
    info: theme.palette.info,
    neutral: undefined,
  }[tone];
  if (color === undefined) {
    return theme.palette.text.primary;
  }
  return getContrastRatio(color.main, paper) >= 3 ? color.main : color.light;
}

export interface StatusBadgeProps {
  /** The status the badge shows: one of the nine model states, or a v0.1 status the trace or the map still passes. */
  status: Status;
  /** The text of the badge; the status by default. */
  label?: string;
  /** How many nodes have the status, shown before the label. */
  count?: number;
  /** Whether the status describes an older spec: shown as a `stale` marker after the label. */
  stale?: boolean;
}

/** What the `stale` marker explains on hover. */
export const STALE_TITLE = 'Stale: the status describes an older spec than the current one, and the next reconcile may change it.';

export function StatusBadge({ status, label = status, count, stale = false }: StatusBadgeProps) {
  const theme = useTheme();
  const ink = statusInk(theme, status);
  return (
    <Box
      component="span"
      data-status={status}
      data-model-status={modelStatus(status)}
      data-stale={stale ? 'true' : undefined}
      sx={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 0.5,
        padding: '2px 9px',
        borderRadius: radiusPill,
        border: '1px solid',
        fontSize: 12,
        fontWeight: 600,
        lineHeight: '16px',
        whiteSpace: 'nowrap',
        fontVariantNumeric: 'tabular-nums',
        fontFamily: fontSans,
        color: ink,
        backgroundColor: alpha(ink, theme.palette.mode === 'dark' ? 0.18 : 0.12),
        borderColor: alpha(ink, 0.45),
      }}
    >
      <StatusIcon status={status} size={13} />
      <Box component="span">{count === undefined ? label : `${count} ${label}`}</Box>
      {stale && (
        <Box component="span" title={STALE_TITLE} sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.25, opacity: 0.8 }}>
          <StaleIcon size={12} />
          <Box component="span" sx={{ fontFamily: fontMono, fontWeight: 500 }}>
            stale
          </Box>
        </Box>
      )}
    </Box>
  );
}

/** A pill's radius: fully rounded, whatever its height. */
const radiusPill = 9999;

/** The icon of one status, drawn in SVG with a `currentColor` stroke. */
export function StatusIcon({ status, size = 14, x, y }: { status: Status; size?: number; x?: number; y?: number }) {
  return (
    <svg
      x={x}
      y={y}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      style={x === undefined ? { display: 'inline-block', flexShrink: 0 } : undefined}
    >
      {ICONS[modelStatus(status)]}
    </svg>
  );
}

/** A small clock, for the marker that says a status is stale. */
function StaleIcon({ size }: { size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false" style={{ display: 'inline-block', flexShrink: 0 }}>
      <circle cx="12" cy="12" r="10" />
      <path d="M12 6v6l4 2" />
    </svg>
  );
}

const ICONS: Record<NodeStatus, ReactNode> = {
  Ready: (
    <>
      <circle cx="12" cy="12" r="10" />
      <path d="m9 12 3 3 6-7" />
    </>
  ),
  Failing: (
    <>
      <circle cx="12" cy="12" r="10" />
      <path d="m15 9-6 6" />
      <path d="m9 9 6 6" />
    </>
  ),
  Missing: (
    <>
      <path d="m10.3 3.9-8.5 14.2A2 2 0 0 0 3.5 21h17a2 2 0 0 0 1.7-2.9L13.7 3.9a2 2 0 0 0-3.4 0" />
      <path d="M12 9v4" />
      <path d="M12 17h.01" />
    </>
  ),
  Forbidden: (
    <>
      <rect x="3" y="11" width="18" height="11" rx="2" />
      <path d="M7 11V7a5 5 0 0 1 10 0v4" />
    </>
  ),
  Stuck: (
    <>
      <path d="M5 22h14" />
      <path d="M5 2h14" />
      <path d="M17 22v-4.172a2 2 0 0 0-.586-1.414L12 12l-4.414 4.414A2 2 0 0 0 7 17.828V22" />
      <path d="M7 2v4.172a2 2 0 0 0 .586 1.414L12 12l4.414-4.414A2 2 0 0 0 17 6.172V2" />
    </>
  ),
  Paused: (
    <>
      <circle cx="12" cy="12" r="10" />
      <path d="M10 9v6" />
      <path d="M14 9v6" />
    </>
  ),
  Deleting: (
    <>
      <path d="M3 6h18" />
      <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" />
      <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
      <path d="M10 11v6" />
      <path d="M14 11v6" />
    </>
  ),
  Progressing: (
    <>
      <path d="M21 12a9 9 0 1 1-6.219-8.56" />
    </>
  ),
  Unknown: (
    <>
      <circle cx="12" cy="12" r="10" />
      <path d="M9.1 9a3 3 0 0 1 5.8 1c0 2-3 3-3 3" />
      <path d="M12 17h.01" />
    </>
  ),
};
