---
status: accepted
last_verified: 2026-11-05
implementation_status: implemented
---

# Live2D 动作资源与 AI 语义统一方案

2026-11-06：可采用动作包、模型归属短名和外部资源播放接入由 [ADR-0041](0041-live2d-performance-packages.md) 扩展。本文的独立文件只浏览约束继续适用于未采用文件。

共享场景位置投影与表演目录已接入 Inspector、AI 增强和恢复、编辑器与独立 Agent，以及后台诊断器。独立文件发现和精确标注创作已实现（第 4、5 节）；标注采用独立 artifact（[ADR-0040](0040-performance-annotation-artifact.md)），scene 和旧 v1 profile 的持久化格式保持原契约。第 2 节保留实施前背景，当前实施对齐见第 4 节。

[KSM-0004](../ksm-adr/ksm-0004-contextual-short-resource-names.md) 和
[KSM-0005](../ksm-adr/ksm-0005-live2d-performance-resources-and-parameter-curves.md)
已经严重过时，只用于追溯需求。本文的现状以代码为准，场景动作、自定义编辑和运行时约束分别参照
[ADR-0029](../adr/0029-live2d-custom-motion-keyframe-authoring.md)、
[ADR-0028](../adr/0028-scoped-custom-motion-edit-lease.md) 和
[ADR-0019](../adr/0019-live2d-cubism-multiversion-runtime.md)。AI 的现行职责参照
[ADR-0022](../adr/0022-ai-prose-to-script-normalization.md)。

## 1. 要统一的问题

短资源发现、Live2D 动作资源和 AI 表演模板都在回答：有哪些动作、具体指向什么资源、适用于哪个模型，以及动作表达什么。当前这些信息散落在资源索引、模型动作列表和表演画像中，消费者再各自拼接。

建议建立一个共享的 `Live2DPerformanceCatalog` 模块，把 Motion 和 Expression 作为两类条目，统一资源身份、来源、语义说明和面向目标模型的查询结果。现有短资源模块提供发现能力，表演模板提供语义标注；Inspector、AI 增强和项目 Agent 消费同一目录的投影。

范围包括资源发现与描述、身份解析、模型上下文、动作选择、AI 能力目录和相关非播放校验。播放队列、曲线求值、淡入算法、Seek、Bake、导出和外部资源注册的执行方式不在本次方案的改造范围内。LookAt、Blink 和 Transform 保持各自现有语义，它们不是可调用的 Motion/Expression 资源。

## 2. 实施前背景（历史快照）

