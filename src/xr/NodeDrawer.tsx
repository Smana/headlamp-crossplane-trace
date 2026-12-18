import { useEffect, useId, useMemo, useState, type RefObject } from 'react';
import {
  Alert,
  Box,
  Chip,
  Drawer,
  IconButton,
  Tab,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  Tabs,
  ToggleButton,
  ToggleButtonGroup,
  Typography,
} from '@mui/material';
import type { Diagnosis, DiagnosisSeverity } from '../diagnose';
import type { RolledUpNode } from '../trace/rollup';
import type { K8sCondition, K8sEvent, K8sObject } from '../trace/types';
import { alpha, type Theme } from '@mui/material/styles';
import { STALE_TITLE, StatusBadge } from '../ui/StatusBadge';
import { fontMono, fontSans } from '../ui/theme';
import { ageOf } from './list';
import { sortEventsNewestFirst } from './trace-helpers';

/**
 * The node detail drawer: a side panel that shows why one node of the trace
 * is not Ready, without leaving the trace page.
 *
 * From the top: the node's name and status, the diagnoses `diagnose` made
 * about it, and two tabs. **Status** lists the conditions of the node's
 * object with their reason, message, age and `observedGeneration`, marking
 * the ones that describe an older spec than the object's as stale.
 * **Events** lists the node's events, `Normal` and `Warning` alike, the most
 * recent first, behind a filter that can leave only the warnings.
 *
 * The drawer is presentational: it takes the node and its diagnoses and
 * knows nothing about the cluster. The trace page owns `open` and `onClose`,
 * and gives the element that opened the drawer as `triggerRef`, so that focus
 * returns to it when the drawer closes. The modal moves focus into the
 * drawer when it opens and keeps it there while it is open.
 *
 * Every colour comes from Headlamp's MUI theme, so the drawer reads in light
 * and dark mode alike; no colour is spelled in this file.
 */

/** The drawer's width in CSS pixels; a narrower window shows it full width. */
const DRAWER_WIDTH = 480;

export interface NodeDrawerProps {
  /** The selected node of the trace tree, as `rollup` rolled it up; `null` when none is, which the drawer says. */
  node: RolledUpNode | null;
  /**
   * The cluster object of `node`, as the trace's `TraceNode` of the same id
   * carries it: the Status tab lists the conditions of `object.status`. Absent
   * for a resource that is missing or not readable, and when the caller has
   * no object to show, in which case the Status tab says so.
   */
  object?: K8sObject;
  /** What `diagnose(node, ...)` found about the node, in its order; shown at the top of the drawer. */
  diagnoses: readonly Diagnosis[];
  /** Whether the drawer is open. */
  open: boolean;
  /** Called when the user closes the drawer: with Escape, the Close button or a click on the backdrop. */
  onClose: () => void;
  /**
   * The element that opened the drawer, such as a tree node's button: focus
   * returns to it when the drawer closes. Without it, the modal returns focus
   * to the element that had it when the drawer opened, as it does for any dialog.
   */
  triggerRef?: RefObject<HTMLElement>;
  /** The clock the ages of the conditions and the events are read against; `Date.now` by default. */
  now?: () => number;
}

export function NodeDrawer({ node, object, diagnoses, open, onClose, triggerRef, now = Date.now }: NodeDrawerProps) {
  // Names the dialog for assistive technology, through `aria-labelledby`.
  const titleId = useId();

  useEffect(() => {
    if (!open) {
      return;
    }
    // The modal around the drawer moves focus into it when it opens, keeps it there while it is open,
    // and on closing returns it to the element that had it before. A trigger given here is where focus
    // goes instead: the trace page's node button, which is the element the user came from.
    // The trigger as it was when the drawer opened; it may be gone by the time the drawer closes.
    const target = triggerRef?.current;
    return () => {
      // The trigger may be gone, as a tree that re-rendered leaves an old node's button: the modal's own
      // restoration has run before this, and focus then stays where it put it.
      if (target?.isConnected) {
        target.focus();
      }
    };
  }, [open, triggerRef]);

  return (
    <Drawer
      anchor="right"
      open={open}
      // Escape and a click on the backdrop are the modal's own; both close the drawer the same way.
      onClose={() => onClose()}
      PaperProps={{
        // The sheet of the drawer is the dialog: it is what the modal focuses when it opens, and its
        // accessible name is the node's heading below.
        role: 'dialog',
        'aria-modal': true,
        'aria-labelledby': titleId,
        sx: styles.paper,
      }}
    >
      <Box component="div" sx={styles.body}>
        {/* Keyed by the node, so that another node starts from its Status tab with every event shown. */}
        <DrawerBody key={node?.id ?? 'none'} node={node} object={object} diagnoses={diagnoses} onClose={onClose} titleId={titleId} now={now} />
      </Box>
    </Drawer>
  );
}

