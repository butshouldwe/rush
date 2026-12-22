import { parseSemVer } from './semver.js';
import {
  DEFAULT_SCOPES,
  DEPENDENCY_SECTIONS,
  MATCHING_MODES,
  PARTIALLY_STAGED_POLICIES,
  WORKSPACE_PROTOCOL_FORMS,
  type BannedDependenciesRuleConfig,
  type BannedDependencyRule,
  type DefaultScope,
  type DependencySection,
  type DependencyVersionConstraint,
  type DependencyVersionsRuleConfig,
  type ForbiddenFieldRule,
  type ForbiddenFieldsRuleConfig,
  type ForbiddenScriptRule,
  type ManifestRulesConfig,
  type MatchingMode,
  type NoDuplicateKeysRuleConfig,
  type PackageNamingPolicy,
  type PackageNamingRuleConfig,
  type PartiallyStagedPolicy,
  type PluginOptions,
  type RequiredScriptsPolicy,
  type RequiredScriptsRuleConfig,
  type SortOrderRuleConfig,
  type WorkspaceProtocolExemption,
  type WorkspaceProtocolForm,
  type WorkspaceProtocolRuleConfig,
} from './types.js';

export const PLUGIN_NAME = 'rush-manifest-lint-plugin';

export function optionsFileFor(pluginName: string = PLUGIN_NAME): string {
  return `common/config/rush-plugins/${pluginName}.json`;
}

export const OPTIONS_FILE = optionsFileFor(PLUGIN_NAME);

export type OptionsResult =
  | { readonly ok: true; readonly options: PluginOptions }
  | { readonly ok: false; readonly problems: readonly string[] };

const KNOWN_TOP_KEYS = new Set([
  '$schema',
  'baseRef',
  'defaultScope',
  'partiallyStaged',
  'exclude',
  'rules',
]);

const KNOWN_RULE_KEYS = new Set([
  'workspaceProtocol',
  'noDuplicateKeys',
  'forbiddenFields',
  'bannedDependencies',
  'dependencyVersions',
  'packageNaming',
  'requiredScripts',
  'sortOrder',
]);

const SCOPE_NAME_RE = /^@[a-z0-9-~][a-z0-9-._~]*$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function checkUnknownKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  pathLabel: string,
  problems: string[],
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      problems.push(`${pathLabel}: unknown property "${key}"`);
    }
  }
}

function readNonEmptyString(
  obj: Record<string, unknown>,
  key: string,
  pathLabel: string,
  problems: string[],
  required = false,
): string | undefined {
  if (!(key in obj)) {
    if (required) problems.push(`${pathLabel}.${key} is required`);
    return undefined;
  }
  const val = obj[key];
  if (typeof val === 'string' && val.length > 0) return val;
  problems.push(`${pathLabel}.${key} must be a non-empty string`);
  return undefined;
}

function readBoolean(
  obj: Record<string, unknown>,
  key: string,
  pathLabel: string,
  problems: string[],
): boolean | undefined {
  if (!(key in obj)) return undefined;
  const val = obj[key];
  if (typeof val === 'boolean') return val;
  problems.push(`${pathLabel}.${key} must be true or false`);
  return undefined;
}

function readUniqueStringList(
  obj: Record<string, unknown>,
  key: string,
  pathLabel: string,
  problems: string[],
  options: { required?: boolean; minItems?: number } = {},
): string[] | undefined {
  if (!(key in obj)) {
    if (options.required) problems.push(`${pathLabel}.${key} is required`);
    return undefined;
  }
  const val = obj[key];
  if (!Array.isArray(val) || val.some((item) => typeof item !== 'string' || item.length === 0)) {
    problems.push(`${pathLabel}.${key} must be an array of non-empty strings`);
    return undefined;
  }
  if (options.minItems !== undefined && val.length < options.minItems) {
    problems.push(`${pathLabel}.${key} must contain at least ${options.minItems} item(s)`);
    return undefined;
  }
  if (new Set(val).size !== val.length) {
    problems.push(`${pathLabel}.${key} must not contain duplicate entries`);
    return undefined;
  }
  return val as string[];
}

