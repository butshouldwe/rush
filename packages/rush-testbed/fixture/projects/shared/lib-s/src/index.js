// Scoped workspace project in a nested folder (projects/shared/lib-s). Its one
// dependency is a scoped package that .npmrc routes to a second registry.
import { statSync } from '@nodelib/fs.stat';

export function isFile(file) {
  return statSync(file).isFile();
}
