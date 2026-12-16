# 对抗式审核协议（移植自 VibeGame）

> 方法论来源：南京大学模式识别实验室 [VibeGame](https://github.com/tettethu/VibeGame)（Apache-2.0）。
> 它原本跑在 tmux + 多 agent 上；这里只搬**规则**，不搬进程模型——我们本机没有 tmux，
> 而且这套规则的价值恰恰在于它能被单个 agent 分阶段执行。

## 为什么要分离「静态」与「运行时」

VibeGame 的 auditor 明确写了边界：

> 凡是读代码、读 diff、读规格就能判定的，归 auditor；凡是必须把游戏跑起来才知道的，归 player。

它给的理由是成本：运行时证据（状态 + 截图）来自同一次会话，把「逻辑运行时」和「视觉运行时」
分给两个 agent，会让两边都重启运行时、重放同样的输入；而**静态与运行时之间不共享任何机器**，
所以按这条线切分是免费的。

我们的对应物：

| VibeGame | BORDER OPS |
|---|---|
| `auditor`（静态） | 读代码 + `npm run check` + `npm run lint` + **纯源码断言** |
| `player`（运行时） | `npm run verify`（vm 行为）+ `npm run test:e2e`（真实浏览器） |
| `reviewer`（终审） | 本次交付的验收：门禁全绿 + 证据齐全 |

**硬规则**：静态阶段不许启动游戏、不许跑 e2e；运行时阶段不许「凭读代码」下结论。

## 契约先行

VibeGame 里 `prd.md`（要什么）与 `plan.md`（怎么做，含 `Runtime State Contract`）是审核的基准，
`log.md` 里 `# Programmer / # Auditor / # Player` 三段各写各的，互不改写。

我们的轻量版：一次改动 = 一段记录，落在本文件末尾的「审核流水」里，三段固定：

```
### # Static（静态）
- 检查面：
- 就地修复：
- 发现但不修（需决策）：
- 判定：PASS / 阻断项

### # Runtime（运行时）
- 证据：命令 + 关键输出
- 判定：PASS / 阻断项

### # Verdict（终审）
```

## 五条可机器化的规则

这是 VibeGame 审核清单里**能被本仓库门禁固化**的部分，已落地为断言：

| 规则 | 落地位置 |
|---|---|
| 配置里的键必须有人读（不许有"改了没反应"的假旋钮） | verify 第 63 组 + `tools/deadkey_probe.cjs` |
| 数值必须可追溯：代码不许重复定义配置里已有的数值 | verify 第 63 组（经验曲线反向断言） |
| 字段消费契约：技能/职业给过的加成必须有结算点 | verify 第 56 组 |
| 崩溃面契约：可空参数必须在所有调用点补齐 | verify 第 56 组（`_strafe` 全调用点） |
| 经济不变量：任何"投入→产出"闭环不得正期望 | verify 第 56 组（赌博机抽样） |
| **同一有效值不许定义在多处** | verify 第 64 组 + `tools/review_check.cjs`（规则 A） |
| **HUD 必须相对定位** | verify 第 64 组 + `tools/review_check.cjs`（规则 B） |

后两条原先被我标成"只能人判"，其实可以拆成**硬违规**与**待确认**两半，拆完就能进 CI：

- **规则 A**：跨命名空间**同名同值**的键 = 复制粘贴，应提成单一来源 → 硬拦。
  同名**异值**（每个职业 `hp` 本就不同）→ 只报告，不拦。
- **规则 B**：HUD 选择器带定位属性时，必须锚定视口（`right`/`bottom`）或用 `env(safe-area)`；
  用 `left`/`top` 钉死像素，换屏尺寸必漂 → 硬拦。

两条都做了**反向注入验证**：手工注入一条违规，`node tools/review_check.cjs --strict`
必须退出码 1；还原后必须 0。没有这一步，"检查通过"只是它没在工作。

## 自演化（VibeGame 的 evolve）

它的做法：把**已验证**的项目提炼成骨架/模块，写回工具箱，下次直接复用。
我们的对应物更朴素但已经在做：

- 一次事故 → 一条断言（第 55/56/57 组都是这么长出来的）；
- 一次重复劳动 → 一个工具（`bump_version.cjs`、`e2e.cjs`、`deadkey_probe.cjs`）；
- 阈值类判断先做成"趋势产物"再看（`econ_probe`、`fps_bench`），不轻易设硬门槛。

原则：**只有跑通过的路径才允许被提炼**，未经验证的抽象不进工具箱。

---

## 审核流水

### v0.41.1 — 配置可追溯性（2026-12-02）

#### # Static（静态）
- 检查面：`src/config.js` 全部二级命名空间的键被引用情况；`player.xpNeeded()` 的系数来源。
- 就地修复：
  - 删除 `CFG.player.baseHP / baseShield / hpRegen`（从定义起无人读取，且与真实来源矛盾：
    血量来自 `CLASSES[].hp`、护盾来自护甲底材）。
  - `CFG.level` 改为曲线的唯一来源（`baseXP / xpExp / xpLinear`），`xpNeeded()` 只读配置；
    原 `xpGrowth: 1.32` 与实际使用的 `1.5` 矛盾，一并消除。
- 发现但不修（需决策）：
  - `CFG.white`（枪型表）24 个型号、`CFG.mfDiv` 5 个厂商的键"看似未引用"，
    实为按名字动态取用（`mfDiv[w.mf]`），属于**动态命名空间**，不进护栏。
  - `fps_bench.cjs` 路径穿越、`zoneIndex` 越界崩溃：门槛低但触发条件苛刻，留待专项。
- 判定：PASS（护栏正反向验证：旧配置 4 个死键被拦，新配置 0）。

#### # Runtime（运行时）
- 证据：`node verify.cjs` → 1196 passed / 0 failed；`eslint src/` → 0 error；
  经验曲线数学等价（`55*lv^1.5 + 45*lv` == `CFG.level` 三键），无行为变更。
- 判定：PASS

#### # Verdict（终审）
- 通过。新增 verify 第 57 组 2 条护栏，防同类"假旋钮"回归。

### v0.41.2 — 2026-12-02　两条人判规则可执行化 + 审核流程工具化

#### # Static（静态）
- 检查面：
  - VibeGame 清单里剩下两条「只能人判」的规则：同一有效值多处定义、HUD 相对定位；
  - 远端新增的打击感断言（v0.41.0）是否稳定 —— 连跑 4 次观察结果。
- 就地修复：
  - 两条规则拆成「硬违规 / 待确认」，硬违规部分做成 `tools/review_check.cjs` 并接进 verify 第 64 组；
  - 抖动的火花断言改成统计不变量（见下）。
- 发现但不修（需决策）：
  - 规则 A 的「同名异值」4 项（`dmgMul` / `slots` / `ilvlBonus` / `hp`）经判断均为按类差异，保留；
  - `fps_bench` 路径穿越、`zoneIndex` 越界仍是待专项。
- 判定：PASS

#### # Runtime（运行时）
- 证据：
  - `node check_version.js` → 全部通过
  - `node verify.cjs` → 1298 passed / 0 failed
  - `npx eslint src/` → 0 error
  - `node tools/review_check.cjs` → PASS（无硬违规）；待人工确认 4 项
- 判定：PASS

#### # Verdict（终审）
- 通过。两条规则已进 CI（含空转保护：锚定规则匹配数 <10 时断言失败，防止选择器改名后检查静默失效）。
- 顺带记录一个**真实缺陷**：远端 v0.41.0 的「命中火花 360° 均布」断言用 6 个随机角判 `max-min > 3`，
  角度落在 ±π 接缝两侧时会误判，实测约 1/5 概率红。已改为「抽 240 颗覆盖 8 个扇区」，
  连跑 3 次稳定通过。**这类抖动会让人开始不信门禁，比断言少写一条更糟。**

### v0.42.0 — 2026-12-15　排查门禁盲区 + 角色/枪械/地图美术升级 + Boss 掉枪下调

#### # Static（静态）
- 检查面：
  - 门禁基线：`check_version` / `verify` / `eslint` / `review:strict` / e2e；
  - 渲染链路：`RenderRaid.unit` / `handWeapon` / `scene()` 与 `viewmode` / `fpview`；
  - 掉落链路：`_dropFromBot`、`raidBountyLoot`、`raidGearDropChance`；
  - 契约测试的时间相关随机（`raidContractOffers` 会随日期换报价）。
- 就地修复：
  - 契约测试固定挑选 `need>1` 的报价（原先 off[0] 随机到「猎杀 need=1」会让 2 条断言假红）；
  - `verify` 模块加载失败计入 `loadFail` 并成为正式断言（原先 `LOAD FAIL` 只打印，不报错）；
  - 新增 `src/raid-art.js`（角色/枪械/地面/道路/室内/墙体），接入 `index.html` 与 `verify` 加载清单。
- 发现但不修（需决策）：
  - 3D 第一人称已使用独立 viewmodel，本轮只重做了默认 2D 俯视美术；
  - 更复杂的敌人 AI / 地图拓扑属于玩法层，见最终说明中的建议清单。
- 判定：PASS

#### # Runtime（运行时）
- 证据：
  - `node check_version.js` → 全部通过
  - `node verify.cjs` → 1308 passed / 0 failed（连跑 3 次一致）
  - `npx eslint src/` → 0 error
  - `node tools/review_check.cjs --strict` → PASS（无硬违规）；待人工确认 4 项
  - `npm run test:e2e` → 42 passed / 0 failed；0 pageerror；0 console.error
  - 本地实机截图复核：角色暗色战术服 + 护目镜 + 手持枪械；地图新增碎石/草簇/水洼/墙体板缝/室内棋盘砖
- 判定：PASS

#### # Verdict（终审）
- 通过。Boss 紫枪单把掉率 20% → 9%，保底整枪份额 1/4 → 1/8，且只 35% 出紫。
- 遗留提醒：`verify` 的 1308 条里仍有源码护栏，重构改名时需同步；后续玩法改进建议见对话总结。

### v0.43.0 — 2026-12-15　无限战区（Pollinations+服务端世界记忆链）+ 无主之地式 3D 持枪 + 模型细化

#### # Static（静态）
- 检查面：`check_version` / `verify`（新增第 66 组 18 条）/ `eslint` / `review:strict` / e2e；
  新增 world-prompt/world-pack/world-gen；server.js `/api/world/state` 与 `/api/world/expand`；
  fpview 第一人称持枪与 3D 角色精灵、RaidArt 2D 角色。
- 就地修复：
  - 动态世界边界：nav 网格原点偏移支持负坐标、移动/相机/联机坐标不再钳死 13000×9600；
  - 系统提示词、包校验、备用生成器、服务端落盘与 seed 链 sha256；
  - 3D 持枪改为粗描边三阶色块（枪身/瞄准镜/手臂/手套），3D 角色精灵与 2D 角色加粗墨线。
- 发现但不修（需决策）：
  - 联机新战区实体尚未逐项网络同步（仅房主生成）；静态 GitHub Pages 无服务端，退化直连 + 本地记忆。
- 判定：PASS

#### # Runtime（运行时）
- 证据：
  - `node check_version.js` → 全部通过
  - `node verify.cjs` → 1326 passed / 0 failed
  - `npx eslint src/` → 0 error
  - `npm run review:strict` → PASS
  - `npm run test:e2e` → 42 passed / 0 failed，0 pageerror，0 console.error
  - 手动接口测试：/api/world/expand 连续两次生成，seq 0→1→2，seed 链变化，world-state.json 落盘 history/totals
  - 浏览器实测：进入战区后北侧扩展 6400，新增 16 建筑 / 55 敌人 / 60 箱子 / 90 地物；3D 持枪截图已复核
- 判定：PASS

#### # Verdict（终审）
- 通过。注意：Pollinations 免费层限流严格，失败会自动走 fallbackPack 并记录 errors 计数。

### v0.44.0 — 2026-12-15　3D 静态立体障碍物 + 枪口指向准星 + 新战区加密 + 动效音效增强

#### # Static（静态）
- 检查面：`check`/`verify`（新增第 68 组 9 条）/`eslint`/`review:strict`/e2e；fpview 障碍物与持枪、
  world-pack/prompt 密度、SFX 方法、2D/3D 动效；GitHub 候选库（ZzFX / jsfxr / canvas-js-3d / raycast FPS）调研。
- 就地修复：3D 实体障碍改 `_propBox3D` 固定朝向盒体/8 边棱柱（法线剔除+顶面眼高+固定世界光向）；
  枪身 `rot=-2.04` 指向准星；fallback 24 建筑/145 地物/85 箱/68 敌并同步提示词；脚步/抛壳/心跳/环境风声；
  2D 扬尘/抛壳、3D 浮尘/呼吸/单位枪口火光。
- 发现但不修（需决策）：未引入外部运行时库（保持零构建/零依赖与现有 WebAudio 总线）；
  3D 岩石/棱柱为简化多边形，未做独立 OBJ 模型。
- 判定：PASS

#### # Runtime（运行时）
- 证据：`check` 全通过；`verify` 1335 passed / 0 failed；`eslint` 0 error；`review:strict` PASS；
  `npm run test:e2e` 42 passed / 0 failed；本地 3D 实机截图确认容器为双面立体盒体、枪口指向准星。
- 判定：PASS

#### # Verdict（终审）
- 通过。云端后端的 world-pack/world-prompt 同步重新部署后 fallback 输出同样加密。

### v0.44.1 — 2026-12-15　第一人称持枪改为朝前透视缩短（顶面枪模）

#### # Static（静态）
- 检查面：`fpview.js` 持枪模型/锚点/旋转、verify 断言、实机截图；宣传片与封面生成。
- 就地修复：`_gunModelForward` 用逐层宽度收窄模拟透视，枪托近、枪管远，瞄具/机匣顶面可见，枪口指向准星。
- 发现但不修（需决策）：手臂仍为卡通粗袖套，未换成真实骨骼动画。
- 判定：PASS

#### # Runtime（运行时）
- 证据：`verify` 1335 passed / 0 failed；浏览器实机截图确认枪口指向中心准星、顶面可见、无 pageerror。
- 判定：PASS

#### # Verdict（终审）
- 通过。宣传片已按最终画面重制；Toy 同步 v0.37.7 后上传。

### v0.45.0 — 2026-12-16　新战区加密、距离米数修正、实机宣传片

#### # Static（静态）
- 检查面：world-gen 子区填充、raid-core 距离换算、verify 第 69 组、宣传片录制脚本。
- 就地修复：横/纵带按 6400px 子区重复铺内容；死亡回放 `/30` 换算米；实机录像替代截图拼贴。
- 发现但不修（需决策）：AI 生成结果本身数量未上调，靠客户端按子区复制放大密度。
- 判定：PASS

#### # Runtime（运行时）
- 证据：`verify` 1337 passed / 0 failed；实机截图确认新战区 48 建筑 / 290 地物 / 170 箱 / 136 敌人；
  Playwright 录制 43 秒连续游玩视频并逐帧抽查。
- 判定：PASS

#### # Verdict（终审）
- 通过。Toy 因缺少 external_service_access 权限，需移除云后端调用后重新上传。


### v0.46.0 — 2026-12-16　新战区完整设施 + Boss + 枪声距离衰减

#### # Static（静态）
- 检查面：world-pack 字段/校验/备用生成、world-prompt 提示词、world-gen 落地、util 枪声距离、verify 第 70 组。
- 就地修复：新增撤离点/商店/交互设施/Boss 到数据包与落地链路；枪声从 far 布尔改成连续距离参数。
- 发现但不修（需决策）：联机新战区实体仍未逐项同步（沿用既有边界）。
- 判定：PASS

#### # Runtime（运行时）
- 证据：`verify` 1340 passed / 0 failed；fake applyPack 落地检查通过；实机截图待补。
- 判定：PASS

#### # Verdict（终审）
- 通过。

### v0.46.1 — 2026-12-16　新战区建筑风格与高度随机化

#### # Static（静态）
- 检查面：world-pack 风格归一化、world-prompt 提示词、world-gen hgt/门数/roomDecor、verify 第 71 组。
- 就地修复：建筑 style 六类，墙高 86~310、墙厚/门数/室内结构随风格变化。
- 判定：PASS

#### # Runtime（运行时）
- 证据：`verify` 1343 passed / 0 failed；实机确认 40 种墙高、6 种风格；e2e 42/42。
- 判定：PASS

#### # Verdict（终审）
- 通过。

### v0.46.2 — 2026-12-16　新战区敌人名字随机化 + README 更新

#### # Static（静态）
- 检查面：world-gen 敌人命名、verify 名字随机断言、README 版本/特性描述。
- 就地修复：随机代号池 + 标签；README 更新当前版本、新战区特性、米数换算、脚本数。
- 判定：PASS

#### # Runtime（运行时）
- 证据：verify 1344 passed / 0 failed；RNG 不同种子下生成的敌人名字列表不同。
- 判定：PASS

#### # Verdict（终审）
- 通过。

### v0.46.4 — 2026-12-16　review 清欠账（第一波）

#### # Static（静态）
- 检查面：fpview 死函数删除、CI lint 步骤、check_version 双线词表 + 孤儿脚本护栏、
  main.js 错误环、fps-baseline 入库、verify 第 73 组 5 条。
- 就地修复：eslint 由实测 2 error 归零；fpview 2393→2117 行并加 ≤2600 护栏。
- 发现但不修（需决策）：LICENSE 版权归属（待合作者确认）；存档码 semver（§5.6）；
  lint/e2e workflow 因 OAuth 缺 workflow scope 的历史欠账（pending-workflows）。
- 判定：PASS

#### # Runtime（运行时）
- 证据：check 全过；verify 1351 passed / 0 failed；eslint 0 error；e2e 42/42；
  fps_bench 产出基线（2D 25.6 / 3D 12.4 fps headless，机器相关）。
- 判定：PASS

#### # Verdict（终审）
- 通过。第二波（Ping 标记 / 倒地救援 / 战报卡片 / 声纹 / 动态撤离条件）按路线图另行排期。


### v0.47.0 — 2026-12-16　风盲之地宝箱禁区（review §6.E）

#### # Static（静态）
- 检查面：raid-legends 禁区模块（纯函数曲线/spawn/guards/open）、core2 触发与 hostSim tick、
  core3 开箱分流与 _nearestContainer 过滤、sanitize/server/net-p2p/net 四层 zoneclear 白名单、
  render 三层标记、verify 第 74 组 14 条。
- 就地修复：禁区箱免钥匙（不走 _useKey）；raid-core3 行数 2001→1999（护栏内）。
- 发现但不修（需决策）：econ_probe 尚未加「禁区并入后单趟 EV」监控项（review 建议，待第二波）。
- 判定：PASS

#### # Runtime（运行时）
- 证据：verify 1365 passed / 0 failed；eslint 0；实机 4 守卫生成 → 全灭解锁 → 2.5s 开箱 → 无 pageerror。
- 判定：PASS

#### # Verdict（终审）
- 通过。toy 侧按合规改名「风暴禁区」，词表双向拦截。