| 环节 | 当前行为 | 代码依据 |
| --- | --- | --- |
| 场景动作 | `CurrentSceneDocument` 当前为 v5；Motion 使用 `resource` / `custom` 判别联合，另允许精确空字符串占位；Expression 仍为字符串 | [semantic-scene.ts](../../src/api/types/semantic-scene.ts)、[参数解析器](../../src/services/semantic-scene/SceneStatementParamParsers.ts) |
| 模型动作清单 | 非播放 source reader 保留 Cubism 2 / 3+ 声明、WMDL 成员来源及显式读取状态；旧字符串数组入口继续供尚未迁移的消费者使用 | [Live2DModelData](../../src/engine/Live2DModelData.ts)、[Live2DModelResources](../../src/engine/Live2DModelResources.ts) |
| 通用资源发现 | `ResourceKey`、短名 parser、项目/模板索引、namespace/owner/outfit 上下文和资源物化已经存在 | [resource-authoring](../../src/services/resource-authoring/) |
| Live2D 资源发现覆盖 | 模板显式资产和 convention 可以进入通用索引；项目 convention 索引未扫描独立动作/表情，模型内的动作组也未成为该索引中的条目 | [ProjectResourceIndex](../../src/services/resource-authoring/ProjectResourceIndex.ts)、[TemplateResourceIndex](../../src/services/resource-authoring/TemplateResourceIndex.ts) |
| Inspector | 共用 canonical 场景位置投影，通过共享目录读取活动模型的 Motion/Expression、默认模型画像说明、诊断与选择结果；打开和重试时重新读取，独立小窗负责预览 | [PerformanceSceneContext](../../src/services/live2d/PerformanceSceneContext.ts)、[useModelData](../../src/ui/timeline/inspector/useModelData.ts)、[Live2DResourceSelect](../../src/ui/timeline/inspector/Live2DResourceSelect.tsx) |
| AI 动作信息模板 | 模板 `performanceProfiles` 的每个角色保存 ID、aliases，以及 Motion/Expression 的 `{ key, description? }`；读取仍兼容，编辑与升级已由 [ADR-0041](./0041-live2d-performance-packages.md) 的动作包服务替代 | [Profile 类型](../../src/services/ai-authoring/performance/PerformanceProfileTypes.ts)、[PerformancePackageService](../../src/services/live2d/PerformancePackageService.ts) |
| 画像匹配 | 先按角色 ID，再按规范化后的别名精确匹配；同级多命中产生歧义；profile key 与宿主提供的实际模型 key 求交集 | [PerformanceIdentity](../../src/services/ai-authoring/performance/PerformanceIdentity.ts)、[PerformanceProfileProvider](../../src/services/ai-authoring/performance/PerformanceProfileProvider.ts) |
| AI 增强 | prompt 按角色、确切模型及适用行/区间分组；fingerprint 和草稿重放重新查询目录，写入与恢复 gate 按候选动作位置校验 | [useEnhancementCapabilityPorts](../../src/ui/hooks/useEnhancementCapabilityPorts.ts)、[EnhancementUnitInput](../../src/services/ai-authoring/EnhancementUnitInput.ts) |
| 编辑器内项目 Agent | 装配层读取主模型和 `variants` 的 key 并集；resolver 附加画像后，移除仅副模型具有的 key 的说明；向模型发送有大小限制的目录或分页查询结果 | [Bootstrapper](../../src/engine/Bootstrapper.ts)、[CatalogResolver](../../src/services/project-agent-service/ProjectAgentPerformanceCatalogResolver.ts)、[Agent 目录投影](../../src/services/project-agent/ProjectAgentPerformanceCatalog.ts) |
| 动作时长 | 统一 source preparation 在编译前读取资源时长，写入 `motion.durationSeconds`；按动作时刻解析模型，组合模型取可解析成员的最大时长 | [Live2DResourceMotionDuration](../../src/services/io/Live2DResourceMotionDuration.ts) |
| 自定义动作 | 从资源动作显式转换，保存场景内联关键帧和 `derivedFrom`；编辑及转换经应用级编辑权与事务入口 | [CustomMotionConversionCommand](../../src/services/timeline-authoring/CustomMotionConversionCommand.ts)、[CustomMotionEditing](../../src/services/timeline-authoring/CustomMotionEditing.ts) |
| 外部动作基础设施 | 已有 `Live2DPerformanceRegistry`、兼容报告和 adapter 外部注册能力；当前生产代码未发现 registry 的构造接入，scene parser 也没有 external-resource 来源分支 | [Registry](../../src/engine/runtime/Live2DPerformanceRegistry.ts)、[RuntimeContracts](../../src/engine/runtime/Live2DRuntimeContracts.ts)、[参数解析器](../../src/services/semantic-scene/SceneStatementParamParsers.ts) |

“模型声明了这个 key”“发现了一个文件”和“已有场景入口可以选择它”是三个不同事实。已有外部注册基础设施不能证明外部文件已经贯通创作到执行的生产链路；旧 KSM 中“尚无 registry”的描述也不能继续当成现状。

### 实施前分叉与缺口（已由下述实施收拢）

1. **目录迁移未完成。** Inspector 已通过共享目录合并资源身份与旧画像；通用索引继续使用结构化 `ResourceKey`，AI 增强已消费位置化目录，Agent 尚使用旧模型 key 数组及各自的画像合并。
2. **上下文迁移未完成。** Inspector、资源时长准备、AI prompt 与写入/恢复 gate 已共用场景位置投影；Agent 仍查模型并集。并集本身可以作为浏览结果，但丢掉所属模型后不能直接代表某个动作时刻的能力。
3. **旧消费者的身份信息丢失。** Agent 对同名 key 的字符串去重仍丢失模型来源，并通过后续剥离处理主模型与副模型说明；Inspector 目录已按来源保留条目。SDK key 中的 `/` 不等于短名系统的 namespace 或 owner。
4. **组合模型读取不一致。** `getModelDataFromPath()` 对 `.wmdl` 先查询已缓存的配置，再递归读取主模型；没有配置时返回空列表。时长物化则自行递归读取组合模型文件及成员。两者不能当成同一个完整的模型清单读取契约。
5. **旧读取入口的状态被压平。** Inspector 已使用显式状态并支持重试；尚未迁移的 `getModelDataFromPath()` 在部分读文件或解析失败时返回空列表；上层 `.catch` 无法区分这种失败与合法空模型。现有测试也覆盖了失败返回空值、下一次重试恢复的行为。新目录需要保留重试能力并显式传递状态。
6. **自定义来源职责已分离。** [AI 资源 gate](../../src/services/ai-authoring/PerformanceCapabilityGate.ts) 只校验资源 Motion / Expression，custom tracks 的读取与许可不依赖 `derivedFrom.key` 或原文件；显式重新生成仍解析来源，声明或文件缺失返回 `motion-source-unavailable`。[semantic validator](../../src/services/semantic-scene/SemanticSceneValidator.ts) 继续用来源 key 做重复动作提示。

