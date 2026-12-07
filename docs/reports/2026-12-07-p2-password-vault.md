# P2：密码保险库

日期：2026-12-07 · 对应 [P 系列立项 §4](../kickoff/p-series-password.md#4-p2保险库)

> **状态：存储层已交付并通过验收（单测 58 条 + 真 safeStorage 探针 14/14 + 数据层 11 条）。**
> 捕获 → 保存的**用户确认 UI 未做**，所以保险库目前"可调用但无人调用"，见 §7。

## 0. 一句话

用 `safeStorage`（Electron 45 的异步 API）替代老项目自研的 PowerShell+DPAPI 子进程，
把密码条目加密后存进业务 SQLite、把密钥放进独立文件，并把 09-20 事故换来的
**三条铁律**写成了可断言的代码。

## 1. 结构

```
明文
 └─ AES-256-GCM(DEK) ──→ 密文 BLOB ──→ 业务库 password_entries 表（schema v13）
       ↑
  随机 32B DEK
       └─ safeStorage.encryptStringAsync ──→ 独立文件 userData/password-key.json
```

**两层不是冗余**：safeStorage 是"OS 帮我们保管钥匙"，DEK 是"数据用哪把钥匙"。
分开的价值是**换载体时不用重加密全部条目**——只要把 DEK 重新包一次。

## 2. 产物

| 位置 | 内容 |
| --- | --- |
| `app/src/shared/password-vault.ts` | 纯逻辑：密钥状态机、失败二分、去重键、校验、状态文案 |
| `app/tests/unit/password-vault.test.ts` | **31 条单测**（状态机与铁律） |
| `app/src/main/password-vault.ts` | DEK + safeStorage 包装 + AES-GCM + 三条铁律 |
| `app/tests/unit/password-vault-crypto.test.ts` | **27 条集成测试**（真 SQLite + 真文件，假 safeStorage） |
| `app/src/main/db/passwords.ts` | `password_entries` 表与 CRUD（`UNIQUE(host, username)`） |
| `app/src/main/db/store.ts` | 迁移 **v13**（`SCHEMA_VERSION` 12 → 13） |
| `app/src/main/storage.ts` | `vaultDatabase()`：把库交给保险库的**只读访问器** |
| `app/src/main/index.ts` | 启动时创建单例并 `loadKey()`（**只加载、不建库**） |
| `app/scripts/probe-password-vault.cjs` | 真 safeStorage 验收（**14/14**，含跨进程） |

## 3. 三条铁律与对应断言

| 铁律 | 实现 | 断言 |
| --- | --- | --- |
| **读路径零破坏** | `loadKey()` 任何失败都不写、不删、不轮换；`shouldRotateKeyOnReadFailure()` **恒 false** | 「密钥文件损坏时文件内容一字不改」「safeStorage 解不开时文件与条目都不动」 |
| **失败二分** | transient → `retrying` + 有限退避；deterministic → `blocked` | 「后端暂不可用 → retrying」「解不开 → blocked」「retrying 期间不能写」 |
| **唯一销毁路径** | 只有 `rebuild()` 删密钥；调用方必须先用 `confirmsRebuild()` 校验确认词 | 「rebuild 清空条目并删密钥」「clearEntries **不**删密钥」 |

### 3.1 一条刻意的"反例函数"

```ts
export function shouldRotateKeyOnReadFailure(_issue: VaultKeyIssue): boolean {
  return false
}
```

这个函数不做事，存在的唯一目的是把 09-20 那行逻辑变成一个**可被断言的反例**——
任何人想加"解不开就轮换"，会先看到它、看到单测里的全原因遍历。

## 4. 验收结果

### 4.1 真 safeStorage 探针（`probe-password-vault.cjs`）

```
真实 safeStorage 可用                  ✅  backend=unknown
后端不是 basic_text（弱保护）               ✅  unknown
建库成功                               ✅  {"status":"ok","initialized":true}
保存成功                               ✅
明文往返正确（含中文）                        ✅  "S3cret!中文-123"
同账号覆盖（id 不变）                       ✅
覆盖后是新密码                            ✅
不同账号新增                             ✅  count=2
密钥文件在 db 之外                        ✅  …/password-key.json
密钥文件是 version 1 且含 wrappedDek      ✅
密钥文件不含明文密码                        ✅
clearEntries 不删密钥                  ✅
**跨进程**：重启后密钥可恢复                   ✅  "ok"
**跨进程**：旧条目仍可解开                    ✅  {"ok":true,"password":"carol-pass-789"}

结果：PASS  (14/14)
```

### 4.2 单测与数据层

```
npx vitest run tests/unit/password-vault*.test.ts   → 58 passed
npm run test:unit                                    → 39 文件 / 616 条全过
npm run test:data                                    → 11 条全过（含 v1→v13 迁移）
```

## 5. 三个实测发现

### 5.1 safeStorage 的包装密钥绑在 **profile** 上，不只是 OS 用户

探针最初给两个阶段各用一个 `--user-data-dir`，结果第二阶段直接 `blocked`。

**原因**：Chromium 的 OSCrypt 把包装密钥存在 profile 的 `Local State` 里，
再由 DPAPI 保护。**换 profile = 换钥匙**，旧密钥文件必然解不开。

**影响**：这是预期行为（与 Chrome 一致），但有两个直接后果要写进产品约束：

1. 密钥文件与 profile 同生共死——用户换 profile 就是换了保险库；
2. 备份/迁移必须**整个 profile 一起搬**，只搬 `password-key.json` 没有意义。

### 5.2 `getSelectedStorageBackend()` 在 Windows 返回 `'unknown'`

typings 标了 `@platform linux`。Windows 实测返回 `'unknown'`（不抛错）。

因此"弱保护判定"（`backend === 'basic_text'`）在 Windows 上永远不触发——
这是对的（Windows 走 DPAPI，不存在 basic_text）。但代码必须**容错**：
该方法在别的平台/版本可能不存在甚至抛错，所以包了 `readBackend()`。
后端名只用于诊断与弱保护判定，不该让启动失败。

### 5.3 我的失败二分一开始是错的

第一版把「读文件失败」与「JSON 解析失败」合进同一个 catch，都按 `read-failed`（瞬时）处理。

后果：**损坏的密钥文件会一直停在 `retrying`**，用户永远看不到"需要你决策"——
而重试一万次也不可能把坏 JSON 变好。

单测当场抓到（「密钥文件损坏时，文件内容一字不改」断言 `blocked` 却拿到 `retrying`）。
修法是把两个 catch 分开：

- `readFileSync` 抛 → 瞬时（占用/权限/IO），值得退避；
- `JSON.parse` 抛 → 确定性（内容就是坏的），停下等用户。

> 这条正好是三条铁律里「失败二分」的**原型场景**——分错一次，铁律就形同虚设。

## 6. 顺带修掉的两处硬编码

升 schema 12 → 13 时，两个测试因为写死 `12` 而变红，且**报错信息看起来像迁移坏了**
（"库版本应升到当前 schema"）：

| 文件 | 修法 |
| --- | --- |
| `tests/data/session-store.test.cjs` | 从源码正则读 `SCHEMA_VERSION`，不硬编码 |
| `tests/unit/bookmark-store.test.ts` | 改成断言「≥12（只增不减）」+「新库的 `user_version` 等于当前版本」 |

第二个原来是 `expect(SCHEMA_VERSION).toBe(12)`——一个把常量和自己比的同义反复，
既挡不住回退，又每次升版本都误报。

## 7. 未做（P2 的边界）

- **捕获 → 保存的用户确认 UI**：现在保险库"可调用但无人调用"。
  没有 UI 就没有"用户同意存密码"这个动作，而**隐式保存是不可接受的**
  （等于替用户决定了把密码写进磁盘）。
- **保险库管理页**（列出/删除/清空）：属 UI，P3 一并做。
- **`ActivityLeaseOwner` 新增 `password`**：立项 §4.4 提过，但按
  `activity-lease.ts` 的既有纪律「新增枚举值必须同时交付生产者、holder 身份与定向清理」——
  现在填充还没接进应用（没有凭据来源），加进去就是空枚举值。等接线时一起做。
- **P3 的查看门禁**（`CredUIPromptForWindowsCredentials` / PBKDF2）：独立增量。

## 8. 复核

```powershell
cd app
npx vitest run tests/unit/password-vault.test.ts tests/unit/password-vault-crypto.test.ts  # 58 passed
npm run test:data                                                                          # 11 passed（含 v13 迁移）

$env:ELECTRON_EXEC_PATH = 'D:\java_workspace\BaoFlashBrowserNext\app\.runtime\win-x64\electron.exe'
node scripts/probe-password-vault.cjs                                                      # PASS 14/14
```

> 探针会往 `out/main/` 写三个 bundle（`vault-bundle.js` 等）供宿主 require，
> 这是它与 `out/` 唯一的交互，不影响应用产物。
