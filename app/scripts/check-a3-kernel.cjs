const { spawnSync } = require('node:child_process')
const { resolve } = require('node:path')

const cwd = resolve(__dirname, '..')
const env = {
  ...process.env,
  ELECTRON_EXEC_PATH: process.env.ELECTRON_EXEC_PATH || resolve(cwd, '.runtime/win-x64/electron.exe'),
  BAO_SMOKE_HIDDEN: '1',
  BAO_A3_KERNEL_REGRESSION: '1'
}

for (const args of [
  ['scripts/build.cjs'],
  ['--test', '--test-concurrency=1', 'tests/smoke/a3-page-map.test.cjs', 'tests/smoke/a3-observation.test.cjs']
]) {
  const result = spawnSync(process.execPath, args, { cwd, env, stdio: 'inherit' })
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status ?? 1)
}
