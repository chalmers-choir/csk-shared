# Agent instructions

## Shared instructions

Before you start, read the instructions that all CSK repositories share. They aren't in this repository, so
fetch them:

```sh
curl -fsSL https://raw.githubusercontent.com/chalmers-choir/.github/main/AGENTS.md
```

If the network is blocked, ask for permission to run it. If you still can't read them, say so and continue
with this file.

## This repository

- The [README](README.md) covers the checks, the structure of a package and publishing. Each package's
  README is its documentation.
- The applications install these packages from npm. Keep public paths and exports stable, and say in the
  pull request when a change breaks them.
