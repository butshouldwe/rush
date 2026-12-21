import type { CandidateRequest } from './candidates.js';
import type { ConfigurationError, Query, ValidatorDiagnostic } from './types.js';

export function isObject(input: unknown): input is Record<string, unknown> {
  return typeof input === 'object' && input !== null && !Array.isArray(input);
}

export type Result<T, E = ConfigurationError> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: E };

export const ok = <T>(value: T): Result<T, never> => ({ ok: true, value });
export const err = <E>(error: E): Result<never, E> => ({ ok: false, error });

export async function tryResult<T>(
  fn: () => T | Promise<T>,
  mapError: (error: unknown) => ConfigurationError,
): Promise<Result<T>> {
  try {
    return ok(await fn());
  } catch (error) {
    return err(mapError(error));
  }
}

export interface ApplyOptions {
  readonly signal?: AbortSignal;
}

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

export type Edit =
  | {
      readonly project: string;
      readonly domain: string;
      readonly operation: 'create';
      readonly document: JsonValue;
    }
  | {
      readonly project: string;
      readonly domain: string;
      readonly operation: 'set';
      readonly pointer: string;
      readonly value: JsonValue;
    }
  | {
      readonly project: string;
      readonly domain: string;
      readonly operation: 'unset' | 'suppress' | 'remove-suppression';
      readonly pointer: string;
    }
  | {
      readonly project: string;
      readonly domain: string;
      readonly operation: 'set-version';
      readonly contractVersion: string;
    };

export interface EditRequest {
  readonly requestVersion: 1;
  readonly edits: readonly Edit[];
}

export interface JournalTargetRecord {
  project: string;
  domain: string;
  file: string;
  beforeHash: string | null;
  afterHash: string | null;
  state: 'pending' | 'writing' | 'applied' | 'failed';
}

export interface JournalRecord {
  journalVersion: 1;
  operationId: string;
  planId: string;
  ownerPid: number;
  status: 'applying' | 'success' | 'failure' | 'partial';
  targets: JournalTargetRecord[];
}

export class InputValidationError extends Error {
  readonly _tag = 'InputValidationError';
  constructor(message: string) {
    super(message);
    this.name = 'InputValidationError';
  }
}

export function isInputValidationError(error: unknown): error is InputValidationError {
  return error instanceof InputValidationError;
}

function invalidInput(message: string, at?: string): never {
  throw new InputValidationError(at ? `${message} at ${at}` : message);
}

function expectObject(
  value: unknown,
  allowed: readonly string[] | undefined,
  at = 'root',
): Record<string, unknown> {
  if (!isObject(value)) invalidInput('Expected an object', at);
  if (allowed) {
    for (const key of Object.keys(value)) {
      if (!allowed.includes(key)) invalidInput(`Unexpected property "${key}"`, at);
    }
  }
  return value;
}

function expectString(value: unknown, at: string, nonEmpty = false): string {
  if (typeof value !== 'string') invalidInput('Expected a string', at);
  if (nonEmpty && value.length === 0) invalidInput('Expected a non-empty string', at);
  return value;
}

function expectBoolean(value: unknown, at: string): boolean {
  if (typeof value !== 'boolean') invalidInput('Expected a boolean', at);
  return value;
}

function expectNumber(value: unknown, at: string): number {
  if (typeof value !== 'number') invalidInput('Expected a number', at);
  return value;
}

function expectJsonValue(value: unknown, at: string, seen = new Set<object>()): JsonValue {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) invalidInput('Expected a finite JSON number', at);
    return value;
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) invalidInput('Circular JSON structure', at);
    seen.add(value);
    for (let i = 0; i < value.length; i++) {
      if (!(i in value)) invalidInput('Expected dense JSON array', `${at}[${String(i)}]`);
      expectJsonValue(value[i], `${at}[${String(i)}]`, seen);
    }
    seen.delete(value);
    return value as readonly JsonValue[];
  }
  if (typeof value === 'object') {
    const proto: unknown = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null)
      invalidInput('Expected a plain JSON object', at);
    if (Object.getOwnPropertySymbols(value).length > 0)
      invalidInput('JSON objects cannot have symbol keys', at);
    if (seen.has(value)) invalidInput('Circular JSON structure', at);
    seen.add(value);
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) invalidInput('JSON object properties cannot be undefined', `${at}.${k}`);
      expectJsonValue(v, `${at}.${k}`, seen);
    }
    seen.delete(value);
    return value as { readonly [key: string]: JsonValue };
  }
  invalidInput('Expected a valid JSON value', at);
}

