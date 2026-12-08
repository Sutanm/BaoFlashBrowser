const { spawnSync } = require('node:child_process')
const { existsSync, readFileSync, writeFileSync, mkdirSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')

/**
 * Authenticode 校验（发布门禁用）。
 *
 * 旧实现只看 PE 的**证书表大小 > 0**，把「有签名块」当成「签名有效」——审计已经用系统检查
 * 证明那不等于签名有效（本轮公开包实际是 `NotSigned`）。
 *
 * 这里做真正的校验，按可靠性依次尝试：
 * 1. `signtool verify /pa`（Windows SDK，最权威，能验证整链与时间戳）；
 * 2. PowerShell `Get-AuthenticodeSignature`（系统自带，能给出 Valid / NotSigned / HashMismatch）；
 * 3. 两者都不可用时，只报告「有证书表但无法验证」——此时**不得**据此移除发布阻断项。
 */

/** 只判断 PE 里有没有证书表（无验证含义，用于诊断输出）。 */
function hasCertificateTable(exe) {
  let buffer
  try {
    buffer = readFileSync(exe)
  } catch {
    return false
  }
  if (buffer.length < 0x40) return false
  const peOffset = buffer.readUInt32LE(0x3c)
  if (peOffset + 0x18 > buffer.length) return false
  if (buffer.readUInt32LE(peOffset) !== 0x00004550) return false
  const optionalHeader = peOffset + 0x18
  const magic = buffer.readUInt16LE(optionalHeader)
  const directoriesOffset = optionalHeader + (magic === 0x20b ? 112 : 96)
  if (directoriesOffset + 8 * 5 > buffer.length) return false
  return buffer.readUInt32LE(directoriesOffset + 8 * 4 + 4) > 0
}

function findSigntool() {
  if (process.platform !== 'win32') return undefined
  const found = spawnSync('where.exe', ['signtool.exe'], { encoding: 'utf8', windowsHide: true })
  if (found.status === 0) {
    const first = String(found.stdout).split(/\r?\n/).map((line) => line.trim()).find(Boolean)
    if (first && existsSync(first)) return first
  }
  const kits = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)'
  const base = join(kits, 'Windows Kits', '10', 'bin')
  if (!existsSync(base)) return undefined
  for (const version of ['10.0.26100.0', '10.0.22621.0', '10.0.19041.0']) {
    for (const arch of ['x64', 'x86']) {
      const candidate = join(base, version, arch, 'signtool.exe')
      if (existsSync(candidate)) return candidate
    }
  }
  return undefined
}

function viaSigntool(exe) {
  const signtool = findSigntool()
  if (!signtool) return undefined
  const result = spawnSync(signtool, ['verify', '/pa', '/v', exe], { encoding: 'utf8', windowsHide: true })
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`
  const signer = /Issued to:\s*(.+)/.exec(output)?.[1]?.trim()
  const noSignature = /No signature found|没有签名/i.test(output)
  const status = result.status === 0 ? 'Valid' : noSignature ? 'NotSigned' : 'Invalid'
  return { tool: 'signtool', verified: status === 'Valid', status, signer, output }
}

function viaPowerShell(exe) {
  if (process.platform !== 'win32') return undefined
  const powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  if (!existsSync(powershell)) return undefined
  const quoted = exe.replace(/'/g, "''")
  const script = [
    `$s = Get-AuthenticodeSignature -FilePath '${quoted}';`,
    `Write-Output ("STATUS=" + $s.Status);`,
    `Write-Output ("SIGNER=" + ($s.SignerCertificate.Subject -replace "\r|\n", ' '))`
  ].join(' ')
  const result = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true })
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`
  const status = /STATUS=(\w+)/.exec(output)?.[1]
  if (!status) return undefined
  const signer = /SIGNER=(.*)/.exec(output)?.[1]?.trim()
  return { tool: 'powershell', verified: status === 'Valid', status, signer: signer || undefined, output }
}

function verifyAuthenticode(exe) {
  const hasTable = hasCertificateTable(exe)
  const attempt = viaSigntool(exe) ?? viaPowerShell(exe)
  if (!attempt) {
    return {
      signed: hasTable,
      verified: false,
      status: hasTable ? 'certificate-table-only (unverified)' : 'not-signed',
      tool: 'none'
    }
  }
  return {
    signed: attempt.status !== 'NotSigned',
    verified: attempt.verified,
    status: attempt.status,
    signer: attempt.signer,
    tool: attempt.tool,
    hasCertificateTable: hasTable
  }
}

/**
 * 把 `CSC_LINK` / `WIN_CSC_LINK` 折算成本地证书文件。
 *
 * electron-builder 允许这个变量是**文件路径**，也允许直接放**base64 编码的证书**；
 * 只处理这两种（URL 之类交给 electron-builder 自己，这里明确失败而不是猜）。
 *
 * `temporary` 为真表示文件是本次解出来的**私钥**，用完必须删除。
 */
function certificateFile() {
  const link = process.env.WIN_CSC_LINK || process.env.CSC_LINK
  if (!link) return undefined
  if (existsSync(link)) return { path: link, temporary: false }
  if (!/^[A-Za-z0-9+/=\s]+$/.test(link)) return undefined
  try {
    const dir = join(tmpdir(), 'bao-csc')
    mkdirSync(dir, { recursive: true })
    const path = join(dir, 'certificate.pfx')
    writeFileSync(path, Buffer.from(link, 'base64'))
    return { path, temporary: true }
  } catch {
    return undefined
  }
}

/**
 * 给**单个文件**做 Authenticode 签名（2026-12-08 审计 P2）。
 *
 * 为什么需要它：`electron-builder` 的 `signExecutable` 只签主 exe，而产物里的
 * `view_gate_win.node`（Windows Hello 原生模块）是另一个原生二进制，默认不会被签。
 * 公开包门禁现在要求它也通过验证，所以提供证书时 `pack-win.cjs` 用同一份证书补签。
 *
 * 时间戳只在显式提供 `CSC_TIMESTAMP_URL` 时才请求：离线构建不该因为连不上
 * 戳服务器而失败；没有时间戳的签名仍然能通过 `signtool verify /pa`。
 */
function signAuthenticode(file) {
  if (process.platform !== 'win32') return { ok: false, reason: 'not-windows' }
  const signtool = findSigntool()
  if (!signtool) return { ok: false, reason: 'no-signtool' }
  const certificate = certificateFile()
  if (!certificate) return { ok: false, reason: 'no-certificate' }
  try {
    const args = ['sign', '/fd', 'sha256', '/f', certificate.path]
    const password = process.env.WIN_CSC_KEY_PASSWORD || process.env.CSC_KEY_PASSWORD
    if (password) args.push('/p', password)
    const timestamp = process.env.CSC_TIMESTAMP_URL
    if (timestamp) args.push('/tr', timestamp, '/td', 'sha256')
    args.push(file)
    const result = spawnSync(signtool, args, { encoding: 'utf8', windowsHide: true })
    if (result.status !== 0) {
      return {
        ok: false,
        reason: 'signtool-failed',
        output: `${result.stdout ?? ''}${result.stderr ?? ''}`.trim()
      }
    }
    return { ok: true }
  } finally {
    // base64 解出来的临时私钥不留在磁盘上（失败时同样删除）。
    if (certificate.temporary) rmSync(certificate.path, { force: true })
  }
}

module.exports = { hasCertificateTable, verifyAuthenticode, signAuthenticode }
