import { FAILING_CONDITION_TYPES, type NodeHealth } from '../trace/rollup';
import type { K8sCondition } from '../trace/types';
import { formatTraceCommand } from './trace-helpers';

/**
 * Pure helpers of the trace node drawer's YAML, Pipeline and Commands tabs:
 * the redacted YAML of a node's object, the composition pipeline a composite
 * resource runs, and the CLI commands that inspect a node.
 *
 * Nothing here reads the cluster, the clock or the DOM, so the tabs and
 * their tests give them plain objects and get plain strings back.
 */

/** An object as the cluster returns it, read as plain data: only the fields a helper reads are looked up. */
export type ClusterObject = Readonly<Record<string, unknown>>;

/** `metadata` fields that only repeat what the rest of the object already says, or who last wrote it. */
const METADATA_NOISE: ReadonlySet<string> = new Set(['managedFields']);

/**
 * The `metadata` a `Secret` keeps: what identifies it and when it was
 * created or asked to be deleted. Annotations are left out on purpose,
 * because `kubectl.kubernetes.io/last-applied-configuration` repeats the
 * whole object as it was applied, `data` included.
 */
const SECRET_METADATA: readonly string[] = ['name', 'namespace', 'uid', 'resourceVersion', 'generation', 'creationTimestamp', 'deletionTimestamp', 'labels'];

/** The keys of a `Secret` that are shown, in this order: its identity and its `type`, nothing else. */
const SECRET_KEYS: readonly string[] = ['apiVersion', 'kind', 'metadata', 'type'];

/** Whether `value` is a plain object, as the API server's JSON decodes to. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** `record` without the keys in `omitted`, in the order it had them; the input is not modified. */
function withoutKeys(record: Record<string, unknown>, omitted: ReadonlySet<string>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record).filter(([key]) => !omitted.has(key)));
}

/** `record` with only the keys in `kept`, in the order of `kept`; the input is not modified. */
function pick(record: Record<string, unknown>, kept: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(kept.filter((key) => Object.hasOwn(record, key)).map((key) => [key, record[key]]));
}

/** Whether an object has no entry that YAML would write: no key, or only keys whose value is `undefined`. */
function isEmptyMapping(value: Record<string, unknown>): boolean {
  return !Object.values(value).some((entry) => entry !== undefined);
}

/** Whether the object is a `Secret`, whose payload is never shown. */
export function isSecret(obj: ClusterObject): boolean {
  return typeof obj.kind === 'string' && obj.kind.toLowerCase() === 'secret';
}

/**
 * The object `formatNodeYaml` shows: the whole object without
 * `metadata.managedFields`, or, for a `Secret`, only its `apiVersion`,
 * `kind`, `type` and identifying `metadata`. `data` and `stringData` never
 * reach the output.
 */
function redactedObject(obj: ClusterObject): Record<string, unknown> {
  if (isSecret(obj)) {
    const secret: Record<string, unknown> = {};
    for (const key of SECRET_KEYS) {
      if (!Object.hasOwn(obj, key)) {
        continue;
      }
      if (key !== 'metadata') {
        secret[key] = obj[key];
      } else if (isRecord(obj.metadata)) {
        const metadata = pick(withoutKeys(obj.metadata, METADATA_NOISE), SECRET_METADATA);
        if (!isEmptyMapping(metadata)) {
          secret.metadata = metadata;
        }
      }
    }
    return secret;
  }
  if (!isRecord(obj.metadata)) {
    return { ...obj };
  }
  return { ...obj, metadata: withoutKeys(obj.metadata, METADATA_NOISE) };
}

/** The file name the YAML of `obj` is downloaded as: `<kind>[.<namespace>].<name>.yaml`, in lower case except the name. */
export function yamlFileNameOf(obj: ClusterObject): string {
  const meta = isRecord(obj.metadata) ? obj.metadata : {};
  const kind = typeof obj.kind === 'string' && obj.kind !== '' ? obj.kind.toLowerCase() : 'object';
  const namespace = typeof meta.namespace === 'string' ? meta.namespace : undefined;
  const name = typeof meta.name === 'string' ? meta.name : 'object';
  return [kind, namespace, `${name}.yaml`].filter((part) => part !== undefined && part !== '').join('.');
}