interface DrawerBodyProps {
  node: RolledUpNode | null;
  object: K8sObject | undefined;
  diagnoses: readonly Diagnosis[];
  onClose: () => void;
  /** The id of the heading that names the drawer. */
  titleId: string;
  now: () => number;
}

/** The two tabs of the drawer, by the value of the `Tab` that selects them. */
type TabName = 'status' | 'events';

function DrawerBody({ node, object, diagnoses, onClose, titleId, now }: DrawerBodyProps) {
  const [tab, setTab] = useState<TabName>('status');
  const statusTab = useId();
  const statusPanel = useId();
  const eventsTab = useId();
  const eventsPanel = useId();

  return (
    <>
      <Box component="header" sx={styles.header}>
        <Box sx={styles.headingRow}>
          <Box sx={styles.heading}>
            <Typography component="h2" id={titleId} variant="h6" sx={styles.title}>
              {node ? `${node.kind}/${node.name}` : 'No resource selected'}
            </Typography>
            {node && (
              <Typography component="p" variant="body2" sx={styles.subtitle}>
                <Box component="span" sx={styles.apiVersion}>
                  {node.apiVersion}
                </Box>
                {node.namespace === '' ? (
                  <>
                    {' · '}
                    <Chip component="span" size="small" label="Cluster" title="A cluster-scoped resource" sx={styles.scopeChip} />
                  </>
                ) : (
                  <> · namespace {node.namespace}</>
                )}
              </Typography>
            )}
          </Box>
          <IconButton size="small" color="inherit" aria-label="Close" onClick={onClose} sx={styles.close}>
            <CloseIcon />
          </IconButton>
        </Box>
        {node && (
          <Box sx={styles.badges}>
            <StatusBadge status={node.nodeStatus} stale={node.stale} />
            {node.nodeStatus !== node.ownNodeStatus && (
              <Box component="span" sx={styles.own} title="The status of this resource's own object; the badge is rolled up from its children">
                own: {node.ownNodeStatus}
              </Box>
            )}
          </Box>
        )}
      </Box>

      {node && (
        <Box component="section" aria-label="Diagnoses" sx={styles.diagnoses}>
          <Typography component="h3" variant="overline" sx={styles.sectionLabel}>
            Diagnosis
          </Typography>
          {diagnoses.length === 0 ? (
            <Alert severity="success" role="status" sx={styles.diagnosis}>
              Nothing to report: no rule has anything to say about {node.kind}/{node.name}.
            </Alert>
          ) : (
            <Box component="ul" sx={styles.list}>
              {diagnoses.map((diagnosis, index) => (
                <Box component="li" key={`${diagnosis.code}-${index}`} sx={styles.listItem}>
                  <Alert severity={alertSeverity(diagnosis.severity)} sx={styles.diagnosis}>
                    <Typography component="p" sx={styles.diagnosisText}>
                      <strong>{diagnosis.title}</strong> {diagnosis.detail}
                    </Typography>
                    {diagnosis.evidence.length > 0 && (
                      <Box component="ul" aria-label="Evidence" sx={styles.evidence}>
                        {diagnosis.evidence.map((fact, factIndex) => (
                          <Box component="li" key={`${fact}-${factIndex}`}>
                            {fact}
                          </Box>
                        ))}
                      </Box>
                    )}
                  </Alert>
                </Box>
              ))}
            </Box>
          )}
        </Box>
      )}

      {node && (
        <Box sx={styles.tabs}>
          <Tabs
            value={tab}
            onChange={(_event, value: TabName) => setTab(value)}
            aria-label={`Details of ${node.kind} ${node.name}`}
            variant="fullWidth"
          >
            <Tab id={statusTab} value="status" label="Status" aria-controls={statusPanel} />
            <Tab id={eventsTab} value="events" label="Events" aria-controls={eventsPanel} />
          </Tabs>
          {/* Both panels stay mounted, so that an events filter survives a switch to Status and back. */}
          <Box role="tabpanel" id={statusPanel} aria-labelledby={statusTab} hidden={tab !== 'status'} sx={styles.panel}>
            <StatusTab node={node} object={object} now={now} />
          </Box>
          <Box role="tabpanel" id={eventsPanel} aria-labelledby={eventsTab} hidden={tab !== 'events'} sx={styles.panel}>
            <EventsTab node={node} now={now} />
          </Box>
        </Box>
      )}
    </>
  );
}

