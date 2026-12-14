#!/usr/bin/python3 -I
"""Ubuntu ECS 上撤回 AI-Cowork。预览：sudo python3 -I uninstall-ai-cowork.py
执行加 --apply。再加 --purge-data 会永久删除业务数据、备份和专用服务账号。
"""
import argparse
import fcntl
import os
import pwd
import grp
import re
import shutil
import subprocess
import sys
from pathlib import Path

APP = Path('/opt/ai-cowork')
STATE = Path('/var/lib/ai-cowork')
CONFIG = Path('/etc/ai-cowork')
UNIT = Path('/etc/systemd/system/ai-cowork.service')
ENABLED = UNIT.parent / 'multi-user.target.wants' / UNIT.name
LOCK = Path('/run/ai-cowork-deploy.lock')
NGINX = Path('/etc/nginx')
LE = Path('/etc/letsencrypt')
HOOK = LE / 'renewal-hooks/deploy/ai-cowork'
CERT = 'ai-cowork-ip'
TEMP = Path('/tmp')
ACCOUNT = 'ai-cowork'
warnings = []


def warn(message):
    warnings.append(message)
    print('注意：', message, flush=True)


def run(*args, **kwargs):
    return subprocess.run(args, check=True, **kwargs)


def present(path):
    return path.is_symlink() or path.exists()


def marked(path, *markers):
    if path.is_symlink() or not path.is_file() or path.stat().st_size > 1024 * 1024:
        return False
    data = path.read_bytes()
    return all(marker.encode() in data for marker in markers)


def check_dir(path):
    if path.resolve() != path or (path.exists() and not path.is_dir()):
        raise RuntimeError(f'目录异常或存在符号链接，停止处理 {path}')


def check_mounts(path):
    # shutil.rmtree 不跟随符号链接，但可能跨入挂载点（含 bind mount）。
    for line in Path('/proc/self/mountinfo').read_text().splitlines():
        mount = Path(line.split()[4])
        if path == mount or path in mount.parents:
            raise RuntimeError(f'检测到挂载点 {mount}，请先检查并卸载')


def empty_dir(path):
    if path.is_dir() and not any(path.iterdir()):
        path.rmdir()


def uploads(apply):
    # 只以原 SSH 用户的权限处理该用户上传和解压的发布包。
    user = pwd.getpwuid(int(os.environ.get('SUDO_UID', os.getuid())))
    home = Path(user.pw_dir)
    for name in ('ai-cowork-ecs.tar.gz', 'ai-cowork-ecs.tar.gz.sha256'):
        path = home / name
        if path.is_file() and not path.is_symlink() and path.stat().st_uid == user.pw_uid:
            print('删除上传文件', path, flush=True)
            if apply:
                path.unlink()
    if present(home / 'migration.sqlite'):
        print('保留单独上传的数据快照，请自行确认来源：', home / 'migration.sqlite', flush=True)
    for folder in TEMP.glob('tmp.??????????'):
        if folder.is_symlink() or folder.lstat().st_uid != user.pw_uid or not folder.is_dir():
            continue
        package = folder / 'ai-cowork'
        if (package.is_symlink() or not package.is_dir() or (package / 'deploy').is_symlink()
                or not marked(package / 'deploy/ai-cowork.service', 'AI-Cowork collaboration server')
                or not marked(package / 'package.json', '"name": "ai-cowork"')
                or not (package / 'server/index.js').is_file() or present(package / '.git')):
            continue
        check_mounts(package)
        print('删除临时解压目录', package, flush=True)
        if apply:
            shutil.rmtree(package)
            empty_dir(folder)


def clean_uploads(apply):
    sys.stdout.flush()
    pid = os.fork()
    if pid == 0:
        try:
            user = pwd.getpwuid(int(os.environ.get('SUDO_UID', os.getuid())))
            if user.pw_uid:
                os.initgroups(user.pw_name, user.pw_gid)
                os.setgid(user.pw_gid)
                os.setuid(user.pw_uid)
            uploads(apply)
        except Exception as error:
            print('上传包检查未完成：', error, flush=True)
            os._exit(1)
        os._exit(0)
    if os.waitpid(pid, 0)[1]:
        warn('请手动核对 SSH 登录用户的上传包和临时目录。')