## 3. 统一后的领域模型

### 资源条目、语义标注、动作实例

- **表演资源条目（Performance Resource）**：可复用的 Motion 或 Expression，包含确切来源和可查询的技术信息。
- **表演语义标注（Performance Annotation）**：某个资源表达什么；最小内容沿用现有 `description`。模板可以只提供标注而不携带资源文件。
- **目标能力（Performance Capability）**：资源条目针对指定角色、模型和场景时刻的解析结果。它是目录的查询投影。
- **动作实例（Motion Instance）**：场景中一次具体的 Motion 输出，包含时长、进入过渡或内联关键帧。资源说明不承担这些场景事实。

统一的是这些对象之间的身份和查询关系。单一模块可以有模型、文件和模板标注等多个输入 Adapter，但消费者不再自行合并它们。

### 身份必须保留具体来源

建议首先建立以下来源判别，名称是方案草图，不是已导出的 TypeScript 类型：

```ts
type PerformanceResourceSource =
  | { readonly kind: 'modelEntry'; readonly model: string; readonly key: string }
  | { readonly kind: 'externalFile'; readonly file: string };

interface PerformanceResourceIdentity {
  readonly kind: 'motion' | 'expression';
  readonly source: PerformanceResourceSource;
}
```

`model` / `file` 使用项目资源模块认可的稳定引用，包括适用的本地 `@mount/<id>/...`。模板资源仍按现有采用流程物化后才能写入场景；不把模板目录绝对路径存入 scene。

模型条目的身份是“模型引用 + 资源类型 + 原始 key”；独立文件的身份是“稳定文件引用 + 资源类型”。相同 basename、相同 SDK key 或同一底层文件不能直接合并模型条目：不同模型声明还可能附带不同的 fade、sound 或动作组定义。动作组作为现有选择单位保留，不把组中的每个文件擅自拆成新动作。

`ResourceKey` 继续承担发现、短输入和上下文显示，解析后指向确切的资源身份。`namespace`、owner、outfit 是显式发现信息，不通过拆解 SDK key 猜测。SDK key 原样保留，不能为了展示短名而改写已有场景 key。

目录快照可以拥有派生条目 ID 和 revision；其编码不进入 scene 契约。内容变化使快照失效，不能把内容 hash 当作每次变动都会重建的持久化动作身份。文件移动后的引用迁移仍由资源迁移流程负责。

### 一份条目中的信息归属

| 信息 | 权威来源 | 合并约束 |
| --- | --- | --- |
| 模型 key、动作组及引用文件 | 模型 JSON / 现有模型资源读取模块 | 保留模型声明和确切 key |
| 文件格式、时长、参数 ID、源 fade | 受控的资源元数据读取模块 | 声明值和文件派生值分别记录来源；不要求加载舞台模型或运行采样 |
| namespace、owner、outfit、alias | 项目/模板声明与资源发现结果 | 缺失时保留未知，不从 `/` 猜测 |
| 动作说明 | 项目/模板语义标注 | 按确切资源身份附加，保留说明来源和覆盖诊断 |
| 目标模型、场景时刻、speaker 绑定 | canonical scene facts 的上下文投影 | 不读当前选中项或舞台存活状态 |
| 可选择状态 | 上下文解析与当前 scene 创作能力 | 区分已发现、读取失败、目标不匹配、当前链路不支持 |
| 时长覆盖、场景 fade、关键帧 | 场景中的 Motion 输出 | 不回写为资源默认值，不覆盖源元数据 |

技术 metadata 仅供编辑器内部按需读取，不进入任何 AI 的资源目录、工具结果或提示词，包括时长、参数 ID 和源 fade。只查询名字和说明时，不为了构造目录而采样所有动作或加载 Live2D runtime。运行时最终的参数兼容报告继续由现有 runtime seam 负责，目录不能把静态检查包装成已经播放验证。

## 4. 共享目录的接口与数据流

```mermaid
flowchart TD
    A[模型内 Motion / Expression 声明] --> C[Live2DPerformanceCatalog]
    B[项目 / 模板资源索引] --> C
    P[AI 表演模板语义标注] --> C
    S[场景角色 / 动作时刻 / 模型上下文] --> C
    C --> U[Inspector 资源选择投影]
    C --> E[AI 增强能力投影]
    C --> G[项目 Agent 搜索与目录投影]
    C --> V[非播放资源校验]
    U --> W[现有 semantic authoring]
    E --> W
    G --> W
    W --> D[既有 SceneDocument 契约]
```