function readDependencySections(
  obj: Record<string, unknown>,
  key: string,
  pathLabel: string,
  problems: string[],
): DependencySection[] | undefined {
  if (!(key in obj)) return undefined;
  const val = obj[key];
  if (!Array.isArray(val) || val.length === 0) {
    problems.push(`${pathLabel}.${key} must be a non-empty array of dependency section names`);
    return undefined;
  }
  const invalid = val.filter(
    (item) => typeof item !== 'string' || !DEPENDENCY_SECTIONS.includes(item as DependencySection),
  );
  if (invalid.length > 0) {
    problems.push(
      `${pathLabel}.${key} must only contain ${DEPENDENCY_SECTIONS.map((s) => `"${s}"`).join(', ')}`,
    );
    return undefined;
  }
  if (new Set(val).size !== val.length) {
    problems.push(`${pathLabel}.${key} must not contain duplicate entries`);
    return undefined;
  }
  return val as DependencySection[];
}

function readWorkspaceProtocolRule(
  raw: unknown,
  problems: string[],
): boolean | WorkspaceProtocolRuleConfig | undefined {
  if (typeof raw === 'boolean') return raw;
  if (!isPlainObject(raw)) {
    problems.push('rules.workspaceProtocol must be a boolean or an object');
    return undefined;
  }
  checkUnknownKeys(
    raw,
    new Set(['enabled', 'sections', 'allowedForms', 'exemptions']),
    'rules.workspaceProtocol',
    problems,
  );
  const out: WorkspaceProtocolRuleConfig = {};
  const enabled = readBoolean(raw, 'enabled', 'rules.workspaceProtocol', problems);
  if (enabled !== undefined) out.enabled = enabled;
  const sections = readDependencySections(raw, 'sections', 'rules.workspaceProtocol', problems);
  if (sections !== undefined) out.sections = sections;

  if ('allowedForms' in raw) {
    const forms = raw['allowedForms'];
    if (
      !Array.isArray(forms) ||
      forms.length === 0 ||
      forms.some(
        (f) =>
          typeof f !== 'string' || !WORKSPACE_PROTOCOL_FORMS.includes(f as WorkspaceProtocolForm),
      )
    ) {
      problems.push(
        `rules.workspaceProtocol.allowedForms must be a non-empty array of ${WORKSPACE_PROTOCOL_FORMS.map((f) => `"${f}"`).join(', ')}`,
      );
    } else if (new Set(forms).size !== forms.length) {
      problems.push('rules.workspaceProtocol.allowedForms must not contain duplicate entries');
    } else {
      out.allowedForms = forms as WorkspaceProtocolForm[];
    }
  }

  if ('exemptions' in raw) {
    const rawExemptions = raw['exemptions'];
    if (!Array.isArray(rawExemptions)) {
      problems.push('rules.workspaceProtocol.exemptions must be an array');
    } else {
      const exemptions: WorkspaceProtocolExemption[] = [];
      rawExemptions.forEach((item, idx) => {
        const label = `rules.workspaceProtocol.exemptions[${idx}]`;
        if (!isPlainObject(item)) {
          problems.push(`${label} must be an object`);
          return;
        }
        checkUnknownKeys(
          item,
          new Set(['package', 'dependency', 'section', 'reason']),
          label,
          problems,
        );
        const entry: WorkspaceProtocolExemption = {};
        const pkg = readNonEmptyString(item, 'package', label, problems);
        if (pkg !== undefined) entry.package = pkg;
        const dep = readNonEmptyString(item, 'dependency', label, problems);
        if (dep !== undefined) entry.dependency = dep;
        const reason = readNonEmptyString(item, 'reason', label, problems);
        if (reason !== undefined) entry.reason = reason;
        if ('section' in item) {
          const sec = item['section'];
          if (typeof sec === 'string' && DEPENDENCY_SECTIONS.includes(sec as DependencySection)) {
            entry.section = sec as DependencySection;
          } else {
            problems.push(
              `${label}.section must be one of ${DEPENDENCY_SECTIONS.map((s) => `"${s}"`).join(', ')}`,
            );
          }
        }
        exemptions.push(entry);
      });
      out.exemptions = exemptions;
    }
  }
  return out;
}