/**
 * Formats a Kubernetes object as YAML, without `metadata.managedFields`.
 *
 * A `Secret` is shown as its `apiVersion`, `kind`, `type` and identifying
 * `metadata` only: `data` and `stringData` are never written, nor are the
 * annotations that may repeat them. The output is deterministic: keys keep
 * the order of the object, a scalar is quoted only where YAML would read it
 * as something else, and the document ends with a newline. The input is not
 * modified.
 */
export function formatNodeYaml(obj: ClusterObject): string {
  const lines: string[] = [];
  writeMapping(redactedObject(obj), 0, lines, '');
  // An object without a single key to show is an empty mapping on its own line.
  return lines.length === 0 ? '{}\n' : `${lines.join('\n')}\n`;
}

/** Two spaces, the indent of every level of the YAML. */
const INDENT = '  ';

/** A string YAML 1.1 reads as a boolean or as null, or, empty, as nothing. */
const AMBIGUOUS_SCALAR = /^(?:y|Y|yes|Yes|YES|n|N|no|No|NO|true|True|TRUE|false|False|FALSE|on|On|ON|off|Off|OFF|null|Null|NULL|~)$/;

/** An RFC 3339 timestamp, which YAML 1.1 reads as a date rather than as the string the API server wrote. */
const TIMESTAMP_SCALAR = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[-+]\d{2}:?\d{2})?)?$/i;

/** A number as YAML reads it, in base ten and, as YAML 1.1 also reads it, in base sixty (`1:30`). */
const NUMERIC_SCALAR = /^[-+]?(?:(?:\.\d+|\d+(?:\.\d*)?)(?:[eE][-+]?\d+)?|\.inf|\.nan|\d+(?::\d+)+)$/i;

/** The characters YAML gives a meaning to at the start of a scalar: a block, a key, a flow collection, a comment or a tag. */
const INDICATOR_START = new Set(['-', '?', ':', ',', '[', ']', '{', '}', '#', '&', '*', '!', '|', '>', "'", '"', '%', '@', '`']);

/**
 * A string as a plain YAML scalar, or quoted when YAML would not read it
 * back as the same string. A quoted string takes single quotes and doubles
 * its own; a string with a line break or a control character takes double
 * quotes and JSON's escapes.
 */
export function yamlScalar(value: string): string {
  const plain =
    value !== '' &&
    !/^\s|\s$/.test(value) &&
    !INDICATOR_START.has(value[0]) &&
    !/:\s|:$/.test(value) &&
    !/\s#/.test(value) &&
    !AMBIGUOUS_SCALAR.test(value) &&
    !NUMERIC_SCALAR.test(value) &&
    !TIMESTAMP_SCALAR.test(value) &&
    !hasNonPrintable(value);
  if (plain) {
    return value;
  }
  return hasNonPrintable(value) ? JSON.stringify(value).replace(TAB, '\\t').replace(NON_PRINTABLE, unicodeEscape) : `'${value.replace(/'/g, "''")}'`;
}

/**
 * Whether a string has a character YAML writes only inside double quotes: a
 * control character, or DEL or a line or paragraph separator, which YAML
 * does not count as printable.
 */
function hasNonPrintable(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f || code === 0x85 || code === 0x2028 || code === 0x2029) {
      return true;
    }
  }
  return false;
}

/** A tab, which JSON leaves as itself and YAML's double quotes do not allow. */
const TAB = /\t/g;

/** DEL and the line and paragraph separators, which JSON leaves as themselves. */
const NON_PRINTABLE = /[\u007f\u0085\u2028\u2029]/g;

/** A character as YAML's double quotes escape it: `\u` and four hex digits. */
function unicodeEscape(character: string): string {
  return `\\u${character.codePointAt(0)?.toString(16).padStart(4, '0')}`;
}

/** A `null`, a boolean, a number or a string as YAML writes it; anything else as `null`. */
function yamlAtom(value: unknown): string {
  if (typeof value === 'string') {
    return yamlScalar(value);
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value) : 'null';
  }
  return String(value === undefined ? null : value);
}

