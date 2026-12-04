# Releasing

All releases are triggered by pushing a git tag. CI workflows detect the
tag, build the package, stamp the version from the tag name, and publish
to the appropriate registry. There are no version numbers in source
files to maintain -- the tag is the single source of truth.

## Tag Format

| SDK    | Tag prefix         | Target                  |
| ------ | ------------------ | ----------------------- |
| Node   | `node-npm-v*`     | npm                     |
| Python | `python-pypi-v*`  | PyPI                    |
| CLI    | `cli-v*`          | GitHub Release          |
| CLI    | `cli-npm-v*`      | npm                     |

Append `-rc` to the version for a pre-release (e.g. `node-npm-v0.2.0-rc`).
Pre-releases use the exact same pipeline -- npm and PyPI treat the `-rc`
suffix as a pre-release version that consumers won't get by default. The
Node SDK publishes a pre-release under the npm dist-tag `next`
(`npm install @blocks-network/sdk@next`), so `latest` stays on the last
stable version.

## Publishing

### Using Make (from the repo root)

```bash
make publish-node   VERSION=0.2.0    # → npm
make publish-python VERSION=0.2.0    # → PyPI
make release-cli    VERSION=0.2.0    # → GitHub Release
make publish-cli    VERSION=0.2.0    # → npm

# Pre-release
make publish-node VERSION=0.2.0-rc
```

### Using git directly

```bash
git tag node-npm-v0.2.0    && git push origin node-npm-v0.2.0
git tag python-pypi-v0.2.0 && git push origin python-pypi-v0.2.0
git tag cli-v0.2.0         && git push origin cli-v0.2.0
git tag cli-npm-v0.2.0     && git push origin cli-npm-v0.2.0
```

## What happens when you push a tag

### Node SDK (`node-npm-v*`)

1. Checks out the repo and installs dependencies
2. Stamps `package.json` version via `npm version <ver> --no-git-tag-version`
3. Builds the TypeScript source
4. Publishes `@blocks-network/sdk` to npm

### Python SDK (`python-pypi-v*`)

1. Checks out the repo
2. Stamps `pyproject.toml` version via sed
3. Builds the package with `python -m build`
4. Uploads to PyPI

### CLI (`cli-v*`)

1. Checks out the repo and cross-compiles Go binaries for all supported
   platforms:
   - darwin/arm64, darwin/amd64
   - linux/arm64, linux/amd64
   - windows/amd64
   - freebsd/amd64, freebsd/arm64
   - openbsd/amd64, openbsd/arm64
2. Creates a GitHub Release with the archives and checksums (every
   platform above is included as a tarball/zip)

### CLI public npm (`cli-npm-v*`)

Cross-compiles and publishes the nine npm-supported targets
(darwin/arm64, darwin/amd64, linux/arm64, linux/amd64, windows/amd64,
freebsd/arm64, freebsd/amd64, openbsd/arm64, openbsd/amd64) to
npmjs.org, one platform package each plus the `@blocks-network/cli`
wrapper. No GitHub Release is created on this path.

## Version safety

- Git tags are unique -- if a version has already been released, `git tag`
  will fail and nothing gets pushed.
- npm and PyPI also reject duplicate versions, so even if a tag somehow
  gets through, the publish step will fail safely.
- The `make` targets warn if you are not on the master branch.

## Checking existing versions

```bash
# List all Node releases
git tag -l 'node-npm-v*' | sort -V

# List all Python releases
git tag -l 'python-pypi-v*' | sort -V

# List all CLI releases
git tag -l 'cli-v*' | sort -V

# Find the latest Node release
git tag -l 'node-npm-v*' | sort -V | tail -1
```

## Rollback

If a bad version is published:

1. **npm** — `npm unpublish @blocks-network/<pkg>@<version>` (within 72 h)
   or publish a newer patch version with the fix.
2. **PyPI** — `pip install blocks-network==<previous-version>` is the
   recommended guidance. PyPI does not support true unpublish; yank the
   release on pypi.org and publish a fixed version.
3. **GitHub Release** — delete the release and tag from the GitHub UI,
   then re-tag and push once the fix is ready.

In all cases, publish a new patch version as the primary remediation.

## Secrets required

| Secret                 | Used by            |
| ---------------------- | ------------------ |
| `NPM_TOKEN`            | Node + CLI npm     |
| `PYPI_TOKEN`           | Python PyPI        |
| `BLOCKS_BACKEND_URL`   | CLI builds         |
| `BLOCKS_CLI_CLIENT_ID` | CLI builds         |

## Variables (non-secret)

Repository variables are optional — each has a shipped default, so a
release built with none of them set is still correct.

| Variable                 | Used by    | Controls                                                                                 | Default     |
| ------------------------ | ---------- | ---------------------------------------------------------------------------------------- | ----------- |
| `BLOCKS_INSTANCE_DOMAIN` | CLI builds | DNS suffix for short-name expansion: `blocks login acme` targets `https://acme.<domain>` | `blocks.ai` |

`BLOCKS_INSTANCE_DOMAIN` must never resolve to an empty string — an empty
domain would expand `blocks login acme` to the unusable `https://acme.`.
Both CLI build paths are written so that an unset *or* empty value falls
back to the default: `cli/.goreleaser.yaml` wraps the lookup in a
`with`/`else` block, and the npm workflow appends the ldflag only when the
value is non-empty, and every release checks the domain it bakes in against
the CLI's own DNS-suffix rule before building.
