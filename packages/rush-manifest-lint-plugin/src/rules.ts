import fs from 'node:fs';
import path from 'node:path';
import { compileGlobs } from './glob.js';
import {
  escapeJsonPointerToken,
  resolveAstField,
  type JsonObjectNode,
  type JsonParseResult,
  type JsonProperty,
} from './jsonAst.js';
import {
  compareSemVer,
  formatSemVer,
  minVersionOfRange,
  parseDependencySpec,
  parseSemVer,
  satisfiesRange,
  type ParsedDependencySpec,
  type SemVer,
} from './semver.js';
import { checkManifestSortOrder, compileSortConfig, type CompiledSortConfig } from './sort.js';
import {
  DEPENDENCY_SECTIONS,
  type DependencySection,
  type MatchingMode,
  type ManifestViolation,
  type PluginOptions,
  type WorkspaceProject,
  type WorkspaceProtocolForm,
} from './types.js';

const DEFAULT_ALLOWED_WORKSPACE_FORMS: readonly WorkspaceProtocolForm[] = [
  'workspace:*',
  'workspace:^',
  'workspace:^version',
];

interface CompiledExemption {
  matchPackage: (pkg: string) => boolean;
  matchDependency: (dep: string) => boolean;
  section: DependencySection | undefined;
}

interface CompiledForbiddenField {
  selector: string;
  reason: string | undefined;
  isExempt: (pkg: string) => boolean;
}

interface CompiledBannedDep {
  patternLabel: string;
  matchesDep: (dep: string) => boolean;
  reason: string;
  replacement: string | undefined;
  sections: ReadonlySet<DependencySection>;
  isExempt: (pkg: string) => boolean;
}

interface CompiledDepConstraint {
  patternLabel: string;
  matchesDep: (dep: string) => boolean;
  sections: ReadonlySet<DependencySection>;
  minVersion: SemVer | undefined;
  exactVersion: string | undefined;
  pinExact: boolean;
  requireMatchingIn:
    | {
        section: DependencySection;
        mode: MatchingMode;
      }
    | undefined;
  reason: string | undefined;
  isExempt: (pkg: string) => boolean;
}

interface CompiledNamingPolicy {
  appliesToProject: (project: WorkspaceProject) => boolean;
  requiredScope: string | null | undefined;
  forbiddenScopes: ReadonlySet<string>;
  pattern: RegExp | undefined;
  patternSource: string | undefined;
  matchFolderBasename: boolean;
  reason: string | undefined;
}

interface CompiledRequiredScriptsPolicy {
  appliesToProject: (project: WorkspaceProject) => boolean;
  scripts: readonly string[];
  allowEmpty: boolean;
  reason: string | undefined;
}

export interface CompiledRules {
  readonly workspaceProtocol:
    | {
        readonly sections: ReadonlySet<DependencySection>;
        readonly allowedForms: ReadonlySet<WorkspaceProtocolForm>;
        readonly exemptions: readonly CompiledExemption[];
      }
    | undefined;
  readonly noDuplicateKeys: boolean;
  readonly forbiddenFields: readonly CompiledForbiddenField[];
  readonly bannedDependencies: readonly CompiledBannedDep[];
  readonly dependencyVersions: readonly CompiledDepConstraint[];
  readonly verifyRushJsonMatch: boolean;
  readonly packageNamingPolicies: readonly CompiledNamingPolicy[];
  readonly requiredScriptsPolicies: readonly CompiledRequiredScriptsPolicy[];
  readonly sortConfig: CompiledSortConfig;
}

function makeExemptionPredicate(
  allowPackages: readonly string[] | undefined,
): (pkg: string) => boolean {
  if (!allowPackages || allowPackages.length === 0) return () => false;
  return compileGlobs(allowPackages);
}

