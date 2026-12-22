/**
 * The built-in domains: Rush's own configuration files, checked by Rush's own loaders. They need
 * no registration. Their names carry a `rush:` prefix, which registered domain names cannot.
 *
 * Each one covers configuration that Rush reads only in some commands, so a defect hides until
 * one of them runs. Rush validates `rush.json`, `command-line.json` and the files `rush.json`
 * loads (experiments, plugins, pnpm, version policies, subspaces) before any command starts, so
 * those need no domain here.
 */
export const builtInDomains = [
  {
    name: 'rush:rush-project',
    scope: 'project',
    file: 'config/rush-project.json',
    description:
      "Each project's rush-project.json, as Rush loads it for a phased command (local file or rig profile, with extends), checked against every phased command's phases",
  },
  {
    name: 'rush:deploy',
    scope: 'repository',
    file: 'common/config/rush/deploy*.json',
    description:
      'Every rush deploy scenario, loaded as rush deploy loads it, with every project it names checked against rush.json',
  },
] as const;

export type BuiltInName = (typeof builtInDomains)[number]['name'];
export const builtInNames: readonly string[] = builtInDomains.map((domain) => domain.name);
export const isBuiltInName = (name: string): name is BuiltInName => builtInNames.includes(name);
