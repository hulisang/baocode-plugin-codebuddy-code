# baocode-plugin-codebuddy-code

将腾讯 [CodeBuddy Code CLI](https://cnb.cool/codebuddy/codebuddy-code)（`@tencent-ai/codebuddy-code`）通过原生 ACP 协议（`codebuddy --acp`）接入 [BaoCode](https://github.com/baocode-dev/baocode) 的社区插件（API v2）。

> BaoCode plugin (API v2) for Tencent CodeBuddy Code CLI over native ACP with isolated multi-account OAuth sessions, API key slots, shared `~/.codebuddy/models.json` custom models, Credits quota tracking, and daily check-in.

## 核心特性

- **强制隔离的多账号 OAuth 会话链**：每个浏览器登录槽位拥有独立隔离的 `HOME / USERPROFILE` 与 `refreshToken` 链，绝不复用或读取本机 CLI 凭证，避免与终端 `codebuddy` 或 WorkBuddy 桌面端互相踢下线。支持国际版（Google / GitHub）、国内版（微信 / 手机号）、iOA 企业版与私有化部署。
- **托管 API Key 槽位与负载均衡**：API Key / Auth Token 加密存入系统密钥链，支持 `manual`、`fill-first`、`round-robin`、`most-remaining` 四种多账号负载策略与并发会话隔离。
- **全局共享的自定义模型管理（原生多字段表单）**：通过 BaoCode 原生 `promptForm` 单弹窗添加或编辑 OpenAI 兼容自定义模型（老版本客户端自动回退 `promptInput`），支持上下文窗口上限与多档位（如 `128K, 200K, 400K`）、最大输出 token、工具调用 / 图片输入 / 深度思考能力开关，以及 `reasoning.supportedEfforts` 六档推理等级开关（`minimal / low / medium / high / xhigh / max`）与 `reasoning.defaultEffort` 默认档位。写入本机 `~/.codebuddy/models.json`（不写 `availableModels`，保留全部官方模型）并自动同步至所有 OAuth 账号槽位。
- **只读 Credits 额度追踪与明细折叠**：使用当前 `accessToken` 只读查询 `get-user-resource`（从不主动轮换 `refreshToken`），支持周期包与一次性积分包统计及模型倍率展示。账号卡片默认单行显示总 `Credits` 进度条，点击操作栏「展开 / 收起额度明细」可通过本地缓存秒切各积分包明细。
- **紧凑版 Buddy 加油站每日签到**：所有 OAuth 账号合并在一张签到卡片中，每个有活动的账号仅占一行并带连签天数、累计 Credits、状态徽章与行内签到按钮；活动截止日期与暂无活动的账号折叠进副标题。支持单账号签到与一键全部签到，幂等且不轮换 `refreshToken`。
- **WorkBuddy 成长空间猫猫旅行（派送与到点自动领奖）**：直接复用插件 OAuth 槽位令牌查询与操作猫猫旅行（不轮换 `refreshToken`）。支持弹窗手动选择旅行地点或自动选取奖励上限最高地点、多账号紧凑状态卡片、到点自动领取旅行奖励并实时刷新 Credits（默认开启，支持启动/唤醒自动补领），以及可选的每日自动派出开关。
- **CLI 一键安装与更新**：状态面板中的 CodeBuddy Code CLI 卡片支持直接「检查更新」、未安装时一键调用官方原生脚本「安装」，以及发现新版本时一键执行 `codebuddy update` 原地升级。
- **完整 ACP 能力**：实时模型列表、权限模式（`default / acceptEdits / plan / auto / dontAsk / bypassPermissions / fullAccess`）、推理强度（`thought_level`）、上下文窗口切换（`context_window`）、斜杠命令与已安装技能、图片输入、文件编辑监听、上下文用量与 MCP 转发。

## 快速开始

### 1. 安装 CodeBuddy Code CLI

推荐使用官方原生安装脚本（独立二进制，无需依赖 Node.js，安装和启动更快）：

**macOS / Linux：**

```bash
curl -fsSL https://www.codebuddy.cn/cli/install.sh | bash
```

**Windows（PowerShell）：**

```powershell
irm https://www.codebuddy.cn/cli/install.ps1 | iex
```

安装完成后运行 `codebuddy --version` 验证（也可以通过 `npm install -g @tencent-ai/codebuddy-code` 安装）。

### 2. 在 BaoCode 中安装插件

打开 BaoCode 侧边栏 **插件（Plugins）**，选择从 GitHub 安装并输入仓库地址：

```text
https://github.com/hulisang/baocode-plugin-codebuddy-code
```

或直接按标签安装指定版本：

```text
github:hulisang/baocode-plugin-codebuddy-code#v0.10.0
```

本地开发链接方式：

```bash
git clone https://github.com/hulisang/baocode-plugin-codebuddy-code.git
```

然后在 BaoCode 中使用本地链接（Link）模式指向克隆目录。

### 3. 登录账号

在 **插件 → CodeBuddy Code** 中点击「浏览器登录新账号」或账号区「添加账号」，选择区域/通道（国际版、国内版、iOA、私有化部署）完成浏览器授权，或添加官方 API Key 槽位。

## 多账号隔离说明

- OAuth 槽位凭证独立存放在 BaoCode 插件数据目录下的 `accounts/<id>/home/`，索引文件 `accounts.json` 不保存明文密钥或令牌。
- 由于 CodeBuddy CLI 通过 `USERPROFILE` / `HOME` 定位登录凭证文件，启用 OAuth 槽位时会将其进程环境变量中的 `HOME`、`USERPROFILE` 与 `CODEBUDDY_CONFIG_DIR` 指向对应槽位目录，并清除环境变量中的 `CODEBUDDY_API_KEY` / `CODEBUDDY_AUTH_TOKEN` 防止覆盖；CodeBuddy 内置终端命令看到的 `HOME` 也会指向该槽位目录。
- API Key 槽位使用系统密钥链存储密钥，保持本机 `HOME` / `USERPROFILE` 不变。
- 凭证元数据解析兼容 Keycloak JWT 回退提取与 `.logged-out` 登出标记检测。

## 自定义模型（`~/.codebuddy/models.json`）

- 自定义模型作为独立于账号槽位的共享模型源维护，同时供终端 `codebuddy` CLI 与所有 OAuth / API Key 槽位共用，在模型选择器中显示为 `custom-local:<id>`。
- 写入时故意不生成 `availableModels` 字段，避免隐藏 CodeBuddy 官方内置模型。
- 新建自定义模型时，上下文窗口上限与最大输出 token 默认留空（留空时不硬写默认值，由 CLI 自行决定），6 个推理档位开关默认全开；若关闭「支持深度思考」，保存时会自动忽略推理档位配置。
- 注意：CodeBuddy CLI 原生 `models.json` 格式要求明文保存自定义模型的 `apiKey`。

## 插件操作（Actions）

| 操作 | 说明 |
| --- | --- |
| **CLI 安装 / 检查更新 / 更新**（`install` / `checkUpdate` / `update`） | 在 CLI 状态卡中检测官方最新稳定版、未安装时一键执行官方原生脚本安装、有新版本时一键执行 `codebuddy update` 升级 |
| **浏览器登录新账号**（`addOAuth`） | 弹窗选择区域/登录通道（默认跟随插件设置）与备注名，在隔离目录中完成独立 OAuth 登录 |
| **添加 API Key**（`addApiKey`） | 表单录入 `CODEBUDDY_API_KEY`、后端版本与备注名，加密存入系统密钥链 |
| **添加自定义模型**（`addCustomProvider`） | 单弹窗录入模型 ID、接口地址、API Key、上下文档位、最大输出、能力开关与推理档位 |
| **编辑 / 删除自定义模型** | 在自定义模型卡片中直接编辑单模型全部参数或删除并同步所有 OAuth 槽位 |
| **刷新模型**（`refreshModels`） | 重新探测当前账号槽位的可用模型、推理强度与上下文窗口档位 |
| **刷新额度**（`refreshQuota`） | 只读刷新已启用 OAuth 槽位的 Credits 额度与签到状态 |
| **展开 / 收起额度明细**（`toggleQuotaDetails`） | 通过本地缓存即时切换账号卡片中的单个积分包明细展开或单行折叠状态 |
| **每日签到**（`dailyCheckin`） | 单账号行内签到或一键为全部已启用 OAuth 槽位执行 Buddy 加油站签到 |
| **猫猫旅行**（`catTravel`） | 查看旅行进度、弹窗选点派出猫猫旅行，或在到点后领取旅行奖励积分 |

## 插件设置（Config）

| 配置项 | 说明 |
| --- | --- |
| `binaryPath` | 可选，`codebuddy` 可执行文件自定义路径（留空自动从 `PATH` 查找） |
| `extraArgs` | 可选，启动 `codebuddy --acp` 时附加的额外 CLI 参数 |
| `environment` | 默认区域 / 版本（`default` / `internal` / `ioa` / `cloudhosted` / `selfhosted`），用于无托管槽位兜底及登录弹窗默认预选 |
| `apiKey` | 可选兜底 `CODEBUDDY_API_KEY`（仅无托管账号槽位时生效，系统密钥链存储） |
| `authToken` | 可选兜底 `CODEBUDDY_AUTH_TOKEN`（仅无托管账号槽位时生效，系统密钥链存储） |
| `autoClaimTravel` | 猫猫旅行到点自动领奖（默认开启）：BaoCode 运行期间到点自动领取积分并刷新额度，启动时自动补领已到达行程 |
| `autoDepartTravel` | 每日自动派出猫猫旅行（默认关闭）：BaoCode 运行期间每日自动为已启用且已领养 Buddy 的 OAuth 账号派出（自动选最高奖励地点） |

## 已知限制

- CodeBuddy Code 的 ACP 服务端目前未暴露 `session/list`，因此历史外部 CLI 会话不会出现在会话列表中；BaoCode 内的活跃会话支持通过 `session/load` 恢复。
- API Key 槽位不具备用户计费令牌，不支持额度查询、每日签到与猫猫旅行。
- 猫猫旅行的自动派出与到点自动领奖依赖 BaoCode 运行；若到点时 BaoCode 处于关闭状态，将在下次启动 BaoCode 时自动补领。

## 图标声明

`icon.svg` 与 `icon-dark.svg` 改编自 `@tencent-ai/codebuddy-code` 内置官方标志（`dist/web-ui/logo.svg`，调整为居中正方形 `viewBox`）。

## License

[MIT](./LICENSE)