共享模块的外部 Interface 收敛为两种行为：

1. **查询目录**：输入项目资源视图、场景上下文和过滤条件，返回不可变条目、来源、说明、状态与 revision。浏览模式允许显示其他模型或尚未接通的外部文件，逐条保留适用模型。
2. **解析选择**：在确切角色与动作时刻，解析条目或已保存的 Motion/Expression，返回当前 source contract 可写入的值，或结构化失败。AI 资源 gate 与手动选择使用同一解析结果。

目录是上述输入的共享派生读模型，不另行持久化第四份动作清单。重建目录不生成或修改动作文件、profile 或场景；只有明确的标注编辑、资源采用和 semantic authoring 才写入各自拥有的事实。

“浏览全部模型”和“在此处应用”通过查询目的明确区分。浏览结果按模型保留各自的动作与说明；在此处应用时，只返回该位置活动模型的可写能力。

共享上下文投影从 canonical statements 得到动作有效时间、`$speaker` 绑定和活动模型，处理 companion 的 anchor/offset 及同时间顺序，并与现有时长物化规则对齐。它替换消费者各自推导上下文的逻辑，不成为 compiler 的 I/O 依赖。

已实现的前置入口是 [PerformanceSceneContext](../../src/services/live2d/PerformanceSceneContext.ts)：每个文档快照建立一次纯投影，`resolve()` 接受正式行、父行与 companion ID，或带 canonical 数组插入槽位的拟插入位置。正式插入位置提供时间与 target；companion 插入位置提供父行、anchor、offset 与 target，从父对白绑定 `$speaker`。解析结果保留有效时间、同时间顺序、角色与模型；缺行、缺说话人、非法时间或插入槽位返回结构化失败。默认模型与显式登场 model 按 compiler 规则选择，variant 名称不隐式切换模型。Inspector、伴随语句面板、行内选择器和 source preparation 已接入；时长文件读取继续由 source preparation 拥有，AI 增强、恢复、Agent 与后台诊断器均已接入。

### 已实现的 Inspector 目录

[Live2DPerformanceCatalog](../../src/services/live2d/Live2DPerformanceCatalog.ts) 基于 source reader 提供 `query()` 和 `resolveSelection()`。查询快照保留模型、资源类型、原始 key、声明来源、v1 画像来源、可选状态和 revision；浏览模式可按模型保留同名条目，应用模式仅以当前位置的活动模型解析可写值。快照克隆并冻结读取结果，不回写模型、画像或场景。 独立查询读取当前文件；后台校验通过 `createReadSession()` 在单次校验中复用模型声明、读取诊断和文件版本，每个位置仍独立解析角色与活动模型。读取会话不跨校验轮次保留，后续校验会重新读取文件，包括上一轮失败的模型。

资源标注文档按 `(templateId, documentId)` 应用包优先级，再检查独立来源的冲突；编辑器与读取入口使用同一有效文档集合。跨目录保存说明只创建标注覆盖包，资源声明继续由原包拥有，避免把资源路径迁到空目录。

旧画像继续使用现有角色 ID / 规范化 alias 和模板优先级解析，仅绑定默认模型的真实声明；WMDL 旧画像绑定主模型。未声明 key、默认模型缺失或读取失败保留诊断，换装模型不继承默认模型说明。WMDL 副模型条目保留来源，但现有场景编码不能单独指向该成员，选择返回 `unsupported`。

[Inspector hook](../../src/ui/timeline/inspector/useModelData.ts) 订阅项目、资源根和模板变化，查询、打开列表、重试及选择时读取当前声明。revision 包含项目/挂载解析结果、模型内容与可用的文件版本、模板启用与顺序、实际画像内容、默认模型和场景位置绑定。技术 metadata 仅在查询显式请求时读取。手动选择经目录解析后继续写入现有资源 Motion 对象或 Expression 字符串，预览不经过场景写入。

未配置、成功空清单、读取失败、目标不匹配和当前链路不支持分别保留状态。Agent、独立文件发现与精确标注均已接入同一目录。

### 已实现的 AI 候选位置资源 gate

[ModelCapabilityPort](../../src/services/ai-authoring/ModelCapabilityPort.ts) 的 `resolveSelectionAt()` 接收候选文档、动作 locator 和已保存资源选择，通过共享目录的 `query()` / `resolveSelection()` 解析。[资源 gate](../../src/services/ai-authoring/PerformanceCapabilityGate.ts) 遍历候选中的普通行与 companion，按真实 target、`$speaker`、anchor/offset 和同时间 canonical 顺序校验；新增或移动动作及模型切换均以补丁应用后的事实为准。目标缺失、未配置模型、空能力、读取失败及不支持的选择保留各自诊断。

