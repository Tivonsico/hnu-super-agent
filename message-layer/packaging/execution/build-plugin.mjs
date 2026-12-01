import { createRequire } from "node:module"
import { join, resolve, sep } from "node:path"

const [tools, entry, outfile, core, storage] = process.argv.slice(2)
const { build } = createRequire(resolve(tools, "package.json"))("esbuild")
const legacy = "../../execution-layer/exe-part/hnu-execution/src/"

await build({
  entryPoints: [entry], outfile, bundle: true, platform: "node",
  target: "node24", format: "esm", packages: "external", logLevel: "warning",
  plugins: [{
    name: "storage-core-imports",
    setup(builder) {
      builder.onResolve({ filter: /exe-part\/hnu-execution\/src\// }, args => {
        if (args.importer.startsWith(storage + sep) && args.path.startsWith(legacy)) {
          return { path: join(core, "src", args.path.slice(legacy.length)) }
        }
      })
    },
  }],
})
