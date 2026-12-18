import type { RolledUpNode } from '../trace/rollup';
import type { K8sCondition, K8sEvent, K8sObject } from '../trace/types';
import type { Rule } from './index';

/**
 * The provider-side rule family of the diagnosis engine (v0.3): the causes
 * that lie around a managed resource rather than in the trace tree.
 *
 * A `RolledUpNode` carries the status the rollup derived from an object, not
 * the object itself, so these rules read two sources:
 *
 * - the node, for its identity, its `message` and its `events`, and
 * - `ctx.relatedObjects`, the raw cluster objects the caller fetched around
 *   the node: its own object (when the caller passes it, which lets the
 *   rules read `spec.providerConfigRef` and `status.conditions`), the
 *   `ManagedResourceDefinition` of its kind, the `Provider` or
 *   `ProviderRevision` that serves it, the `ManagedResourceActivationPolicy`
 *   objects and the `ProviderConfig` / `ClusterProviderConfig` objects.
 *
 * Every rule is pure: nothing is mutated, no React or Headlamp code is
 * involved, and no clock is read. A rule that cannot establish the facts it
 * needs says nothing: an object the caller did not pass is never reported as
 * a broken one.
 */

const PROVIDER_API_VERSION = 'pkg.crossplane.io/v1';
const APIEXTENSIONS_API_VERSION = 'apiextensions.crossplane.io/v1';

/** The kinds a `spec.providerConfigRef` may name; the second is cluster-scoped. */
const CLUSTER_PROVIDER_CONFIG = 'ClusterProviderConfig';

/** The event reasons the managed resource reconciler emits when a call to the external provider API fails, with the verb for each. */
const EXTERNAL_RESOURCE_REASONS: Readonly<Record<string, string>> = {
  CannotCreateExternalResource: 'created',
  CannotObserveExternalResource: 'observed',
  CannotUpdateExternalResource: 'updated',
  CannotDeleteExternalResource: 'deleted',
};

/** The reasons upjet sets on a `False` `LastAsyncOperation` condition, with the verb for each. */
const ASYNC_OPERATION_REASONS: Readonly<Record<string, string>> = {
  ApplyFailure: 'applied',
  DestroyFailure: 'destroyed',
};

/** How a Provider reports that it starts on demand: not an error. */
const NEUTRAL_RUNTIME_REASON = 'AwaitingActivation';

/** The name a managed resource's `spec.providerConfigRef` has when it names none, which is Crossplane's default. */
const DEFAULT_PROVIDER_CONFIG = 'default';

/** Whether `value` is a plain object, as read from JSON, and not an array. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A string field of a record, when it holds a string. */
function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === 'string' ? value : undefined;
}

/** The API group of an `apiVersion`; `''` for the core group (`v1`). */
function apiGroup(apiVersion: string): string {
  const slash = apiVersion.indexOf('/');
  return slash === -1 ? '' : apiVersion.slice(0, slash);
}

/** `Kind/name`, followed by ` in namespace ns` for a namespaced object: how a sentence names one. */
function describe(kind: string, name: string, namespace = ''): string {
  return namespace === '' ? `${kind}/${name}` : `${kind}/${name} in namespace ${namespace}`;
}

/** An object's `Kind/name`, for evidence lines. */
function label(object: K8sObject): string {
  return describe(object.kind, object.metadata.name, object.metadata.namespace ?? '');
}

/** `Prefix: Status (Reason): message`, with the parts the condition has. */
function conditionLine(prefix: string, condition: K8sCondition): string {
  const reason = condition.reason === undefined ? '' : ` (${condition.reason})`;
  const message = condition.message === undefined ? '' : `: ${condition.message}`;
  return `${prefix}: ${condition.status}${reason}${message}`;
}

/** `Event: Reason: message`, with the parts the event has. */
function eventLine(event: K8sEvent): string {
  const reason = event.reason ?? 'Warning';
  return event.message === undefined ? `Event: ${reason}` : `Event: ${reason}: ${event.message}`;
}

/** The conditions of an object, or none. */
function conditionsOf(object: K8sObject): K8sCondition[] {
  return object.status?.conditions ?? [];
}

/** The condition of a type, the first one when an object lists the type more than once. */
function conditionOf(conditions: K8sCondition[], type: string): K8sCondition | undefined {
  return conditions.find((condition) => condition.type === type);
}

