# AI-Cowork

用群聊组织多人和多个 Agent 的本机协作平台。React、TypeScript 和 Vite 提供网页，Node.js、SQLite 和 Claude Agent SDK 提供本机服务。

## GitHub Pages 在线演示

静态演示版复用完整版的界面，打开即以 varsha 进入「夜间模式迭代」群。点击任务卡的「查看详情」→「开始执行」，审核产品经理提交的需求。可以打回并填写修改意见，对比新旧版本。通过后，前端和客户端并行交付方案，测试工程师汇总验收清单。

也可以发送 `@项目经理 设计书架分类功能` 新建任务，或从左下角切换身份。回复和产物由固定模板生成。演示不调用模型、MCP 或 Runner，不需要 API Key 或后端。所有修改和文件只保留在当前页面，刷新或点击「重置」即可回到初始场景。不同访客之间不共享数据。

### 本地体验

安装 Node.js 24 和项目指定的 pnpm 后执行：

```bash
pnpm install --frozen-lockfile
pnpm dev:demo
```

`pnpm test:demo` 运行演示测试。使用 `pnpm build:demo` 和 `pnpm preview:demo` 可预览静态产物。演示构建通过 `demo/vite.config.ts` 将前端请求和事件订阅切换到浏览器内的模拟实现，不读取项目的 .env 文件。完整版仍使用 `web/client.ts` 访问 Node.js 服务。

### 发布到 GitHub Pages

1. 在仓库的 Settings → Pages → Build and deployment 中，将 Source 设为 GitHub Actions。
2. 将包含 `.github/workflows/pages.yml` 的变更推送到 `main`。也可以在 Actions → GitHub Pages demo 中选中 `main`，手动运行工作流。
3. 在工作流的 deploy 任务中查看发布地址。每次推送到 `main` 都会重新测试、构建并发布，仅上传 `dist-demo/`。

## 完整版启动

需要 Node.js 24 或更新版本，以及 `package.json` 指定的 pnpm 版本。在项目根目录运行：

```bash
pnpm install
pnpm dev
```