/** The severity of MUI's `Alert` that shows a diagnosis: its icon and tint. */
function alertSeverity(severity: DiagnosisSeverity): 'error' | 'warning' | 'info' {
  switch (severity) {
    case 'error':
      return 'error';
    case 'warn':
      return 'warning';
    default:
      return 'info';
  }
}

/** The Status tab: the conditions of the node's object, or why they cannot be shown. */
function StatusTab({ node, object, now }: { node: RolledUpNode; object: K8sObject | undefined; now: () => number }) {
  if (object === undefined) {
    return (
      <Alert severity={node.presence === 'present' ? 'info' : 'warning'} role="status" sx={styles.alert}>
        {node.message ??
          `${node.kind}/${node.name} has no object to read the conditions of, so its status is ${node.ownNodeStatus}.`}
      </Alert>
    );
  }

  const conditions = object.status?.conditions ?? [];
  if (conditions.length === 0) {
    return (
      <Alert severity="info" role="status" sx={styles.alert}>
        {node.kind}/{node.name} reports no conditions.
      </Alert>
    );
  }

  const generation = object.metadata.generation;
  return (
    <>
      <Typography component="p" variant="body2" sx={styles.caption}>
        {generation === undefined
          ? `${node.kind}/${node.name} has no metadata.generation, so its conditions cannot be stale.`
          : `metadata.generation is ${generation}. A condition whose observedGeneration differs from it is stale: it describes an older spec, and the next reconcile may change it.`}
      </Typography>
      <TableContainer component="div" sx={styles.table}>
        <Table size="small" aria-label="Conditions" sx={styles.conditions}>
          <TableHead>
            <TableRow>
              <TableCell sx={styles.cellHead}>Type</TableCell>
              <TableCell sx={styles.cellHead}>Status</TableCell>
              <TableCell sx={styles.cellHead}>Reason</TableCell>
              <TableCell sx={styles.cellHead}>Message</TableCell>
              <TableCell sx={styles.cellHead}>Age</TableCell>
              <TableCell sx={styles.cellHead}>observedGeneration</TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {conditions.map((condition, index) => (
              <ConditionRow key={`${condition.type}-${index}`} condition={condition} generation={generation} now={now} />
            ))}
          </TableBody>
        </Table>
      </TableContainer>
    </>
  );
}

interface ConditionRowProps {
  condition: K8sCondition;
  /** The object's `metadata.generation`, which a condition's `observedGeneration` refers to; absent on objects that have none. */
  generation: number | undefined;
  now: () => number;
}

/** One condition of the node's object, and whether it describes an older spec than the object's. */
function ConditionRow({ condition, generation, now }: ConditionRowProps) {
  // As `src/trace/status.ts` reads staleness: only a condition that reports an `observedGeneration`, on an object
  // that has a `generation`, can be stale, and it is when the two differ.
  const stale = condition.observedGeneration !== undefined && generation !== undefined && condition.observedGeneration !== generation;

  return (
    <TableRow sx={styles.row} data-condition-type={condition.type} data-stale={stale ? 'true' : undefined}>
      <TableCell component="th" scope="row" sx={styles.type}>
        {condition.type}
      </TableCell>
      <TableCell>
        <Chip
          component="span"
          size="small"
          variant="outlined"
          label={condition.status}
          color={condition.status === 'True' ? 'success' : condition.status === 'False' ? 'error' : 'default'}
          sx={styles.conditionStatus}
        />
      </TableCell>
      <TableCell sx={styles.reason}>{condition.reason ?? '—'}</TableCell>
      <TableCell sx={styles.cellMessage}>{condition.message ?? '—'}</TableCell>
      <TableCell sx={styles.age}>{ageOf(condition.lastTransitionTime, now())}</TableCell>
      <TableCell sx={styles.age}>
        {condition.observedGeneration ?? '—'}
        {stale && <Chip component="span" size="small" variant="outlined" color="warning" label="stale" title={STALE_TITLE} sx={styles.stale} />}
      </TableCell>
    </TableRow>
  );
}