/** The `spec` of an object, when it is a plain object; an empty record otherwise. */
function specOf(object: K8sObject): Record<string, unknown> {
  return isRecord(object.spec) ? object.spec : {};
}

/** Whether an object is of an API version and kind. */
function isKind(object: K8sObject, apiVersion: string, kind: string): boolean {
  return object.apiVersion === apiVersion && object.kind === kind;
}

/** Whether an object is a `ProviderConfig` or a `ClusterProviderConfig`, whatever its API group. */
function isProviderConfig(object: K8sObject): boolean {
  return object.kind === 'ProviderConfig' || object.kind === CLUSTER_PROVIDER_CONFIG;
}

/** The node's own cluster object, when the caller passed it among the related objects. */
function ownObject(node: RolledUpNode, related: readonly K8sObject[]): K8sObject | undefined {
  return related.find(
    (object) =>
      object.apiVersion === node.apiVersion &&
      object.kind === node.kind &&
      (object.metadata.namespace ?? '') === node.namespace &&
      object.metadata.name === node.name
  );
}

/**
 * The `ManagedResourceDefinition` of a node's kind. Its `metadata.name` is
 * `<plural>.<group>`, with the group everything after the first dot since
 * groups contain dots; a definition whose `spec.names.kind` is set must
 * name the node's kind there too.
 */
function definitionOf(node: RolledUpNode, related: readonly K8sObject[]): K8sObject | undefined {
  const group = apiGroup(node.apiVersion);
  return related.find((object) => {
    if (!isKind(object, APIEXTENSIONS_API_VERSION, 'ManagedResourceDefinition')) {
      return false;
    }
    const dot = object.metadata.name.indexOf('.');
    if (dot === -1 || object.metadata.name.slice(dot + 1) !== group) {
      return false;
    }
    const names = specOf(object).names;
    const kind = isRecord(names) ? stringField(names, 'kind') : undefined;
    return kind === undefined || kind === node.kind;
  });
}

/** Whether a node is a managed resource: a definition of its group and kind is among the related objects, or its own object carries a managed resource's `spec`. */
function isManagedResource(node: RolledUpNode, related: readonly K8sObject[]): boolean {
  if (definitionOf(node, related) !== undefined) {
    return true;
  }
  const own = ownObject(node, related);
  if (own === undefined) {
    return false;
  }
  const spec = specOf(own);
  return isRecord(spec.providerConfigRef) || Array.isArray(spec.managementPolicies) || isRecord(spec.forProvider);
}

/**
 * What a managed resource's `spec.providerConfigRef` names. A namespaced
 * resource defaults to `ProviderConfig`, a cluster-scoped one to
 * `ClusterProviderConfig`, and both to the name `default`. `set` is whether
 * the object names the reference; it is `false` too when the caller did not
 * pass the object, in which case the rule says so in its evidence.
 */
function providerConfigRef(node: RolledUpNode, own: K8sObject | undefined): { kind: string; name: string; set: boolean } {
  const ref = own === undefined ? undefined : specOf(own).providerConfigRef;
  const record = isRecord(ref) ? ref : {};
  const kind = stringField(record, 'kind') ?? (node.namespace === '' ? CLUSTER_PROVIDER_CONFIG : 'ProviderConfig');
  return { kind, name: stringField(record, 'name') ?? DEFAULT_PROVIDER_CONFIG, set: isRecord(ref) };
}

/** Whether a provider config is the one a node refers to: same kind and name; a namespaced one must also be in the node's namespace, where its managed resource looks it up. */
function isReferencedConfig(config: K8sObject, ref: { kind: string; name: string }, node: RolledUpNode): boolean {
  if (config.kind !== ref.kind || config.metadata.name !== ref.name) {
    return false;
  }
  return ref.kind === CLUSTER_PROVIDER_CONFIG || (config.metadata.namespace ?? '') === node.namespace;
}

/** Whether a text says that a provider config is missing, in the words of Crossplane and its providers. */
function mentionsMissingProviderConfig(text: string | undefined): boolean {
  return text !== undefined && /provider\s*config/i.test(text) && /not found|missing|no such|does not exist/i.test(text);
}

