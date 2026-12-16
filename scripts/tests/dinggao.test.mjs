import { strict as assert } from "node:assert";
import { test } from "node:test";
import { buildDinggao } from "../build-dinggao.mjs";

test("Dinggao ships its renderer, both licensed fonts and controls offline", () => {
  const html = buildDinggao();
  assert.doesNotMatch(html, /%%[A-Z]+%%|<script[^>]+src=|<link |\b(?:fetch|import)\s*\(|backdrop-filter/i);
  assert.equal(html.match(/data:font\/woff2;base64,d09GMg/g)?.length, 2);
  assert.equal(html.match(/SIL OPEN FONT LICENSE Version 1\.1/gi)?.length, 2);
  assert.match(html, /default-src 'none'/);
  // The dial is a flat 2D drawing now; no WebGL context or refraction shader ships.
  assert.match(html, /function mountInstrument\(host\s*,\s*canvas\s*,\s*initial\s*\)/);
  assert.doesNotMatch(html, /webgl/i);
  assert.match(html, /getContext\("2d"/);
  const script = html.match(/<script type="module">([\s\S]+?)<\/script>/)?.[1];
  assert.ok(script);
  assert.doesNotThrow(() => new Function(script.replace(/export /g, "")));
});
