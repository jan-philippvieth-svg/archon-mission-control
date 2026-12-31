# Licenses

Archon Mission Control is MIT licensed ([LICENSE](../LICENSE)). Archon is MIT licensed as well;
Mission Control contains no Archon code and only calls its HTTP API.

## npm packages

[THIRD_PARTY_LICENSES.md](../THIRD_PARTY_LICENSES.md) is generated from the installed packages by
`bun run licenses:update`; CI (`bun run check:licenses`) fails when a package's license is not
one of MIT, Apache-2.0, BSD-2-Clause, BSD-3-Clause, ISC, 0BSD, BlueOak-1.0.0 or
"MIT OR Apache-2.0", or when the committed file is out of date.

Runtime: hono (MIT), zod (MIT). Development only: TypeScript (Apache-2.0), Biome (MIT OR
Apache-2.0), Playwright (Apache-2.0), @types/bun and bun-types (MIT).

## Platform, image and CI tools

| Component                                      | Version               | License                                                       | Use                                                                     |
| ---------------------------------------------- | --------------------- | ------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Bun                                            | 1.4.2                 | MIT (bundles components under their own licenses, see bun.sh) | runtime                                                                 |
| `oven/bun:1.4.2-slim` image                    | 1.4.2                 | Bun MIT; Debian packages under their own licenses             | container base                                                          |
| git (Debian package in the image)              | distribution version  | GPL-2.0                                                       | executed as a separate program by the recovery patch backup; not linked |
| Chromium (Playwright download)                 | per Playwright 1.66.1 | BSD-3-Clause and others                                       | CI end-to-end test and screenshots only                                 |
| actions/checkout                               | v7.0.1                | MIT                                                           | CI                                                                      |
| actions/upload-artifact                        | v7.0.2                | MIT                                                           | CI                                                                      |
| oven-sh/setup-bun                              | v2.2.0                | MIT                                                           | CI                                                                      |
| gitleaks (`ghcr.io/gitleaks/gitleaks:v8.30.1`) | 8.30.1                | MIT                                                           | CI secret scan                                                          |