正式场景与正文铺戏的生产装配均提供非播放目录读取；运行、纠错重试及运行器中的检查点复用等待异步 gate。`ModelCapabilityPort.queryAt()` 接收候选文档与 locator，提供位置化能力和目录 revision；固定模型 V1 Adapter 仅用于固定默认模型的过渡宿主，遇到换装位置返回 `unsupported`。未配置模型保留 prompt 字段级降级；模型读取失败阻止模型调用，不能当作成功的空能力。

[候选 gate 行为检查](../../src/__tests__/PerformanceCapabilityGate.test.ts) 覆盖候选变更、实际目标和顺序；[来源删除与重新生成检查](../../src/__tests__/CustomMotionConversionCommand.test.ts) 验证自包含 tracks 与显式来源操作的职责区别。增强与恢复的跨入口检查见下节；Agent 与后台诊断器复用同一位置解析和目录选择。

### 已实现的增强分组与草稿恢复

[ScopedPerformanceCapabilities](../../src/services/ai-authoring/ScopedPerformanceCapabilities.ts) 为每个处理单元生成非持久化 v2 投影，不经过角色级 `PerformanceCapabilityCatalogV1`。共享上下文提供活动模型范围；每组保留角色、确切模型引用、适用行及其有效位置、左闭右开的 canonical 位置区间、Motion/Expression key 与目录附加的说明。同时间换装按 `(time, statementOrder, companionOrder)` 分界，跨核心区间的 end/offset companion 保留实际模型组。只投影本单元行和时间范围内的模型，不枚举未使用换装或完整资源库；故事文本、行视图与请求预算沿用原有有界策略。

运行器对同一份分组快照生成 prompt 和 fingerprint。fingerprint 包含分组、行/区间、查询上下文及目录 revision；模板顺序/启用/说明、默认模型、模型内容、项目或挂载绑定和动作位置变化使对应输入重新验证。消费者不再匹配画像、求 key 交集或读取默认模型数组。表演处理器版本升为 `performance-processor/v3`，旧版本检查点按既有版本规则失效。

[AiProseEnhancementRestore](../../src/services/ai-authoring/AiProseEnhancementRestore.ts) 异步重查每个检查点；并发表演单元的 fingerprint 对照原始基线，重放的资源 gate 始终校验应用该补丁后的滚动候选。失败丢弃当前单元及后续依赖，保留此前通过的结果；空操作成功检查点也核验 fingerprint。草稿临时投影使用稳定 ID，跨重开保持目录查询上下文一致；正式写入仍由 authoring seam 生成 ID。工作台等待恢复完成并拒绝恢复期间已变化的文档。

[跨换装增强与草稿恢复集成检查](../../src/__tests__/ScopedEnhancement.integration.test.ts) 覆盖同 key 的模型独立说明、仅换装模型可用的 key、单元范围和 companion、检查点复用及配置变化失效、读取失败和真实草稿持久化后的重开。

### Agent、发现与标注的实施对齐

- [Agent resolver](../../src/services/project-agent-service/ProjectAgentPerformanceCatalogResolver.ts) 与 [read tools](../../src/services/project-agent/ProjectAgentReadTools.ts) 直接消费目录。浏览保留各模型来源、说明、状态以及独立文件的显式来源。Agent 不提供 `includeFileMetadata` 参数，不读取或返回模型声明和独立文件的技术 metadata；AI 输出边界按允许字段投影，旧调用参数也不能启用元数据。应用查询接受 source statement/companion ID 或带 before-ID 的拟插入位置，由宿主转换 canonical locator。位置决定活动模型，浏览筛选不覆盖应用位置。
- 分页身份包含目的、位置、筛选及 revision；变化时返回 `pagination_changed`，从 offset 0 重新查询。16 KiB 的注入与工具预算保持有界，分页不拼接不同查询的旧结果。
- [严格写入 gate](../../src/services/project-agent-service/ProjectAgentAuthoringGate.ts) 对完整候选调用位置化资源 gate。编辑器和[独立宿主](../../src/services/project-agent-standalone/StandaloneProjectAgentEngine.ts) 均装配共享目录，恢复和最终提交继续验证。独立宿主每次查询重新发现模板与标注。
- [独立文件发现](../../src/services/live2d/ExternalPerformanceFiles.ts) 复用项目 figure 根、启用模板资产根和挂载根的资源索引，覆盖 `.mtn`、`.motion3.json`、`.exp.json`、`.exp3.json`。身份保留稳定引用，文件 metadata 与声明分开；外部文件及未解析标注不进入当前 scene 可写集合。
- [后台诊断器](../../src/engine/daemons/ValidationDaemon.ts) 使用 canonical events 和共享目录，删除自身的模型时间推导、JSON 清单解析及组合模型 key 并集。
- [真实标注跨入口检查](../../src/__tests__/ScopedEnhancement.integration.test.ts) 对齐手动选择、AI prompt/gate 与 Agent 查询；[Agent 位置检查](../../src/__tests__/ProjectAgentPositionCapabilities.test.ts)、[独立文件检查](../../src/__tests__/ExternalPerformanceFiles.test.ts)和[标注创作检查](../../src/__tests__/PerformanceAnnotations.integration.test.ts)覆盖工具写入、说明保存重开、未安装恢复与兼容往返。

