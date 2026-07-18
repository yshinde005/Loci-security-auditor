# test-repos/

This directory holds two categories of content:

## Committed fixtures

Small repositories used by the test suite — either authored fixtures with
planted bugs, or snapshots of OSS libraries at specific versions. These are
committed to the repo.

| Directory | Description |
|---|---|
| `jwt-go-v3.2.0/` | jwt-go at v3.2.0 (contains CVE-2020-26160, audience validation bypass) |
| `next-js-server-lib/` | Next.js server library snapshot |
| `planted-bugs-go/` | Synthetic Go codebase with deliberately planted vulnerabilities |
| `planted-bugs-multifile/` | Multi-file variant of the planted-bugs fixture |
| `undici/` | undici snapshot |

## CVE target clones (gitignored)

Clones of large OSS repos used for validation runs. These are **not committed**
— they are too large for git and must be cloned locally before running audits
against them.

| Directory | Upstream | Approx. size |
|---|---|---|
| `node-oq8/` | https://github.com/nodejs/node | 778 MB |
| `node-b-run/` | https://github.com/nodejs/node | 959 MB |
| `nitro/` | https://github.com/nitrojs/nitro | 1017 MB |

The `.gitignore` at the repo root explicitly excludes these three directories.

To clone a target for a validation run:
```sh
git clone <upstream-url> test-repos/<target-slug>
git -C test-repos/<target-slug> checkout <commit-sha>
```

Audit configs (`findings/<run-id>/audit.config.json`) record the exact commit
SHA so runs are reproducible given the same clone.
