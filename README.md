# 画布桥 · Canvas Bridge

让支持 MCP 的 AI 助手在 **MasterGo 里直接创建和修改可编辑图层**。你可以从一句需求开始做页面，也可以让助手只改现有画板的一张卡片。助手只能操作当前打开文件的当前页面。

画布桥是独立第三方项目，使用 MasterGo 公开插件 API，不是 MasterGo 官方 MCP。它操作的是设计图层，不会生成前端代码，也不做持续双向同步。

## 第一次使用

准备 **Node.js 20 或以上版本**、支持本地 `stdio` MCP 的 Agent，以及同一台电脑上的 MasterGo 桌面端。需要安装两端：**Agent 运行 npm 包，MasterGo 运行配套插件**。只配置其中一端还不能读写画布。

### 1. 在 Agent 中添加 MCP

在 WorkBuddy 或使用 `mcpServers` 格式的客户端中，将下面的条目合入已有配置，不要覆盖其他服务：

```json
{
  "mcpServers": {
    "canvas-bridge": {
      "command": "npx",
      "args": ["-y", "@icedly/canvas-bridge"]
    }
  }
}
```

如果客户端提供表单，选择 **stdio**，命令填 `npx`，参数分两项填 `-y` 和 `@icedly/canvas-bridge`。参数不写版本号，`npx` 会取 npm 官方源的最新正式版。PI-Desktop 的项目配置使用 `.agents/servers/canvas-bridge.json`，内容如下（不是 `mcpServers` 外层格式）：

```json
{
  "id": "canvas-bridge",
  "label": "画布桥",
  "transport": "stdio",
  "command": "npx",
  "args": ["-y", "@icedly/canvas-bridge"],
  "timeoutSeconds": 120
}
```

保存后重新加载客户端的 MCP 配置。首次运行 `npx` 需要联网下载；此后由适配器启动或复用本机 Hub。不需要配置 `--url`、启动独立终端或登录管理页。

建议把客户端的**工具调用超时**设为 120 秒。Hub 默认给单条画布命令 60 秒；适配器按正在运行的 Hub 公布的 `commandTimeoutMs` 再多等 5 秒收取回执。需要延长时，在启动 Hub 前设置 `MASTERGO_HUB_COMMAND_TIMEOUT`（正整数毫秒），并相应延长客户端超时，给连接、绑定和收取回执留足余量。旧 Hub 不公布预算时，适配器按 60 秒与本地该变量的较大值再加 5 秒；若旧 Hub 单独配置了更长预算，请在适配器配置相同值或升级 Hub。超时不表示写入未生效，不要重放。

### 2. 在 MasterGo 中安装并开启插件

