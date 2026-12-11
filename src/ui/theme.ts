import type { CSSProperties } from 'react';
import type { NodeStatus } from '../trace/rollup';

/**
 * Design tokens shared by the plugin's views: typography, the semantic status
 * palette, radii and card surfaces. Components read them through inline
 * styles, so nothing depends on a stylesheet Headlamp or its theme loads.
 */

/** The sans-serif stack of every label, title and paragraph. */
export const fontSans = 'Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';

/** The monospace stack of API versions, namespaces, resource names and error reasons. */
export const fontMono = '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';

/** The colours of one status: a soft tinted pill, and the solid accent of a diagram node. */
export interface StatusColors {
  /** The pill background. */
  bg: string;
  /** The pill text, and the stroke of its icon. */
  text: string;
  /** The pill's hairline border. */
  border: string;
  /** The solid colour of a node's accent bar and of an edge that leads to it. */
  accent: string;
}

/** The status palette: soft tints on a white surface, one entry per rolled-up status. */
export const statusColors: Record<NodeStatus, StatusColors> = {
  ready: { bg: '#ecfdf5', text: '#047857', border: '#a7f3d0', accent: '#059669' },
  failing: { bg: '#fef2f2', text: '#b91c1c', border: '#fecaca', accent: '#dc2626' },
  missing: { bg: '#fffbeb', text: '#b45309', border: '#fde68a', accent: '#d97706' },
  'not-readable': { bg: '#f5f3ff', text: '#6d28d9', border: '#ddd6fe', accent: '#7c3aed' },
  unknown: { bg: '#f1f5f9', text: '#475569', border: '#cbd5e1', accent: '#64748b' },
};

/** Concentric radii: a view's outer card, a card inside it, and a pill. */
export const radius = { outer: 12, inner: 8, pill: 9999 } as const;

/** The layered shadow of a card on a page. */
export const cardShadow = '0 1px 2px rgba(15, 23, 42, 0.06), 0 1px 3px rgba(15, 23, 42, 0.04)';

/** The structural hairline between surfaces. */
export const hairline = '#e2e8f0';

/** A card's surface. */
export const surface = '#ffffff';

/** Text on a white surface. */
export const ink = { text: '#0f172a', muted: '#64748b', faint: '#94a3b8' } as const;

/** Typography every view starts from: the sans stack, tabular digits, smooth glyphs. */
export const baseStyle: CSSProperties = {
  fontFamily: fontSans,
  fontVariantNumeric: 'tabular-nums',
  WebkitFontSmoothing: 'antialiased',
  color: ink.text,
};

/** Monospace for an API version, a namespace, a resource name or an error reason. */
export const monoStyle: CSSProperties = { fontFamily: fontMono };

/** The outer container of a view: a white card with a hairline and a soft shadow. */
export const outerCardStyle: CSSProperties = {
  background: surface,
  border: `1px solid ${hairline}`,
  borderRadius: radius.outer,
  boxShadow: cardShadow,
  padding: 16,
};

/** A card inside a view. */
export const innerCardStyle: CSSProperties = {
  background: surface,
  border: `1px solid ${hairline}`,
  borderRadius: radius.inner,
  boxShadow: cardShadow,
};
