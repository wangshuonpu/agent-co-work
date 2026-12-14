#!/usr/bin/env bash
set -euo pipefail
export PATH=/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin
app=/opt/ai-cowork
state=/var/lib/ai-cowork
database=$state/ai-cowork.sqlite
conf=/etc/ai-cowork/production.env
unit=ai-cowork.service
source_dir=$(cd "$(dirname "$0")/.." && pwd -P)
fail() { echo "$*" >&2; exit 1; }
[[ $(uname -s) == Linux && -d /run/systemd/system ]] || fail '需要运行 systemd 的 Linux ECS'
[[ $EUID == 0 ]] || fail '请用 sudo bash deploy/install.sh 执行'
[[ -f "$source_dir/server/index.js" && -f "$source_dir/dist/index.html" ]] || fail '请解压 pnpm pack:ecs 生成的部署包后执行'
exec 9>/run/ai-cowork-deploy.lock
flock -n 9 || fail '已有部署操作正在执行'
for tool in node runuser systemctl; do command -v "$tool" >/dev/null || fail "缺少 $tool"; done
node -e 'if (+process.versions.node.split(".")[0] < 24) process.exit(1)' || fail '需要系统级 Node.js 24 或以上版本'
as_app() {
  runuser -u ai-cowork -- env -i HOME="$state" USER=ai-cowork PATH=/usr/local/bin:/usr/bin:/bin LANG=C.UTF-8 "$@"
}
snapshot() {
  local destination
  destination="$state/backups/$(date -u +%Y%m%dT%H%M%SZ)-$$.sqlite"
  [[ -f "$database" ]] || fail '没有可备份的数据库'
  as_app node deploy/backup.mjs "$database" "$destination"
}
case "${1:-}" in
  prepare)
    if ! id ai-cowork >/dev/null 2>&1; then
      useradd --system --user-group --home-dir "$state" --shell /usr/sbin/nologin ai-cowork
    fi
    install -d -o root -g root -m 0755 "$app" "$app/releases"
    install -d -o root -g ai-cowork -m 0750 /etc/ai-cowork
    install -d -o ai-cowork -g ai-cowork -m 0700 "$state" "$state/backups"
    if [[ ! -e "$conf" ]]; then
      install -o root -g ai-cowork -m 0640 "$source_dir/deploy/production.env.example" "$conf"
    fi
    echo "请编辑 $conf，配置后执行 sudo bash deploy/install.sh deploy"
    exit 0 ;;
  deploy|invite|backup|health) ;;
  *) fail '用法：sudo bash deploy/install.sh prepare|deploy|invite|backup|health' ;;
esac
[[ -f "$conf" && -d "$app/releases" ]] || fail '请先执行 prepare'
if [[ "$1" != deploy ]]; then
  cd "$app/current"
  case "$1" in
    invite) as_app node --env-file="$conf" server/invite-admin.js ;;
    backup) snapshot ;;
    health) as_app node --env-file="$conf" deploy/check.mjs health ;;
  esac
  exit 0
fi

# Stage first. A dependency or configuration failure leaves the running release untouched.
release=$(mktemp -d "$app/releases/$(date -u +%Y%m%dT%H%M%SZ)-XXXXXXXX")
cp -R "$source_dir"/{server,shared,dist,deploy,package.json,pnpm-lock.yaml} "$release/"
chown -R ai-cowork:ai-cowork "$release"
cd "$release"
[[ $(as_app pnpm --version) == 9.12.0 ]] || fail '请安装系统级 pnpm@9.12.0'
as_app pnpm install --prod --frozen-lockfile --ignore-scripts --package-import-method=copy
chown -R root:ai-cowork "$release"
chmod -R u=rwX,g=rX,o= "$release"
as_app node --env-file="$conf" deploy/check.mjs
systemd-analyze verify "$release/deploy/$unit"
previous=$(readlink "$app/current" || true)
if [[ -e "/etc/systemd/system/$unit" ]]; then
  systemctl stop "$unit"
fi
if [[ -f "$database" ]]; then
  if ! snapshot; then
    if [[ -n "$previous" ]]; then systemctl start "$unit"; fi
    fail '备份失败，未切换版本'
  fi
fi
install -m 0644 "deploy/$unit" "/etc/systemd/system/$unit"
ln -s "$release" "$app/.next-$$"
mv -Tf "$app/.next-$$" "$app/current"
systemctl daemon-reload
systemctl enable "$unit"
systemctl reset-failed "$unit" 2>/dev/null || true
if ! systemctl restart "$unit"; then
  systemctl stop "$unit" || true
  echo "启动失败，已停止服务。上个版本 ${previous:-无}。先检查日志和数据库兼容性再回退。" >&2
  journalctl -u "$unit" -n 40 --no-pager
  exit 1
fi
echo "已启用开机自启，当前版本 $release"
if [[ -n "$previous" ]]; then echo "上个版本 $previous"; fi