def clean_https(apply):
    sites = []
    for name, marker in [('ai-cowork.conf', 'proxy_pass http://127.0.0.1:4317'),
                         ('ai-cowork-acme.conf', '/var/www/letsencrypt')]:
        path = NGINX / 'conf.d' / name
        if present(path):
            check_dir(path.parent)
            if not marked(path, marker):
                warn(f'内容与部署模板不符，保留 {path}')
                return
            if present(path.with_suffix('.disabled-ai-cowork')):
                raise RuntimeError(f'存在未完成的清理，请检查 {path.parent}')
            sites.append(path)
            print('移除 Nginx 配置', path)
    if sites and apply:
        moved = []
        try:
            for path in sites:
                tmp = path.with_suffix('.disabled-ai-cowork')
                path.rename(tmp)
                moved.append((path, tmp))
            if shutil.which('nginx'):
                run('nginx', '-t')
                if subprocess.run(['systemctl', 'is-active', '--quiet', 'nginx']).returncode == 0:
                    run('systemctl', 'reload', 'nginx')
            elif subprocess.run(['systemctl', 'is-active', '--quiet', 'nginx']).returncode == 0:
                raise RuntimeError('Nginx 正在运行但未找到 nginx 命令')
        except BaseException:
            for path, tmp in moved:
                tmp.rename(path)
            raise
        for _, tmp in moved:
            tmp.unlink()
    if present(HOOK):
        check_dir(HOOK.parent)
        if marked(HOOK, 'nginx -t', 'systemctl reload nginx'):
            print('删除专用续期脚本', HOOK)
            if apply:
                HOOK.unlink()
        else:
            warn(f'保留未识别的续期脚本 {HOOK}')
    if present(LE / 'renewal' / (CERT + '.conf')) or present(LE / 'live' / CERT):
        print('检查专用证书，确认没有其他 Nginx 引用后通过 Certbot 删除', CERT)
        if apply:
            if shutil.which('nginx'):
                config = run('nginx', '-T', stdout=subprocess.PIPE).stdout
                if CERT.encode() in config:
                    warn('其他 Nginx 配置仍引用证书，已保留。')
                    return
            elif NGINX.exists():
                warn('无法检查 Nginx 的其他证书引用，已保留证书。')
                return
            run('certbot', 'delete', '--cert-name', CERT, '--non-interactive')


def clean_service(apply):
    if present(UNIT) and not marked(UNIT, 'User=ai-cowork', 'WorkingDirectory=/opt/ai-cowork/current',
                                    '--env-file=/etc/ai-cowork/production.env'):
        raise RuntimeError(f'同名服务与项目模板不符，已停止 {UNIT}')
    if present(ENABLED) and (not ENABLED.is_symlink() or ENABLED.resolve() != UNIT):
        raise RuntimeError(f'自启链接异常 {ENABLED}')
    result = subprocess.run(['systemctl', 'show', '-p', 'FragmentPath', '--value', UNIT.name],
                            stdout=subprocess.PIPE, text=True)
    if result.returncode not in (0, 4):
        result.check_returncode()
    fragment = result.stdout.strip()
    if fragment and fragment != str(UNIT):
        raise RuntimeError(f'存在其他来源的同名服务 {fragment}')
    if present(UNIT) or fragment or present(ENABLED):
        print('停止服务、取消开机启动并删除', UNIT)
        if apply:
            if UNIT.exists():
                run('systemctl', 'disable', '--now', UNIT.name)
            elif fragment:
                run('systemctl', 'stop', UNIT.name)
            ENABLED.unlink(missing_ok=True)
            UNIT.unlink(missing_ok=True)
            run('systemctl', 'daemon-reload')
            subprocess.run(['systemctl', 'reset-failed', UNIT.name], stderr=subprocess.DEVNULL)