export function decodeClientOptions(input: unknown): { root: string; rushLib?: unknown } {
  const obj = expectObject(input, ['root', 'rushLib'], 'options');
  const root = expectString(obj.root, 'options.root', true);
  return 'rushLib' in obj ? { root, rushLib: obj.rushLib } : { root };
}

export function decodeQuery(input: unknown): Query {
  const obj = expectObject(input, ['project', 'domain', 'optional'], 'query');
  const project = expectString(obj.project, 'query.project', true);
  const domain = expectString(obj.domain, 'query.domain', true);
  const optional =
    obj.optional === undefined ? undefined : expectBoolean(obj.optional, 'query.optional');
  return optional === undefined ? { project, domain } : { project, domain, optional };
}

export function decodeSelection(input: unknown): {
  allowEmpty?: boolean;
  requirePresent?: boolean;
  projects?: readonly string[];
  domains?: readonly string[];
} {
  const obj = expectObject(
    input,
    ['allowEmpty', 'requirePresent', 'projects', 'domains'],
    'selection',
  );
  const allowEmpty =
    obj.allowEmpty === undefined
      ? undefined
      : expectBoolean(obj.allowEmpty, 'selection.allowEmpty');
  const requirePresent =
    obj.requirePresent === undefined
      ? undefined
      : expectBoolean(obj.requirePresent, 'selection.requirePresent');
  let projects: readonly string[] | undefined;
  if (obj.projects !== undefined) {
    if (!Array.isArray(obj.projects)) invalidInput('Expected an array', 'selection.projects');
    projects = obj.projects.map((item, i) =>
      expectString(item, `selection.projects[${String(i)}]`, true),
    );
  }
  let domains: readonly string[] | undefined;
  if (obj.domains !== undefined) {
    if (!Array.isArray(obj.domains)) invalidInput('Expected an array', 'selection.domains');
    domains = obj.domains.map((item, i) =>
      expectString(item, `selection.domains[${String(i)}]`, true),
    );
  }
  return {
    ...(allowEmpty !== undefined ? { allowEmpty } : {}),
    ...(requirePresent !== undefined ? { requirePresent } : {}),
    ...(projects !== undefined ? { projects } : {}),
    ...(domains !== undefined ? { domains } : {}),
  };
}

export function decodeCandidateRequest(input: unknown): CandidateRequest {
  const obj = expectObject(input, ['documents'], 'candidateRequest');
  if (!Array.isArray(obj.documents))
    invalidInput('Expected an array', 'candidateRequest.documents');
  const documents = obj.documents.map((doc, i) => {
    const at = `candidateRequest.documents[${String(i)}]`;
    const item = expectObject(doc, ['project', 'domain', 'contents'], at);
    return {
      project: expectString(item.project, `${at}.project`, true),
      domain: expectString(item.domain, `${at}.domain`, true),
      contents: expectString(item.contents, `${at}.contents`, false),
    };
  });
  return { documents };
}

function decodeSingleEdit(input: unknown, at: string, strict: boolean): Edit {
  const item = expectObject(input, undefined, at);
  const project = expectString(item.project, `${at}.project`, true);
  const domain = expectString(item.domain, `${at}.domain`, true);
  const operation = item.operation;
  if (operation === 'create') {
    if (strict) expectObject(item, ['project', 'domain', 'operation', 'document'], at);
    if (!('document' in item)) invalidInput('Missing required property "document"', at);
    return {
      project,
      domain,
      operation,
      document: expectJsonValue(item.document, `${at}.document`),
    };
  }
  if (operation === 'set') {
    if (strict) expectObject(item, ['project', 'domain', 'operation', 'pointer', 'value'], at);
    if (!('value' in item)) invalidInput('Missing required property "value"', at);
    return {
      project,
      domain,
      operation,
      pointer: expectString(item.pointer, `${at}.pointer`, false),
      value: expectJsonValue(item.value, `${at}.value`),
    };
  }
  if (operation === 'unset' || operation === 'suppress' || operation === 'remove-suppression') {
    if (strict) expectObject(item, ['project', 'domain', 'operation', 'pointer'], at);
    return {
      project,
      domain,
      operation,
      pointer: expectString(item.pointer, `${at}.pointer`, false),
    };
  }
  if (operation === 'set-version') {
    if (strict) expectObject(item, ['project', 'domain', 'operation', 'contractVersion'], at);
    return {
      project,
      domain,
      operation,
      contractVersion: expectString(item.contractVersion, `${at}.contractVersion`, true),
    };
  }
  invalidInput('Unsupported edit operation', `${at}.operation`);
}

