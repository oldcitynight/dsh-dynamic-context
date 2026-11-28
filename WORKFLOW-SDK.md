# 单元运行流开发指南

本开发线的两个包配套使用。动态上下文包分发 `policies/roles.json` 和 `flows/`，独立任务图包提供流程实例选择与受管理调用。安装默认配置后，普通聊天沿用 DSH，`/task-graph` 进入单元模式。

## 四个入口

| 导出函数 | 触发点 | 函数约定 |
| --- | --- | --- |
| `runUnit(unit)` | 合法单元即将开启 | 返回布尔值。true 提交 PASS 拟结，false 提交 FAILED 拟结。用 `unit.report(...)` 可附上执行报告。 |
| `betweenUnits(layer,event)` | 执行提案进入审计，或本层进入计划复查、父单元终审 | 无返回值。用 `reviewResult()`、`reviewGate()` 或正式提交接口完成处理。 |
| `onBlockage(scope,incident)` | 某一层没有可达单元，需要处理本层阻塞 | 无返回值。可进入内置阻塞审查、凭证据重开单元、申请改图或重基线，也可等待外部事件。 |
| `onUserInput(scope,event)` | 所属会话的一条真实用户消息进入分派队列 | 无返回值。可回复、向已启用角色分派、更新指定事实，或使用默认的识别与路由流程。 |

`BLOCK` 由前序规则计算。终点单元排在同层其余可达单元之后。规则编译、正式提交的版本检查、证据检查和根结算继续由程序执行。等待计划批准时，自定义单元脚本在批准后开始执行。

默认脚本在 `flows/default.mjs`。路由、规划、层内阻塞与变更审计的具体角色调用在 `flows/hierarchy-runtime.mjs`，结果审计与修订在 `flows/supervision-runtime.mjs`，真实用户引导处理在 `flows/user-guidance.mjs`。每个入口可以单独替换。

## 配置角色与静态脚本

在插件设置页或 DSH 的插件配置中指定以下字段。相对脚本路径从插件装载时的部署 `projectRoot` 解析。多个会话共享这份注册表，各会话的工作目录仍用于执行单元。角色策略文件由 `rolePolicyFile` 指定，内联声明位于 `rolePolicy`。

```json
{
  "rolePolicy": {
    "types": {
      "inspector": {
        "label": "检查角色", "effects": ["read"],
        "information": ["contract", "report"],
        "tools": {"mode": "whitelist", "ids": []}
      }
    },
    "roles": {
      "fixture_checker": {"type": "inspector", "context": "核对本单元的证据，返回 JSON 对象，verified 字段使用布尔值。"}
    },
    "activation": {"fixture_checker": true}
  },
  "workflowFlows": {"scripts": {"runUnit": "workflows/unit.mjs"}, "deadlineMs": 1000}
}
```

角色可独立覆盖 information 和 tools。省略字段时继承分类，显式空白名单保留为空。28 个内置角色随包启用，扩展角色默认关闭。模型路由、Skill 替换、工具操作级声明与工具错误策略仍可通过现有接口注册。压缩跟随发起角色的模型。已开启的流程保存其有效角色和模型绑定。调用工具时仍检查当前工具授权。配置更新与程序重启后，已放行的工作有可回读的绑定依据。

```js
// @ts-check
/** @type {import('./roles.d.ts').Workflow['runUnit']} */
export async function runUnit(unit) {
  const page = await unit.list({kinds: ['contract']})
  const check = await unit.role('fixture_checker', {instruction: '核对合同'}, {
    materials: page.rows.map(row => row.id)
  })
  return typeof check === 'object' && check !== null && 'verified' in check && check.verified === true
}
export const requiredRoles = {runUnit: ['fixture_checker']}
```

运行 `dsh-workflow-profile role-policy.json workflows/roles.d.ts` 生成配置中已启用角色的类型。动态插件装配完成后，可把 `profileDeclaration(Object.keys(directory.profile()))` 的输出写到同一个声明文件。编辑器用角色名联合类型检查调用，宿主在绑定时校验 requiredRoles，在实际调用时校验角色。执行者、专业审核者及规划者可以组合使用。例如，单元函数可以直接 `return unit.execute()`，也可以先 `await unit.plan()`，再 `return unit.children()`。

## 动态提供实例