function readNoDuplicateKeysRule(
  raw: unknown,
  problems: string[],
): boolean | NoDuplicateKeysRuleConfig | undefined {
  if (typeof raw === 'boolean') return raw;
  if (!isPlainObject(raw)) {
    problems.push('rules.noDuplicateKeys must be a boolean or an object');
    return undefined;
  }
  checkUnknownKeys(raw, new Set(['enabled']), 'rules.noDuplicateKeys', problems);
  const out: NoDuplicateKeysRuleConfig = {};
  const enabled = readBoolean(raw, 'enabled', 'rules.noDuplicateKeys', problems);
  if (enabled !== undefined) out.enabled = enabled;
  return out;
}

function readForbiddenFieldsRule(
  raw: unknown,
  problems: string[],
): ForbiddenFieldsRuleConfig | undefined {
  if (!isPlainObject(raw)) {
    problems.push('rules.forbiddenFields must be an object');
    return undefined;
  }
  checkUnknownKeys(
    raw,
    new Set(['enabled', 'fields', 'scripts']),
    'rules.forbiddenFields',
    problems,
  );
  const out: ForbiddenFieldsRuleConfig = {};
  const enabled = readBoolean(raw, 'enabled', 'rules.forbiddenFields', problems);
  if (enabled !== undefined) out.enabled = enabled;

  if ('fields' in raw) {
    const rawFields = raw['fields'];
    if (!Array.isArray(rawFields)) {
      problems.push('rules.forbiddenFields.fields must be an array');
    } else {
      const fields: ForbiddenFieldRule[] = [];
      rawFields.forEach((item, idx) => {
        const label = `rules.forbiddenFields.fields[${idx}]`;
        if (typeof item === 'string') {
          if (item.length === 0) problems.push(`${label} must be a non-empty string`);
          else fields.push(item);
          return;
        }
        if (!isPlainObject(item)) {
          problems.push(`${label} must be a non-empty string or an object`);
          return;
        }
        checkUnknownKeys(item, new Set(['field', 'reason', 'allowPackages']), label, problems);
        const field = readNonEmptyString(item, 'field', label, problems, true);
        const reason = readNonEmptyString(item, 'reason', label, problems);
        const allowPackages = readUniqueStringList(item, 'allowPackages', label, problems);
        if (field !== undefined) {
          fields.push({
            field,
            ...(reason !== undefined ? { reason } : {}),
            ...(allowPackages !== undefined ? { allowPackages } : {}),
          });
        }
      });
      out.fields = fields;
    }
  }

  if ('scripts' in raw) {
    const rawScripts = raw['scripts'];
    if (!Array.isArray(rawScripts)) {
      problems.push('rules.forbiddenFields.scripts must be an array');
    } else {
      const scripts: ForbiddenScriptRule[] = [];
      rawScripts.forEach((item, idx) => {
        const label = `rules.forbiddenFields.scripts[${idx}]`;
        if (typeof item === 'string') {
          if (item.length === 0) problems.push(`${label} must be a non-empty string`);
          else scripts.push(item);
          return;
        }
        if (!isPlainObject(item)) {
          problems.push(`${label} must be a non-empty string or an object`);
          return;
        }
        checkUnknownKeys(item, new Set(['script', 'reason', 'allowPackages']), label, problems);
        const script = readNonEmptyString(item, 'script', label, problems, true);
        const reason = readNonEmptyString(item, 'reason', label, problems);
        const allowPackages = readUniqueStringList(item, 'allowPackages', label, problems);
        if (script !== undefined) {
          scripts.push({
            script,
            ...(reason !== undefined ? { reason } : {}),
            ...(allowPackages !== undefined ? { allowPackages } : {}),
          });
        }
      });
      out.scripts = scripts;
    }
  }
  return out;
}