/** The events and conditions that report a managed resource could not connect to its provider because of its provider config. */
function connectFailures(node: RolledUpNode, own: K8sObject | undefined): string[] {
  const fromEvents = node.events
    .filter((event) => event.reason === 'CannotConnectToProvider' || mentionsMissingProviderConfig(event.message))
    .map(eventLine);
  const fromConditions =
    own === undefined
      ? []
      : conditionsOf(own)
          .filter((condition) => condition.status !== 'True' && mentionsMissingProviderConfig(condition.message))
          .map((condition) => conditionLine(condition.type, condition));
  return [...fromEvents, ...fromConditions];
}

/** The parenthesised note on the `spec.providerConfigRef` evidence line, when the reference is not read from the object itself. */
function referenceNote(ref: { set: boolean }, objectNotPassed: boolean): string {
  if (ref.set) {
    return '';
  }
  if (objectNotPassed) {
    return ` (Crossplane's default, ${DEFAULT_PROVIDER_CONFIG}; the object was not passed)`;
  }
  return ` (not set, so Crossplane's default, ${DEFAULT_PROVIDER_CONFIG})`;
}

/**
 * Fires on a managed resource whose `spec.providerConfigRef` names a
 * `ProviderConfig` or `ClusterProviderConfig` that is not among the related
 * objects.
 *
 * An absent object alone is not proof: the caller may not be allowed to list
 * provider configs. The rule therefore fires when the cluster returned other
 * provider configs (so it would have returned this one), or when the node
 * reports a `CannotConnectToProvider` event or a condition that says the
 * provider config is missing. The evidence names the referenced config.
 */
export const providerConfigMissingRule: Rule = (node, ctx) => {
  const related = ctx.relatedObjects ?? [];
  if (!isManagedResource(node, related)) {
    return [];
  }

  const own = ownObject(node, related);
  const ref = providerConfigRef(node, own);
  const configs = related.filter(isProviderConfig);
  const failures = connectFailures(node, own);
  if (configs.some((config) => isReferencedConfig(config, ref, node))) {
    return [];
  }
  if (configs.length === 0 && failures.length === 0) {
    return [];
  }

  const where = ref.kind === CLUSTER_PROVIDER_CONFIG ? '' : ` in namespace ${node.namespace}`;
  const config = `${ref.kind} ${ref.name}${where}`;
  return [
    {
      code: 'ProviderConfigMissing',
      severity: 'error',
      title: 'The provider configuration is missing.',
      detail: `${describe(node.kind, node.name, node.namespace)} uses the provider configuration ${config}, which the cluster does not have. Create it, or point spec.providerConfigRef at one that exists.`,
      evidence: [
        `Provider config: ${config}`,
        `Referenced by: spec.providerConfigRef${referenceNote(ref, own === undefined)}`,
        ...failures,
      ],
    },
  ];
};

/**
 * The `Provider`, or else the `ProviderRevision`, that serves a managed
 * resource: the one its definition names, when it names any, else the only
 * provider family among the related objects. When several are listed and
 * none is named, the rule cannot tell which one serves the node.
 */
function servingProvider(node: RolledUpNode, related: readonly K8sObject[]): K8sObject | undefined {
  const providers = related.filter((object) => isKind(object, PROVIDER_API_VERSION, 'Provider'));
  const revisions = related.filter((object) => isKind(object, PROVIDER_API_VERSION, 'ProviderRevision'));
  const candidates = [...providers, ...revisions];
  if (candidates.length === 0) {
    return undefined;
  }

  const definition = definitionOf(node, related);
  const named = definition === undefined ? [] : providerNamesOf(definition);
  const byName = candidates.find((candidate) => named.includes(candidate.metadata.name));
  if (byName !== undefined) {
    return byName;
  }

  const families = new Set(candidates.map(providerFamily));
  return families.size === 1 ? candidates[0] : undefined;
}

/** The provider names a definition carries in its spec, such as `spec.providerRef.name` or `spec.controller.name`; Crossplane v2 defines none, which is why the single-provider case is the usual one. */
function providerNamesOf(definition: K8sObject): string[] {
  const spec = specOf(definition);
  return ['providerRef', 'provider', 'controller'].flatMap((key) => {
    const value = spec[key];
    if (isRecord(value)) {
      const name = stringField(value, 'name');
      return name === undefined ? [] : [name];
    }
    return typeof value === 'string' ? [value] : [];
  });
}

