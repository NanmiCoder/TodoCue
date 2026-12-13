import { readFileSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { pathToFileURL } from "node:url";

const source = new URL("../apps/desktop/src/", import.meta.url);
const read = (name, encoding = "utf8") => readFileSync(new URL(name, source), encoding);

export function buildDinggao() {
  const lens = stripTypeScriptTypes(read("dinggaoLens.ts"), { mode: "strip" });
  const resources = {
    INTER: read("fonts/Inter.woff2", "base64"),
    MONO: read("fonts/JetBrainsMono.woff2", "base64"),
    LICENSES: ["Inter", "JetBrainsMono"].map(name => read(`fonts/${name}-OFL.txt`)).join("\n\n"),
    INSTRUMENT: lens,
  };
  return read("dinggao.html").replace(/%%([A-Z]+)%%/g, (_, key) => {
    if (!Object.hasOwn(resources, key)) throw new Error(`Unknown HTML resource: ${key}`);
    return resources[key];
  });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const output = new URL("../Dinggao.html", import.meta.url);
  writeFileSync(output, buildDinggao());
  console.log(`Offline TodoCue: ${output.pathname}`);
}
