# Releasing

CI builds the release artifacts on every code change and keeps them for 14 days as the `release`
workflow artifact. Nothing is pushed to a registry, tagged or published automatically: those are
operator steps, below.

## Artifacts

`scripts/release.sh` (`bun run release`) writes to `dist/release/`:

| File                                     | Content                                                                                                                                  |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `archon-mission-control-<v>.tar.gz`      | compose bundle: `compose.yaml`, `.env.example`, `deploy/`, `config/examples/`, Quickstart, Enterprise guide, README, licenses, `VERSION` |
| `archon-mission-control-<v>-image.tar`   | the image, tagged `archon-mission-control:<v>` (`docker load -i`)                                                                        |
| `archon-mission-control-<v>.spdx.json`   | SPDX SBOM of the image (syft)                                                                                                            |
| `archon-mission-control-<v>-licenses.md` | npm licenses plus every package in the SBOM with its license                                                                             |
| `SHA256SUMS`                             | SHA-256 of the four files                                                                                                                |

`--bundle-only` builds only the bundle and needs no Docker. `--out DIR` writes elsewhere.

The version comes from `package.json`. On a commit tagged `v<version>` the release is
`<version>`; a tag that does not match `package.json` stops the script. Any other commit builds
`<version>-dev.<short sha>`.

## Cutting a release

1. Bump `version` in `package.json` (semantic versioning; see the
   [upgrade policy](enterprise-installation.md#upgrade-policy)) and update
   [compatibility](compatibility.md) if the tested Archon versions changed.
2. Merge, tag the merge commit `v<version>` and push the tag.
3. Run CI on the tag (or `scripts/release.sh` locally with Docker Buildx and a
   `docker-container` builder) and download the `release` artifact.
4. Verify: `sha256sum -c --ignore-missing SHA256SUMS`, and
   `scripts/release.sh --bundle-only --out /tmp/check` must produce a byte-identical bundle.
5. Create the GitHub release by hand and attach the five files.

## Reproducibility

- **Bundle:** byte-identical for the same commit. The files come from the committed tree
  (`git archive`), sorted, with the commit time as modification time, numeric owner 0 and
  normalised modes, gzip without a timestamp. CI rebuilds it and compares with `cmp`.
- **Image:** the inputs are pinned — base image by digest, Debian packages at exact versions from
  the dated snapshot `DEBIAN_SNAPSHOT`, `bun install --frozen-lockfile` — and BuildKit writes it
  with `SOURCE_DATE_EPOCH` set to the commit time and `rewrite-timestamp=true`. Two builds of the
  same commit should produce the same image digest; CI does not gate on it. To check by hand, run
  `scripts/release.sh` twice on different machines, `docker load` each image archive and compare
  `docker image inspect --format '{{.Id}}' archon-mission-control:<v>`.
- **Security updates** for Debian packages arrive only by moving `DEBIAN_SNAPSHOT` in the
  `Dockerfile` to a newer date and the pinned `git` and `tini` versions to the versions that
  snapshot serves (`https://snapshot.debian.org/archive/debian/<date>/`). Do this for every
  release. If the snapshot service is slow or unavailable, the build retries five times and then
  fails; build again later rather than unpinning.
- The base image digest and the tool images used by CI (BuildKit, syft, ShellCheck, BusyBox) are
  pinned by digest in the `Dockerfile` and `.github/workflows/ci.yml`; bump them deliberately.

## Optional: signing with cosign (keyless)

Signing is not required and CI does not sign. To sign the checksum file of a release with a
short-lived certificate tied to your identity:

```sh
cosign sign-blob --yes --bundle SHA256SUMS.sigstore.json SHA256SUMS
```

Publish `SHA256SUMS.sigstore.json` with the release. Users verify with the identity that signed,
for example a GitHub Actions workflow:

```sh
cosign verify-blob --bundle SHA256SUMS.sigstore.json \
  --certificate-identity-regexp '^https://github.com/<owner>/archon-mission-control/' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  SHA256SUMS
sha256sum -c --ignore-missing SHA256SUMS
```

For a signature made interactively, use your e-mail identity and its OIDC issuer instead.

## Optional: publishing to GitHub Container Registry

CI has no `packages: write` permission and never pushes. To publish by hand with a token that has
`write:packages`:

```sh
docker load -i archon-mission-control-<v>-image.tar
docker tag archon-mission-control:<v> ghcr.io/<owner>/archon-mission-control:<v>
echo "$GHCR_TOKEN" | docker login ghcr.io -u <user> --password-stdin
docker push ghcr.io/<owner>/archon-mission-control:<v>
docker logout ghcr.io
```

The package starts private; make it public in the package settings if you want anonymous pulls.
Installations then set `AMC_IMAGE=ghcr.io/<owner>/archon-mission-control` in `.env`, and
`deploy/update.sh --version <v>` pulls the tag. Optionally sign the pushed image with
`cosign sign ghcr.io/<owner>/archon-mission-control@<digest>`.