function readBannedDependenciesRule(
  raw: unknown,
  problems: string[],
): BannedDependenciesRuleConfig | undefined {
  if (!isPlainObject(raw)) {
    problems.push('rules.bannedDependencies must be an object');
    return undefined;
  }
  checkUnknownKeys(raw, new Set(['enabled', 'packages']), 'rules.bannedDependencies', problems);
  const out: BannedDependenciesRuleConfig = {};
  const enabled = readBoolean(raw, 'enabled', 'rules.bannedDependencies', problems);
  if (enabled !== undefined) out.enabled = enabled;

  if ('packages' in raw) {
    const rawPkgs = raw['packages'];
    if (!Array.isArray(rawPkgs)) {
      problems.push('rules.bannedDependencies.packages must be an array');
    } else {
      const packages: BannedDependencyRule[] = [];
      rawPkgs.forEach((item, idx) => {
        const label = `rules.bannedDependencies.packages[${idx}]`;
        if (!isPlainObject(item)) {
          problems.push(`${label} must be an object`);
          return;
        }
        checkUnknownKeys(
          item,
          new Set(['name', 'reason', 'replacement', 'sections', 'allowPackages']),
          label,
          problems,
        );
        const name = readNonEmptyString(item, 'name', label, problems, true);
        const reason = readNonEmptyString(item, 'reason', label, problems, true);
        const replacement = readNonEmptyString(item, 'replacement', label, problems);
        const sections = readDependencySections(item, 'sections', label, problems);
        const allowPackages = readUniqueStringList(item, 'allowPackages', label, problems);
        if (name !== undefined && reason !== undefined) {
          packages.push({
            name,
            reason,
            ...(replacement !== undefined ? { replacement } : {}),
            ...(sections !== undefined ? { sections } : {}),
            ...(allowPackages !== undefined ? { allowPackages } : {}),
          });
        }
      });
      out.packages = packages;
    }
  }
  return out;
}

function readDependencyVersionsRule(
  raw: unknown,
  problems: string[],
): DependencyVersionsRuleConfig | undefined {
  if (!isPlainObject(raw)) {
    problems.push('rules.dependencyVersions must be an object');
    return undefined;
  }
  checkUnknownKeys(raw, new Set(['enabled', 'constraints']), 'rules.dependencyVersions', problems);
  const out: DependencyVersionsRuleConfig = {};
  const enabled = readBoolean(raw, 'enabled', 'rules.dependencyVersions', problems);
  if (enabled !== undefined) out.enabled = enabled;

  if ('constraints' in raw) {
    const rawConstraints = raw['constraints'];
    if (!Array.isArray(rawConstraints)) {
      problems.push('rules.dependencyVersions.constraints must be an array');
    } else {
      const constraints: DependencyVersionConstraint[] = [];
      rawConstraints.forEach((item, idx) => {
        const label = `rules.dependencyVersions.constraints[${idx}]`;
        if (!isPlainObject(item)) {
          problems.push(`${label} must be an object`);
          return;
        }
        checkUnknownKeys(
          item,
          new Set([
            'dependency',
            'sections',
            'minVersion',
            'exactVersion',
            'pinExact',
            'requireMatchingIn',
            'reason',
            'allowPackages',
          ]),
          label,
          problems,
        );
        const dependency = readNonEmptyString(item, 'dependency', label, problems, true);
        const sections = readDependencySections(item, 'sections', label, problems);
        const exactVersion = readNonEmptyString(item, 'exactVersion', label, problems);
        const pinExact = readBoolean(item, 'pinExact', label, problems);
        const reason = readNonEmptyString(item, 'reason', label, problems);
        const allowPackages = readUniqueStringList(item, 'allowPackages', label, problems);
        let minVersion: string | undefined;
        if ('minVersion' in item) {
          const rawMin = item['minVersion'];
          if (typeof rawMin === 'string' && parseSemVer(rawMin, true) !== undefined) {
            minVersion = rawMin;
          } else {
            problems.push(`${label}.minVersion must be a valid exact SemVer (e.g. "5.8.0")`);
          }
        }
        let requireMatchingIn: DependencyVersionConstraint['requireMatchingIn'];
        if ('requireMatchingIn' in item) {
          const rawMatch = item['requireMatchingIn'];
          if (!isPlainObject(rawMatch)) {
            problems.push(`${label}.requireMatchingIn must be an object`);
          } else {
            checkUnknownKeys(
              rawMatch,
              new Set(['section', 'mode']),
              `${label}.requireMatchingIn`,
              problems,
            );
            const sec = rawMatch['section'];
            let validSection: DependencySection | undefined;
            if (typeof sec === 'string' && DEPENDENCY_SECTIONS.includes(sec as DependencySection)) {
              validSection = sec as DependencySection;
            } else {
              problems.push(
                `${label}.requireMatchingIn.section must be one of ${DEPENDENCY_SECTIONS.map((s) => `"${s}"`).join(', ')}`,
              );
            }
            let mode: MatchingMode | undefined;
            if ('mode' in rawMatch) {
              const rawMode = rawMatch['mode'];
              if (typeof rawMode === 'string' && MATCHING_MODES.includes(rawMode as MatchingMode)) {
                mode = rawMode as MatchingMode;
              } else {
                problems.push(
                  `${label}.requireMatchingIn.mode must be one of ${MATCHING_MODES.map((m) => `"${m}"`).join(', ')}`,
                );
              }
            }
            if (validSection !== undefined) {
              requireMatchingIn = {
                section: validSection,
                ...(mode !== undefined ? { mode } : {}),
              };
            }
          }
        }
        if (dependency !== undefined) {
          constraints.push({
            dependency,
            ...(sections !== undefined ? { sections } : {}),
            ...(minVersion !== undefined ? { minVersion } : {}),
            ...(exactVersion !== undefined ? { exactVersion } : {}),
            ...(pinExact !== undefined ? { pinExact } : {}),
            ...(requireMatchingIn !== undefined ? { requireMatchingIn } : {}),
            ...(reason !== undefined ? { reason } : {}),
            ...(allowPackages !== undefined ? { allowPackages } : {}),
          });
        }
      });
      out.constraints = constraints;
    }
  }
  return out;
}