/** Whether a value is written on its parent's line: a scalar, `null`, an empty sequence or an empty mapping. */
function isAtom(value: unknown): boolean {
  if (value === null || typeof value !== 'object') {
    return true;
  }
  return Array.isArray(value) ? value.length === 0 : isEmptyMapping(value as Record<string, unknown>);
}

/** A scalar, an empty sequence (`[]`) or an empty mapping (`{}`) as it follows `key:` or `-`. */
function atomOf(value: unknown): string {
  if (value !== null && typeof value === 'object') {
    return Array.isArray(value) ? '[]' : '{}';
  }
  return yamlAtom(value);
}

/** Writes `value` on the lines below its parent, which ended with `key:` or `-`: a sequence or a mapping indented by `INDENT`. */
function writeNested(value: unknown, indent: number, lines: string[]): void {
  if (Array.isArray(value)) {
    for (const item of value) {
      if (isAtom(item)) {
        lines.push(`${INDENT.repeat(indent)}- ${atomOf(item)}`);
      } else if (Array.isArray(item)) {
        lines.push(`${INDENT.repeat(indent)}-`);
        writeNested(item, indent + 1, lines);
      } else {
        // The entry's mapping starts on the entry's own line: `- name: web`.
        writeMapping(item as Record<string, unknown>, indent, lines, '- ');
      }
    }
  } else if (isRecord(value)) {
    writeMapping(value, indent, lines, '');
  }
}

/**
 * Writes the entries of `mapping` that are not `undefined`, one per line.
 * The first line starts with `prefix`, which a sequence entry passes as `- `
 * so that its mapping starts on the entry's own line.
 */
function writeMapping(mapping: Readonly<Record<string, unknown>>, indent: number, lines: string[], prefix: string): void {
  const inline = prefix !== '';
  let first = true;
  for (const [key, value] of Object.entries(mapping)) {
    if (value === undefined) {
      continue;
    }
    // Under `- `, the first key follows the dash and the other keys line up with it, one level in.
    const at = inline && !first ? indent + 1 : indent;
    const name = `${INDENT.repeat(at)}${first ? prefix : ''}${yamlScalar(key)}:`;
    first = false;
    if (isAtom(value)) {
      lines.push(`${name} ${atomOf(value)}`);
    } else {
      lines.push(name);
      writeNested(value, inline && at === indent ? indent + 2 : at + 1, lines);
    }
  }
}

/** The conditions of a cluster object, when it has any. */
function conditionsOf(obj: ClusterObject | undefined): readonly K8sCondition[] {
  const status = obj?.status;
  const conditions = isRecord(status) ? status.conditions : undefined;
  return Array.isArray(conditions) ? (conditions.filter(isRecord) as K8sCondition[]) : [];
}

/** The conditions of a `pkg.crossplane.io/v1` `Function` that say its package is not running: not installed, or not healthy. */
const FUNCTION_CONDITIONS: readonly string[] = ['Installed', 'Healthy'];

/**
 * The health of a composition function: `'unhealthy'` when `Installed` or
 * `Healthy`, or a condition whose `status: "False"` means a resource is
 * failing, is `False`; `'healthy'` when `Healthy` or `Ready` is `True`; and
 * `'unknown'` otherwise, as for a function that was not found or has no
 * conditions yet.
 */
export function functionHealth(fn: ClusterObject | undefined): NodeHealth {
  if (fn === undefined) {
    return 'unknown';
  }
  const conditions = conditionsOf(fn);
  const failing = conditions.some((condition) => condition.status === 'False' && (FAILING_CONDITION_TYPES.includes(condition.type) || FUNCTION_CONDITIONS.includes(condition.type)));
  if (failing) {
    return 'unhealthy';
  }
  return conditions.some((condition) => condition.status === 'True' && (condition.type === 'Healthy' || condition.type === 'Ready')) ? 'healthy' : 'unknown';
}

/** An image reference as a registry names it: `[host/]path[:tag][@digest]`. */
export interface ImageReference {
  /** The tag of the image; absent when it is pinned by digest alone. */
  version?: string;
  /** The digest the image is pinned to, with its algorithm: `sha256:…`. */
  digest?: string;
}

/**
 * The tag and the digest of an image reference. The last colon is the tag's
 * when it comes after the last slash; before it, it is the registry's port.
 */
