# AI-Cowork 部署到阿里云 ECS

适用单台 Ubuntu 24.04 LTS（x86-64 或 ARM64，systemd）。小团队试用可从 2 核 4 GB 开始，按模型请求并发、文件量和日志增长调整。单机运行一个 Node 进程，内含 HTTP 服务、SQLite 和任务调度器。多进程共享同一数据库时，启动恢复会干扰其他进程的执行记录。

## 1. 本机生成发布包

在当前项目根目录用 Node.js 24 LTS 和 pnpm 9.12.0 执行。下面的 SSH 目标 `ubuntu@ECS_IP` 请替换为实际账号和地址。

```bash
pnpm install --frozen-lockfile
pnpm pack:ecs
scp release/ai-cowork-ecs.tar.gz release/ai-cowork-ecs.tar.gz.sha256 ubuntu@ECS_IP:~/
```

发布包包含当前工作区构建出的前端、编译后的服务端、内置 Skill、依赖清单、锁文件和部署脚本。不会带入本机 .env、runner.json、数据库、依赖目录或 Git 历史。默认创建全新实例。需要沿用现有数据时请先阅读第 5 节。

## 2. 准备 ECS 环境

安装系统级 Node.js 24 LTS、npm 和 pnpm 9.12.0。脚本及服务使用 /usr/local/bin 和 /usr/bin，无法读取个人 nvm 环境。已有这些环境的机器只需检查版本。以下命令供全新 Ubuntu ECS 使用，请在 Bash 中执行。

```bash
sudo apt-get update
sudo apt-get install -y ca-certificates curl xz-utils tar util-linux
(
  set -eu
  case "$(uname -m)" in
    x86_64) arch=x64 ;;
    aarch64) arch=arm64 ;;
    *) echo '请使用 x86-64 或 ARM64'; exit 1 ;;
  esac
  cd "$(mktemp -d)"
  base=https://nodejs.org/dist/latest-v24.x
  curl -fsSLO "$base/SHASUMS256.txt"
  file=$(awk -v suffix="-linux-$arch.tar.xz" 'index($2,suffix){print $2;exit}' SHASUMS256.txt)
  test -n "$file"
  curl -fsSLO "$base/$file"
  grep -F "  $file" SHASUMS256.txt | sha256sum -c -
  sudo tar -xJf "$file" -C /usr/local --strip-components=1 --no-same-owner
)
sudo /usr/local/bin/npm install -g pnpm@9.12.0
node -v
pnpm -v
```

SQLite 使用 Node 内置模块。无需额外安装数据库服务器、PM2、Docker 或单独的 Claude CLI。服务器需可访问依赖仓库、所用模型 API 和配置的外部工具。云端运行 SDK 的模型凭据在 ECS 配置，个人电脑上的 Runner 仍使用该电脑自己的模型和工作区配置。仅在需要公网 HTTPS 时安装 Nginx。

## 3. 首次部署

在 ECS 上解压到独立目录，避免旧文件混入。以下命令从用户主目录执行。

```bash
cd ~
sha256sum -c ai-cowork-ecs.tar.gz.sha256
work=$(mktemp -d)
tar -xzf ai-cowork-ecs.tar.gz -C "$work"
cd "$work/ai-cowork"
sudo bash deploy/install.sh prepare
sudoedit /etc/ai-cowork/production.env
```

- 入口默认是 http://127.0.0.1:4317，配合 SSH 隧道。使用公网时填完整的 HTTPS 源地址，如 https://cowork.example.com，不含路径，并完成第 4 节。
- 默认使用 sdk。直连时设置 ANTHROPIC_API_KEY，网关按实际要求设置 ANTHROPIC_BASE_URL、COWORK_MODEL 和一种密钥。仅测试登录和流程可设 COWORK_RUNTIME=demo，此时平台回复为模拟结果。配置检查只验证 SDK 文件和配置，模型可用性需发一条真实消息确认。
- 保持邀请登录、监听地址、端口和数据库路径不变。不要将设备令牌填到服务端配置里。
- 如果需要迁移本机数据，此时完成第 5 节，再执行 deploy。

```bash
sudo bash deploy/install.sh deploy
sudo systemctl status ai-cowork --no-pager
sudo bash /opt/ai-cowork/current/deploy/install.sh health
# 仅全新实例首次激活管理员时执行
sudo bash /opt/ai-cowork/current/deploy/install.sh invite
```

在登录页用一次性邀请码注册管理员。已迁移账号可直接登录。使用专用账号 ai-cowork 运行服务，程序版本在 /opt/ai-cowork/releases，current 指向运行版本，数据独立保存在 /var/lib/ai-cowork。systemd 开机启动，进程退出后等待 5 秒再启动，120 秒内最多启动 5 次。主动 stop 后保持停止。启动时校验邀请模式和健康接口。崩溃或部署中断的执行可能需要在任务页重试。

## 4. 选择一种访问方式

### 个人试用或没有域名

ECS 安全组只需允许管理来源 IP 访问 SSH 端口。Mac 上另开终端，保持隧道运行。若本机仍有同端口服务，先停止本机服务，避免误连。

```bash
ssh -o ExitOnForwardFailure=yes -N -L 127.0.0.1:4317:127.0.0.1:4317 ubuntu@ECS_IP
```