export function decodeEditRequest(input: unknown, strict = true): EditRequest {
  const obj = expectObject(input, strict ? ['requestVersion', 'edits'] : undefined, 'editRequest');
  if (obj.requestVersion !== 1)
    invalidInput('Expected requestVersion 1', 'editRequest.requestVersion');
  if (!Array.isArray(obj.edits)) invalidInput('Expected edits array', 'editRequest.edits');
  return {
    requestVersion: 1,
    edits: obj.edits.map((edit, i) =>
      decodeSingleEdit(edit, `editRequest.edits[${String(i)}]`, strict),
    ),
  };
}

export function decodeSavedPlan(input: unknown): {
  planVersion: 1;
  root: string;
  planId: string;
  request: EditRequest;
} {
  const obj = expectObject(input, undefined, 'plan');
  if (obj.planVersion !== 1) invalidInput('Expected planVersion 1', 'plan.planVersion');
  return {
    planVersion: 1,
    root: expectString(obj.root, 'plan.root', false),
    planId: expectString(obj.planId, 'plan.planId', false),
    request: decodeEditRequest(obj.request, false),
  };
}

const targetStates = new Set(['pending', 'writing', 'applied', 'failed']);
const journalStatuses = new Set(['applying', 'success', 'failure', 'partial']);

export function decodeJournal(input: unknown): JournalRecord {
  const obj = expectObject(
    input,
    ['journalVersion', 'operationId', 'planId', 'ownerPid', 'status', 'targets'],
    'journal',
  );
  if (obj.journalVersion !== 1) invalidInput('Expected journalVersion 1', 'journal.journalVersion');
  const operationId = expectString(obj.operationId, 'journal.operationId', false);
  const planId = expectString(obj.planId, 'journal.planId', false);
  const ownerPid = expectNumber(obj.ownerPid, 'journal.ownerPid');
  if (typeof obj.status !== 'string' || !journalStatuses.has(obj.status))
    invalidInput('Invalid journal status', 'journal.status');
  if (!Array.isArray(obj.targets)) invalidInput('Expected targets array', 'journal.targets');
  const targets: JournalTargetRecord[] = obj.targets.map((raw, i) => {
    const at = `journal.targets[${String(i)}]`;
    const item = expectObject(
      raw,
      ['project', 'domain', 'file', 'beforeHash', 'afterHash', 'state'],
      at,
    );
    if (item.beforeHash !== null && typeof item.beforeHash !== 'string')
      invalidInput('Expected string or null', `${at}.beforeHash`);
    if (item.afterHash !== null && typeof item.afterHash !== 'string')
      invalidInput('Expected string or null', `${at}.afterHash`);
    if (typeof item.state !== 'string' || !targetStates.has(item.state))
      invalidInput('Invalid target state', `${at}.state`);
    return {
      project: expectString(item.project, `${at}.project`, false),
      domain: expectString(item.domain, `${at}.domain`, false),
      file: expectString(item.file, `${at}.file`, false),
      beforeHash: item.beforeHash,
      afterHash: item.afterHash,
      state: item.state as JournalTargetRecord['state'],
    };
  });
  return {
    journalVersion: 1,
    operationId,
    planId,
    ownerPid,
    status: obj.status as JournalRecord['status'],
    targets,
  };
}

export function decodeLock(input: unknown): { operationId: string; ownerPid: number } {
  const obj = expectObject(input, ['operationId', 'ownerPid'], 'lock');
  return {
    operationId: expectString(obj.operationId, 'lock.operationId', false),
    ownerPid: expectNumber(obj.ownerPid, 'lock.ownerPid'),
  };
}

export function decodeReturnedDiagnostics(input: unknown): readonly ValidatorDiagnostic[] {
  if (!Array.isArray(input)) invalidInput('Expected diagnostics array', 'validatorOutput');
  return input.map((raw, i) => {
    const at = `validatorOutput[${String(i)}]`;
    const item = expectObject(raw, ['code', 'message', 'pointer', 'severity', 'nextAction'], at);
    const code = expectString(item.code, `${at}.code`, true);
    const message = expectString(item.message, `${at}.message`, true);
    const pointer =
      item.pointer === undefined ? undefined : expectString(item.pointer, `${at}.pointer`, false);
    if (item.severity !== undefined && item.severity !== 'error' && item.severity !== 'warning')
      invalidInput('Expected severity error or warning', `${at}.severity`);
    const nextAction =
      item.nextAction === undefined
        ? undefined
        : expectString(item.nextAction, `${at}.nextAction`, true);
    return {
      code,
      message,
      ...(pointer !== undefined ? { pointer } : {}),
      ...(item.severity !== undefined ? { severity: item.severity } : {}),
      ...(nextAction !== undefined ? { nextAction } : {}),
    };
  });
}