浏览器访问 [http://127.0.0.1:4317](http://127.0.0.1:4317)。用两个浏览器或两个独立浏览器环境分别选择 **varsha** 和 **siena**。varsha 是管理员，可以在左侧「人员管理」添加人员。两种角色加入群聊后都能修改群资料。

也可以构建后启动：

```bash
pnpm build
pnpm start
```

默认监听 `127.0.0.1`。需要在可信局域网内用 IP 打开页面时，运行 `COWORK_HOST=0.0.0.0 pnpm dev`，再访问 `http://<服务端局域网IP>:4317`。也可将 `COWORK_HOST=0.0.0.0` 写入 `.env` 后重启。网页上的身份可直接选择。

默认数据库位于 `data/ai-cowork.sqlite`。同一个数据库同一时间由一个服务进程使用。

## Claude 与本地演示

默认优先使用 Claude Agent SDK。使用本机 Claude 登录或设置 `ANTHROPIC_API_KEY`。可参考 `.env.example`。用 `COWORK_RUNTIME=sdk pnpm dev` 可以检查 SDK 是否成功安装。

若安装时跳过了可选 SDK 依赖，默认模式使用已安装的 Claude CLI。CLI 同样需要有效凭据。CLI 模式将受限资料片段加入上下文。SDK 模式还能按团队权限使用进程内的只读资料工具。

如果暂时没有模型凭据，可以用独立数据库体验整个协作流程：

```bash
COWORK_RUNTIME=demo COWORK_DB=data/demo.sqlite pnpm dev
```

页面会标记为演示模式，由本地固定响应产生 Agent 回复和产物。演示模式无需调用 Claude。

## Agent 日志和超时

群聊右上角的「Agent 日志」可按 Agent 查看执行记录，任务步骤和群聊中的运行卡片也可直接打开相关记录。日志保存在 SQLite，包含运行时、模型、状态、耗时、工具调用及 SDK 返回的 token 和费用。记录从启用后开始采集。

群聊回复和任务步骤默认连续 120 秒没有模型输出或工具进展时会超时，分别用 `COWORK_AGENT_TIMEOUT_MS` 和 `COWORK_STEP_IDLE_TIMEOUT_MS` 调整。收到模型文本、推理流或工具进展会重新计时。执行没有总时限，群成员可手动取消任务步骤。重试会启动一次独立执行。

子 Agent 执行步骤时，模型处理、资料读取和流式正文会显示在群聊执行卡片中。执行未完成时，群聊会保留已生成正文的预览。群成员可从执行卡片取消当前尝试，或在步骤交付后从任务和资料区查看产物。

直连 Anthropic 时，每次调用默认使用 0.25 美元的 SDK 估算上限。使用第三方网关时默认关闭 SDK 估算上限，以网关自己的额度为准。用 `COWORK_AGENT_BUDGET_USD` 可显式指定估算上限，设为 `0` 可关闭。模型调用轮次限制独立计算。

可选接入 Langfuse。将下方配置填入 `.env` 并重启服务：

```dotenv
LANGFUSE_BASE_URL=https://cloud.langfuse.com
LANGFUSE_PUBLIC_KEY=你的_Langfuse_Public_Key
LANGFUSE_SECRET_KEY=你的_Langfuse_Secret_Key
LANGFUSE_PROJECT_ID=你的_Langfuse_项目ID
```

运行开始时用 Agent 名称和步骤名创建 trace，随后追加单轮模型生成、工具起止与结果、模型重试和错误，最后上报执行状态及 SDK 汇总用量。启用 Langfuse 后，默认记录应用传给 SDK 的系统提示和业务输入、可见输出以及工具入参和返回值。模型轮次的上下文和时间以 SDK 可观测事件为准。设置 `LANGFUSE_CAPTURE_CONTENT=false` 可仅上报元数据。演示运行仅记录到本机。

Langfuse 单次请求默认超时 10 秒，可用 `LANGFUSE_TIMEOUT_MS` 调整。连接失败、超时、限流和服务端错误最多额外重试两次。执行记录中可查看最终上报失败原因和 Langfuse 链接。

## 体验流程

1. 以 varsha 进入，打开「Agent 池」，分别添加一个负责协调的 Agent 和至少一个子 Agent。两个 Agent 的职责可以分别填写「需求评审协调」和「整理需求范围」。
2. 新建智能团队，指定主 Agent 和子 Agent。
3. 新建群聊，选择这个团队，将 siena 加入群聊。用另一个浏览器身份选 siena，进入同一个群。
4. 发送普通消息，再用输入框的 @ 选择器提及主 Agent，例如「请为需求评审制定任务计划」。主 Agent 会在群聊里给出任务草案。
5. 打开计划查看各步骤的 Agent。确认后点击「开始执行」。需要调整时，回复群聊里的计划消息并告诉主 Agent。
6. 用 siena 审核当前产物版本。打回会生成一次新的尝试，通过后才推进后继步骤。
7. 在「资料」中上传文件、记录群记忆或查看产物历史。通过 @ 主 Agent 请求汇总。

团队发布的是配置版本。群聊创建时固定团队版本、成员名单和主子角色，每个群拥有独立的实例、消息、任务和资料。Agent 发布后，名称、职责、模型、能力、指令、Skill 和工具引用、运行位置同步到已加入的群聊。已开始的执行、历史消息、审核记录和任务已固定的文件版本保持不变。主 Agent 由业务校验限制在协调入口，任务只能分配给子 Agent。普通对话、执行尝试和审核反馈分别组装上下文。Skill 目前以平台维护的 Markdown 文本注入，团队工具仅包含可选的群资料读取工具。

## 检查

```bash
pnpm test
pnpm build
```

自动化测试通过进程内 API 和 SQLite 验证双身份、群隔离、事件推送、@ 路由、角色约束、资料版本、审核门禁、返工及重启恢复。选择身份是本机试用机制，默认服务仅限本机。

## 我的资料库与文件权限

- 左侧「我的资料库」汇总个人文件、当前所在群的共享文件和任务产物。可按群聊、来源或关键词查找，点文件名可预览、下载或选择历史版本。群记忆和团队资料仍在原入口管理。
- 个人上传仅本人可见，可上传新版本或删除。直接上传到群的文件只属于该群，所有当前群成员可见。离群、被移除或群被删除后，原群资料、版本历史及下载链接均不可再访问。此前下载或已转发的副本仍保留。
- 在群资料的「添加资料」中可从我的资料库导入，也可在文件预览中点「转发」。目标群得到以转发人为提交者、从 v1 开始的普通文件，独立于源文件。系统不附带来源群聊、作者、任务和版本历史。转发前请自行检查文件名、正文和文档内嵌信息。
- 聊天回形针支持本地文件和资料库文件，每条消息最多 10 个附件，本地附件合计最多 5 MB。发送时才保存到群资料。同群文件直接引用所选版本，删除后附件将不可打开。Agent 需要群资料读取权限才能查看附件。
- 使用邀请登录可验证账号身份。本机演示模式允许主动切换身份，仅适合可信环境。

## 邀请登录与服务器试用

邀请模式沿用现有 SQLite 人员和群聊数据。平台是一个可信协作空间，已激活成员仍共享 Agent、团队和工具目录。默认 `demo` 模式适用于本机和可信局域网。

```dotenv
COWORK_AUTH_MODE=invite
COWORK_HOST=127.0.0.1
COWORK_PUBLIC_ORIGIN=http://127.0.0.1:4317
```

1. 用 `pnpm build` 构建后执行 `pnpm start`。执行 `pnpm invite-admin` 为 `varsha` 生成首次邀请码。启动服务和生成邀请时使用同一个 `COWORK_DB`。
2. 无域名时，可在访问端执行 `ssh -N -L 4317:127.0.0.1:4317 <SSH用户>@<服务器公网IP>`，浏览器访问 `http://127.0.0.1:4317`。安全组保留所需的 SSH 入口，应用端口 4317 留在回环地址。
3. 打开「已有邀请码」，填写自选用户名、至少 12 个字符的密码和邀请码。注册后用用户名和密码登录。首次管理员邀请码绑定 `varsha` 的人员记录与管理员权限，已有账号则继续使用原来的名称登录。
4. 管理员在左下角「账号邀请」点击「生成邀请码」可邀请一个新成员，注册时自动建立人员记录。若要给 `siena` 等已有人员开通登录，从该人员所在行「生成邀请」。每个邀请码只能用一次，24 小时过期。停用账号也会撤销其会话和设备令牌。

开放 HTTPS 入口时，把 `COWORK_PUBLIC_ORIGIN` 改为 `https://<入口地址>`，通过同机反向代理转发到回环监听的应用。公网 IP 可使用受信任的 IP 证书，并配置自动续期。以下指令放在已启用 TLS 的 Nginx `location /` 中，代理须覆盖这些头。

```nginx
proxy_pass http://127.0.0.1:4317;
proxy_set_header Host $http_host;
proxy_set_header X-Forwarded-Proto $scheme;
proxy_set_header X-Real-IP $remote_addr;
proxy_buffering off;
```

## 指定 Agent 在本地设备运行

1. 在 Agent 配置的「运行位置」选择「指定本地设备」。邀请模式从本人有效设备中选择，演示模式填写执行器 ID。发布后尚未领取的聊天和任务步骤同步切换设备，服务启动时也会按最新配置校正已有排队记录。正在运行的作业继续使用原设备。
2. 邀请模式下，在左下角「我的 Runner」生成设备 ID 与令牌，再在「授权群聊」选择允许使用这台设备的群聊。设备只能由账号所有者绑定，且只领取已授权群聊的任务。令牌仅展示一次，有效期 90 天，可换发或撤销。`runner.json` 的 `url` 使用 `COWORK_PUBLIC_ORIGIN`，使用 SSH 隧道时需在 Runner 所在设备也建立隧道。旧的 `COWORK_RUNNER_TOKENS` 只在 `demo` 模式生效。
3. 在设备上设置对应值 `COWORK_RUNNER_TOKEN`、`COWORK_RUNTIME=sdk` 和模型凭据，执行 `pnpm runner /绝对路径/runner.json`。自己配置的 MCP 工具在该设备运行，若工具引用环境变量，需要在该设备设置。
4. `runner.json` 只填 `url` 即可执行群聊回复和任务。需要读写本机文件或运行固定命令时，按 Agent ID 配置相应工作区。Agent ID 可以在 Agent 的「运行位置」复制。`demo` 模式跨设备时，仍可使用专用 Runner HTTPS 监听与 `.env` 中的静态令牌。

```json
{
  "url": "http://127.0.0.1:4317",
  "workspaces": {
    "00000000-0000-4000-8000-000000000001": {
      "root": "/work/project",
      "writable": true,
      "commands": {
        "validate": { "command": "pnpm", "args": ["test"] }
      }
    }
  }
}
```

「我的 Runner」每 5 秒刷新一次，展示设备状态及本次服务启动后的最近联系时间。空闲设备每 2 秒请求领取任务，执行中每 10 秒发送心跳。连续 30 秒没有通过认证的轮询或有效心跳时显示离线。启动服务和换发令牌后，首次连接前显示尚未连接。群聊中仅显示该群绑定设备的状态和授权问题。设备在线仍需授权群聊才能领取任务。

工作区默认只读，主 Agent 的本机文件访问也保持只读。子 Agent 可以使用设备预配置的命令，模型只选择命令名。设备管理员负责配置可信命令。将仓库清单上传到团队资料库，基线、分支命名和交付要求写在仓库约定或团队 Skill 中。跨设备交接时，将分支、具体提交和验证结果作为步骤产物交给后续 Agent。需要外部工具或本地脚本来执行 Git 操作时，可在相应 Agent 的设备上配置。