def clean_files(apply):
    for path in [CONFIG / 'production.env', APP / 'current', *APP.glob('.next-*')]:
        if not present(path):
            continue
        if path.parent == APP and not path.is_symlink():
            warn(f'不是预期的发布链接，已保留 {path}')
            continue
        print('删除', path)
        if apply:
            path.unlink()
    releases = APP / 'releases'
    if releases.exists():
        for path in releases.iterdir():
            if (path.is_symlink() or not path.is_dir()
                    or not re.fullmatch(r'\d{8}T\d{6}Z-[a-zA-Z0-9]{8}', path.name)):
                warn(f'保留未识别的目录或文件 {path}')
                continue
            print('删除发布版本', path)
            if apply:
                shutil.rmtree(path)
    if apply:
        for path in [releases, APP, CONFIG]:
            empty_dir(path)
        for path in [APP, CONFIG]:
            if path.exists():
                warn(f'{path} 内还有非标准文件，请手动核对。')


def clean_state(apply, purge):
    if not purge:
        print('保留数据库、文件、备份及服务账号', STATE)
        return
    try:
        user = pwd.getpwnam(ACCOUNT)
    except KeyError:
        user = None
    if user and (user.pw_dir != str(STATE) or user.pw_shell != '/usr/sbin/nologin'
                 or user.pw_uid == 0 or grp.getgrgid(user.pw_gid).gr_name != ACCOUNT):
        raise RuntimeError('服务账号特征不匹配，保留账号和数据。')
    if STATE.exists():
        if not user and not (STATE / 'ai-cowork.sqlite').is_file():
            raise RuntimeError('未找到服务账号或项目数据库，保留未识别的数据目录。')
        if user and STATE.stat().st_uid != user.pw_uid:
            raise RuntimeError('数据目录属主不匹配，已保留。')
        print('永久删除整个数据目录，包含聊天、附件、账号、密钥缓存和所有备份', STATE)
        if apply:
            shutil.rmtree(STATE)
    if user:
        print('删除专用系统账号及其空用户组', ACCOUNT)
        if apply:
            run('userdel', ACCOUNT)
            try:
                group = grp.getgrnam(ACCOUNT)
            except KeyError:
                return
            if not group.gr_mem and group.gr_gid == user.pw_gid:
                run('groupdel', ACCOUNT)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--apply', action='store_true', help='执行清理，默认仅预览')
    parser.add_argument('--purge-data', action='store_true', help='连同数据库、备份和服务账号一起删除')
    args = parser.parse_args()
    if sys.platform != 'linux' or not Path('/run/systemd/system').is_dir() or os.geteuid() != 0:
        parser.error('请在 Ubuntu ECS 上用 sudo python3 -I 运行')
    os.environ['PATH'] = '/usr/sbin:/usr/bin:/sbin:/bin:/snap/bin:/usr/local/bin'
    os.chdir('/')
    print('服务器', os.uname().nodename, '执行清理' if args.apply else '仅预览，无文件改动')
    for path in (APP, APP / 'releases', CONFIG):
        check_dir(path)
    check_mounts(APP)
    if args.purge_data:
        check_dir(STATE)
        check_mounts(STATE)
        if args.apply and input('将永久删除全部业务数据和备份。请输入 DELETE AI-COWORK 确认：') != 'DELETE AI-COWORK':
            raise RuntimeError('确认未通过，未执行清理。')
    fd = None
    try:
        if args.apply:
            # 与 install.sh 共用部署锁，防止部署与清理同时执行。
            fd = os.open(LOCK, os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW, 0o600)
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        clean_service(args.apply)
        clean_files(args.apply)
        try:
            clean_https(args.apply)
        except (OSError, subprocess.CalledProcessError, RuntimeError) as error:
            warn(f'HTTPS 清理未完成，请检查后重试：{error}')
        clean_state(args.apply, args.purge_data)
        clean_uploads(args.apply)
        if args.apply:
            LOCK.unlink(missing_ok=True)
    finally:
        if fd is not None:
            os.close(fd)
    print('不卸载系统共享软件，不修改云安全组、其他站点或系统日志。')
    if warnings:
        return 2
    print('清理完成。' if args.apply else '预览完成。添加 --apply 才会实际执行。')
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except (OSError, RuntimeError, subprocess.CalledProcessError, EOFError, KeyError) as error:
        sys.exit(f'操作中止，请核对后重试：{error}')
