import Chip from '@mui/material/Chip';
import { fontMono } from './theme';
import { PIPELINE_RESOURCE_NAME_ANNOTATION, getPipelineResourceName, type PipelineNameSource } from '../trace/pipeline-name';

/**
 * A small chip that shows a composed resource's name in the Composition
 * pipeline, the `crossplane.io/composition-resource-name` annotation the
 * pipeline functions stamp on it. It lets an operator map a cluster object
 * back to the pipeline step that created it. A resource without the
 * annotation renders nothing.
 */

export interface PipelineNameBadgeProps {
  /** The trace node, or the cluster object itself, whose pipeline resource name the badge shows. */
  node: PipelineNameSource;
}

/** What the badge explains on hover. */
export const PIPELINE_NAME_TITLE = `Composition pipeline resource name, from the "${PIPELINE_RESOURCE_NAME_ANNOTATION}" annotation`;

export function PipelineNameBadge({ node }: PipelineNameBadgeProps) {
  const name = getPipelineResourceName(node);
  if (name === undefined) {
    return null;
  }
  return (
    <Chip
      component="span"
      size="small"
      variant="outlined"
      color="default"
      title={PIPELINE_NAME_TITLE}
      label={name}
      sx={{
        fontFamily: fontMono,
        fontWeight: 500,
        maxWidth: '100%',
      }}
    />
  );
}