function readPackageNamingRule(
  raw: unknown,
  problems: string[],
): boolean | PackageNamingRuleConfig | undefined {
  if (typeof raw === 'boolean') return raw;
  if (!isPlainObject(raw)) {
    problems.push('rules.packageNaming must be a boolean or an object');
    return undefined;
  }
  checkUnknownKeys(
    raw,
    new Set(['enabled', 'verifyRushJsonMatch', 'policies']),
    'rules.packageNaming',
    problems,
  );
  const out: PackageNamingRuleConfig = {};
  const enabled = readBoolean(raw, 'enabled', 'rules.packageNaming', problems);
  if (enabled !== undefined) out.enabled = enabled;
  const verifyRushJsonMatch = readBoolean(
    raw,
    'verifyRushJsonMatch',
    'rules.packageNaming',
    problems,
  );
  if (verifyRushJsonMatch !== undefined) out.verifyRushJsonMatch = verifyRushJsonMatch;

  if ('policies' in raw) {
    const rawPolicies = raw['policies'];
    if (!Array.isArray(rawPolicies)) {
      problems.push('rules.packageNaming.policies must be an array');
    } else {
      const policies: PackageNamingPolicy[] = [];
      rawPolicies.forEach((item, idx) => {
        const label = `rules.packageNaming.policies[${idx}]`;
        if (!isPlainObject(item)) {
          problems.push(`${label} must be an object`);
          return;
        }
        checkUnknownKeys(
          item,
          new Set([
            'projectFolders',
            'reviewCategories',
            'shouldPublish',
            'requiredScope',
            'forbiddenScopes',
            'pattern',
            'matchFolderBasename',
            'reason',
            'allowPackages',
          ]),
          label,
          problems,
        );
        const policy: PackageNamingPolicy = {};
        const projectFolders = readUniqueStringList(item, 'projectFolders', label, problems);
        if (projectFolders !== undefined) policy.projectFolders = projectFolders;
        const reviewCategories = readUniqueStringList(item, 'reviewCategories', label, problems);
        if (reviewCategories !== undefined) policy.reviewCategories = reviewCategories;
        const shouldPublish = readBoolean(item, 'shouldPublish', label, problems);
        if (shouldPublish !== undefined) policy.shouldPublish = shouldPublish;
        if ('requiredScope' in item) {
          const scope = item['requiredScope'];
          if (scope === null) {
            policy.requiredScope = null;
          } else if (typeof scope === 'string' && SCOPE_NAME_RE.test(scope)) {
            policy.requiredScope = scope;
          } else {
            problems.push(`${label}.requiredScope must be a valid "@scope" string or null`);
          }
        }
        if ('forbiddenScopes' in item) {
          const scopes = readUniqueStringList(item, 'forbiddenScopes', label, problems);
          if (scopes !== undefined) {
            if (scopes.some((s) => !SCOPE_NAME_RE.test(s))) {
              problems.push(`${label}.forbiddenScopes entries must be valid "@scope" strings`);
            } else {
              policy.forbiddenScopes = scopes;
            }
          }
        }
        if ('pattern' in item) {
          const pat = readNonEmptyString(item, 'pattern', label, problems);
          if (pat !== undefined) {
            try {
              const compiled = new RegExp(pat);
              if (compiled) policy.pattern = pat;
            } catch (error) {
              problems.push(
                `${label}.pattern is not a valid regular expression: ${error instanceof Error ? error.message : String(error)}`,
              );
            }
          }
        }
        const matchFolderBasename = readBoolean(item, 'matchFolderBasename', label, problems);
        if (matchFolderBasename !== undefined) policy.matchFolderBasename = matchFolderBasename;
        const reason = readNonEmptyString(item, 'reason', label, problems);
        if (reason !== undefined) policy.reason = reason;
        const allowPackages = readUniqueStringList(item, 'allowPackages', label, problems);
        if (allowPackages !== undefined) policy.allowPackages = allowPackages;
        policies.push(policy);
      });
      out.policies = policies;
    }
  }
  return out;
}