/** The Provider a candidate belongs to: itself, or for a `ProviderRevision` its `spec.crossplane.provider`, else its name without the revision suffix. */
function providerFamily(candidate: K8sObject): string {
  if (candidate.kind === 'Provider') {
    return candidate.metadata.name;
  }
  const crossplane = specOf(candidate).crossplane;
  const provider = isRecord(crossplane) ? stringField(crossplane, 'provider') : undefined;
  return provider ?? candidate.metadata.name.replace(/-[0-9a-z]{6,}$/, '');
}

/**
 * The conditions of a `Provider` or `ProviderRevision` that are `False`:
 * `Installed`, `Healthy` and `RuntimeActive` for a `Provider`, `Ready` and
 * `Healthy` for a `ProviderRevision`.
 *
 * `RuntimeActive=False` with reason `AwaitingActivation` is how Crossplane
 * reports a provider that is installed and healthy and starts when a
 * managed resource needs it: it is left out. A condition the object does
 * not report yet is left out too.
 */
function providerProblems(provider: K8sObject): { type: string; line: string }[] {
  const required = provider.kind === 'Provider' ? ['Installed', 'Healthy', 'RuntimeActive'] : ['Ready', 'Healthy'];
  const conditions = conditionsOf(provider);
  return required.flatMap((type) => {
    const condition = conditionOf(conditions, type);
    if (condition?.status !== 'False') {
      return [];
    }
    if (type === 'RuntimeActive' && condition.reason === NEUTRAL_RUNTIME_REASON) {
      return [];
    }
    return [{ type, line: conditionLine(type, condition) }];
  });
}

/**
 * Fires when the `Provider` or `ProviderRevision` serving a managed
 * resource reports a `False` condition: `Installed`, `Healthy` or
 * `RuntimeActive` for a `Provider`, `Ready` or `Healthy` for a
 * `ProviderRevision`. A condition the object does not report yet, or
 * reports as `Unknown`, is not a finding. `RuntimeActive=False` with reason
 * `AwaitingActivation` is neutral and never fires.
 */
export const providerUnhealthyRule: Rule = (node, ctx) => {
  const related = ctx.relatedObjects ?? [];
  if (!isManagedResource(node, related)) {
    return [];
  }

  const provider = servingProvider(node, related);
  if (provider === undefined) {
    return [];
  }

  const problems = providerProblems(provider);
  if (problems.length === 0) {
    return [];
  }

  return [
    {
      code: 'ProviderUnhealthy',
      severity: 'error',
      title: 'The provider is not healthy.',
      detail: `${describe(node.kind, node.name, node.namespace)} is served by ${label(provider)}, which reports ${problems.map((problem) => problem.type).join(', ')} as False. Fix the provider first: a managed resource of an unhealthy provider does not become Ready.`,
      evidence: [`${provider.kind}: ${label(provider)}`, ...problems.map((problem) => problem.line)],
    },
  ];
};

/** The active `ManagedResourceActivationPolicy` objects among the related objects that select a definition: by its name, or by labels the definition carries. */
function activationPoliciesFor(definition: K8sObject, related: readonly K8sObject[]): K8sObject[] {
  return related.filter((object) => {
    if (!isKind(object, APIEXTENSIONS_API_VERSION, 'ManagedResourceActivationPolicy')) {
      return false;
    }
    const spec = specOf(object);
    const selector = spec.selector;
    if (spec.state === 'Inactive' || !isRecord(selector)) {
      return false;
    }
    const names = selector.matchManagedResourceDefinitionNames;
    if (Array.isArray(names) && names.includes(definition.metadata.name)) {
      return true;
    }
    const labels = selector.matchManagedResourceDefinitionLabels;
    const definitionLabels = definition.metadata.labels ?? {};
    return (
      isRecord(labels) &&
      Object.keys(labels).length > 0 &&
      Object.entries(labels).every(([key, value]) => definitionLabels[key] === value)
    );
  });
}

/**
 * Fires when the `ManagedResourceDefinition` of a node's kind is not
 * usable: its `spec.state` is `Inactive`, or its `Established` condition
 * is not `True`.
 *
 * An `Inactive` definition is activated by a
 * `ManagedResourceActivationPolicy` that selects it, so the finding names
 * the active policies among the related objects that do, or that none does.
 */