export function parseImageReference(image: string): ImageReference {
  const at = image.indexOf('@');
  const digest = at === -1 ? undefined : image.slice(at + 1);
  const tagged = at === -1 ? image : image.slice(0, at);
  const colon = tagged.lastIndexOf(':');
  const version = colon === -1 || colon < tagged.lastIndexOf('/') ? undefined : tagged.slice(colon + 1);
  return {
    ...(version === undefined || version === '' ? {} : { version }),
    ...(digest === undefined || digest === '' ? {} : { digest }),
  };
}

/** A digest as a registry reports it: an algorithm, a colon and its hex digits. */
const DIGEST = /^[a-z0-9]+:[A-Za-z0-9=_-]+$/;

/**
 * The package a `pkg.crossplane.io/v1` `Function` runs, from the fields it
 * writes: the version is the tag of `status.resolvedPackage`, else of
 * `spec.package`; the digest is the one of `status.resolvedPackage`, else of
 * `spec.package`, else `status.currentIdentifier`.
 */
export function packageOf(fn: ClusterObject): ImageReference {
  const asked = parseImageReference(stringAt(fn, ['spec', 'package']) ?? '');
  const running = parseImageReference(stringAt(fn, ['status', 'resolvedPackage']) ?? '');
  const identifier = stringAt(fn, ['status', 'currentIdentifier']);
  const digest = running.digest ?? asked.digest ?? (identifier !== undefined && DIGEST.test(identifier) ? identifier : undefined);
  return {
    ...(running.version === undefined && asked.version === undefined ? {} : { version: running.version ?? asked.version }),
    ...(digest === undefined ? {} : { digest }),
  };
}

/** The image a pipeline step declares inline, where a step object writes one: on the step or on its `step`. */
function inlineImageOf(step: Record<string, unknown>): string | undefined {
  const nested = isRecord(step.step) ? step.step.image : undefined;
  const image = typeof step.image === 'string' ? step.image : nested;
  return typeof image === 'string' && image !== '' ? image : undefined;
}

/** One step of a composition pipeline, as the Pipeline tab shows it. */
export interface PipelineStepSummary {
  /** The step's name: the function its `functionRef` names, `step` when it is a name, else the `name` of the `step` object. */
  name: string;
  /** The composition function the step runs, when it names one. */
  functionName?: string;
  /** The tag of the function's package, when it declares one. */
  version?: string;
  /** The digest the function's package is pinned to, when the cluster reports one. */
  digest?: string;
  /** The health of the function, read from the conditions of its object. */
  health: NodeHealth;
}

/** The composition a composite resource runs, as the Pipeline tab shows it. */
export interface PipelineSummary {
  /** `spec.crossplane.compositionRef.name` of the composite. */
  composition?: string;
  /** The name of the composition revision: the one the composite is pinned to, else the one it was last reconciled with. */
  revisionName?: string;
  /** `spec.revision` of that revision, when the cluster returned it. */
  revisionNumber?: number;
  /** `spec.crossplane.compositionUpdatePolicy` of the composite, `Automatic` or `Manual`, when it sets one. */
  compositionUpdatePolicy?: string;
  /** The steps of the revision's `spec.pipeline`, in order; empty until the revision is read. */
  steps: PipelineStepSummary[];
}

/** The string at `path` in `record`, when each key of the path leads to a record and the last to a string. */
function stringAt(record: unknown, path: readonly string[]): string | undefined {
  let current: unknown = record;
  for (const key of path) {
    current = isRecord(current) ? current[key] : undefined;
  }
  return typeof current === 'string' && current !== '' ? current : undefined;
}

/**
 * The name of the composition function a pipeline step runs: the `name` of
 * its `functionRef`, `step` when it is a name, else the `name` of its `step`
 * object.
 */
function functionRefOf(step: Record<string, unknown>): string | undefined {
  const byRef = stringAt(step, ['functionRef', 'name']);
  if (byRef !== undefined) {
    return byRef;
  }
  return typeof step.step === 'string' ? stringAt(step, ['step']) : stringAt(step, ['step', 'name']);
}

/** The name of a pipeline step: the function it names, else `step <n>`. */
function stepNameOf(step: Record<string, unknown>, index: number): string {
  return functionRefOf(step) ?? `step ${index + 1}`;
}

