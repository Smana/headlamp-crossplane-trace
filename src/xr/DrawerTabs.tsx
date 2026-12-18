import { useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Box, Button, Chip, Typography } from '@mui/material';
import { alpha, type Theme } from '@mui/material/styles';
import { fontMono, fontSans } from '../ui/theme';
import {
  buildNodeCommands,
  formatNodeYaml,
  isSecret,
  yamlFileNameOf,
  type ClusterObject,
  type NodeCommandRef,
  type PipelineStepSummary,
  type PipelineSummary,
} from './drawer-tabs';

/**
 * The YAML, Pipeline and Commands tabs of a trace node's drawer.
 *
 * Each tab is presentational: `YamlTab` takes a node's object and shows the
 * YAML `formatNodeYaml` writes, with Copy and Download actions; `PipelineTab`
 * takes the `PipelineSummary` of a composite resource; `CommandsTab` takes
 * what names a node and shows the commands `buildNodeCommands` builds, each
 * with a Copy action. Every colour comes from Headlamp's MUI theme.
 */

/** What became of a Copy button's last click. */
type CopyState = 'idle' | 'copied' | 'unavailable';

/** How long a Copy button says it copied before it offers to copy again. */
const COPIED_MS = 2000;

/** Writes `text` to a file named `fileName`: the browser's own download. */
export function downloadTextFile(text: string, fileName: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/yaml' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  link.rel = 'noopener';
  document.body.appendChild(link);
  link.click();
  link.remove();
  // The download has started by the time the browser runs this; the URL is not needed after it.
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

/** A button that writes `text` to the clipboard, and says what became of it. */
function CopyButton({ label, text }: { label: string; text: string }) {
  const [state, setState] = useState<CopyState>('idle');
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    if (state !== 'copied') {
      return;
    }
    timer.current = setTimeout(() => setState('idle'), COPIED_MS);
    return () => clearTimeout(timer.current);
  }, [state]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setState('copied');
    } catch {
      setState('unavailable');
    }
  };

  return (
    <>
      <Button size="small" color="inherit" aria-label={`Copy ${label}`} title={`Copy to the clipboard: ${text}`} onClick={() => void copy()}>
        {state === 'copied' ? 'Copied' : 'Copy'}
      </Button>
      <Typography component="span" role="status" aria-label="Copy status" sx={styles.copyStatus}>
        {state === 'copied' && 'Copied to the clipboard.'}
        {state === 'unavailable' && 'The clipboard is not available: select the text and copy it.'}
      </Typography>
    </>
  );
}

export interface YamlTabProps {
  /** The node's object, as the cluster returned it. A `Secret` is shown without its data. */
  object: ClusterObject;
  /** Writes the YAML to a file; the browser's own download by default. */
  onDownload?: (yaml: string, fileName: string) => void;
}

/** The node's object as YAML, without `managedFields`, to read, copy or download. */
export function YamlTab({ object, onDownload = downloadTextFile }: YamlTabProps) {
  const yaml = useMemo(() => formatNodeYaml(object), [object]);
  const fileName = useMemo(() => yamlFileNameOf(object), [object]);

  return (
    <Box component="section" aria-label="Resource YAML" sx={styles.tab}>
      {isSecret(object) && (
        <Alert severity="info" role="note" sx={styles.notice}>
          Secret data is never shown: only the object's identity and type.
        </Alert>
      )}
      <Box component="div" sx={styles.toolbar}>
        <CopyButton label="the YAML" text={yaml} />
        <Button size="small" color="inherit" onClick={() => onDownload(yaml, fileName)}>
          Download
        </Button>
      </Box>
      <Box component="pre" tabIndex={0} sx={styles.yaml}>
        <code>{yaml}</code>
      </Box>
    </Box>
  );
}

export interface PipelineTabProps {
  /** What the composite resource composes with: its composition, revision and pipeline steps. */
  summary: PipelineSummary;
}