从 DSH 宿主获取 `dynamicContextRoles` 和 `dynamicContextWorkflows`。角色目录支持 `registerType(id, definition, pluginId)`、`registerRole(id, definition, pluginId)`、`setEnabled(id, boolean)`、`resolve(id)` 和 `list()`；其中动态接口用于注册**新**角色分类与扩展角色（重复登记已有角色 ID 会报 `ROLE_REGISTRATION_DUPLICATE`），对既有内置角色的信息可见范围、默认职责或工具覆盖通过配置（`rolePolicy` / `rolePolicyFile` 或设置页）完成。注册返回释放函数。

```js
const flows = ctx.get('dynamicContextWorkflows')
const registration = flows.register({
  pluginId: 'example', id: 'direct', version: '1', hook: 'runUnit', priority: 20,
  enabled: true,
  offer(view, signal) {
    if (view.scopeId !== selectedUnit) return null
    return {instance: unit => unit.execute(), binding: {mode: 'direct'}}
  },
  restore(binding) {
    if (binding.mode === 'direct') return {run: unit => unit.execute()}
  }
})
```

每个新的边界事件都会在共同期限内并行询问符合范围的提供者。`offer(view, signal)` 可以查看范围、版本、事件、已启用角色及本层允许读取的材料，放弃时返回 `null`，接管时必须返回 `{ instance, binding?, requiredRoles? }`（其中 `instance` 可以是函数或具有 `run` 方法的对象；直接返回函数会触发 `FLOW_INSTANCE_INVALID`，该候选会被忽略并回退到下级或默认流程）。`offer` 应只读。有效回答按优先级、插件 ID、注册 ID 和版本稳定选择。无人提供有效实例时，使用该入口的静态脚本或随包默认脚本。`restore(binding, signal)` 按已保存的版本和 JSON 参数直接返回函数或具有 `run` 方法的实例。脚本和函数对象本身保存在插件中。修改同一静态脚本的文件内容会令旧绑定的恢复报错，开发者可并存旧版本文件以支持在途实例。

### 脚本与恢复

宿主为每次调用冻结选定的提供者、角色目录和模型路由。需要区分**生效时机**与**对在途工作流宿主权威核验的影响**：

- **生效时机**：流程提供者与静态脚本路径（`workflowFlows.scripts` / `deadlineMs`）、角色分类/定义/启用状态以及模型路由在新调用绑定时生效；`workflowFlows.legacyScriptRecovery` 在**恢复既有旧版调用**时读取；工具实际执行时同时核对签发时快照与当前实时授权。
- **在途权威兼容**：调整 `workflowFlows`、增改角色分类/扩展角色定义或启用状态，以及仅面向扩展角色的模型路由、工具策略、Skill 与错误规则，不会破坏既有在途工作流的宿主权威核验；从不带 `workflowFlows` 的旧默认配置升级到默认 `workflowFlows` 配置时同样保持权威兼容。既有内置宿主角色的执行后端、权限、策略、计量配置与包兼容版本仍接受宿主权威核对。动态提供者的 `restore(binding, signal)` 可以使用取消信号清理工作。宿主取消等待后会丢弃迟到的实例。

旧部署省略 `workflowFlows` 时，安装包写入空脚本和默认询问时限后可以接续原断点。为扩展角色登记模型、Skill 或工具策略，以及声明尚未引用的模型后端，可以在其他单元运行期间进行。内置执行角色的工具策略、其使用的后端和全局工具错误策略仍参与宿主配置核验。

用户暂停或追加引导后，宿主按角色实际能看到的消息恢复调用。消息相同时沿用原调用号。消息变化时保留原回执，并记录新调用号，已分派作业保留原作业 ID。工具错误确认和请求结果待核对时沿用各自的恢复流程。

静态入口使用 Node ESM。绑定记录入口文件以及本地静态导入、再导出和字符串字面量 `import()` 引用的 ESM 与 JSON 文件。已装载实例使用选定时的代码，恢复时核对这些文件的内容。变化会返回 `FLOW_BOUND_SCRIPT_CHANGED`。保留旧目录、在配置中为新调用选择新入口即可并行维护两个版本。运行时计算的本地模块路径必须指向已纳入绑定的模块。Node 内置模块和按包名引入的第三方库按宿主安装环境解析，发布者应锁定部署依赖。新绑定会为单文件入口保存空依赖清单。旧单文件入口在指纹一致、没有待解析的本地或计算式导入时可直接恢复。

