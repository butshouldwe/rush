import { pathToFileURL } from 'node:url';
import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js';
import { assertSchemaPosture, recordSchemaBases } from './schema-posture.js';
import { fail } from './json.js';
import { ConfigurationError } from './types.js';

export interface CompiledValidators {
  effective: ValidateFunction;
  fragment?: ValidateFunction;
}

export interface SchemaInput {
  file: string;
  data: unknown;
}

export function compileValidators(
  resources: readonly SchemaInput[],
  effective: SchemaInput,
  fragment: SchemaInput | undefined,
): CompiledValidators {
  const ajv = new Ajv2020({
    allErrors: true,
    strict: true,
    strictRequired: false,
    allowUnionTypes: true,
    validateFormats: false,
    ownProperties: true,
  });
  const bases = new WeakMap<object, string>();
  for (const { file, data } of resources) {
    const uri = pathToFileURL(file).href;
    recordSchemaBases(data, uri, bases);
    ajv.addSchema(data as object, uri);
  }
  function compile({ file, data }: SchemaInput): ValidateFunction {
    try {
      const uri = pathToFileURL(file).href;
      recordSchemaBases(data, uri, bases);
      if (!ajv.getSchema(uri)) ajv.addSchema(data as object | boolean, uri);
      const compiled = ajv.getSchema(uri);
      if (!compiled || '$async' in compiled)
        return fail('SCHEMA_INVALID', 'Structural schemas must compile synchronously', file);
      assertSchemaPosture(data, uri, ajv, bases, file);
      return compiled;
    } catch (error) {
      if (error instanceof ConfigurationError) throw error;
      return fail(
        'SCHEMA_INVALID',
        error instanceof Error ? error.message : 'Invalid schema',
        file,
      );
    }
  }
  return {
    effective: compile(effective),
    ...(fragment ? { fragment: compile(fragment) } : {}),
  };
}
