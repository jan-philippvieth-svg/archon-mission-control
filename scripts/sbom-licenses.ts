// Prints the release license report: THIRD_PARTY_LICENSES.md (npm packages) followed by every
// package in the image's SPDX SBOM with its license.
//   bun scripts/sbom-licenses.ts <image>.spdx.json
import { readFileSync } from "node:fs";
import { join } from "node:path";

interface SpdxPackage {
  name: string;
  versionInfo?: string;
  licenseConcluded?: string;
  licenseDeclared?: string;
}

function license(p: SpdxPackage): string {
  for (const value of [p.licenseDeclared, p.licenseConcluded])
    if (value && value !== "NOASSERTION" && value !== "NONE") return value;
  return "NOASSERTION";
}

const file = process.argv[2];
if (!file) {
  console.error("usage: bun scripts/sbom-licenses.ts <image>.spdx.json");
  process.exit(2);
}
const sbom = JSON.parse(readFileSync(file, "utf8")) as { packages?: SpdxPackage[] };
const rows = [
  ...new Set(
    (sbom.packages ?? []).map((p) => `| ${p.name} | ${p.versionInfo ?? ""} | ${license(p)} |`),
  ),
].sort();
const npm = readFileSync(join(import.meta.dir, "../THIRD_PARTY_LICENSES.md"), "utf8");
process.stdout.write(
  `${npm.trimEnd()}

# Container image packages

Every package syft found in the image (Debian packages, the Bun runtime, npm packages), from
\`${file.split("/").pop()}\`. NOASSERTION means the package metadata names no license.

| Package | Version | License |
|---|---|---|
${rows.join("\n")}
`,
);