`await registry.hasStage(stage,{workflowId,scopeId},signal)` 检查该范围内的候选提供者和静态导出。动态候选仍可在询问时弃权。启用原生阶段时，宿主直接使用该阶段的角色。

### 接续只有入口指纹的旧第三方脚本

收到 `FLOW_LEGACY_SCRIPT_ARCHIVE_REQUIRED` 时，新宿主已保留调用和完成步骤。错误详情和同单元的 `legacy-script-recovery-required` 事件给出 `workflowId`、`invocationId`、原入口绝对路径与 SHA-256。旧回执只能证明入口内容。缺少可追溯的原部署副本时，保留断点，回到原环境继续。若能从原环境导出当时的源码，或有部署记录可确认的原发布副本，可按下面的步骤在新宿主接续。

1. 将原环境的源码或已核对部署记录的原发布副本放入独立目录。以下命令从该目录读文件，并按旧部署的逻辑路径登记入口和依赖。它只解析源码，输出新的归档文件，以及入口和归档各自的 SHA-256。

   ```sh
   dsh-workflow-script-archive --source-root /srv/backups/review-flow \
     --original-root /srv/workflows/review-flow --entry unit.mjs \
     --output /srv/recovery/review-flow.json
   ```

   对运行时拼接名称的本地 `import()`，可重复提供 `--include`，例如 `--include variants/recheck.mjs`。文件名相对选定源码根。工具会一同收集其传递依赖。Node 内置模块和按包名导入的库仍由当前部署提供。

2. 在插件设置页的“旧版静态脚本恢复归档”或部署配置的 `workflowFlows.legacyScriptRecovery` 中登记一条记录。下面的 JavaScript 展示各值来自哪个回执，配置文件中填写相应的 JSON 值。

   ```js
   const declaration = {
     workflowId: incident.workflowId,
     invocationId: incident.invocationId,
     archive: archiveReceipt.archive,
     sha256: archiveReceipt.sha256,
     provenance: 'release-copy',
     sourceRef: 'deployment-2026-11-20 / backup-release-014'
   }
   ```

   直接从原环境导出时填 `original-environment`，使用可核对的原发布副本时填 `release-copy`。`sourceRef` 填写能查回原部署的快照、发布包校验记录或备份编号。维护者核对副本来源，程序核对入口、归档字节与模块清单，并把来源记录写入回执。若只找到经过修改的辅助文件，请回原环境继续。

3. 重新装载设置，继续原调用。程序先校验归档摘要、入口和模块闭包，把归档字节及来源事务性写入该工作流的账本，之后才加载脚本。文件和 SQLite 模式均支持此路径。看到 `legacy-script-recovered` 回执后即可移除外部归档和一次性登记。以后重启或返工时同一调用沿用已固定的版本，SQLite 自动备份也包含源码归档。其他工作流及其他调用独立选用各自的绑定。

若运行中报告 `FLOW_SCRIPT_DEPENDENCY_UNBOUND`，可从同一原始来源用 `--include` 补全遗漏的计算式导入。重新生成归档，把登记的 `sha256` 改为新值，并增加 `extends` 为上一份归档的 SHA-256。程序要求新集合严格包含旧集合，逐文件核对所有已登记字节，成功后追加 `legacy-script-extended` 回执。入口变化、旧文件被替换、归档摘要不符或登记在其他调用上时，当前调用保留已完成的步骤和原有绑定。


## 状态、材料与外部状态机

`flows.forWorkflow(workflowId)` 返回已挂载工作流的控制接口。同一注册表内，每个工作流 ID 绑定一个存储位置。同图的多个宿主共享已有的执行租约，控制接口选用最先完成挂载且仍在线的宿主。关闭该宿主后，其控制句柄和材料视图失效，可以重新获取仍在线宿主的接口。用 `inspect(scopeId, {descendants:true})` 取得版本与只读视图。list 返回稳定 ID、首 512 个 Unicode 码点、cursor 和 through。翻后续页时传入同一个 through。read 按 ID 回读原文，并校验所在单元。可见材料含合同、共享事实、报告、角色答复、工具记录和后端实际返回的推理文本。执行证据以原报告中的散列与见证为准。错误的目录、单元或旧版本会在正式写入前被拒绝。