/** One fact of the pipeline header: its label and its value, or a placeholder when it is not known. */
function Fact({ label, value, detail }: { label: string; value: string | undefined; detail?: string }) {
  return (
    <>
      <Box component="dt" sx={styles.factLabel}>
        {label}
      </Box>
      <Box component="dd" sx={styles.factValue}>
        {value === undefined ? (
          <Box component="span" sx={styles.placeholder}>
            not known
          </Box>
        ) : (
          <Box component="span" sx={styles.factText}>
            {value}
          </Box>
        )}
        {detail !== undefined && (
          <Box component="span" sx={styles.factDetail}>
            {' '}
            ({detail})
          </Box>
        )}
      </Box>
    </>
  );
}

/** The composition pipeline of a composite resource: its composition, revision, update policy and steps. */
export function PipelineTab({ summary }: PipelineTabProps) {
  const { composition, revisionName, revisionNumber, compositionUpdatePolicy, steps } = summary;
  return (
    <Box component="section" aria-label="Composition pipeline" sx={styles.tab}>
      <Box component="dl" sx={styles.facts}>
        <Fact label="Composition" value={composition} />
        <Fact label="Revision" value={revisionName} detail={revisionNumber === undefined ? undefined : `revision ${revisionNumber}`} />
        {/* Crossplane updates a composite to the latest revision unless its policy says otherwise. */}
        <Fact label="Update policy" value={compositionUpdatePolicy ?? 'Automatic'} detail={compositionUpdatePolicy === undefined ? 'default' : undefined} />
      </Box>
      <Typography component="h3" variant="overline" sx={styles.stepsHeading}>
        Steps
      </Typography>
      {steps.length === 0 ? (
        <Typography component="p" role="status" sx={styles.placeholder}>
          No pipeline steps to show: the composition revision was not read.
        </Typography>
      ) : (
        <Box component="ol" aria-label="Pipeline steps" sx={styles.steps}>
          {steps.map((step, index) => (
            <PipelineStepItem key={`${step.name}-${index}`} step={step} />
          ))}
        </Box>
      )}
    </Box>
  );
}

/** The tone of a step's health: the theme's semantic colour, or none for a state that is neither good nor bad. */
function healthColor(health: PipelineStepSummary['health']): 'success' | 'error' | 'default' {
  switch (health) {
    case 'healthy':
      return 'success';
    case 'unhealthy':
      return 'error';
    default:
      return 'default';
  }
}

/** One step of the pipeline: its name, the function it runs with its version and digest, and its health. */
function PipelineStepItem({ step }: { step: PipelineStepSummary }) {
  return (
    <Box component="li" sx={styles.step} data-step={step.name} data-health={step.health}>
      <Box component="div" sx={styles.stepHead}>
        <Box component="strong" sx={styles.stepName}>
          {step.name}
        </Box>
        {step.functionName !== undefined && step.functionName !== step.name && (
          <Chip component="span" size="small" variant="outlined" label={`function ${step.functionName}`} sx={styles.functionChip} />
        )}
        <Chip component="span" size="small" variant="outlined" color={healthColor(step.health)} label={step.health[0].toUpperCase() + step.health.slice(1)} sx={styles.healthChip} />
      </Box>
      <Box component="div" sx={styles.stepDetail}>
        {step.version === undefined && step.digest === undefined ? (
          <Box component="span" sx={styles.placeholder}>
            no image version or digest declared
          </Box>
        ) : (
          <>
            {step.version !== undefined && (
              <Box component="span" sx={styles.version}>
                version {step.version}
              </Box>
            )}
            {step.digest !== undefined && (
              <Box component="code" sx={styles.digest} title={step.digest}>
                {step.digest}
              </Box>
            )}
          </>
        )}
      </Box>
    </Box>
  );
}

export interface CommandsTabProps {
  /** What names the node: its kind and name, its namespace when it has one, and whether it is a composite resource. */
  node: NodeCommandRef;
}