function makeProjectFilter(policy: {
  projectFolders?: readonly string[];
  reviewCategories?: readonly string[];
  shouldPublish?: boolean;
  allowPackages?: readonly string[];
}): (project: WorkspaceProject) => boolean {
  const matchFolder =
    policy.projectFolders && policy.projectFolders.length > 0
      ? compileGlobs(policy.projectFolders)
      : undefined;
  const categories =
    policy.reviewCategories && policy.reviewCategories.length > 0
      ? new Set(policy.reviewCategories)
      : undefined;
  const isExempt = makeExemptionPredicate(policy.allowPackages);

  return (project: WorkspaceProject) => {
    if (isExempt(project.packageName)) return false;
    if (matchFolder && !matchFolder(project.projectRelativeFolder)) return false;
    if (categories && (!project.reviewCategory || !categories.has(project.reviewCategory))) {
      return false;
    }
    if (policy.shouldPublish !== undefined && project.shouldPublish !== policy.shouldPublish) {
      return false;
    }
    return true;
  };
}

/** Precompile declarative options once per command run. */
export function compileManifestRules(options: PluginOptions): CompiledRules {
  const rules = options.rules ?? {};

  // 1. workspaceProtocol (enabled by default)
  let workspaceProtocol: CompiledRules['workspaceProtocol'];
  const wpRaw = rules.workspaceProtocol;
  const wpEnabled =
    wpRaw === undefined || wpRaw === true || (typeof wpRaw === 'object' && wpRaw.enabled !== false);
  if (wpEnabled) {
    const wpObj = typeof wpRaw === 'object' ? wpRaw : {};
    workspaceProtocol = {
      sections: new Set(wpObj.sections ?? DEPENDENCY_SECTIONS),
      allowedForms: new Set(wpObj.allowedForms ?? DEFAULT_ALLOWED_WORKSPACE_FORMS),
      exemptions: (wpObj.exemptions ?? []).map((ex) => ({
        matchPackage: ex.package ? compileGlobs([ex.package]) : () => true,
        matchDependency: ex.dependency ? compileGlobs([ex.dependency]) : () => true,
        section: ex.section,
      })),
    };
  }

  // 2. noDuplicateKeys (enabled by default)
  const dupRaw = rules.noDuplicateKeys;
  const noDuplicateKeys =
    dupRaw === undefined ||
    dupRaw === true ||
    (typeof dupRaw === 'object' && dupRaw.enabled !== false);

  // 3. forbiddenFields
  const forbiddenFields: CompiledForbiddenField[] = [];
  const ffRaw = rules.forbiddenFields;
  if (ffRaw && ffRaw.enabled !== false) {
    for (const item of ffRaw.fields ?? []) {
      if (typeof item === 'string') {
        forbiddenFields.push({ selector: item, reason: undefined, isExempt: () => false });
      } else {
        forbiddenFields.push({
          selector: item.field,
          reason: item.reason,
          isExempt: makeExemptionPredicate(item.allowPackages),
        });
      }
    }
    for (const scriptItem of ffRaw.scripts ?? []) {
      if (typeof scriptItem === 'string') {
        forbiddenFields.push({
          selector: `/scripts/${escapeJsonPointerToken(scriptItem)}`,
          reason: undefined,
          isExempt: () => false,
        });
      } else {
        forbiddenFields.push({
          selector: `/scripts/${escapeJsonPointerToken(scriptItem.script)}`,
          reason: scriptItem.reason,
          isExempt: makeExemptionPredicate(scriptItem.allowPackages),
        });
      }
    }
  }

  // 4. bannedDependencies
  const bannedDependencies: CompiledBannedDep[] = [];
  const bdRaw = rules.bannedDependencies;
  if (bdRaw && bdRaw.enabled !== false) {
    for (const pkg of bdRaw.packages ?? []) {
      bannedDependencies.push({
        patternLabel: pkg.name,
        matchesDep: compileGlobs([pkg.name]),
        reason: pkg.reason,
        replacement: pkg.replacement,
        sections: new Set(pkg.sections ?? DEPENDENCY_SECTIONS),
        isExempt: makeExemptionPredicate(pkg.allowPackages),
      });
    }
  }

  // 5. dependencyVersions
  const dependencyVersions: CompiledDepConstraint[] = [];
  const dvRaw = rules.dependencyVersions;
  if (dvRaw && dvRaw.enabled !== false) {
    for (const c of dvRaw.constraints ?? []) {
      dependencyVersions.push({
        patternLabel: c.dependency,
        matchesDep: compileGlobs([c.dependency]),
        sections: new Set(c.sections ?? DEPENDENCY_SECTIONS),
        minVersion: c.minVersion ? parseSemVer(c.minVersion, true) : undefined,
        exactVersion: c.exactVersion,
        pinExact: c.pinExact === true,
        requireMatchingIn: c.requireMatchingIn
          ? {
              section: c.requireMatchingIn.section,
              mode: c.requireMatchingIn.mode ?? 'compatible',
            }
          : undefined,
        reason: c.reason,
        isExempt: makeExemptionPredicate(c.allowPackages),
      });
    }
  }

  // 6. packageNaming (verifyRushJsonMatch enabled by default)
  const pnRaw = rules.packageNaming;
  const pnEnabled =
    pnRaw === undefined || pnRaw === true || (typeof pnRaw === 'object' && pnRaw.enabled !== false);
  const verifyRushJsonMatch =
    pnEnabled &&
    (typeof pnRaw !== 'object' || pnRaw === null || pnRaw.verifyRushJsonMatch !== false);
  const packageNamingPolicies: CompiledNamingPolicy[] = [];
  if (pnEnabled && typeof pnRaw === 'object' && pnRaw !== null) {
    for (const p of pnRaw.policies ?? []) {
      packageNamingPolicies.push({
        appliesToProject: makeProjectFilter(p),
        requiredScope: p.requiredScope,
        forbiddenScopes: new Set(p.forbiddenScopes ?? []),
        pattern: p.pattern ? new RegExp(p.pattern) : undefined,
        patternSource: p.pattern,
        matchFolderBasename: p.matchFolderBasename === true,
        reason: p.reason,
      });
    }
  }

  // 7. requiredScripts
  const requiredScriptsPolicies: CompiledRequiredScriptsPolicy[] = [];
  const rsRaw = rules.requiredScripts;
  if (rsRaw && rsRaw.enabled !== false) {
    for (const p of rsRaw.policies ?? []) {
      requiredScriptsPolicies.push({
        appliesToProject: makeProjectFilter(p),
        scripts: p.scripts,
        allowEmpty: p.allowEmpty === true,
        reason: p.reason,
      });
    }
  }

  // 8. sortOrder
  const sortConfig = compileSortConfig(rules.sortOrder);

  return {
    workspaceProtocol,
    noDuplicateKeys,
    forbiddenFields,
    bannedDependencies,
    dependencyVersions,
    verifyRushJsonMatch,
    packageNamingPolicies,
    requiredScriptsPolicies,
    sortConfig,
  };
}