`claim(scopeId, owner, {previousGeneration})` 取得控制凭据。交接控制权会更新代次。每次 `submit(token,{eventId,version,action,args})` 使用稳定事件 ID 和读取时的版本。外部可以提交 propose、requestChange、requestRebaseline、reopen、wake。propose 的 pass 字段只接受布尔值。正式 commit 属于 betweenUnits，须引用本次提案及决定理由。独立审计退回程序拟结时保留原尝试和反馈，外部控制者可引用当前版本提交修正提案。同一事件 ID 的重送返回原回执。改图和重基线进入原有的候选与审计流程。受用户引导修订事实时，更新值须来自对应用户消息，且事实版本与绑定范围一致。

本地运行流可按顺序调用 SDK。宿主在角色调用、材料读取、状态申请、正式提交和事件等待处建立检查点。进程重启后重新进入已绑定函数，用操作标识、参数摘要及结果重放已完成的调用。创建、提交或重开等状态变动带有图内回执。SQLite 模式将图变动与业务回执放入事务，文件模式由带见证的图提交保存变动和操作回执。调换已记录的调用或参数会触发重放冲突。

需要跨系统产生效果时，先用 registerExternal 注册带版本的发送器，再使用 `scope.deliver({pluginId,id,version},payload)`。接收方以 request.id 去重。未收到确认时，宿主先向 reconcile 查询。查询确认完成即复用结果，确认未发生可再发送。声明 idempotent 的接收端可用同一 ID 重试，未知且不能去重的效果会停在待核实状态。任意 JS 自行产生的网络、文件或随机副作用没有受管理回执。

`await scope.wait(name)` 释放当前调度。外部使用 wake 提交 invocation、name 和 JSON 值。订阅 `for await (const event of control.subscribe(scopeId,{cursor,signal}))` 可从保存的游标继续读取已提交事件。可选 descendants 包括当前层的子单元。

## 单元拟结、退回与唤醒

父单元执行完 `children()` 后可以继续等待、检查材料，再返回自己的布尔拟结。终审输入中的 `completionRequest.proposedOutcome` 使用父脚本提交的值，`terminalOutcome` 单列终点单元结论。审计者根据合同和证据独立判定。直接执行的单元可以先调用 `execute()`，再用 `report()` 更改摘要或报告。省略的报告字段沿用该次原始执行记录。

在 `event.kind === 'proposal'` 时，使用 `await layer.commit({proposal:event.proposal,reason})` 批准，或调用 `await layer.returnProposal({proposal:event.proposal,reason,issues})` 退回。可选的 `issues` 使用含 `path` 和 `reason` 的数组。退回保留活动尝试和反馈，外部作者可对当前版本再次 `propose`，获得新的提案指纹。旧指纹再次批准会报错。在 `event.kind === 'gate'` 时，`commitGate` 处理本层复查，终审决定仍须覆盖子单元和合同要求。受管理角色的工具检查可引用同一执行尝试中真实的调用 ID 和逐字输出。

提交后仍可 `await scope.wait(name)`。宿主在该脚本完成后继续层级推进与最终报告。外部可订阅 `inspect(scopeId).events()` 或 `subscribe`，等待记录带有 `invocation`、`name`、`step`。发送 `wake` 时可一并传回 `step`。同一调用再次等待同名事件时必须指定该次 `step`。相同 `eventId` 的重送复用原回执。根单元建立前，用户输入使用 `session` 作用域，版本为 `null`，可以查询、认领并唤醒。一个输入脚本可先回复或分派，再等待。其分派的作业在脚本结束后执行。

## 替换改图、基线、修报和最终报告

这七个阶段属于 `betweenUnits`。静态脚本可在该入口的模块中导出 `stages` 对象。动态插件注册时同时指定 `hook: 'betweenUnits'` 和 `stage`。只有登记了对应阶段的提供者参与该次选择。未覆盖的阶段使用随包行为。既有的普通层间处理仍只收到拟结与关口事件。

| 阶段 | 宿主接收的决定 |
| --- | --- |
| `UPDATE` | 本层蓝图候选、保持现状或当前条件允许的其他处置。涉及前序规则时可先通过 `editRules(tool,args)` 调用本层规则编辑工具，并按回执确认规则。 |
| `UPDATE_AUDIT` | 独立核验候选的批准或退回决定。 |
| `BASELINE_WRITE` | 新基线及变更依据。 |
| `BASELINE_REVIEW` | 重建本单元基线的审计决定。 |
| `BASELINE_AUDIT` | 候选蓝图中修改既有单元基线的审计决定。 |
| `REPAIR_RESULT` | 对原执行尝试的修订报告。 |
| `FINAL_REPORT` | 引用已审证据的整图最终报告。 |

