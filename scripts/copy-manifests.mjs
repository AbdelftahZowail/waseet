// Copies waseet.module.json manifests (and any future non-TS module assets)
// from src/adapters/* and src/packs/* into dist/ — tsc only compiles code,
// and the registry scans manifests in the dist tree.
import { cpSync, existsSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("..", import.meta.url))
let copied = 0
for (const kind of ["adapters", "packs"]) {
  const src = join(root, "src", kind)
  if (!existsSync(src)) continue
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const from = join(src, entry.name, "waseet.module.json")
    if (!existsSync(from)) continue
    cpSync(from, join(root, "dist", kind, entry.name, "waseet.module.json"))
    console.log(`manifest → dist/${kind}/${entry.name}/waseet.module.json`)
    copied++
  }
}
console.log(`copy-manifests: ${copied} module manifest(s)`)