function readRequiredScriptsRule(
  raw: unknown,
  problems: string[],
): RequiredScriptsRuleConfig | undefined {
  if (!isPlainObject(raw)) {
    problems.push('rules.requiredScripts must be an object');
    return undefined;
  }
  checkUnknownKeys(raw, new Set(['enabled', 'policies']), 'rules.requiredScripts', problems);
  const out: RequiredScriptsRuleConfig = {};
  const enabled = readBoolean(raw, 'enabled', 'rules.requiredScripts', problems);
  if (enabled !== undefined) out.enabled = enabled;

  if ('policies' in raw) {
    const rawPolicies = raw['policies'];
    if (!Array.isArray(rawPolicies)) {
      problems.push('rules.requiredScripts.policies must be an array');
    } else {
      const policies: RequiredScriptsPolicy[] = [];
      rawPolicies.forEach((item, idx) => {
        const label = `rules.requiredScripts.policies[${idx}]`;
        if (!isPlainObject(item)) {
          problems.push(`${label} must be an object`);
          return;
        }
        checkUnknownKeys(
          item,
          new Set([
            'projectFolders',
            'reviewCategories',
            'shouldPublish',
            'scripts',
            'allowEmpty',
            'reason',
            'allowPackages',
          ]),
          label,
          problems,
        );
        const scripts = readUniqueStringList(item, 'scripts', label, problems, {
          required: true,
          minItems: 1,
        });
        const projectFolders = readUniqueStringList(item, 'projectFolders', label, problems);
        const reviewCategories = readUniqueStringList(item, 'reviewCategories', label, problems);
        const shouldPublish = readBoolean(item, 'shouldPublish', label, problems);
        const allowEmpty = readBoolean(item, 'allowEmpty', label, problems);
        const reason = readNonEmptyString(item, 'reason', label, problems);
        const allowPackages = readUniqueStringList(item, 'allowPackages', label, problems);
        if (scripts !== undefined) {
          policies.push({
            scripts,
            ...(projectFolders !== undefined ? { projectFolders } : {}),
            ...(reviewCategories !== undefined ? { reviewCategories } : {}),
            ...(shouldPublish !== undefined ? { shouldPublish } : {}),
            ...(allowEmpty !== undefined ? { allowEmpty } : {}),
            ...(reason !== undefined ? { reason } : {}),
            ...(allowPackages !== undefined ? { allowPackages } : {}),
          });
        }
      });
      out.policies = policies;
    }
  }
  return out;
}

function readSortOrderRule(
  raw: unknown,
  problems: string[],
): boolean | SortOrderRuleConfig | undefined {
  if (typeof raw === 'boolean') return raw;
  if (!isPlainObject(raw)) {
    problems.push('rules.sortOrder must be a boolean or an object');
    return undefined;
  }
  checkUnknownKeys(
    raw,
    new Set(['enabled', 'topLevelOrder', 'sortObjectKeys']),
    'rules.sortOrder',
    problems,
  );
  const out: SortOrderRuleConfig = {};
  const enabled = readBoolean(raw, 'enabled', 'rules.sortOrder', problems);
  if (enabled !== undefined) out.enabled = enabled;
  const topLevelOrder = readUniqueStringList(raw, 'topLevelOrder', 'rules.sortOrder', problems);
  if (topLevelOrder !== undefined) out.topLevelOrder = topLevelOrder;
  const sortObjectKeys = readUniqueStringList(raw, 'sortObjectKeys', 'rules.sortOrder', problems);
  if (sortObjectKeys !== undefined) out.sortObjectKeys = sortObjectKeys;
  return out;
}

