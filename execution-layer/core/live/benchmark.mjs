// 只从固定提交取测试；被测源码和提示词始终使用当前工作区。
import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdtempDisposableSync, symlinkSync } from "node:fs"
import { resolve } from "node:path"

const base = "efc60172954164e3af6413fea5ce79bc47d908f4"
const ids = "RT-06,RT-09,RT-10,RT-12,WK-01,WK-02,WK-04,WK-11,WK-18,AC-08,ND-04,DSH-07"
const report = process.argv[2] ?? `../执行层提示词测试报告_${new Date().toISOString().replaceAll(":", "-")}_原版复测.html`
if (existsSync(report)) throw new Error(`报告已存在，请换一个文件名：${report}`)
using suite = mkdtempDisposableSync("../.benchmark-")
const input = execFileSync("git", ["archive", base, "--", "test"], { maxBuffer: 10 * 1024 ** 2 })
execFileSync("tar", ["-x", "-C", suite.path], { input })
for (const name of ["src", "prompts", "node_modules"]) symlinkSync(resolve(name), resolve(suite.path, name))
const run = (file, ...args) => spawnSync(process.execPath,
  ["--experimental-strip-types", `${suite.path}/test/${file}.ts`, ...args], { stdio: "inherit" }).status ?? 1
const json = `${suite.path}/result.json`
const status = run("agent-cli", "--live", "--id", ids, "--json", json)
const exported = existsSync(json) ? run("viewer", "--report", json, "--export", report) : 1
process.exitCode = status || exported
