# Security policy

## Reporting a vulnerability

Please do not open a public issue. Report it privately through GitHub:
[Report a vulnerability](https://github.com/pavanyn2002/docugen/security/advisories/new).

Include the Docugen version (`docgen --version`), your operating system, and the
smallest repository or file that shows the problem. Do not send real secrets or
private source code.

This is a small project, so reports are handled as soon as a maintainer can, with
no guaranteed response time. You will be credited in the release notes unless you
prefer not to be.

## Supported versions

Only the latest release gets security fixes. Upgrade with
`npm install @pavanyn/docugen@latest`.

## What counts

Docugen is meant to be safe to run on code you did not write. These are
vulnerabilities:

- anything in a repository that runs a program, without `--allow-config-exec`;
- reading or writing files outside the repository;
- sending code to a model when `privacy.localOnly` is set, or from a command
  documented as free;
- a secret written into generated pages.

A wrong or missing endpoint, table or job is a bug:
[open an issue](https://github.com/pavanyn2002/docugen/issues) for those.

The [threat model](docs/security/threat-model.md) lists the boundaries, the
controls and the known limits. [Privacy](docs/privacy.md) says what leaves your
machine.
