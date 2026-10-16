# dsh-deepseek-agent

DeepSeek 驱动的**零审批执行插件**（DeepSeek Harness / DSH）。三个工具：直接执行
python（持久命名空间）、整任务无人值守跑完、以及运行前的接线自检。

主循环**不在这里重写**：它 import 隔壁 `../harness/lib`（带 18+14 条通过断言的那套
CodeAct 内核、事件流、双求解器对账）。第二份实现会一处修一处不修，然后悄悄分叉——
那是这个仓库从头到尾在抓的失败模式，所以宁可跨目录复用。

## "零审批"是什么，以及不是什么

**是**：没有任何一步会让你确认，也不评判你的动机。动作本身就是持久内核里执行的
python，意图和效果之间不存在可以插入"你确定吗？"的中间层。

**不是**："无限制"。三类限制在任何配置下都成立：

1. **模型自身权重**的拒绝——DeepSeek 该拒的内容照样拒，插件层面够不着。
2. **机械闸**——`maxSteps`、单步超时、输出截断。防失控循环烧你额度，从不问你为什么。
3. **宿主策略**——DSH 自己的沙箱与审批策略压在上面（我这一轮就有一次操作被宿主
   Safety Net 直接 BLOCK，我没绕，也不该绕）。

工具描述里禁止出现"unlimited/无限制"字样，测试 `schemas are objects and
descriptions do not overclaim` 就是钉这条的。

## 三个工具

| 工具 | 作用 |
|---|---|
| `agent_exec` | 在持久 python 命名空间里执行代码。`solve_lp_max` / `shadow_price_analysis` / `rk4` / `ols` / `plot` 等建模引擎已在其中。`final_answer(text)` 结束；`note(text)` 收集进报告 |
| `agent_task` | 整任务无人值守跑完（规划→求解→验证→绘图→成文），返回报告 + 可回放的 JSONL 事件文件 + 按渠道×模型的用量台账。`mode: "competition"` = 数赛模式 |
| `agent_status` | 跑之前先看接线：harness 路径是否解析成功、key 是否存在（**只报存在与长度，永不回显值**）、base URL、模型、步数上限 |

**数赛模式是能力档，不是审批档**：两个模式都没有审批步骤可切，它改的是产出纪律——
九段中文报告骨架（问题重述／模型假设编号／符号／建立／求解／数值结果／验证／灵敏度／
优缺点）、先定"决策变量·带单位单标量目标·约束分类"三件套、求解后必须代回验证并报
slack、**禁用"影子价格×增量"**必须走 `shadow_price_analysis` 并报告有效区间。模式名
写错时 CLI 构造即 raise、HTTP 层 400，不静默降级成通用；`mode` 会落进事件流的 meta
记录，事后审计看得出这单是哪档跑的。

## 配置（DSH 插件设置）

| 键 | 默认 | 说明 |
|---|---|---|
| `apiKey` | 空 | 你的 DeepSeek key。只经环境变量交给子进程；不落盘、不进日志、不进工具返回值（有测试） |
| `baseUrl` | `https://api.deepseek.com` | 换成代理或自建 vLLM 即可换后端，其余不动 |
| `model` | `deepseek-chat` | 不硬编码对"今天有哪些 id"的判断 |
| `harnessPath` | `../harness/lib` | 解析不到就**响亮失败**并列出尝试过的位置；绝不悄悄退回另一份实现 |
| `maxSteps` | 40 | 步数上限 |
| `pythonPath` | `python` | 需 `PYTHONUTF8=1`（插件自己设） |

未配 key 时 `agent_task` 在**调用时**拒绝并告诉你去哪个设置项填——不是加载时崩，
也不会发出任何请求、产生任何费用。

## 一个我没实现的东西，写在这而不是藏起来

**没有 `container` 执行档。** harness 内核当前只有 host 执行；`blast_radius` 是
mathmodel 插件才有的能力。我若在设置里摆一个不存在的开关，就是你一路让我在抓的假功
能，所以 `agent_status` 明确回答 `host (no container mode)`，测试
`agent_status is honest: no container mode is advertised` 钉住这条。

**也没有 `agent_stop`。** stdio 子进程一次只处理一个请求，"停止"按钮会排在它声称要
取消的那个运行后面——装饰性控件比没有更糟。中断交给宿主（DSH 停会话），把协作式
flag 穿进循环并测通是诚实版本，留作已声明的下一步，不做假的。

## 测试

```
node scripts/test_plugin.mjs      # 16 项：mock Cordis ctx + 真 python 子进程
```

覆盖真加载真注册真调用：三个工具经 `ctx.tools.register` 注册且 disposer 能卸干净、
返回值与 status 都不泄漏 key、命名空间跨调用存活、异常以**结构化字段**上报（这条是
测试抓出来的真 bug：原先 `error` 恒为 `null`，调用方看结构字段会误判成功）、
`final_answer` 是停止信号不是错误、建模引擎在内核里真活着（跑出 190.0）、未知 mode
按名拒绝而非降级、无 key 时不发请求。

`py_bridge exec` 的一次性回退路径也补了结构化错误（从退出码派生），并且每次调用先重
置——陈旧 error 比缺失 error 更坏，它看起来像权威结论。

## 未验证的部分（直说）

- **没在真实 DSH 宿主里加载过。** 文件已 stage 到 `~/.dsh/plugins/dsh-deepseek-agent`，
  但宿主尚未注册它。从已装插件的 `install.ps1` 读到的真实加载机制是：往 DSH
  profile 的 `package.json` 加一条 `file:../../plugins/<id>` 依赖（带预检哈希与
  回滚）；根 `~/.dsh/cordis.patch.yml` 是 dsh-skin 自动生成的，不是插件安装入口。
  我没有擅自改 profile——启用这一步要么走宿主自己的插件界面，要么你明确点头。
- **真模型一次都没跑过。** `agent_task` 只验到"无 key 正确拒绝、零费用"这条路径；
  付费路径未测。这机器上查凭据的操作被宿主安全策略 BLOCK 过一次，我没有重试也没有绕。

已验证的对应部分（`scripts/test_staged.mjs`，真实 node→python 通道，插件从 stage
位置运行）：配置绝对 `harnessPath` 指向中文路径下的 harness 能解析（绝对路径走环境
变量 `DAGENT_LIB`，不经 argv 码页），建模引擎在 staged 内核里跑出 190.0，key 只在
status 里报存在与长度。这个测试本身还抓出一个我自己的泄漏：mock 不调 effect disposer
会让持久内核挂着 node 不退出——"卡死"原来是测试的锅，不是插件的。

## 目录

```
index.js            插件宿主半：注册三个工具，管理持久内核子进程
py_bridge.py        node <-> python 桥：exec(NDJSON 持久) / task(一次性) / status
scripts/test_plugin.mjs
package.json        dsh.id / bundle.patch / peer @deepseek-ai/dsh
cordis.patch.yml    bundle 层；无 client 半（本插件没有 UI，也不注入系统提示词）
```

## License

MIT