### AI 能力投影与查询迁移

1. **增强按适用范围提供候选。** 一个 AI 单元内，能力按“角色 + 活动模型 + 适用范围”分组，每组包含确切模型引用、适用行与时间区间、Motion/Expression 的 key 和说明。同一角色跨越换装点时分别提供各组；同名 key 的说明留在所属模型组内。同时间的模型切换按共享上下文投影的顺序归属到具体行。新增或移动动作的最终适用范围由写入 gate 重新解析。
2. **V1 只承接固定模型的结果。** `PerformanceCapabilityCatalogV1` 的角色级 key 数组没有模型和范围字段，仅供已经固定模型上下文的查询使用。多模型浏览和跨换装增强使用带范围的非持久化投影；prompt 序列化及 Agent 查询结果一并迁移，保留各组的模型和范围。`ModelCapabilityPort` 同步迁移到接收文档及动作位置的目录 Interface，替换仅按角色 ID 返回 key 数组的查询方式。
3. **Agent 区分浏览和应用查询。** `searchCharacterCapabilities` 增加查询目的、目标位置和可选模型筛选。浏览模式返回按模型区分的候选；应用模式接受现有目标行或新动作的拟插入位置，宿主将其解析为 scene locator，再查询该处活动模型。现有 companion 使用父行和 companion 行定位；拟插入位置保留时刻、同时间顺序及必要的 speaker/anchor 上下文。模型筛选用于缩小浏览范围；应用查询使用位置解析出的模型。分页结果保留模型引用，分页查询身份包含查询目的、位置、模型筛选与目录 revision。
4. **写入与恢复使用同一位置解析。** AI patch 应用得到候选场景后，资源 gate 按候选中每条动作的位置解析模型，包括补丁新增、移动动作及模型切换的影响。手动选择也使用该位置解析。增强运行和草稿恢复的 fingerprint 都包含能力分组、适用范围与目录 revision；恢复重放使用相同目录 Interface 重新查询和校验。

这些查询与投影的升级随消费者迁移一起交付；场景仍保存既有 Motion/Expression 选择值。

读取结果至少区分：未配置模型、成功但没有资源、资源读取/解析失败。没有模型时保持既有 AI 字段级降级；失败不能伪装成合法空能力。目录中的独立文件在本次范围内可以被发现和描述，但没有当前 scene 选择编码的条目不会进入可写能力集合。

缓存 revision 覆盖项目/挂载解析、模型文件版本、启用模板及顺序、标注内容和场景模型绑定，包括旧画像使用的角色默认模型引用。默认模型引用变化时重新绑定旧画像；动作位置或模型切换变化时重建适用范围。失败允许后续重试。AI 的 fingerprint 包含查询上下文和目录 revision；分页与有界投影继续保留，不把全资源库塞进 prompt。

## 5. AI 动作信息模板如何归入目录

保留 profile-only 模板包的价值：社区可以只分发动作解释，用户也可以只编辑解释。统一后，这类模板是目录的语义标注来源，其条目本身不宣称某个动作可用。

迁移按两步处理：

1. **先接入现有 v1。** `PerformanceProfileProvider` 暂作输入 Adapter。角色 ID/alias 匹配仍用现有规则；匹配成功后，以该场景角色 `meta.characters[].model` 的默认模型引用作为旧画像的绑定模型。其 `{ key, description }` 按“默认模型引用 + 资源类型 + 原始 key”精确附加。场景中的换装或 `characterPresence.params.model` 只改变动作位置的能力查询，旧画像继续绑定默认模型。默认模型缺失、读取失败或未声明该 key 时保留标注诊断；仅在其他模型存在的 key 仍可作为该模型的真实能力使用，说明由该模型的精确标注提供。没有 profile 的真实资源仍可出现在目录中。
2. **确切资源标注。** `performanceAnnotations[]` 保存独立 `schemaVersion: 1` 文档，身份为模型引用、资源类型与原始 key，或独立文件稳定引用与类型。版本、未知字段保真和不支持判别值的拒绝规则见 [ADR-0040](0040-performance-annotation-artifact.md)。旧 v1 parser 保持独立。