```js
export const stages = {
  async FINAL_REPORT(stage, event) {
    // report_writer 是本实例已启用并绑定的角色注册名。
    await stage.runStage('report_writer')
  },
  async BASELINE_REVIEW(stage, event) {
    const decision = await stage.wait('independent-review')
    await stage.submitStage(decision)
  }
}
```

阶段函数无返回值，通过一次 `submitStage(value)` 或 `runStage(roleId)` 提交决定。`event.input` 是该阶段的作用域输入。两种提交方式都经过相同的结构与证据校验。回执记录阶段职责、实际脚本或模型角色、输入和决定。提交后的等待期间仍会在正式结算前复核证据。用 `deliver` 处理外部可见效果，接收方以操作 ID 去重。

## 返工、接管与输入并发

执行者返工（`REWORK_RESULT`）、报告修订（`REPAIR_RESULT`）或终点被重新审计时，宿主复用原绑定以及 `execute()` 或 `children()` 之前已完成的受管理操作，再用本轮结果运行其后的判定，并在执行返工时继续固定原角色配置。单元在 `runUnit` 内申请改图（`requestChange`）或重基线（`requestRebaseline`）后会以 `handoff` 让出控制权，由图的审计和后续调度接续。通过 SDK `reopen()` 凭已校验工件证据重开单元后，后续原生执行与 `blockageCatalog` 均可直接读取对应重开证据及流程拟结记录（`flow-proposals/`）。脚本作者应将需要恢复的外部副作用放入受管理操作。

受管理角色调用（包括 `sdk.role()`、`stage.runStage()`、程序拟结审计 `FLOW_PROPOSAL_AUDIT_V1` 以及用户引导派发的扩展角色与进度报告）在普通暂停（`WORKFLOW_PAUSE_REQUESTED`）或用户引导（`WORKFLOW_GUIDANCE_REQUESTED`）导致 `PAUSED`（且无 `toolErrorBlock`）、随后恢复时因新引导导致角色实际可见输入发生变化并需要切换新调用票据时，才会按需写入 `revisions/<baseRunId>/managed-ticket.json` 保存轮次指针；正常运行或恢复时输入未变化不会生成该文件，同时保留对工具错误阻塞与未知调用的原有核对保护。

外部拟结接管正在等待的单元，改图或重基线接管旧的阻塞处理时，控制回执可带有 `superseded` 调用 ID。旧等待随即失效，迟到的唤醒返回 `FLOW_WAIT_MISMATCH`。审计脚本在退回提案后仍可完成已登记的收尾操作。程序随后审理当前指纹对应的提案。

同一条用户消息可以多次 `dispatch`、`reply` 和 `wait`。分派批次按提交顺序保留，作业在该消息的函数完成后生效。等待某条消息的事件期间，其他消息可单独分派或回复，已满足条件的进度报告和扩展角色作业可执行。每次唤醒都指定对应的调用和等待步骤。

通过 `inspect(scope).list({kinds:['event']})` 可以发现脚本阶段的决定和报告引用，记录保存角色或脚本的实际作者。插件或宿主直接调用 `inspect(scope).read(id)` 时按**单元范围**校验；仅当脚本通过 `role(..., { materials })` 向受管理角色交付材料 ID、或宿主为角色装配受管理输入与工具时，才会额外按该角色的 `information` 分类校验（例如向角色交付完整阶段决定或报告原文需要该角色具备 `report` 可见权限）。当前 28 个内置角色的 `information` 默认均包含全部 7 类（`contract`、`shared`、`report`、`role`、`tool`、`reasoning`、`event`），实际输入仍取决于阶段与作用域；当通过配置缩小某角色的 `information` 或为新角色限定类别时，宿主会按类别核验材料 ID、裁剪**宿主受管理输入字段**与变更差异，并同步过滤规则编辑、工作区审计、证据查询与读图等宿主工具，同时在归档中保留 `BASELINE_AUDIT` 与 `BASELINE_REVIEW` 所需的宿主校验凭据。该裁剪不覆盖脚本在 `role(role, input, ...)` 中自行编写的 `input` 正文，原生预规划（`preplanning`）也会单独装配真实用户消息。SQLite 模式下所有运行流写入纳入宿主数据库事务并计入备份代次。
