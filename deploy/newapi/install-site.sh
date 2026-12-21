#!/usr/bin/env bash
set -euo pipefail
umask 077

cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
if [[ $EUID != 0 ]]; then echo '请在服务器的 root 终端运行。' >&2; exit 1; fi
exec 9>/run/lock/aaawinn-canvas-install.lock
flock -n 9 || { echo '本站安装已在进行中。' >&2; exit 1; }
bash deploy.sh --dry-run

# 此一键入口备份本站已核对的 MySQL 主库，其他部署使用通用安装流程。
docker inspect new-api | python3 -c '
import json, re, sys
env = dict(item.split("=", 1) for item in json.load(sys.stdin)[0]["Config"]["Env"] if "=" in item)
dsn = env.get("SQL_DSN", "")
if not re.search(r"@tcp\(mysql:3306\)/new-api(?:\?.*)?$", dsn) or env.get("LOG_SQL_DSN") not in (None, "", dsn):
    sys.exit("数据库配置已变更。请按 deploy/SETUP.md 备份当前实例，再用通用安装命令。")'

backup_dir=$(mktemp -d /root/new-api-before-canvas.XXXXXX)
echo "正在备份本站数据库到 $backup_dir"
docker exec mysql sh -ec '
    if [ -n "${MYSQL_ROOT_PASSWORD:-}" ]; then
        export MYSQL_PWD="$MYSQL_ROOT_PASSWORD"
    elif [ -n "${MYSQL_ROOT_PASSWORD_FILE:-}" ]; then
        export MYSQL_PWD="$(cat "$MYSQL_ROOT_PASSWORD_FILE")"
    fi
    exec mysqldump --protocol=socket -uroot --single-transaction --quick --hex-blob \
        --routines --events --triggers --no-tablespaces --set-gtid-purged=OFF --databases new-api
' | gzip -1 > "$backup_dir/new-api.sql.gz.part"
gzip -t -- "$backup_dir/new-api.sql.gz.part"
mv -- "$backup_dir/new-api.sql.gz.part" "$backup_dir/new-api.sql.gz"
echo "数据库备份完成 $backup_dir/new-api.sql.gz"

exec bash deploy.sh install