interface ParsedDepEntry {
  readonly depName: string;
  readonly rawSpec: string;
  readonly spec: ParsedDependencySpec;
  readonly prop: JsonProperty;
  readonly pointer: string;
}

function extractSectionEntries(
  root: JsonObjectNode,
  section: DependencySection,
): { sectionProp: JsonProperty; entries: Map<string, ParsedDepEntry> } | undefined {
  const sectionProp = root.properties.find((p) => p.key === section);
  if (!sectionProp || sectionProp.value.kind !== 'object') return undefined;
  const entries = new Map<string, ParsedDepEntry>();
  for (const prop of sectionProp.value.properties) {
    if (prop.value.kind !== 'primitive' || typeof prop.value.jsValue !== 'string') continue;
    const rawSpec = prop.value.jsValue;
    entries.set(prop.key, {
      depName: prop.key,
      rawSpec,
      spec: parseDependencySpec(rawSpec),
      prop,
      pointer: `/${section}/${escapeJsonPointerToken(prop.key)}`,
    });
  }
  return { sectionProp, entries };
}

function splitScope(name: string): { scope: string | undefined; basename: string } {
  if (!name.startsWith('@')) return { scope: undefined, basename: name };
  const slash = name.indexOf('/');
  if (slash < 0) return { scope: undefined, basename: name };
  return { scope: name.slice(0, slash), basename: name.slice(slash + 1) };
}

