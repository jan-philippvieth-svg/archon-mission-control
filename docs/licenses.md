# Licenses

Archon Mission Control is MIT licensed ([LICENSE](../LICENSE)). Archon is MIT licensed as well;
Mission Control contains no Archon code and only calls its HTTP API.

## npm packages

[THIRD_PARTY_LICENSES.md](../THIRD_PARTY_LICENSES.md) is generated from the installed packages by
`bun run licenses:update`; CI (`bun run check:licenses`) fails when a package's license is not
one of MIT, Apache-2.0, BSD-2-Clause, BSD-3-Clause, ISC, 0BSD, BlueOak-1.0.0 or
"MIT OR Apache-2.0", or when the committed file is out of date.

Runtime: hono (MIT), zod (MIT), the official MCP TypeScript SDK server package
@modelcontextprotocol/server with @modelcontextprotocol/core and @opentelemetry/api (all
Apache-2.0; the OpenTelemetry package is the API only, with no exporter). Development only:
TypeScript (Apache-2.0), Biome (MIT OR Apache-2.0), Playwright (Apache-2.0), @types/bun and
bun-types (MIT), and @modelcontextprotocol/client (Apache-2.0) with its dependencies (MIT and
ISC), used by the MCP conformance tests.

## Platform, image and CI tools

Each release also carries `archon-mission-control-<v>-licenses.md`: every package syft finds in
the image (Debian packages, Bun, npm packages) with its declared license.

| Component                                      | Version               | License                                                       | Use                                                                     |
| ---------------------------------------------- | --------------------- | ------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Bun                                            | 1.4.2                 | MIT (bundles components under their own licenses, see bun.sh) | runtime                                                                 |
| `oven/bun:1.4.2-slim` image                    | 1.4.2                 | Bun MIT; Debian packages under their own licenses             | container base                                                          |
| git (Debian package in the image)              | 1:2.47.3-0+deb13u1    | GPL-2.0                                                       | executed as a separate program by the recovery patch backup; not linked |
| tini (Debian package in the image)             | 0.19.0-3+b7           | MIT                                                           | PID 1 of the container                                                  |
| Chromium (Playwright download)                 | per Playwright 1.66.1 | BSD-3-Clause and others                                       | CI end-to-end test and screenshots only                                 |
| actions/checkout                               | v7.0.1                | MIT                                                           | CI                                                                      |
| actions/upload-artifact                        | v7.0.2                | MIT                                                           | CI                                                                      |
| actions/download-artifact                      | v8.0.2                | MIT                                                           | CI                                                                      |
| oven-sh/setup-bun                              | v2.2.0                | MIT                                                           | CI                                                                      |
| gitleaks (`ghcr.io/gitleaks/gitleaks:v8.30.1`) | 8.30.1                | MIT                                                           | CI secret scan                                                          |
| BuildKit (`moby/buildkit`)                     | v0.35.2               | Apache-2.0                                                    | CI image build with timestamp rewriting                                 |
| syft (`anchore/syft`)                          | v1.58.0               | Apache-2.0                                                    | CI SBOM of the image                                                    |
| ShellCheck (`koalaman/shellcheck`)             | v0.12.0               | GPL-3.0                                                       | CI lint of the shell scripts; not distributed                           |
| BusyBox (`busybox`)                            | 1.37                  | GPL-2.0                                                       | CI test of the deploy scripts under ash; not distributed                |
| Caddy (`caddy` image)                          | 2.11.9                | Apache-2.0                                                    | optional HTTPS overlay (`compose.https.yaml`); not in the image         |
