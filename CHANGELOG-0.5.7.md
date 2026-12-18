# 0.5.7 — 兼容声明放行 0.3 线

0.5.6 在 npm 上已经发布，但它的 `engines.dsh` 把当前的 0.3 运行时挡在了门外。

## 根因

0.5.6 的声明是：

```
engines.dsh: >=0.2.0-rc.1 <0.3.0-0
```

上界带 `-0` 的写法是为了把下一个 minor 的预发布也排除掉。但 SemVer 里
同号预发布排在正式版前面，`0.3.0-0` 是 0.3.0 这一线里最小的一枚；当前
运行的 `0.3.0-rc.2` 比它大，所以被 `<0.3.0-0` 挡在外面。这不是只拒绝
0.3 正式版，而是把整个 0.3 线的预发布一起拒掉了。

拿宿主的 `evaluatePluginCompatibility`（`dsh-app-boot`，运行时
`0.3.0-rc.2`）实测，旧声明返回：

```json
{
  "name": "dsh-update-guard",
  "version": "0.5.6",
  "runtimeVersion": "0.3.0-rc.2",
  "requirements": { "engines.dsh": ">=0.2.0-rc.1 <0.3.0-0" },
  "exempted": false
}
```

即加载器判为 `incompatible-version`，插件不会挂载。

## 改

`engines.dsh` 改为：

```
>=0.2.0-rc.1 <0.4.0-0
```

- 下界不动：0.2.0-rc.1 起仍声明支持。
- 上界抬到下一个 minor（0.4）的第一枚预发布之前，0.3 线的 rc 和正式版都放行。
- 预发布仍参与比较（宿主传 `includePrerelease: true`），所以 0.3.0-rc.2
  在范围内，0.4.0-0 与 0.4.0-alpha.1 在范围外。

同一宿主函数对新声明的判定是 `undefined`（兼容）。逐版本结果：

| 版本 | 判定 |
|---|---|
| `0.2.0-rc.0` | 拒绝 |
| `0.2.0-rc.1` | 接受 |
| `0.2.2-rc.5` | 接受 |
| `0.3.0-rc.2`（本机运行时） | 接受 |
| `0.3.0` / `0.3.9` | 接受 |
| `0.4.0-0` / `0.4.0-alpha.1` | 拒绝 |

## 测试同步

`test/manifest.mjs` 原来只断言「拒绝下一个 minor 的预发布」，写死的是
`0.3.0-0`。声明上界抬到 0.4 后这条断言自己成了旧闻：它要求拒绝加载器
已经接受的版本，套件报 `1 FAILURE(S)`。

现在改为钉住声明的两头，并保留本机运行时的动态断言：

- 接受下界 `0.2.0-rc.1`，拒绝低于下界的 `0.2.0-rc.0`
- 接受 0.3 线的预发布 `0.3.0-rc.2` 与正式版 `0.3.9`
- 拒绝下一个 minor 的预发布 `0.4.0-0`

`version` 与 `dsh.version` 同步升到 `0.5.7`。npm 上 `0.5.6` 的清单已经
定型，修复随 `0.5.7` 发布；市场卡片读取的是已发布的清单，发版前仍会
显示 0.5.6 的旧范围。

## 随版：打包形态下的 asar 读取

`lib/asar.mjs` 原来直接用 `node:fs` 读安装归档。Electron 给 `node:fs`
打了补丁：路径里带 `.asar` 时按归档内虚拟路径解析，结果打开归档自身反而
失败。现在优先用 Electron 的 `original-fs`（未打补丁的原始绑定）读归档
头、目录 JSON 和条目，并新增 `rawStatSync`；普通 Node 下没有这个模块，
自动退回 `node:fs`，行为与以前一致。

`lib/ghost.mjs` 的 `detectGhost` 同步改用 `rawStatSync` 取归档的 mtime，
不再经 Electron 的虚拟文件系统判断归档是否比宿主进程新。目录形态的回退
逻辑没动。普通 Node 下的读取、越界与回退路径由 `asar-safety.mjs`、
`ghost.mjs` 覆盖。

## 文档对齐

- 中英文 README 的运行要求统一为 Node.js 20+，与 `engines.node` 的
  `>=20.0.0` 和 CI 的 Node 22 一致。
- 「预发布参与比较」一节的例子换成当前的 `0.3.0-rc.2`，不再把
  `0.2.2-rc.5` 说成桌面端当前运行时。

## 合入社区 PR（作者：xiaobaifly7）

发版前扫了一遍仓库里挂着的两个 open PR，都基于同一个 `main`、改动文件零重叠、
各自带了回归测试，一并合入 0.5.7。

### PR #2：按 `DSH_HOME` 找 loader 实际启动的 profile

`defaultProfileDir()` 原来只看 `DSH_PROFILE_DIR`，再退回 `~/.dsh/profiles/<name>`。
loader 用 `$DSH_HOME/profiles/<name>` 启动 profile；当 `DSH_HOME` 被重定向而用户
目录没变时（便携安装、隔离环境），守卫会分析、锁定、恢复一份并没有在跑的
profile。现在顺序是：显式 `DSH_PROFILE_DIR` → `$DSH_HOME/profiles/<profile>`（目录
确实存在才算）→ `~/.dsh/profiles/<profile>`，没设 `DSH_HOME` 的机器行为不变。
新增 `test/profile-dir.mjs`，四条路径都覆盖。

### PR #1：设置面板改在 worker 线程构建

0.5.2 把分析搬进了 worker，但面板的 `panelFor()` 还在宿主线程上同步跑：扫全部
插件源码 + 查宿主进程启动时间，65 个插件的 profile 上一次刷新请求占用调用线程
约 1.1 秒。现在 `analysis-worker.mjs` 接受 `task: 'panel'`，`index.js` 的
`runInWorker()` 分析、面板共用，路由 `await` provider 的 Promise（拒绝时照旧 500
带原因），`panel.mjs` 的缓存写入改走 `atomicWriteFile`——启动预热与面板请求可能
落在不同 worker 上，不能再互相写出半截文件。预热失败也会记日志，不再静默吞掉。
新增用例在 `test/analysis-worker.mjs` [4] 与 `test/routes.mjs` [8b]。

合入后全套：**44 项通过，无失败、无跳过**。