项目显式标注优先于模板标注，同级不同描述产生冲突并停止附加有效说明；相同描述保留多份来源。模板 namespace 和资源 namespace 分别保留，资源 namespace 取显式发现信息。说明缺少资源时作为未解析草稿保存，不生成能力。

角色 alias 用于定位旧资料；匹配后的模型绑定遵循上述默认模型规则。跨角色借用资源时，应用目标仍是原 target，说明跟随已选定资源；legacy 角色级资料只附加到匹配角色默认模型的条目。

AI 增强和项目 Agent 最终从第 4 节定义的能力投影获得模型、适用范围及各自的“可写 key/选择值 + description”。`PerformanceCapabilityCatalogV1` 仅用于固定模型上下文的过渡 Adapter；跨模型结果保留分组。`profile` 和 `intersectedProfile` 的匹配、求交集和说明附加集中到目录，消费者只负责投影；profile 的匹配与失效信息留在诊断中。

设置中的既有表演模板入口包含“确切资源说明”：从共享目录选择模型资源或独立文件，填写说明并保存至项目或本机说明模板。可显式填写确切身份保存未安装资源草稿；恢复关联按完整身份进行。导出 `manifest.v2.json` 后可打包 ZIP 导入，包内无需携带资源；未知字段随所属标注保留。

## 6. 场景契约与播放边界

- 第一阶段继续写当前 `{ kind: 'resource', key, durationSeconds?, fadeInSeconds? }`，Expression 继续写当前字符串；不因为目录内部统一就强制二者改成同一种持久化对象。
- 内联自定义 Motion 继续保存 `tracks` 和 `derivedFrom`。它是场景中的自包含动作实例，目录可展示实例摘要，但不自动注册成可复用资源或引入另一套 parameter track 叠加模型。
- 校验现有自定义实例时，遵循 Custom Motion 契约；目标参数匹配信息作为诊断，不把模型范围写入持久化约束。重新生成时才要求 `derivedFrom` 来源存在。资源目录不把来源 key 当成自定义动作的执行许可证。现行非播放 gate 已遵循这一边界。
- 资源时长继续由现有统一 source preparation 物化。将来复用元数据读取时，应保持有限周期、组合模型、错误回退和显式 fade 的现有规则；compiler 不读取目录或文件。
- 外部 Motion/Expression 的可执行 source 编码、注册接入和执行兼容规则是后续独立工作。已有 registry 保留；此方案不重建 registry，也不触发外部资源注册。
- runtime 的 `runtimeKey`、队列、采样、曲线缓存和所有播放行为保持现有职责。目录条目 ID、短名和 AI 说明不穿透成新的播放命令。

## 7. 取舍与后果

| 方案 | 取舍 |
| --- | --- |
| 只合并 KSM 文档或给字符串数组增加 description | 改动小，但保留了模型来源丢失、活动模型分叉和各入口自行解析的问题；不作为统一方案。 |
| 将所有说明写进模型 JSON 或强制把说明和动作文件打包 | 资源与说明容易绑定，但破坏只分发说明的模板用途，也要求改写用户/社区模型；不采用。 |
| 把通用 `ResourceIndex` 扩成处理模型生命周期、AI 画像和场景动作的总模块 | 可以共用列表，但让背景、音频等资源也承担 Live2D 的模型和语义知识；不采用。 |
| 共享 Live2D 目录，资源发现与语义资料作为输入 Adapter | 在 Live2D 层统一来源绑定、说明附加和上下文解析，复用通用索引；这是采纳方案。 |

代价是需要迁移现有入口并引入显式来源、状态和缓存 revision；第一阶段继续读取旧 profile，存在过渡 Adapter。收益以删除消费者中的重复知识衡量：活动模型推导、key 并集合并、画像求交集和副模型描述剥离集中到目录，输出 Adapter 只做展示、分页及现有契约编码。

模型来源不再被字符串去重抹掉，因此某些过去只显示一项的浏览结果会出现多个来源候选；这必须由模型适用范围和歧义诊断解释，不能重新用“取第一项”消除冲突。

## 8. 实施阶段与验收