/**
 * Summarises the composition pipeline of the composite resource `xr`.
 *
 * The composition, its revision and the update policy come from the
 * composite's `spec.crossplane`; the revision's number and steps from the
 * `CompositionRevision` `revision`, when the cluster returned one; and each
 * step's function version, digest and health from the `Function` of
 * `functions` whose name the step's `functionRef`, or its `step`, carries,
 * or from the image of a step declared inline. Nothing is mutated, and a revision or function that was
 * not given leaves the fields it would have filled out.
 */
export function extractPipelineSummary(
  xr: ClusterObject,
  revision: ClusterObject | undefined,
  functions: readonly ClusterObject[] = []
): PipelineSummary {
  const crossplane = isRecord(xr.spec) ? xr.spec.crossplane : undefined;
  const composition = stringAt(crossplane, ['compositionRef', 'name']);
  const updatePolicy = stringAt(crossplane, ['compositionUpdatePolicy']);
  const revisionName = stringAt(crossplane, ['compositionRevisionRef', 'name']) ?? stringAt(revision, ['metadata', 'name']);
  const revisionSpec = isRecord(revision) ? revision.spec : undefined;
  // `spec.revision` is an int64, which the API server serialises as a number.
  const revisionNumber = isRecord(revisionSpec) && typeof revisionSpec.revision === 'number' ? revisionSpec.revision : undefined;
  const pipeline = isRecord(revisionSpec) && Array.isArray(revisionSpec.pipeline) ? revisionSpec.pipeline : [];
  const steps = pipeline.filter(isRecord).map((step, index) => {
    const name = stepNameOf(step, index);
    // A step that names a function runs the `Function` object of that name; a step object with an image is declared inline.
    const ref = functionRefOf(step);
    const fn = ref === undefined ? undefined : functions.find((candidate) => stringAt(candidate, ['metadata', 'name']) === ref);
    const { version, digest } = fn === undefined ? parseImageReference(inlineImageOf(step) ?? '') : packageOf(fn);
    return {
      name,
      ...(fn === undefined ? {} : { functionName: stringAt(fn, ['metadata', 'name']) }),
      ...(version === undefined ? {} : { version }),
      ...(digest === undefined ? {} : { digest }),
      health: functionHealth(fn),
    };
  });

  return {
    ...(composition === undefined ? {} : { composition }),
    ...(revisionName === undefined ? {} : { revisionName }),
    ...(revisionNumber === undefined ? {} : { revisionNumber }),
    ...(updatePolicy === undefined ? {} : { compositionUpdatePolicy: updatePolicy }),
    steps,
  };
}

/** Enough of a trace node to name its resource on the command line. */
export interface NodeCommandRef {
  kind: string;
  name: string;
  /** The namespace of the resource; absent or empty for a cluster-scoped one. */
  namespace?: string;
  /** Whether the node is a composite resource, which `crossplane resource trace` traces. */
  composite?: boolean;
}

/** The CLI commands that inspect one node: each exact, ready to copy. */
export interface NodeCommands {
  /** `crossplane resource trace`, for a composite resource only. */
  trace?: string;
  /** `kubectl describe`. */
  describe: string;
  /** `kubectl get -o yaml`. */
  get: string;
}

/** The namespace flag of a command, `-n <namespace>`, for a namespaced resource. */
function namespaceFlag(namespace: string | undefined): string {
  return namespace === undefined || namespace === '' ? '' : ` -n ${namespace}`;
}

/**
 * The commands that inspect `node`: `crossplane resource trace` when it is
 * a composite resource, `kubectl describe` and `kubectl get -o yaml`. A
 * `Namespaced` resource is named with `-n <namespace>`; a `Cluster` one,
 * which has none, without.
 */
export function buildNodeCommands(node: NodeCommandRef): NodeCommands {
  const namespace = node.namespace === '' ? undefined : node.namespace;
  const scope = namespaceFlag(namespace);
  const target = `${node.kind} ${node.name}`;
  return {
    ...(node.composite ? { trace: formatTraceCommand({ kind: node.kind, name: node.name, ...(namespace === undefined ? {} : { namespace }) }) } : {}),
    describe: `kubectl describe ${target}${scope}`,
    get: `kubectl get ${target}${scope} -o yaml`,
  };
}