/** The commands that inspect the node, each exact and with a Copy action: `crossplane resource trace` for a composite, `kubectl describe` and `kubectl get -o yaml`. */
export function CommandsTab({ node }: CommandsTabProps) {
  const commands = buildNodeCommands(node);
  const entries = [
    ...(commands.trace === undefined ? [] : [{ id: 'trace', label: 'Trace with the Crossplane CLI', command: commands.trace }]),
    { id: 'describe', label: 'Describe with kubectl', command: commands.describe },
    { id: 'get', label: 'Get as YAML with kubectl', command: commands.get },
  ];

  return (
    <Box component="section" aria-label="Commands" sx={styles.tab}>
      <Box component="ul" aria-label="Commands for this resource" sx={styles.commands}>
        {entries.map((entry) => (
          <Box component="li" key={entry.id} sx={styles.command}>
            <Typography component="div" variant="overline" sx={styles.commandLabel}>
              {entry.label}
            </Typography>
            <Box component="code" sx={styles.commandText}>
              {entry.command}
            </Box>
            <CopyButton label={entry.command} text={entry.command} />
          </Box>
        ))}
      </Box>
    </Box>
  );
}

const styles = {
  tab: { fontFamily: fontSans, color: 'text.primary', fontSize: 13, display: 'flex', flexDirection: 'column', gap: 1.5 },
  notice: { fontSize: 13 },
  toolbar: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 0.75 },
  copyStatus: { margin: 0, fontSize: 12, color: 'text.secondary' },
  yaml: {
    margin: 0,
    padding: '10px 12px',
    border: '1px solid',
    borderColor: 'divider',
    borderRadius: 1,
    backgroundColor: (theme: Theme) => alpha(theme.palette.text.primary, theme.palette.mode === 'dark' ? 0.1 : 0.04),
    fontFamily: fontMono,
    fontSize: 12,
    lineHeight: '18px',
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
    '& code': { fontFamily: fontMono, fontSize: 'inherit' },
  },
  facts: { margin: 0, display: 'grid', gridTemplateColumns: 'max-content 1fr', columnGap: 2, rowGap: 0.5, alignItems: 'baseline' },
  factLabel: { margin: 0, color: 'text.secondary', fontSize: 12, fontWeight: 600 },
  factValue: { margin: 0, minWidth: 0, overflowWrap: 'anywhere' },
  factText: { fontFamily: fontMono, fontWeight: 600 },
  factDetail: { color: 'text.secondary', fontSize: 12 },
  placeholder: { color: 'text.secondary', fontStyle: 'italic', fontSize: 12 },
  stepsHeading: { margin: 0, color: 'text.secondary', fontSize: 11, fontWeight: 600, letterSpacing: '0.06em' },
  steps: { listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 1 },
  step: { padding: '8px 10px', border: '1px solid', borderColor: 'divider', borderRadius: 1 },
  stepHead: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px 8px' },
  stepName: { fontFamily: fontMono, fontSize: 13 },
  functionChip: { fontFamily: fontMono, fontSize: 11, height: 20 },
  healthChip: { fontFamily: fontSans, fontWeight: 600, fontSize: 11, height: 20, marginLeft: 'auto' },
  stepDetail: { display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', gap: '2px 12px', marginTop: 4, fontSize: 12 },
  version: { color: 'text.secondary' },
  digest: { fontFamily: fontMono, fontSize: 11, color: 'text.secondary', overflowWrap: 'anywhere' },
  commands: { listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 1.5 },
  command: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '4px 10px' },
  commandLabel: { width: '100%', color: 'text.secondary', fontSize: 11, fontWeight: 600, letterSpacing: '0.06em', lineHeight: '16px' },
  commandText: {
    fontFamily: fontMono,
    fontSize: 12,
    lineHeight: '18px',
    padding: '4px 8px',
    border: '1px solid',
    borderColor: 'divider',
    borderRadius: 1,
    backgroundColor: (theme: Theme) => alpha(theme.palette.text.primary, theme.palette.mode === 'dark' ? 0.1 : 0.04),
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
  },
} satisfies Record<string, unknown>;
