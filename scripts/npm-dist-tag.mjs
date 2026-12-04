import path from 'node:path';
import { fileURLToPath } from 'node:url';

const RELEASE_VERSION = /^[0-9]+\.[0-9]+\.[0-9]+(-[a-zA-Z0-9.]+)?$/;

/** The npm dist-tag a release version publishes under: a prerelease never becomes `latest`. */
export function npmDistTag(version) {
  const match = RELEASE_VERSION.exec(version);
  if (!match) throw new Error(`Invalid semver: ${version}`);
  return match[1] ? 'next' : 'latest';
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isMain) {
  try {
    console.log(npmDistTag(process.argv[2] ?? ''));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
