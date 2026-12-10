# 0.5.6 — 判定层对齐加载器

这一版没有新功能。修的全是"看起来能用、结论却是错的"那类问题：没有一个会崩，没有一个会往日志里写错误，它们只是安静地给出错误答案。

## 修：重试循环其实是死代码（0.4.x 起就有）

`atomicWriteFile` 的临时文件名只在循环外生成一次。第一次 `rename` 失败（Windows 上杀软/索引器短暂占用目标文件，正是这段代码存在的理由）之后，临时文件留在原地，于是**第二次尝试必然死在 `writeFileSync(tmp, ..., {flag:'wx'})` 的 `EEXIST`**。

结果：本该 60 ms 后成功的写入永远失败，而且报出的错误是 `EEXIST`——指向目标文件，而不是真正的 `EPERM`。

用真实进程占住目标文件复现过：耗时 385 ms（退避确实跑了），最终抛 `EEXIST`，内容停在旧值。

现在每次尝试独立临时名，失败即清，放弃时抛的是 `rename` 的真实原因。修完后同样的复现是 `EPERM` + 明确指向临时文件 → 目标文件，且不再留 `.tmp-*` 残骸。

## 修：`check --remote` 读两个不存在的字段

- `tier1.declared` —— 实际字段叫 `checked`，所以"声明了支持范围的插件: 0 个"永远打 0
- `f.reason` —— 实际字段叫 `detail`，所以每一行的解释恒为空

两个都不崩，输出看起来像"检查完了，很干净"。渲染逻辑抽到 `lib/remote-report.mjs` 并补测试：原来它在 `bin/guard.mjs` 顶层，一 import 就执行，因此从来测不到。

## 修：版本范围语义与加载器不一致

判据的参照是 `dsh-app-boot` 的 `evaluatePluginCompatibility`，它调用的是：

```js
semver.satisfies(runtimeVersion, range, { includePrerelease: true })
```

原来的 `lib/version.mjs` 三处偏离：

- **预发布被排除**。桌面端当前运行时就是 `0.2.2-rc.5`，按 npm 默认语义 `>=0.2.0` **拒绝**它——于是判出"这次更新会让插件失效"，而加载器根本不会拒绝。这是最容易造成误报的一条。
- **部分版本不认**。`^0.2`、`1.2`、`0.2.x`、`>=0.2` 全部返回 `undefined` → 报成 `unknown-range`。npm 里这是合法常见写法。
- **`engines.dsh` 与多 peer**。加载器规定：写了 `engines.dsh` 就只看它（peer 一律不参与）；没写时**所有** `@deepseek-ai/dsh` 和 `@deepseek-ai/dsh-*` 的 peer 都要满足，不是只看基包。原来只取第一个。

现在三条规则都按源码实现，并新增 `test/semver-parity.mjs`：

- 17 个范围 × 15 个版本的内置基准表，**照抄运行真实 semver 的输出**（手推的那版有三行是错的，正好说明为什么不能手推）；
- 本机有 DSH 安装时，用 profile 里每个真实插件的清单，同时喂给本插件和宿主的 `evaluatePluginCompatibility`，跨 8 个目标版本逐条对拍。当前是 **112 组判定全部一致**。

## 修：快照落盘不原子

`writeState` 用裸 `writeFileSync`。快照是 `restore` 在配置被重置后读的那份底稿，写到一半崩掉就留下截断的 JSON，`readState` 会拒绝——恰好是用户唯一指望的那个文件。改走 `atomicWriteFile`。

## 修：`ghost` 命令不带参数时永远查不到东西

```js
const asarPath = opt('asar', join(installRoot ?? '', 'resources', 'app.asar'))
```

`installRoot` 默认是 `undefined`，于是这条语句拼出的是 `<当前目录>/resources/app.asar`——插件自己目录下的一个从不存在的路径。结果是 `node bin/guard.mjs ghost` 在**任何机器上**都报 `cannot stat`，而这个命令存在的全部意义就是回答"我比的是不是同一个版本"。

现在默认走 `findInstallRoot()`（注册表 / 运行中的可执行文件 / 常见路径），找不到才报错。

## 修：目录形态的安装被判成"归档不可读"

本机就是这种形态：`resources/app.asar` 不存在，代码在 `resources/app/` 里解包放着（开发检出也是这个形状）。`detectGhost` 只认 asar，于是面板和 `support-bundle` 一直显示 `unknown + cannot stat app.asar`。

这不是"查不到"，是"文件本来就不该在"。现在 asar 不存在时回退到统计 `resources/app/` 树里最新的文件时间戳（只扫两层，不遍历 node_modules），并在说明里点明看的是哪一棵树。空目录仍然如实报 `cannot stat`——不能凭空造一个时间戳。

## 改：`files` 不再逐条列 changelog

原来硬编码 10 个 `CHANGELOG-*.md`，每发一版都要手动加一行，漏了 `0.3.6`。改成 glob，顺便补回。

## 改：自己声明 `engines.dsh`

守卫要求别人的插件声明范围，自己没有。加上 `>=0.2.0-rc.1 <0.3.0-0`（上界带 `-0`，否则 `0.3.0-rc.1` 会算进 0.2 线），并在 `test/manifest.mjs` 里断言：声明存在、本机运行时落在范围内、并且拒绝下一个 minor 的预发布。

同处新加一条断言：`version` 必须等于 `dsh.version`。宿主不比较这两个字段，漂移了没人会发现。

## 改：README 补两处

- `cookie` 子命令需要 python，原来完全没提
- 新增「它怎么判兼容」一节，把上面四条规则写清楚

## 验证

`node test/all.mjs` → **42 项通过，1 项未验证**（`installer-fresh`：本机 7-Zip 在 `D:\7-Zip\7z.exe`，但没有「已下载、待安装」的更新包，这条测试需要真实安装包才能跑，属预期跳过）。新增/扩展 4 处测试：`remote-report`、`semver-parity`、`atomic` 的重试路径、`compat` 的加载器三规则。
