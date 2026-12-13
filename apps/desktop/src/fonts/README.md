# Desktop fonts

The desktop window and standalone HTML use the same unmodified Latin, upright
WOFF2 files. Both vary only along the weight axis (`wght`), defaulting to 400.
Use a system fallback for characters outside the Latin subset, including CJK.

| Local file | Fontsource npm archive | File inside archive | Font version | Weight range | License |
| --- | --- | --- | --- | --- | --- |
| `Inter.woff2` | [@fontsource-variable/inter 5.3.2](https://registry.npmjs.org/@fontsource-variable/inter/-/inter-5.3.2.tgz) | `package/files/inter-latin-wght-normal.woff2` | 4.001 (git-66647c0bb) | 100–900 | [Inter-OFL.txt](Inter-OFL.txt) |
| `JetBrainsMono.woff2` | [@fontsource-variable/jetbrains-mono 5.3.1](https://registry.npmjs.org/@fontsource-variable/jetbrains-mono/-/jetbrains-mono-5.3.1.tgz) | `package/files/jetbrains-mono-latin-wght-normal.woff2` | 2.211 | 100–800 | [JetBrainsMono-OFL.txt](JetBrainsMono-OFL.txt) |

Each license is the complete `package/LICENSE` from the corresponding archive
(SIL Open Font License 1.1). Include both copyright notices and licenses when
redistributing the fonts, including when embedding them in standalone HTML.

## SHA-256 of the distributed fonts

```text
7607354f1c7c3affaa83d5efbc70b35528d5f4a9d2976f5537c21a5ffc9caa90  Inter.woff2
18be452724bfdc236c074ca94a249a7f41a86752c7d04ab258ce9ed5651f6a7e  JetBrainsMono.woff2
```