/** The Events tab: every event of the node, the most recent first, behind a filter that can leave only the warnings. */
function EventsTab({ node, now }: { node: RolledUpNode; now: () => number }) {
  const events = useMemo(() => sortEventsNewestFirst(node.events), [node.events]);
  const warnings = useMemo(() => events.filter(isWarning), [events]);
  const [filter, setFilter] = useState<'all' | 'warning'>('all');
  const shown = filter === 'warning' ? warnings : events;

  return (
    <>
      <ToggleButtonGroup
        exclusive
        size="small"
        value={filter}
        onChange={(_event, value: 'all' | 'warning' | null) => {
          // Clicking the selected filter again unselects it in MUI; the filter stays on the last one chosen.
          if (value !== null) {
            setFilter(value);
          }
        }}
        aria-label="Filter events"
        sx={styles.filter}
      >
        <ToggleButton value="all">All ({events.length})</ToggleButton>
        <ToggleButton value="warning">Warning only ({warnings.length})</ToggleButton>
      </ToggleButtonGroup>
      {shown.length === 0 ? (
        <Alert severity="info" role="status" sx={styles.alert}>
          {events.length === 0
            ? `${node.kind}/${node.name} has no events.`
            : `${node.kind}/${node.name} has no Warning events.`}
        </Alert>
      ) : (
        <Box component="ul" aria-label={`Events of ${node.kind} ${node.name}`} sx={styles.events}>
          {shown.map((event, index) => (
            <EventRow key={`${event.metadata.name ?? 'event'}-${index}`} event={event} now={now} />
          ))}
        </Box>
      )}
    </>
  );
}

/** Whether an event is a Warning. An event without a type is `Normal`, as the API server treats it. */
function isWarning(event: K8sEvent): boolean {
  return event.type === 'Warning';
}

/** One event: its type as a chip, then its reason, message, how many times it repeated and how long ago it was last seen. */
function EventRow({ event, now }: { event: K8sEvent; now: () => number }) {
  const type = event.type ?? 'Normal';
  // The time the drawer sorts by: `lastTimestamp`, else `eventTime`, else `firstTimestamp`.
  const stamp = event.lastTimestamp ?? event.eventTime ?? event.firstTimestamp;

  return (
    <Box component="li" sx={styles.event} data-event-type={type}>
      <Chip
        component="span"
        size="small"
        variant="outlined"
        label={type}
        color={type === 'Warning' ? 'warning' : 'default'}
        sx={styles.eventType}
      />
      <Box component="span" sx={styles.eventText}>
        {event.reason && <Box component="span" sx={styles.eventReason}>{event.reason}</Box>}
        {event.message && (
          <>
            {event.reason ? ': ' : ''}
            {event.message}
          </>
        )}
      </Box>
      <Box component="span" sx={styles.eventMeta}>
        {event.count !== undefined && event.count > 1 && <span>×{event.count}</span>}
        {stamp !== undefined && (
          <Box component="time" dateTime={stamp} title={stamp} sx={styles.eventTime}>
            {ageOf(stamp, now())} ago
          </Box>
        )}
      </Box>
    </Box>
  );
}

/** A cross drawn in SVG with a `currentColor` stroke, for the Close button. */
function CloseIcon() {
  return (
    <svg
      width={16}
      height={16}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M6 6l12 12" />
      <path d="M18 6 6 18" />
    </svg>
  );
}