function resolveProjectVersion(
  project: WorkspaceProject,
  repoRoot: string | undefined,
): string | undefined {
  if (project.version !== undefined) return project.version;
  if (!repoRoot) return undefined;
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(repoRoot, project.manifestPath), 'utf8')) as {
      version?: unknown;
    };
    if (typeof raw.version === 'string') {
      project.version = raw.version;
      return raw.version;
    }
  } catch {
    // Ignore unreadable sibling manifest when resolving optional version floor.
  }
  return undefined;
}

function effectiveMinimumSemVer(
  spec: ParsedDependencySpec,
  depName: string,
  internalProjectsByName: ReadonlyMap<string, WorkspaceProject>,
  resolveVersion: (project: WorkspaceProject) => string | undefined,
):
  | { status: 'semver'; min: SemVer; exact: SemVer | undefined }
  | { status: 'exempt-protocol' }
  | { status: 'invalid' } {
  switch (spec.kind) {
    case 'catalog':
      return { status: 'exempt-protocol' };
    case 'protocol':
      return { status: 'exempt-protocol' };
    case 'workspace': {
      if (spec.form === 'workspace:invalid') return { status: 'invalid' };
      if (spec.version) {
        return {
          status: 'semver',
          min: spec.version,
          exact: spec.form === 'workspace:version' ? spec.version : undefined,
        };
      }
      const targetName = spec.targetPackage ?? depName;
      const internal = internalProjectsByName.get(targetName);
      const internalVersion = internal ? resolveVersion(internal) : undefined;
      if (internalVersion) {
        const parsed = parseSemVer(internalVersion, true);
        if (parsed) {
          return {
            status: 'semver',
            min: parsed,
            exact: spec.form === 'workspace:*' ? parsed : undefined,
          };
        }
      }
      return { status: 'exempt-protocol' };
    }
    case 'npm-alias':
      return effectiveMinimumSemVer(
        spec.inner,
        spec.aliasPackage,
        internalProjectsByName,
        resolveVersion,
      );
    case 'semver': {
      const min = minVersionOfRange(spec.range);
      if (!min) return { status: 'invalid' };
      return { status: 'semver', min, exact: spec.exact };
    }
    case 'unparsed':
      return { status: 'invalid' };
  }
}

/**
 * Evaluate all configured manifest lint rules on one parsed `package.json` document.
 */