/**
 * Validate raw options loaded from `common/config/rush-plugins/rush-manifest-lint-plugin.json`.
 * Mirrors `schemas/rush-manifest-lint-plugin.schema.json` with zero runtime dependencies.
 */
export function readOptions(raw: unknown): OptionsResult {
  if (raw === undefined) return { ok: true, options: {} };
  if (!isPlainObject(raw)) {
    return { ok: false, problems: ['the file must hold a JSON object'] };
  }
  const problems: string[] = [];
  const options: PluginOptions = {};

  for (const key of Object.keys(raw)) {
    if (!KNOWN_TOP_KEYS.has(key)) {
      problems.push(`unknown option "${key}"`);
    }
  }
  if ('$schema' in raw) {
    if (typeof raw['$schema'] === 'string') options.$schema = raw['$schema'];
    else problems.push('"$schema" must be a string');
  }
  if ('baseRef' in raw) {
    const val = raw['baseRef'];
    if (typeof val === 'string' && val.length > 0) options.baseRef = val;
    else problems.push('"baseRef" must be a non-empty string');
  }
  if ('defaultScope' in raw) {
    const val = raw['defaultScope'];
    if (typeof val === 'string' && DEFAULT_SCOPES.includes(val as DefaultScope)) {
      options.defaultScope = val as DefaultScope;
    } else {
      problems.push(
        `"defaultScope" must be one of ${DEFAULT_SCOPES.map((s) => `"${s}"`).join(', ')}`,
      );
    }
  }
  if ('partiallyStaged' in raw) {
    const val = raw['partiallyStaged'];
    if (
      typeof val === 'string' &&
      PARTIALLY_STAGED_POLICIES.includes(val as PartiallyStagedPolicy)
    ) {
      options.partiallyStaged = val as PartiallyStagedPolicy;
    } else {
      problems.push(
        `"partiallyStaged" must be one of ${PARTIALLY_STAGED_POLICIES.map((p) => `"${p}"`).join(', ')}`,
      );
    }
  }
  if ('exclude' in raw) {
    const exclude = readUniqueStringList(raw, 'exclude', 'root', problems);
    if (exclude !== undefined) options.exclude = exclude;
  }

  if ('rules' in raw) {
    const rawRules = raw['rules'];
    if (!isPlainObject(rawRules)) {
      problems.push('"rules" must be a JSON object');
    } else {
      checkUnknownKeys(rawRules, KNOWN_RULE_KEYS, 'rules', problems);
      const rules: ManifestRulesConfig = {};
      if ('workspaceProtocol' in rawRules) {
        const r = readWorkspaceProtocolRule(rawRules['workspaceProtocol'], problems);
        if (r !== undefined) rules.workspaceProtocol = r;
      }
      if ('noDuplicateKeys' in rawRules) {
        const r = readNoDuplicateKeysRule(rawRules['noDuplicateKeys'], problems);
        if (r !== undefined) rules.noDuplicateKeys = r;
      }
      if ('forbiddenFields' in rawRules) {
        const r = readForbiddenFieldsRule(rawRules['forbiddenFields'], problems);
        if (r !== undefined) rules.forbiddenFields = r;
      }
      if ('bannedDependencies' in rawRules) {
        const r = readBannedDependenciesRule(rawRules['bannedDependencies'], problems);
        if (r !== undefined) rules.bannedDependencies = r;
      }
      if ('dependencyVersions' in rawRules) {
        const r = readDependencyVersionsRule(rawRules['dependencyVersions'], problems);
        if (r !== undefined) rules.dependencyVersions = r;
      }
      if ('packageNaming' in rawRules) {
        const r = readPackageNamingRule(rawRules['packageNaming'], problems);
        if (r !== undefined) rules.packageNaming = r;
      }
      if ('requiredScripts' in rawRules) {
        const r = readRequiredScriptsRule(rawRules['requiredScripts'], problems);
        if (r !== undefined) rules.requiredScripts = r;
      }
      if ('sortOrder' in rawRules) {
        const r = readSortOrderRule(rawRules['sortOrder'], problems);
        if (r !== undefined) rules.sortOrder = r;
      }
      options.rules = rules;
    }
  }

  return problems.length > 0 ? { ok: false, problems } : { ok: true, options };
}
