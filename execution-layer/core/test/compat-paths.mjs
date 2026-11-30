import { registerHooks } from "node:module"

const storageSources = new URL("../../../storage-layer/src/", import.meta.url).href
const oldPath = "../../execution-layer/exe-part/hnu-execution/src/"
const coreSources = new URL("../src/", import.meta.url)

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.startsWith(storageSources) && specifier.startsWith(oldPath)) {
      return nextResolve(new URL(specifier.slice(oldPath.length), coreSources).href, context)
    }
    return nextResolve(specifier, context)
  },
})