1. 在 MasterGo 的「插件」面板搜索「画布桥」安装并运行。要自己改代码，或社区里暂时装不到，改用开发者模式：取 [画布桥插件 ZIP](https://unpkg.com/@icedly/canvas-bridge@latest/dist/canvas-bridge-mastergo-plugin.zip)，解压到一个长期保留的目录，在「插件 → 开发者模式 → 创建/添加插件」中选择解压后的 `manifest.json`。两种方式装的是同一个插件，后续操作一致，开发者模式不需要开发者平台账号。
2. 打开设计文件，运行「画布桥」。插件默认对**当前页面**授权：可编辑，截图、订阅资源与文件变量的读写全部允许。同时只允许一个文件开启 MCP；换文件时先在这里关闭。
3. 点击 **开启 MCP**，保持插件运行。回到 Agent，发送下面这句话。首次出现「待接入」时，Agent 会通过桥接工具完成登记；不用复制配对码。

> 只使用画布桥（canvas-bridge）。告诉我当前授权的页面、画板名称和直接子图层，不做修改。

能说出当前页面和里面的图层，就说明两端已连通。授权在开启时一次性生效：没有只读开关，也不需要逐项勾选权限。切换页面或换文件后，重新开启一次 MCP。

开发者模式需要重新获取 ZIP 时，也可以直接从 npm 包取出同一个文件。在空目录执行：

```sh
npm pack @icedly/canvas-bridge --ignore-scripts
tar -xf icedly-canvas-bridge-*.tgz package/dist/canvas-bridge-mastergo-plugin.zip
```

## 可以直接对 Agent 说什么？

下面的画板名、列名和组件库名是示例，可换成自己稿件中的名称。

### 从空白画布设计一个全新 UI

> 用画布桥自由绘制一个 390 像素宽的移动端预约确认界面。顶部显示门店和预约时间，中间列出服务及价格，底部是“确认预约”按钮。用纵向自动布局；服务名称变长时要换行并推开下一行。不要查询组件库。完成后读回画板，确认内容是可编辑图层而不是一张图片。

这里用 `create_design` 创建画板、文字和形状，再用 `get_node_tree` 核对布局。如果没指定设计来源，Agent 会先询问自由绘制还是使用组件库。

### 组织一整页业务界面

> 在当前授权页面中新建一个名为“任务工作台”的桌面画板，不改已有内容。左边是导航，右边上方是工具栏，下方并排放“待办、进行中、已完成”三列，每列两张卡片。列间距 24，卡片间距 12。请读回图层树，确认三列是横排、每列的卡片是纵排。

这里的“新页面设计”是在当前 MasterGo 页面内新建界面画板，不是另建文件或切换到未授权的页面。

### 调整现有画板，不推倒重画

> 先读当前看板，只调整“待办”列：把卡片间距改为 16，把第一张卡片标题改成“安排下周评审”，再把最后一张移到第一张之后。保留卡片原有 ID，不重建整列，不动另两列。完成后报出新顺序。

`update_node` 改文字或布局，`edit_structure` 移动、复制或删除普通图层。写入前先读快照，可以避免覆盖你在同一时间刚做的修改。

### 用现有组件库补一段工具栏

> 只修改当前画板的工具栏。用我已订阅的组件库放置一个主按钮和一个搜索框，按钮文案为“创建任务”。如果有多个合适的库，先让我选一个；缺少搜索框就告诉我，不要用矩形冒充。完成后确认两个图层都是原生实例。

先在插件开启**资源访问**。Agent 用 `list_resources` 查订阅目录，按具体组件键调用 `create_component_instance`。后续可让它只改某个实例公开的文字或变体，不改母组件。并非所有库都公开完整变体选项；没有依据时不要猜 `Large` 等值试写。

### 先设计颜色 token，再做多页 UI

在测试文件中开启 MCP 即可：变量创建权限默认允许。创建的是**文件级**本地变量和缺失的集合；设计来源仍可选择自由绘制。

创建权限同样覆盖删除：`delete_variable` 一次只删除一个本地变量，但影响范围是整个文件。删除前说明影响面；宿主不能枚举引用该变量的图层。返回 `deletionPending: true` 时用 `list_resources` 复核，不要重发。

`ensure_color_variable` 核对集合、语义名、类型和颜色，缺失时创建，已有合适变量时返回原 ID；不会因为色值相同合并不同用途。创建变量和把变量绑到填充是两件事：验收时看两个填充的 `colorStyleId` 是否等于同一个变量 ID，也可在 MasterGo 面板手动改该变量，观察两个界面是否一起更新。切到另一 MasterGo 页面需要为新页面重新开启范围，变量仍属于同一文件。未开放创建权限时，仍可按已有权限绑定已确认的本地变量。

创建仍只针对本文件变量：不透明 `#RRGGBB` 颜色，以及可绑到内边距、圆角、宽高、透明度、描边宽度、效果参数、字号/行高/字距/段落间距/字重的数值。多模式集合需要显式声明每个模式的名字和值，切模式只作用于当前页面。不修改已有变量定义。订阅团队库里的颜色、数值、文本、布尔变量都能直接绑：传它的 `ukey`，宿主会先把该团队库变量导入本文件再绑定，不是等值复制。布尔与文本变量由你在编辑器里建好，工具只负责绑定。团队库的颜色与间距还常常是以**样式**发布的（Ant Design、MasterGo Design 都是这样，其 `style.colors` 为空），这类用 `apply_team_style` 套用。自动布局间距做不成可绑定的变量——官方 `variables` 文档的「属性参数一览」只有八族属性，其中没有 `itemSpacing`；间距联动要走路 `spacingStyleId` 的样式，不是变量。

### 给已有图层绑定颜色变量

> 把当前画板中名为“品牌色样”的矩形的第一个纯色填充绑定到本文件已有的颜色变量“品牌主色”。先核对图层和变量，再绑定；最后读回引用确认，不要只比较颜色看起来是否相同。

需要资源访问。`variableId` 可以是本文件里的颜色变量 id，也可以是订阅团队库中颜色的 `ukey`（宿主先把该团队库变量导入本文件再绑定，不必手动导入），其他取值在写入前被拒绝。`bind_color_variable` 建立的是真实变量引用，不是把颜色值复制一次。描边颜色用 `target: "stroke"` 绑到 `strokes[index]`，与填充共用同一套证据规则。

`index` 从 0 起算，`fills[0]` 是**最底层**填充，与右侧面板自上而下的显示顺序**相反**，按面板顺序数下标会绑到另一层。要绑渐变里的某个色标，再传 `gradientStopIndex`（同样从 0 起、按 `gradientStops` 顺序）：只改该色标的引用，不改填充项级引用，也不动渐变手柄和 transform。回执里的 `variableSource` 区分 `file` 与 `team-library`：本地 id 会读回与该 id 完全一致的 `colorStyleId`，团队库 `ukey` 没有这种 id 级证据（落地的是导入副本的 id），只确认产生了新的变量引用。

### 用数值 token 统一圆角、内边距和字号

> 在这个应用里建数值 token 集合“预约应用”，准备 `space/card` = 16、`radius/card` = 12、`font/title` = 20。把两张卡片的内边距和圆角绑到对应 token，把卡片标题绑到字号 token。已有同名同值的就用原 ID，同名不同值就停下来问我。

`ensure_number_variable` 与颜色 token 用同一套核对规则：精确集合名、语义路径、模式和值相符才复用。`bind_number_variable` 的 `target` 只能是文档化的属性：`padding:all|top|right|bottom|left|topBottom|leftRight`、`radius:all|topLeft|topRight|bottomRight|bottomLeft`、`dimension:width|height|maxWidth|maxHeight|minWidth|minHeight`、`opacity`、`stroke:all|top|right|bottom|left`（描边宽度）、`effect:x|y|blur|spread`（需传 `effectIndex` 指向 `effects[]` 中的一项）、`fontSize`、`lineHeight`、`letterSpacing`、`paragraphSpacing`、`fontWeight`。`variableId` 同样可用本地数值变量 id 或订阅团队库中数值 token 的 `ukey`。调用后核对当前图层的目标属性值，并用 `getLayerVariableValue` 读取变量在该层解析出的数值；团队库 `ukey` 落地的是导入副本 id，按该 token 文档化的模式值核对。二者相等不是目标属性已引用该变量的证明；缺少可靠属性级证据时，按 `RESULT_UNCONFIRMED` 处理，不重复绑定。

**自动布局间距（`itemSpacing`）不能绑定变量**：官方 `variables` 文档的「属性参数一览」把可绑属性列为八族（`baseProperty`、`strokeProperty`、`radiusProperty`、`paddingProperty`、`dimensionProperty`、`effectProperty`、`gridProperty`、`textProperty`），这张表里没有 `itemSpacing`。要联动间距就改用团队库的 `spacings` 样式：`list_resources(kind: "team-style")` 取 `ukey`（条目里 `family: "spacings"`），再用 `apply_team_style` 落到 `spacingStyleId`，回读的样式 id 必须与导入 id 精确相等。需要立刻见效的固定值仍可直接写数值。

### 做浅色/深色两套主题（多模式）

> 建一个“主题”集合，让 `surface/base` 在 Light 是 `#FFFFFF`、在 Dark 是 `#111111`；把某张卡片的填充绑到它，然后把这个页面切到 Dark。

多模式必须用 `modes` 显式声明每个模式的精确名字和值，例如 `ensure_color_variable({ collectionName: "主题", name: "surface/base", modes: [{ name: "Light", color: "#FFFFFF" }, { name: "Dark", color: "#111111" }] })`。新建集合会按声明建立并命名模式；集合已存在但模式名对不上时停下澄清，不改模式名，也不会悄悄加模式。

切换模式用 `set_variable_mode`，需要文件级变量访问权限（默认已允许）。切换影响该页所有跟随模式的图层，不改集合默认模式；动手前先说明影响。未传 `probeLayerId` 时只记录同步调用成功；传入一个已使用该集合的图层，才会读回该层实际生效的模式。

### 只做视觉检查，不动稿件

> 只读检查当前画板：先看图层树，再导出画板截图，指出标题截断、卡片重叠和留白不一致的位置。请区分截图中看到的问题与仅从布局属性推测的问题，不修改任何图层。

截图权限默认允许。`get_screenshot` 导出授权节点的 PNG，不截桌面；查看图片需要 Agent 和模型支持图片输入。

## 工具速查

日常用自然语言即可；这张表用于理解 Agent 为什么调用某个工具。

| 需要做的事 | 工具 | 结果 |
| --- | --- | --- |
| 检查本机服务、发现已开启的画布 | `service_status`、`list_canvases` | 区分 Hub 正在运行、插件已连接、安装待登记这三种状态 |
| 首次登记，绑定当前连接到指定画布 | `approve_connection`、`use_canvas` | 登记不是画布编辑授权；文件、范围和读写权限仍由插件决定 |
| 确认目标，理解现有设计 | `canvas_context`、`get_node_tree` | 读取当前页、选区、图层 ID、布局和公开实例属性；`get_node_tree` 受 `maxBytes` 预算约束，被截断时用返回的 `cursor` 续读。读结果不带版本指纹，写工具按 `id` 直接定位 |
| 在授权范围内按图层名称或类型定位 | `search_nodes` | 可精确/包含匹配名称、单独按原生类型过滤或同时过滤；扫描、结果或路径截断时先缩小范围再核对节点 |
| 查看实际画面 | `get_screenshot` | 返回指定可导出节点的 PNG，需要截图权限 |
| 回到某个已定位的图层 | `locate_node` | 按精确 ID 滚动缩放到该图层；只改视口，不切页、不改选区或图层数据 |
| 创建界面，迭代普通图层或实例 | `create_design`、`update_node` | 新建原生图层或按 ID 修改；实例只改支持的公开属性 |
| 给多个普通图层套同一份样式 | `update_nodes` | 逐项核对 ID 与快照；中途停止是 MCP 错误，查看逐项回执，已生效项不会整体回滚，不要重放整批 |
| 重排已有结构 | `edit_structure` | 在授权范围内移动、复制或删除普通节点；删除额外支持组件实例，但仍不可跨实例内部或改动组件定义 |
| 查明某次写入到底做过什么 | `get_command_receipt` | 按 `commandId` 查本地回执，不重放命令；`found: false` 只表示未知（未派发或已超出保留窗口） |
| 查找设计资源，使用库组件 | `list_resources`、`create_component_instance` | 查订阅组件、本地颜色/数值变量，或订阅团队库的 `team-color`/`team-number`/`team-string`/`team-boolean` token（`query` 同时匹配库名）；用确定的组件键放置原生实例 |
| 创建或复用文件颜色 token | `ensure_color_variable` | 在指定集合中核对语义名和颜色，返回原生变量 ID；额外需要文件级创建权限 |
| 创建或复用文件数值 token | `ensure_number_variable` | 核对语义名与数值；用 `modes` 声明多模式；同样需要文件级创建权限 |
| 建立颜色引用 | `bind_color_variable` | 绑定整个纯色填充，或按 `gradientStopIndex` 绑定渐变里的单个色标，读回 `colorStyleId`；`variableId` 可用本地颜色变量 id 或订阅团队库的 `ukey`；`target: "stroke"` 时绑描边颜色 |
| 绑定数值变量 | `bind_number_variable` | padding/radius/dimension/opacity/描边宽度/效果参数/文字度量；读回当前图层属性值；等值不是引用证据，缺少证据时结果未确认。不支持自动布局间距 |
| 绑可见性或图层文字 | `bind_boolean_variable`、`bind_string_variable` | 布尔绑 `visible`、文本绑 `textContent`；都可用本地变量 id 或团队库 `ukey`，分别读回 `isVisible` 与 `textContentStyleId` |
| 解除某个属性上的变量引用 | `unlink_variable_reference` | 目标 `fill:color`、`stroke:color`、`textContent`；属性上没有引用时直接拒绝，不盲写 |
| 套用团队库设计样式 | `apply_team_style` | 用 `list_resources(kind: "team-style")` 的 `ukey` 导入并应用颜色/描边宽度/圆角/内边距/间距样式，读回图层样式 id 精确比对；这是自动布局间距唯一可行的联动方式 |
| 切换多模式集合的页面模式 | `set_variable_mode` | 需文件级变量访问（默认已允许）；带 `probeLayerId` 时读回该层实际生效的模式 |
| 删除一个本地变量 | `delete_variable` | 需文件级变量访问（默认已允许）；影响整个文件，宿主不能枚举引用。返回 `deletionPending: true` 时用 `list_resources` 复核，不要重发 |

- **能看到工具，却找不到画布？** 先看插件是否为「已开启」。若为「恢复中」，保持插件和 Agent 运行并重新发现；若连续提示宿主回执超时，可关闭整个「画布桥」插件窗口，从 MasterGo 插件菜单重新打开，核对原范围和权限后开启 MCP，无需重置信任。若已切页，在新目标重新开启。
- **「开启 MCP」不可点击？** 宿主读取超时可点击「重试读取画布」。若另一个文件正在使用 MCP，先在那边关闭：同一时刻只允许一个文件。
- **修改冲突，或提示结果未确认？** `CONFLICT` 时先重读目标。`RESULT_UNCONFIRMED` 若出现在只读查询，核对原授权范围，必要时重新绑定，再读取即可；若出现在写命令，先用带回来的 `commandId` 调用 `get_command_receipt` 查明结果，仍未确认时只读核对，不要重放。
- **文件会去哪里？** 桥接服务在本机回环地址运行。返回给 Agent 的图层信息和按需导出的截图，仍可能被该 Agent 发送给其模型提供方。敏感稿件请按团队策略选择模型和授权范围。
- **怎么更新到最新版本？** Agent 端每次启动 `npx` 都会取 npm 官方源的最新正式版，重新加载 MCP 配置即可。插件端在 MasterGo 的插件社区里更新；开发者模式的安装则重新下载 ZIP 覆盖解压目录，再在开发插件管理里重新加载 `manifest.json`。安装 ID 与已保存的信任不变，不需要重新批准。`1.0.0` 起协议不兼容旧版：升级时请关闭其他会话中的旧版适配器与插件窗口，否则会看到 `VERSION_MISMATCH`。
