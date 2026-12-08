import { createRequire } from "node:module"
import { resolve } from "node:path"

const [tools, entry, outfile] = process.argv.slice(2)
const { build } = createRequire(resolve(tools, "package.json"))("esbuild")

await build({
  entryPoints: [entry], outfile, bundle: true, platform: "node",
  target: "node24", format: "esm", packages: "external", logLevel: "warning",
})