const styles = {
  paper: { width: DRAWER_WIDTH, maxWidth: '100vw' },
  // The drawer's content, as tall as the sheet, so that the tabs fill what the diagnoses leave.
  body: {
    fontFamily: fontSans,
    fontVariantNumeric: 'tabular-nums',
    color: 'text.primary',
    fontSize: 14,
    display: 'flex',
    flexDirection: 'column',
    minHeight: '100%',
  },
  header: { padding: '16px 16px 12px', borderBottom: '1px solid', borderColor: 'divider' },
  headingRow: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 1 },
  heading: { minWidth: 0 },
  title: { margin: 0, fontSize: 20, fontWeight: 650, lineHeight: 1.25, letterSpacing: '-0.02em', fontFamily: fontMono, overflowWrap: 'anywhere' },
  subtitle: { margin: '4px 0 0', color: 'text.secondary' },
  apiVersion: { fontFamily: fontMono, fontSize: 12 },
  scopeChip: { fontFamily: fontMono, fontSize: 11, fontWeight: 600, height: 20, '& .MuiChip-label': { px: 1 } },
  close: { marginTop: -0.5, marginRight: -1 },
  badges: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 0.75, marginTop: 1 },
  own: { fontFamily: fontMono, fontSize: 12, color: 'text.secondary' },
  diagnoses: { padding: '12px 16px' },
  sectionLabel: { color: 'text.secondary', fontSize: 11, fontWeight: 600, letterSpacing: '0.06em', lineHeight: '16px', margin: 0 },
  list: { listStyle: 'none', margin: '8px 0 0', padding: 0 },
  listItem: { margin: 0, padding: 0 },
  diagnosis: { alignItems: 'flex-start', '& + &': { marginTop: 1 }, '& .MuiAlert-message': { width: '100%' } },
  diagnosisText: { margin: 0 },
  evidence: {
    fontFamily: fontMono,
    listStyle: 'none',
    margin: '6px 0 0',
    padding: 0,
    fontSize: 12,
    lineHeight: '18px',
    color: 'text.secondary',
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
  },
  tabs: { flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', borderTop: '1px solid', borderColor: 'divider' },
  panel: { padding: '12px 16px 16px', overflow: 'auto' },
  alert: { margin: 0 },
  caption: { margin: '0 0 8px', color: 'text.secondary' },
  table: { border: '1px solid', borderColor: 'divider', borderRadius: 1 },
  // The table is wider than the drawer: it scrolls inside its container rather than squeezing the columns.
  conditions: { minWidth: 560 },
  cellHead: { fontFamily: fontSans, fontWeight: 600, whiteSpace: 'nowrap', color: 'text.secondary', backgroundColor: (theme: Theme) => alpha(theme.palette.text.primary, theme.palette.mode === 'dark' ? 0.1 : 0.04) },
  row: { '&:last-child td': { borderBottom: 0 } },
  type: { fontFamily: fontMono, fontWeight: 600, whiteSpace: 'nowrap' },
  conditionStatus: { fontFamily: fontSans, fontWeight: 600, fontSize: 11, height: 18 },
  reason: { fontFamily: fontMono, fontSize: 12, whiteSpace: 'nowrap' },
  cellMessage: { fontSize: 12, lineHeight: '18px', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', minWidth: 160 },
  age: { whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' },
  stale: { fontFamily: fontSans, fontWeight: 600, fontSize: 11, height: 18, marginLeft: 0.75, '& .MuiChip-label': { px: 0.75 } },
  filter: { marginBottom: 1.5, '& .MuiToggleButton-root': { fontFamily: fontSans, fontSize: 12, textTransform: 'none' } },
  events: { listStyle: 'none', margin: 0, padding: 0, border: '1px solid', borderColor: 'divider', borderRadius: 1 },
  event: { display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', gap: '4px 8px', margin: 0, padding: '8px 10px', '& + &': { borderTop: '1px solid', borderColor: 'divider' } },
  eventType: { fontFamily: fontSans, fontWeight: 600, fontSize: 11, height: 18 },
  eventText: { flex: 1, minWidth: 0, fontSize: 13, lineHeight: '20px', overflowWrap: 'anywhere' },
  eventReason: { fontFamily: fontMono, fontWeight: 600 },
  eventMeta: { display: 'flex', gap: 1, color: 'text.secondary', fontSize: 12, whiteSpace: 'nowrap' },
  eventTime: { fontVariantNumeric: 'tabular-nums' },
} satisfies Record<string, unknown>;
