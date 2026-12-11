import type { CSSProperties, ReactNode } from 'react';
import type { NodeStatus } from '../trace/rollup';
import { fontSans, radius, statusColors } from './theme';

/**
 * A soft tinted status pill: a hairline border, a `currentColor` outline icon
 * with a 1.5px stroke, and the status name. Optionally prefixed by how many
 * nodes have the status.
 */
export interface StatusBadgeProps {
  /** The rolled-up status the badge shows. */
  status: NodeStatus;
  /** The text of the badge; the status by default. */
  label?: string;
  /** How many nodes have the status, shown before the label. */
  count?: number;
}

export function StatusBadge({ status, label = status, count }: StatusBadgeProps) {
  const colors = statusColors[status];
  return (
    <span
      data-status={status}
      style={{
        ...styles.badge,
        fontFamily: fontSans,
        background: colors.bg,
        color: colors.text,
        borderColor: colors.border,
      }}
    >
      <StatusIcon status={status} size={13} />
      <span>{count === undefined ? label : `${count} ${label}`}</span>
    </span>
  );
}

/** The icon of one status, drawn in SVG with a `currentColor` stroke. */
export function StatusIcon({ status, size = 14, x, y }: { status: NodeStatus; size?: number; x?: number; y?: number }) {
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
      style={x === undefined ? styles.icon : undefined}
    >
      {ICONS[status]}
    </svg>
  );
}

const ICONS: Record<NodeStatus, ReactNode> = {
  ready: (
    <>
      <circle cx="12" cy="12" r="10" />
      <path d="m9 12 3 3 6-7" />
    </>
  ),
  failing: (
    <>
      <circle cx="12" cy="12" r="10" />
      <path d="m15 9-6 6" />
      <path d="m9 9 6 6" />
    </>
  ),
  missing: (
    <>
      <path d="m10.3 3.9-8.5 14.2A2 2 0 0 0 3.5 21h17a2 2 0 0 0 1.7-2.9L13.7 3.9a2 2 0 0 0-3.4 0" />
      <path d="M12 9v4" />
      <path d="M12 17h.01" />
    </>
  ),
  'not-readable': (
    <>
      <rect x="3" y="11" width="18" height="11" rx="2" />
      <path d="M7 11V7a5 5 0 0 1 10 0v4" />
    </>
  ),
  unknown: (
    <>
      <circle cx="12" cy="12" r="10" />
      <path d="M9.1 9a3 3 0 0 1 5.8 1c0 2-3 3-3 3" />
      <path d="M12 17h.01" />
    </>
  ),
};

const styles: Record<string, CSSProperties> = {
  badge: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 5,
    padding: '2px 9px',
    borderRadius: radius.pill,
    border: '1px solid',
    fontSize: 12,
    fontWeight: 600,
    lineHeight: '16px',
    whiteSpace: 'nowrap',
    fontVariantNumeric: 'tabular-nums',
  },
  icon: { display: 'inline-block', flexShrink: 0 },
};
