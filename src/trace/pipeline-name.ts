import type { K8sObject, TraceNode } from './types';

/**
 * The pipeline resource name of a composed resource.
 *
 * Crossplane's Composition pipeline functions stamp every resource they
 * compose with the name it has in the Composition pipeline, so an operator
 * can map a cluster object back to the pipeline step that created it.
 *
 * Pure: nothing is mutated, and no React or Headlamp code is involved.
 */

/** The annotation that carries a composed resource's name in the Composition pipeline. */
export const PIPELINE_RESOURCE_NAME_ANNOTATION = 'crossplane.io/composition-resource-name';

/** A trace node, whose cluster object is under `object`, or that cluster object itself. */
export type PipelineNameSource = TraceNode | K8sObject;

/**
 * The pipeline resource name of `source`: the trimmed value of its
 * `crossplane.io/composition-resource-name` annotation, or `undefined` when
 * the annotation is missing or blank. A node whose object is missing or
 * not readable has no pipeline resource name.
 */
export function getPipelineResourceName(source: PipelineNameSource): string | undefined {
  const name = clusterObject(source)?.metadata.annotations?.[PIPELINE_RESOURCE_NAME_ANNOTATION]?.trim();
  return name === undefined || name === '' ? undefined : name;
}

/** Whether `source` is a trace node rather than a cluster object. */
function isTraceNode(source: PipelineNameSource): source is TraceNode {
  return 'presence' in source;
}

/** The cluster object of `source`: the node's object, or `source` itself. */
function clusterObject(source: PipelineNameSource): K8sObject | undefined {
  return isTraceNode(source) ? source.object : source;
}
