import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { validateVersion } from "./release.mjs";
import { windowsInstallerPlan } from "./windows-bundler.mjs";

export function verifyReleaseAssets(directory, version) {
  validateVersion(version);
  const architectures = ["arm64", "x64"];
  const names = [
    ...architectures.map(arch => `TodoCue-${version}-macOS-${arch}.dmg`),
    ...architectures.flatMap(arch => windowsInstallerPlan(version, arch).map(({ name }) => name)),
  ];
  const lines = names.map(name => {
    const bytes = fs.readFileSync(path.join(directory, name));
    if (!bytes.length) throw new Error(`Empty installer: ${name}`);
    const digest = createHash("sha256").update(bytes).digest("hex");
    const expected = fs.readFileSync(path.join(directory, `${name}.sha256`), "utf8").trim();
    if (expected !== `${digest}  ${name}`) throw new Error(`Installer checksum mismatch: ${name}`);
    return `${digest}  ${name}`;
  });
  fs.writeFileSync(path.join(directory, "SHA256SUMS"), lines.join("\n") + "\n");
  return names;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(verifyReleaseAssets(process.argv[2] ?? "release-assets", process.env.RELEASE_VERSION).join("\n"));
}
