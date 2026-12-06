const { cpSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } = require('node:fs')
const { dirname, join, relative, resolve } = require('node:path')

/**
 * 把自编译 Electron 的 dist 目录准备成 `.runtime/win-x64`。
 *
 * **启动器的版本必须跟着内核走**（2026-12-05 审计 P1）。
 *
 * `default_app.asar` 是 Electron 的"空应用"启动器：`resources/app` 里没有我们的代码时，
 * 内核会拿它当默认应用跑。自编译 dist 有时不带它（我们只用 `electron.exe <app目录>`），
 * 所以这里会从 npm Electron 包里补一份——**但只能在版本一致时补**。
 *
 * 旧实现无条件拿 `node_modules/electron` 那一份，于是 v45 的内核被塞进 v39 的启动器：
 * 平时看不出问题（我们从不走默认应用路径），可一旦有人双击 `electron.exe`、或者某个
 * 子进程用默认应用起了壳，跑的就是另一代的启动器脚本。现在这条补给线按
 * `scripts/runtime-manifest.json` 的 `kernel.versions.electron` 校验，不一致就失败并要求
 * 显式放行（`BAO_ALLOW_LAUNCHER_MISMATCH=1`），不再静默混用。
 */
const source = process.argv[2]
if (!source || !existsSync(join(source, 'electron.exe'))) {
  throw new Error('用法：npm run runtime:prepare -- <自编译 Electron 的 dist 目录>')
}

const root = resolve(__dirname, '..')
const manifest = JSON.parse(readFileSync(join(root, 'scripts', 'runtime-manifest.json'), 'utf8'))
const expectedElectron = manifest?.kernel?.versions?.electron

/** npm Electron 包里的启动器 + 它自己的版本（用来判断能不能混用）。 */
function npmLauncher() {
  const packageDir = dirname(require.resolve('electron/package.json'))
  const launcher = join(packageDir, 'dist', 'resources', 'default_app.asar')
  if (!existsSync(launcher)) return undefined
  let version
  try {
    version = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')).version
  } catch {
    version = undefined
  }
  return { launcher, version }
}

const launcher = [
  join(source, 'resources/default_app.asar'),
  join(dirname(require.resolve('electron/package.json')), 'dist/resources/default_app.asar')
].find((path) => existsSync(path))
if (!launcher) {
  throw new Error('缺少 Electron 默认启动器。请使用包含 resources/default_app.asar 的自编译 dist，或运行 npx --no install-electron。')
}

const fromSource = launcher === join(source, 'resources/default_app.asar')
if (!fromSource) {
  const npm = npmLauncher()
  if (!expectedElectron) {
    throw new Error('runtime-manifest.json 没有声明 kernel.versions.electron，无法判断启动器是否同版本。')
  }
  if (npm?.version !== expectedElectron && process.env.BAO_ALLOW_LAUNCHER_MISMATCH !== '1') {
    throw new Error(
      `启动器版本与内核清单不一致：npm electron=${String(npm?.version)}，清单=${String(expectedElectron)}。\n` +
      '请在 dist 里带上 resources/default_app.asar，或安装与清单同版本的 electron；\n' +
      '确实要混用（仅限临时排查）时设置 BAO_ALLOW_LAUNCHER_MISMATCH=1。'
    )
  }
}

const runtimeRoot = join(root, '.runtime')
const runtime = join(runtimeRoot, 'win-x64')
if (existsSync(runtime)) {
  throw new Error('本地运行时已准备。更换内核时，请先移走 .runtime/win-x64。')
}

mkdirSync(runtimeRoot, { recursive: true })
const staging = mkdtempSync(join(runtimeRoot, 'stage-'))

try {
  cpSync(source, staging, {
    recursive: true,
    filter(path) {
      const item = relative(source, path).replaceAll('\\', '/')
      return !['resources/app', 'resources/app.asar', 'resources/default_app.asar'].includes(item)
    }
  })
  mkdirSync(join(staging, 'resources'), { recursive: true })
  copyFileSync(launcher, join(staging, 'resources/default_app.asar'))
  renameSync(staging, runtime)
} finally {
  rmSync(staging, { recursive: true, force: true })
}

console.log('本地运行时已准备：', join(runtime, 'electron.exe'))
console.log(`  启动器来源：${fromSource ? '自编译 dist（与内核同源）' : 'npm electron（版本已按清单校验）'}`)