export const kindInactiveRule: Rule = (node, ctx) => {
  const related = ctx.relatedObjects ?? [];
  const definition = definitionOf(node, related);
  if (definition === undefined) {
    return [];
  }

  const inactive = specOf(definition).state === 'Inactive';
  const established = conditionOf(conditionsOf(definition), 'Established');
  const problems = [
    ...(inactive ? ['State: Inactive (spec.state)'] : []),
    ...(established?.status === 'False' ? [conditionLine('Established', established)] : []),
  ];
  if (problems.length === 0) {
    return [];
  }

  const policies = activationPoliciesFor(definition, related);
  const policyLine =
    policies.length === 0
      ? `ManagedResourceActivationPolicy: none of the listed policies selects ${definition.metadata.name}`
      : `ManagedResourceActivationPolicy: ${policies.map(label).join(', ')} selects ${definition.metadata.name}`;
  const advice = !inactive
    ? 'The definition is active, but its CustomResourceDefinition is not established yet, so the kind is not served.'
    : policies.length === 0
      ? 'Set spec.state to Active on the definition, or create a ManagedResourceActivationPolicy that selects it.'
      : 'The selecting policy activates it, so check that the policy is applied.';

  return [
    {
      code: 'KindInactive',
      severity: 'error',
      title: 'The managed resource kind is not active.',
      detail: `${label(definition)} defines ${node.kind} in group ${apiGroup(node.apiVersion)} and is not usable: ${problems.join('; ')}. ${advice}`,
      evidence: [`ManagedResourceDefinition: ${definition.metadata.name}`, ...problems, policyLine],
    },
  ];
};

/** One failed call to the external provider API: what could not be done, the full message, and where it was reported. */
interface ExternalFailure {
  verb: string;
  reason: string;
  message: string;
  /** Where the failure was reported: `Event`, `Condition LastAsyncOperation`, or both. */
  sources: string[];
}

/**
 * The failed calls to the external provider API a node reports: one for
 * each distinct message among its `Cannot*ExternalResource` events and its
 * `LastAsyncOperation=False` condition, with every place that reported it.
 */
function externalFailures(node: RolledUpNode, own: K8sObject | undefined): ExternalFailure[] {
  const failures: ExternalFailure[] = [];
  const report = (verb: string, reason: string, message: string, source: string) => {
    const known = failures.find((failure) => failure.message === message);
    if (known === undefined) {
      failures.push({ verb, reason, message, sources: [source] });
    } else if (!known.sources.includes(source)) {
      known.sources.push(source);
    }
  };

  for (const event of node.events) {
    const reason = event.reason ?? '';
    const verb = EXTERNAL_RESOURCE_REASONS[reason];
    if (verb !== undefined) {
      report(verb, reason, event.message ?? reason, 'Event');
    }
  }

  const operation = own === undefined ? undefined : conditionOf(conditionsOf(own), 'LastAsyncOperation');
  if (operation?.status === 'False') {
    const reason = operation.reason ?? '';
    report(ASYNC_OPERATION_REASONS[reason] ?? 'operated', reason === '' ? 'Failed' : reason, operation.message ?? (reason === '' ? 'Failed' : reason), 'Condition LastAsyncOperation');
  }

  return failures;
}

/**
 * Fires when a managed resource could not create, observe, update or delete
 * its external resource, which its events report as
 * `Cannot*ExternalResource`, or when its last asynchronous operation failed,
 * which upjet reports as a `LastAsyncOperation` condition with status
 * `False` and reason `ApplyFailure` or `DestroyFailure`. The full provider
 * message is kept in the detail and the evidence: it is what the user needs.
 */
export const externalApiErrorRule: Rule = (node, ctx) => {
  return externalFailures(node, ownObject(node, ctx.relatedObjects ?? [])).map((failure) => ({
    code: 'ExternalApiError',
    severity: 'error',
    title: `The external resource could not be ${failure.verb}.`,
    detail: `${describe(node.kind, node.name, node.namespace)} could not be ${failure.verb} in the external provider API: ${failure.message}`,
    evidence: [
      `Reported by: ${failure.sources.join(', ')}`,
      `Reason: ${failure.reason}`,
      `Message: ${failure.message}`,
    ],
  }));
};

/** The provider-side rules, in the order the diagnosis engine runs them: the configuration, the provider, the kind, then the external calls. */
export const PROVIDER_RULES: readonly Rule[] = [providerConfigMissingRule, providerUnhealthyRule, kindInactiveRule, externalApiErrorRule];
