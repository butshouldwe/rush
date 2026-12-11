import kleur from 'kleur';
import ms from 'ms';
import msLegacy from 'ms-legacy';
import { isFile } from '@fixture/lib-s';
import { add } from 'lib-a';
import { greet } from 'lib-b';

export function main() {
  return kleur.green(`${greet('world')} in ${ms(add(1000, 500))}`);
}

export function legacyTimeout(file) {
  return isFile(file) ? msLegacy('2s') : 0;
}