export function lintManifestDocument(
  project: WorkspaceProject,
  parsed: JsonParseResult,
  compiled: CompiledRules,
  internalProjectsByName: ReadonlyMap<string, WorkspaceProject>,
  repoRoot?: string,
  resolveVersion = (sibling: WorkspaceProject): string | undefined =>
    resolveProjectVersion(sibling, repoRoot),
): { violations: ManifestViolation[]; hasParseError: boolean } {
  const { packageName, manifestPath } = project;
  if (!parsed.ok) {
    return {
      hasParseError: true,
      violations: [
        {
          rule: 'jsonSyntax',
          packageName,
          manifestPath,
          pointer: '',
          line: parsed.line,
          column: parsed.column,
          message: `Invalid JSON in ${manifestPath}: ${parsed.message}`,
          fixable: false,
        },
      ],
    };
  }

  if (parsed.root.kind !== 'object') {
    return {
      hasParseError: true,
      violations: [
        {
          rule: 'jsonSyntax',
          packageName,
          manifestPath,
          pointer: '',
          line: parsed.root.line,
          column: parsed.root.column,
          message: `${manifestPath} root value must be a JSON object.`,
          fixable: false,
        },
      ],
    };
  }

  const root = parsed.root;
  const violations: ManifestViolation[] = [];

  // 1. noDuplicateKeys
  if (compiled.noDuplicateKeys && parsed.duplicates.length > 0) {
    for (const dup of parsed.duplicates) {
      violations.push({
        rule: 'noDuplicateKeys',
        packageName,
        manifestPath,
        pointer: dup.pointer,
        line: dup.line,
        column: dup.column,
        message: `Duplicate JSON key "${dup.key}" at ${dup.pointer} (first defined at line ${dup.firstLine}, column ${dup.firstColumn}).`,
        fixable: false,
      });
    }
  }

  // Parse dependency sections once for workspaceProtocol, bannedDependencies, and dependencyVersions.
  const sectionsMap = new Map<DependencySection, Map<string, ParsedDepEntry>>();
  for (const section of DEPENDENCY_SECTIONS) {
    const extracted = extractSectionEntries(root, section);
    if (extracted) sectionsMap.set(section, extracted.entries);
  }

  // 2. workspaceProtocol
  if (compiled.workspaceProtocol) {
    const { sections, allowedForms, exemptions } = compiled.workspaceProtocol;
    const allowedList = [...allowedForms].join(', ');
    for (const section of sections) {
      const entries = sectionsMap.get(section);
      if (!entries) continue;
      for (const entry of entries.values()) {
        const resolvedInternalName =
          entry.spec.kind === 'npm-alias'
            ? entry.spec.aliasPackage
            : entry.spec.kind === 'workspace' && entry.spec.targetPackage
              ? entry.spec.targetPackage
              : entry.depName;
        if (!internalProjectsByName.has(resolvedInternalName)) continue;

        const exempted = exemptions.some(
          (ex) =>
            (ex.section === undefined || ex.section === section) &&
            ex.matchPackage(packageName) &&
            ex.matchDependency(resolvedInternalName),
        );
        if (exempted) continue;

        if (entry.spec.kind !== 'workspace') {
          violations.push({
            rule: 'workspaceProtocol',
            packageName,
            manifestPath,
            pointer: entry.pointer,
            line: entry.prop.keyLocation.line,
            column: entry.prop.keyLocation.column,
            message: `Internal Rush project "${resolvedInternalName}" in ${section} uses "${entry.rawSpec}" instead of workspace protocol (${allowedList}).`,
            fixable: false,
          });
        } else if (entry.spec.form === 'workspace:invalid' || !allowedForms.has(entry.spec.form)) {
          violations.push({
            rule: 'workspaceProtocol',
            packageName,
            manifestPath,
            pointer: entry.pointer,
            line: entry.prop.keyLocation.line,
            column: entry.prop.keyLocation.column,
            message: `Internal Rush project "${resolvedInternalName}" in ${section} uses disallowed workspace specifier "${entry.rawSpec}" (allowed: ${allowedList}).`,
            fixable: false,
          });
        }
      }
    }
  }

  // 3. forbiddenFields
  for (const rule of compiled.forbiddenFields) {
    if (rule.isExempt(packageName)) continue;
    const hit = resolveAstField(root, rule.selector);
    if (!hit) continue;
    const suffix = rule.reason ? ` (${rule.reason})` : '';
    violations.push({
      rule: 'forbiddenFields',
      packageName,
      manifestPath,
      pointer: hit.pointer,
      line: hit.property.keyLocation.line,
      column: hit.property.keyLocation.column,
      message: `Forbidden field "${rule.selector}" in ${manifestPath}${suffix}.`,
      fixable: false,
    });
  }

  // 4. bannedDependencies
  for (const rule of compiled.bannedDependencies) {
    if (rule.isExempt(packageName)) continue;
    for (const section of rule.sections) {
      const entries = sectionsMap.get(section);
      if (!entries) continue;
      for (const entry of entries.values()) {
        const effectivePkg =
          entry.spec.kind === 'npm-alias' ? entry.spec.aliasPackage : entry.depName;
        if (!rule.matchesDep(entry.depName) && !rule.matchesDep(effectivePkg)) continue;
        const replacementHint = rule.replacement ? ` Use "${rule.replacement}" instead.` : '';
        const aliasNote = effectivePkg !== entry.depName ? ` (aliased from "${effectivePkg}")` : '';
        violations.push({
          rule: 'bannedDependencies',
          packageName,
          manifestPath,
          pointer: entry.pointer,
          line: entry.prop.keyLocation.line,
          column: entry.prop.keyLocation.column,
          message: `Banned dependency "${entry.depName}"${aliasNote} in ${section}: ${rule.reason}${replacementHint}`,
          fixable: false,
        });
      }
    }
  }

  // 5. dependencyVersions
  for (const constraint of compiled.dependencyVersions) {
    if (constraint.isExempt(packageName)) continue;
    const reasonSuffix = constraint.reason ? ` (${constraint.reason})` : '';
    for (const section of constraint.sections) {
      const entries = sectionsMap.get(section);
      if (!entries) continue;
      for (const entry of entries.values()) {
        const effectivePkg =
          entry.spec.kind === 'npm-alias' ? entry.spec.aliasPackage : entry.depName;
        if (!constraint.matchesDep(entry.depName) && !constraint.matchesDep(effectivePkg)) continue;

        if (constraint.exactVersion !== undefined && entry.rawSpec !== constraint.exactVersion) {
          violations.push({
            rule: 'dependencyVersions',
            packageName,
            manifestPath,
            pointer: entry.pointer,
            line: entry.prop.keyLocation.line,
            column: entry.prop.keyLocation.column,
            message: `Dependency "${entry.depName}" in ${section} must be "${constraint.exactVersion}", got "${entry.rawSpec}"${reasonSuffix}.`,
            fixable: false,
          });
        }

        if (constraint.pinExact) {
          const innerSpec = entry.spec.kind === 'npm-alias' ? entry.spec.inner : entry.spec;
          const isAllowedProtocol =
            innerSpec.kind === 'workspace' ||
            innerSpec.kind === 'catalog' ||
            innerSpec.kind === 'protocol';
          if (
            !isAllowedProtocol &&
            (innerSpec.kind !== 'semver' || innerSpec.exact === undefined)
          ) {
            violations.push({
              rule: 'dependencyVersions',
              packageName,
              manifestPath,
              pointer: entry.pointer,
              line: entry.prop.keyLocation.line,
              column: entry.prop.keyLocation.column,
              message: `Dependency "${entry.depName}" in ${section} must use an exact pinned version rather than "${entry.rawSpec}"${reasonSuffix}.`,
              fixable: false,
            });
          }
        }

        if (constraint.minVersion !== undefined) {
          const evalMin = effectiveMinimumSemVer(
            entry.spec,
            entry.depName,
            internalProjectsByName,
            resolveVersion,
          );
          if (evalMin.status === 'invalid') {
            violations.push({
              rule: 'dependencyVersions',
              packageName,
              manifestPath,
              pointer: entry.pointer,
              line: entry.prop.keyLocation.line,
              column: entry.prop.keyLocation.column,
              message: `Dependency "${entry.depName}" in ${section} has invalid version specifier "${entry.rawSpec}" (minimum required: ${formatSemVer(constraint.minVersion)})${reasonSuffix}.`,
              fixable: false,
            });
          } else if (
            evalMin.status === 'semver' &&
            compareSemVer(evalMin.min, constraint.minVersion) < 0
          ) {
            violations.push({
              rule: 'dependencyVersions',
              packageName,
              manifestPath,
              pointer: entry.pointer,
              line: entry.prop.keyLocation.line,
              column: entry.prop.keyLocation.column,
              message: `Dependency "${entry.depName}" in ${section} allows ${formatSemVer(evalMin.min)} via "${entry.rawSpec}", below minimum ${formatSemVer(constraint.minVersion)}${reasonSuffix}.`,
              fixable: false,
            });
          }
        }

        if (constraint.requireMatchingIn !== undefined) {
          const targetSection = constraint.requireMatchingIn.section;
          const mode = constraint.requireMatchingIn.mode;
          const counterpart = sectionsMap.get(targetSection)?.get(entry.depName);
          if (!counterpart) {
            violations.push({
              rule: 'dependencyVersions',
              packageName,
              manifestPath,
              pointer: entry.pointer,
              line: entry.prop.keyLocation.line,
              column: entry.prop.keyLocation.column,
              message: `Dependency "${entry.depName}" in ${section} requires a matching entry in ${targetSection}${reasonSuffix}.`,
              fixable: false,
            });
          } else if (mode === 'same' && counterpart.rawSpec !== entry.rawSpec) {
            violations.push({
              rule: 'dependencyVersions',
              packageName,
              manifestPath,
              pointer: entry.pointer,
              line: entry.prop.keyLocation.line,
              column: entry.prop.keyLocation.column,
              message: `Dependency "${entry.depName}" in ${section} ("${entry.rawSpec}") must match ${targetSection} ("${counterpart.rawSpec}")${reasonSuffix}.`,
              fixable: false,
            });
          } else if (mode === 'compatible') {
            const sourceInner = entry.spec.kind === 'npm-alias' ? entry.spec.inner : entry.spec;
            if (sourceInner.kind === 'semver') {
              const targetEval = effectiveMinimumSemVer(
                counterpart.spec,
                counterpart.depName,
                internalProjectsByName,
                resolveVersion,
              );
              if (
                targetEval.status === 'semver' &&
                !satisfiesRange(targetEval.min, sourceInner.range)
              ) {
                violations.push({
                  rule: 'dependencyVersions',
                  packageName,
                  manifestPath,
                  pointer: counterpart.pointer,
                  line: counterpart.prop.keyLocation.line,
                  column: counterpart.prop.keyLocation.column,
                  message: `Dependency "${entry.depName}" in ${targetSection} ("${counterpart.rawSpec}", min ${formatSemVer(targetEval.min)}) does not satisfy ${section} range "${entry.rawSpec}"${reasonSuffix}.`,
                  fixable: false,
                });
              }
            }
          }
        }
      }
    }
  }

  // 6. packageNaming
  const nameProp = root.properties.find((p) => p.key === 'name');
  const manifestName =
    nameProp?.value.kind === 'primitive' && typeof nameProp.value.jsValue === 'string'
      ? nameProp.value.jsValue
      : undefined;

  if (compiled.verifyRushJsonMatch) {
    if (manifestName === undefined || manifestName.length === 0) {
      violations.push({
        rule: 'packageNaming',
        packageName,
        manifestPath,
        pointer: '/name',
        line: nameProp?.keyLocation.line ?? root.line,
        column: nameProp?.keyLocation.column ?? root.column,
        message: `${manifestPath} is missing a valid string "name" matching rush.json "${packageName}".`,
        fixable: false,
      });
    } else if (manifestName !== packageName) {
      violations.push({
        rule: 'packageNaming',
        packageName,
        manifestPath,
        pointer: '/name',
        line: nameProp?.keyLocation.line,
        column: nameProp?.keyLocation.column,
        message: `${manifestPath} declares name "${manifestName}", but rush.json registers "${packageName}".`,
        fixable: false,
      });
    }
  }

  const effectiveName = manifestName ?? packageName;
  const { scope, basename } = splitScope(effectiveName);
  const folderBasename = path.posix.basename(project.projectRelativeFolder);

  for (const policy of compiled.packageNamingPolicies) {
    if (!policy.appliesToProject(project)) continue;
    const reasonSuffix = policy.reason ? ` (${policy.reason})` : '';

    if (policy.requiredScope === null && scope !== undefined) {
      violations.push({
        rule: 'packageNaming',
        packageName,
        manifestPath,
        pointer: '/name',
        line: nameProp?.keyLocation.line,
        column: nameProp?.keyLocation.column,
        message: `Package "${effectiveName}" in "${project.projectRelativeFolder}" must be unscoped, got scope "${scope}"${reasonSuffix}.`,
        fixable: false,
      });
    } else if (typeof policy.requiredScope === 'string' && scope !== policy.requiredScope) {
      violations.push({
        rule: 'packageNaming',
        packageName,
        manifestPath,
        pointer: '/name',
        line: nameProp?.keyLocation.line,
        column: nameProp?.keyLocation.column,
        message: `Package "${effectiveName}" in "${project.projectRelativeFolder}" must use scope "${policy.requiredScope}"${reasonSuffix}.`,
        fixable: false,
      });
    }

    if (scope !== undefined && policy.forbiddenScopes.has(scope)) {
      violations.push({
        rule: 'packageNaming',
        packageName,
        manifestPath,
        pointer: '/name',
        line: nameProp?.keyLocation.line,
        column: nameProp?.keyLocation.column,
        message: `Package "${effectiveName}" in "${project.projectRelativeFolder}" uses forbidden scope "${scope}"${reasonSuffix}.`,
        fixable: false,
      });
    }

    if (policy.matchFolderBasename && basename !== folderBasename) {
      violations.push({
        rule: 'packageNaming',
        packageName,
        manifestPath,
        pointer: '/name',
        line: nameProp?.keyLocation.line,
        column: nameProp?.keyLocation.column,
        message: `Package "${effectiveName}" basename "${basename}" must match project folder basename "${folderBasename}"${reasonSuffix}.`,
        fixable: false,
      });
    }

    if (policy.pattern && !policy.pattern.test(effectiveName)) {
      violations.push({
        rule: 'packageNaming',
        packageName,
        manifestPath,
        pointer: '/name',
        line: nameProp?.keyLocation.line,
        column: nameProp?.keyLocation.column,
        message: `Package "${effectiveName}" does not match naming pattern /${policy.patternSource}/${reasonSuffix}.`,
        fixable: false,
      });
    }
  }

  // 7. requiredScripts
  if (compiled.requiredScriptsPolicies.length > 0) {
    const scriptsProp = root.properties.find((p) => p.key === 'scripts');
    const scriptsObj = scriptsProp?.value.kind === 'object' ? scriptsProp.value : undefined;
    const scriptValues = new Map<string, { value: unknown; prop: JsonProperty }>();
    if (scriptsObj) {
      for (const p of scriptsObj.properties) {
        scriptValues.set(p.key, { value: p.value.jsValue, prop: p });
      }
    }

    for (const policy of compiled.requiredScriptsPolicies) {
      if (!policy.appliesToProject(project)) continue;
      const reasonSuffix = policy.reason ? ` (${policy.reason})` : '';
      for (const requiredScript of policy.scripts) {
        const present = scriptValues.get(requiredScript);
        if (!present || typeof present.value !== 'string') {
          violations.push({
            rule: 'requiredScripts',
            packageName,
            manifestPath,
            pointer: `/scripts/${escapeJsonPointerToken(requiredScript)}`,
            line: scriptsProp?.keyLocation.line ?? root.line,
            column: scriptsProp?.keyLocation.column ?? root.column,
            message: `Missing required script "${requiredScript}" in ${manifestPath}${reasonSuffix}.`,
            fixable: false,
          });
        } else if (!policy.allowEmpty && present.value.trim().length === 0) {
          violations.push({
            rule: 'requiredScripts',
            packageName,
            manifestPath,
            pointer: `/scripts/${escapeJsonPointerToken(requiredScript)}`,
            line: present.prop.keyLocation.line,
            column: present.prop.keyLocation.column,
            message: `Required script "${requiredScript}" in ${manifestPath} must not be empty${reasonSuffix}.`,
            fixable: false,
          });
        }
      }
    }
  }

  // 8. sortOrder (when enabled in lint)
  if (compiled.sortConfig.enabledInLint) {
    violations.push(
      ...checkManifestSortOrder(root, packageName, manifestPath, compiled.sortConfig),
    );
  }

  return { violations, hasParseError: false };
}
