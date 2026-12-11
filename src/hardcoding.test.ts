import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = new URL('./', import.meta.url).pathname;

/** Every non-test source file under src/, in a stable order. */
function sourceFiles(directory = SRC): string[] {
  return readdirSync(directory, { withFileTypes: true })
    .sort((a, b) => (a.name < b.name ? -1 : 1))
    .flatMap((entry) => {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        return sourceFiles(path);
      }
      return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path] : [];
    });
}

describe('src/', () => {
  it('names no composite kind or group of the fixtures, so the list works with any Crossplane v2 installation', () => {
    const offenders = sourceFiles().filter((file) => {
      const source = readFileSync(file, 'utf8');
      return /['"]App['"]/.test(source) || /platform\.example\.io/.test(source);
    });

    expect(offenders).toEqual([]);
  });
});