| 阶段 | 非播放侧改动 | 可以独立验收的结果 |
| --- | --- | --- |
| 1. 资源读取与上下文 | 建立带来源和显式失败状态的模型资源读取 Interface；复用文件访问 seam；统一动作时刻/目标模型解析 | 同一 scene locator 在 Inspector、AI 增强和 Agent 得到相同模型上下文；各模型相同 key 不丢来源 |
| 2. 目录与语义 | 建立共享目录；将旧 profile 按角色默认模型绑定为标注输入；保留模板优先级和诊断 | 默认模型保留旧说明，换装模型同名 key 使用自身标注；profile 缺失不使资源消失 |
| 3. 迁移消费者 | 选择器改用目录；升级 AI 范围投影、Agent 位置查询与资源 gate；同步 fingerprint 和恢复重放；修正自定义来源依赖检查 | 同一单元跨换装仍能按位置选对动作和说明；Agent 浏览及应用查询保留模型信息；删除各入口重复的 key 合并和说明剥离逻辑 |
| 4. 扩展发现与标注创作 | 将独立文件作为“已发现”条目接入；为确切资源标注另定版本化保存方案 | 外部文件可索引、可描述但不会被当前 AI patch 或选择器错误写成模型 key |

Inspector 目录已由 [目录行为测试](../../src/__tests__/Live2DPerformanceCatalog.test.ts) 和 [Inspector 资源选择与保存测试](../../src/__tests__/InspectorResourceControls.test.tsx) 验证；增强分组与草稿恢复已由上述集成检查验证；Agent、外部发现和精确标注已由下列跨入口检查验证。

主要验收场景：

1. 同一增强单元跨越换装点，默认模型没有 `wave`、换装模型有：prompt 按模型和适用行/区间提供候选；换装后的选择正常通过 gate，换装前的同 key 选择返回当前位置不可用。补丁新增或移动的动作按候选场景重新解析。
2. 默认模型与换装模型都声明 `wave`，前者为挥手、后者为转身，旧画像说明为“挥手”：默认模型保留该说明；换装模型保留可选 key，使用其精确标注或保持无说明。两份资源按来源和适用范围分别展示，默认模型说明保留可用。
3. profile 引用了默认模型未声明的 key：保留标注诊断，不增加默认模型的可写动作；仅换装模型声明该 key 时，该模型仍可选择它。模型新增未标注 key 仍为真实能力。
4. `mygo/anon/wave` 是一个完整 SDK key：精确保留；没有显式 metadata 时，不把前缀解释为资源 owner。
5. 相同物理动作文件由多个模型条目引用并带不同声明 metadata：保留各模型绑定。
6. 未配置模型、模型合法无动作、读取失败分别产生不同结果；失败后资源恢复可以重新读取。
7. 已转换的自定义 Motion 仍在，而原始 key 或文件被删除：普通读取与非播放校验不要求来源恢复；显式重新生成返回来源缺失。
8. 模板排序、启用状态、说明或角色默认模型引用更新改变目录 revision 和 AI fingerprint；默认模型引用更新后旧画像重新绑定。换装点或动作位置变化使适用范围与 fingerprint 更新，草稿恢复重新查询并校验；已保存的场景动作选择保持原值。
9. 独立 `.mtn` / `.motion3.json` / 表情文件可被发现，但没有创作到执行链路时不进入当前可写能力。
10. 本地 `@mount` 引用按现有资源规则读取；模板采用、协作 projectize 与未知字段保真继续遵循既有契约。
11. Agent 浏览同一角色多个换装模型时，同名 key 保留各自模型和说明；指定换装前、换装后的目标行或拟插入位置时，只返回相应位置的可写能力。分页继续保留模型信息，查询位置或目录 revision 改变后从新查询第一页开始。

以下行为检查覆盖上述契约：
[资源 resolver](../../src/__tests__/ResourceAuthoringResolver.test.ts)、
[模型清单读取](../../src/__tests__/Live2DModelResources.test.ts)、
[画像匹配与能力构建](../../src/__tests__/PerformanceProfileProvider.test.ts)、
[AI 增强能力](../../src/__tests__/useEnhancementCapabilityPorts.test.ts)、
[Agent 目录](../../src/__tests__/ProjectAgentPerformanceCatalogResolver.test.ts) 和
[资源时长物化](../../src/__tests__/Live2DResourceMotionDuration.test.ts)。

## 9. 文档归属

本文是已接受并实施的非播放侧目录契约；精确标注 artifact 的独立版本与保真规则由 ADR-0040 定义。KSM-0004/0005 继续保留历史语境，旧 scene v3、独立叠加轨道和 registry 草案不恢复为当前规则。模板作者使用流程见[中文模板指南](../cn/template-system.md)和[英文模板指南](../en/template-system.md)。外部文件执行编码和注册仍是独立工作。


实施验证（2026-11-05）：`npm run check` 退出 0，589 个测试文件、7487 项测试通过，TypeScript、仓库卫生和第三方声明检查通过。真实标注的手动/增强/Agent 跨入口检查、独立宿主工具写入、后台诊断及说明包 ZIP 导入均已纳入测试。文档本地链接与 diff 检查通过；未进行浏览器视觉检查。
