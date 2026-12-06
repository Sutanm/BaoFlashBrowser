const { spawnSync } = require('node:child_process')
const { existsSync } = require('node:fs')
const { resolve } = require('node:path')

/**
 * 「这份运行时到底是什么版本」的**唯一**读法（2026-12-05 审计 P1）。
 *
 * 为什么不能只信 `scripts/runtime-manifest.json`：清单是**人写的**期望值，而 156 这一轮
 * 真实发生过「清单/启动器/成品断言三处各说一套」（公开包实测 E45.6.1 / Chromium
 * 156.0.8078.129，成品断言却还锁在 39.8.10 / 142）。清单只能当**期望**，实际值必须从
 * 二进制里读出来，两者比对才算校验。
 *
 * 读法与成品应用读的**完全同源**：`preload/index.ts` 的 `window.baoRuntime` 也是
 * `process.versions.electron` / `process.versions.chrome`。所以这里用
 * `ELECTRON_RUN_AS_NODE=1 electron.exe -p …` 让那份二进制自己报版本——不是解析 PE 版本
 * 资源（那只给 `45.6.1.0`，Chromium 版本根本不在里面），也不是读 `version` 文件
 * （自编译 dist 通常没有它）。
 *
 * 失败语义：**探测失败就返回 `undefined`**，调用方决定是失败还是放行。发布门禁应当失败
 * （一个"读不出版本"的二进制不该被当成"版本对得上"）。
 */
function probeRuntimeVersions(execPath, options = {}) {
  const executable = resolve(execPath)
  if (!existsSync(executable)) return { error: `运行时不存在：${executable}` }
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
  // 继承来的 RUN_AS_NODE 是我们自己要的；把自动化开关清掉，别让被测二进制按冒烟模式起。
  delete env.BAO_SMOKE_HIDDEN
  delete env.BAO_SMOKE_BACKGROUND
  const timeout = Number(options.timeoutMs ?? 20_000)
  const result = spawnSync(executable, ['-p', 'JSON.stringify(process.versions)'], {
    env,
    encoding: 'utf8',
    timeout,
    windowsHide: true
  })
  if (result.error) return { error: `探测运行时版本失败：${result.error.message}` }
  if (result.status !== 0) {
    return { error: `探测运行时版本失败（退出码 ${result.status}）：${(result.stderr ?? '').trim().slice(0, 400)}` }
  }
  let parsed
  try {
    parsed = JSON.parse(String(result.stdout).trim().split('\n').pop() ?? '')
  } catch {
    return { error: `探测运行时版本的输出无法解析：${String(result.stdout).slice(0, 200)}` }
  }
  const electron = typeof parsed.electron === 'string' ? parsed.electron : undefined
  const chromium = typeof parsed.chrome === 'string' ? parsed.chrome : undefined
  if (!electron || !chromium) return { error: '运行时没有报出 electron / chrome 版本' }
  return { electron, chromium, executable, node: parsed.node }
}

/**
 * 比对"实际版本"与"清单期望版本"。
 *
 * @returns {{ok: boolean, problems: string[], actual?: {electron: string, chromium: string}}}
 */
function compareWithManifest(execPath, manifest) {
  const expected = manifest?.kernel?.versions
  const probe = probeRuntimeVersions(execPath)
  if (probe.error) return { ok: false, problems: [probe.error] }
  const problems = []
  if (!expected || typeof expected !== 'object') {
    problems.push('运行时清单没有 kernel.versions：无法校验版本来源')
  } else {
    if (probe.electron !== expected.electron) {
      problems.push(`Electron 版本不符：实际 ${probe.electron}，清单 ${String(expected.electron)}`)
    }
    if (probe.chromium !== expected.chromium) {
      problems.push(`Chromium 版本不符：实际 ${probe.chromium}，清单 ${String(expected.chromium)}`)
    }
  }
  return { ok: problems.length === 0, problems, actual: { electron: probe.electron, chromium: probe.chromium } }
}

module.exports = { probeRuntimeVersions, compareWithManifest }