浏览器访问 http://127.0.0.1:4317。Runner 在同一台 Mac 时可复用隧道。其他设备需要各自的隧道。

### 多人使用 HTTPS

将域名解析到 ECS，准备匹配域名的完整证书链和私钥，并安排续期。安全组允许用户来源访问 TCP 443，SSH 仅允许管理 IP。应用和 Runner 共用 443，无需开放 4317。模板假设 Nginx 和应用在同一台 ECS，Nginx 直接终止 TLS。

```bash
sudo apt-get install -y nginx
sudo cp /opt/ai-cowork/current/deploy/nginx.conf.example /etc/nginx/conf.d/ai-cowork.conf
sudoedit /etc/nginx/conf.d/ai-cowork.conf
# 按实际域名和证书路径改完后执行
sudo nginx -t
sudo systemctl enable --now nginx
sudo systemctl reload nginx
# 确保 COWORK_PUBLIC_ORIGIN 与浏览器的 HTTPS 入口完全一致
sudoedit /etc/ai-cowork/production.env
sudo systemctl restart ai-cowork
curl -fsS https://cowork.example.com/api/health
```

预期返回 ok 为 true，authMode 为 invite。出现 403 时核对域名、端口、Host 和 X-Forwarded-Proto。模板已为流式消息关闭代理缓冲，并为 5 MB 附件的编码开销留出空间。使用邀请模式的成员共享同一协作空间，请仅邀请可信成员。

## 5. 可选：迁移 Mac 的 SQLite 数据

迁移会带入人员、账号、设备授权、聊天、文件、任务、登录会话和执行日志等敏感数据。先等待运行中任务结束，停止原服务和 Runner，避免两套平台分别写入。处理好排队中的任务，云端启动后可能继续领取。下面按当前本机库 data/demo.sqlite 举例，迁移前核对 .env 中的 COWORK_DB。

```bash
# 在 Mac 的项目根目录执行，使用 SQLite 在线备份接口，文件存在时拒绝覆盖
node deploy/backup.mjs data/demo.sqlite release/migration.sqlite
scp release/migration.sqlite ubuntu@ECS_IP:~/
```

仅在全新 ECS 执行 prepare 后、首次 deploy 前安装快照。目标数据库已存在时应停止操作，先确认数据来源。

```bash
sudo bash -euc '
  target=/var/lib/ai-cowork/ai-cowork.sqlite
  for suffix in "" -wal -shm; do
    if test -e "$target$suffix"; then echo "目标库已存在，已取消"; exit 1; fi
  done
  install -o ai-cowork -g ai-cowork -m 0600 "$1" "$target"
' bash "$HOME/migration.sqlite"
```

回到第 3 节执行 deploy。验证完成后妥善清理中转快照，不要把快照放到静态目录或提交至仓库。本机和云端版本应使用同一份代码。

## 6. 连接本地 Runner

1. 在云端「我的 Runner」登记设备并授权群聊，在 Agent 的「运行位置」选择设备。迁移已有数据时先检查现有授权。全新库中的 Agent ID 会变化，需相应调整本地 workspaces。
2. 仅在本机项目的 .env 设置 COWORK_RUNNER_TOKEN、COWORK_RUNTIME=sdk 和模型凭据。修改本机 runner.json 的 url 为云端入口，其他工作区字段保留。HTTPS 示例为 https://cowork.example.com。
3. 在本机运行 `pnpm runner runner.json`。检查云端「我的 Runner」的在线状态，并在已授权群聊中验证一次消息和文件上传。

## 7. 运维和升级

```bash
sudo systemctl status ai-cowork --no-pager
sudo journalctl -u ai-cowork -n 100 --no-pager
sudo journalctl -u ai-cowork -f
sudo bash /opt/ai-cowork/current/deploy/install.sh backup
# 修改配置后重启。达到重启上限时先排查日志并修复配置
sudo systemctl reset-failed ai-cowork
sudo systemctl restart ai-cowork
```

升级时重新打包、上传、校验并解压，在新目录运行 `sudo bash deploy/install.sh deploy`。安装程序先安装锁定的生产依赖并检查配置，再停止旧进程、备份数据库、切换版本并检查服务。不会覆盖 production.env。仅在维护窗口升级，避免打断执行。保留的旧版本和备份会占用磁盘，请定期检查并将备份加密转存至独立存储。

若新版启动失败，查看 journal 日志。上一个程序目录和备份路径会在部署过程中输出。停服后保留当前数据库和所有同名 WAL、SHM 文件。确认旧版兼容当前库后再将 current 链接和 systemd 单元指回旧版本。如果不兼容，应先保全当前数据，再恢复配套的升级前快照。恢复旧快照会丢失备份后的写入，部署脚本不会自动覆盖现库。

参考 [Node.js 发布版本](https://nodejs.org/en/about/previous-releases)、[systemd 服务配置](https://www.freedesktop.org/software/systemd/man/latest/systemd.service.html)、[Nginx 反向代理](https://nginx.org/en/docs/http/ngx_http_proxy_module.html) 和 [阿里云安全组建议](https://help.aliyun.com/zh/ecs/user-guide/the-instance-operation-and-maintenance-port-should-restrict-the-ip-access-source)。
