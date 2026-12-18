import { useMemo } from 'react';
import { useHistory, useLocation } from 'react-router-dom';
import { Box, Button, Chip, Typography } from '@mui/material';
import { alpha, useTheme } from '@mui/material/styles';
import { StatusIcon, statusInk } from '../ui/StatusBadge';
import { fontMono, fontSans } from '../ui/theme';
import { groupTopCauses, parseCauseParam, withCauseParam, type TopCause, type TopCauseRow } from './top-causes';

/**
 * The Top causes panel: the failing composite resources of `rows`, grouped by
 * the normal form of their failure message, the largest group first.
 *
 * Each cause is a toggle: clicking it selects the cause, which narrows the
 * list to the composite resources failing with it (through `matchesCause`),
 * and clicking it again clears the selection. Like the list's other filters,
 * the selection lives in the URL query, in the `cause` parameter, read and
 * written through React Router: the panel is rendered inside Headlamp's router
 * (or a `MemoryRouter` in a story or a test). The list applies the filter.
 *
 * Nothing is rendered when no composite resource is failing, so the panel
 * takes no room on a healthy cluster. Every colour comes from Headlamp's MUI
 * theme; no colour is spelled in this file.
 */

export interface TopCausesPanelProps {
  /** One row per composite resource, in any order; those that are not failing are left out. */
  rows: readonly TopCauseRow[];
}

/** The id of the panel's heading, for `aria-labelledby`. */
const HEADING_ID = 'crossplane-top-causes';

export function TopCausesPanel({ rows }: TopCausesPanelProps) {
  const location = useLocation();
  const history = useHistory();
  const causes = useMemo(() => groupTopCauses(rows), [rows]);
  const failing = causes.reduce((total, cause) => total + cause.count, 0);
  const cause = parseCauseParam(location.search);
  // A cause the URL still names after its last composite recovered stays selectable, so it can be cleared from here too.
  const shown: TopCause[] = cause !== '' && !causes.some((candidate) => candidate.key === cause) ? [...causes, { key: cause, label: cause, count: 0 }] : causes;

  if (failing === 0) {
    return null;
  }

  // The URL is the one place the selection lives: writing it is how the panel changes it, and Back is how the user undoes it.
  const write = (next: string) => {
    const search = withCauseParam(location.search, next);
    if (search !== location.search) {
      history.push({ pathname: location.pathname, search });
    }
  };

  return (
    <Box component="section" sx={styles.panel} aria-labelledby={HEADING_ID}>
      <Box component="header" sx={styles.header}>
        <Typography component="h3" id={HEADING_ID} variant="subtitle1" sx={styles.title}>
          Top causes
        </Typography>
        <Typography component="p" variant="body2" sx={styles.subtitle}>
          {failing} {failing === 1 ? 'is' : 'are'} failing, by the message of the <code>Synced</code> or <code>Ready</code> condition that says why
        </Typography>
      </Box>
      <Box component="ul" sx={styles.causes}>
        {shown.map((candidate) => (
          <CauseChip key={candidate.key} cause={candidate} selected={candidate.key === cause} total={failing} onClick={() => write(candidate.key === cause ? '' : candidate.key)} />
        ))}
      </Box>
      {cause !== '' && (
        <Button size="small" onClick={() => write('')} sx={styles.clear}>
          Clear cause filter
        </Button>
      )}
    </Box>
  );
}

/** One cause as a toggle button: drawn in the failing colour while selected, with the theme's outline otherwise; the cause is never told by colour alone. */
function CauseChip({ cause, selected, total, onClick }: { cause: TopCause; selected: boolean; total: number; onClick: () => void }) {
  const theme = useTheme();
  const ink = statusInk(theme, 'Failing');
  const share = total === 0 ? 0 : Math.round((cause.count / total) * 100);
  return (
    <Box component="li" sx={styles.item}>
      <Chip
        aria-pressed={selected}
        title={selected ? 'Stop showing only the composite resources failing with this cause' : 'Show only the composite resources failing with this cause'}
        label={`${cause.count} ${cause.label}`}
        icon={<StatusIcon status="Failing" size={13} />}
        onClick={onClick}
        clickable
        component="button"
        type="button"
        sx={{
          fontFamily: fontSans,
          fontSize: 12,
          fontWeight: 600,
          fontVariantNumeric: 'tabular-nums',
          maxWidth: '100%',
          color: selected ? ink : theme.palette.text.primary,
          backgroundColor: selected ? alpha(ink, theme.palette.mode === 'dark' ? 0.18 : 0.12) : 'transparent',
          borderColor: selected ? alpha(ink, 0.45) : 'divider',
          '& .MuiChip-icon': { color: selected ? ink : theme.palette.text.secondary },
          '& .MuiChip-label': { whiteSpace: 'normal', textAlign: 'left' },
        }}
      />
      <Typography component="span" variant="body2" sx={styles.share}>
        {share}%
      </Typography>
    </Box>
  );
}

const styles = {
  panel: { fontFamily: fontSans, fontVariantNumeric: 'tabular-nums', color: 'text.primary', fontSize: 14, backgroundColor: 'background.paper', border: '1px solid', borderColor: 'divider', borderRadius: 2, padding: '12px 16px' },
  header: { display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', gap: '2px 12px', margin: '0 0 8px' },
  title: { margin: 0, fontSize: 14, fontWeight: 650, lineHeight: 1.3 },
  subtitle: { margin: 0, color: 'text.secondary', fontSize: 12, '& code': { fontFamily: fontMono } },
  causes: { listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 0.5 },
  item: { display: 'flex', alignItems: 'center', gap: 1 },
  share: { color: 'text.secondary', fontWeight: 600, whiteSpace: 'nowrap', marginLeft: 'auto' },
  clear: { marginTop: 0.5, fontFamily: fontSans, textTransform: 'none' },
} satisfies Record<string, unknown>;
