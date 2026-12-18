#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

STATE=/var/lib/newapi-canvas
CONF=/etc/nginx/conf.d/infinite-canvas-8443.conf
NETWORK=newapi-canvas
VOLUME=infinite-canvas-account-data
SITE=https://aaawinn.xyz
ORIGIN=$SITE:8443
GATEWAY_IMAGE=local/new-api:canvas-account-v1
CANVAS_IMAGE=local/infinite-canvas:canvas-account-v1
VERIFIED_BASE=sha256:e1ab59034234bbf2050edbed129ee53f505798ee1f3e636f4babe9f9aec8e7ae
SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
RELEASE_DIR=$(dirname -- "$SCRIPT_DIR")
MODE=${1:-install}
if [[ $MODE == install || $MODE == --dry-run ]]; then
    RELEASE_DIR=${2:-$RELEASE_DIR}
fi
ACCEPT_COMPOSE_CONFIG=${CANVAS_ACCEPT_COMPOSE_CONFIG:-0}
GALLERY_HOST_ROOT=${CANVAS_GALLERY_HOST_ROOT:-}
GALLERY_ORIGIN=${CANVAS_GALLERY_ORIGIN:-}
GALLERY_REFERENCE_TTL_DAYS=${CANVAS_GALLERY_REFERENCE_TTL_DAYS:-90}
gallery_mount_args=()
gallery_env_args=()

say() { printf '%s\n' "$*"; }
die() { say "$*" >&2; exit 1; }
label() { docker inspect --format "{{ index .Config.Labels \"com.docker.compose.$1\" }}" new-api; }
container_id() { docker inspect --format '{{.Id}}' "$1"; }
image_id() { docker inspect --format '{{.Image}}' "$1"; }
running() { [[ $(docker inspect --format '{{.State.Running}}' "$1" 2>/dev/null) == true ]]; }

configure_gallery() {
    if [[ -z $GALLERY_HOST_ROOT && -z $GALLERY_ORIGIN ]]; then
        return
    fi
    [[ -n $GALLERY_HOST_ROOT && -n $GALLERY_ORIGIN ]] ||
        die '图库接入需要同时设置 CANVAS_GALLERY_HOST_ROOT 和 CANVAS_GALLERY_ORIGIN。'
    [[ -d $GALLERY_HOST_ROOT && ! -L $GALLERY_HOST_ROOT ]] ||
        die "图库目录不存在或不是普通目录：$GALLERY_HOST_ROOT"
    [[ $GALLERY_REFERENCE_TTL_DAYS =~ ^[1-9][0-9]*$ ]] ||
        die 'CANVAS_GALLERY_REFERENCE_TTL_DAYS 必须是正整数。'
    gallery_mount_args=(--mount "type=bind,source=$GALLERY_HOST_ROOT,target=/var/lib/gallery,readonly")
    gallery_env_args=(
        -e "CANVAS_GALLERY_ORIGIN=$GALLERY_ORIGIN"
        -e "CANVAS_GALLERY_ROOT=/var/lib/gallery"
        -e "CANVAS_GALLERY_PATH_PREFIX=/images/"
        -e "CANVAS_GALLERY_REFERENCE_TTL_DAYS=$GALLERY_REFERENCE_TTL_DAYS"
    )
    say "已配置共享图库：$GALLERY_ORIGIN，清理保护期 ${GALLERY_REFERENCE_TTL_DAYS} 天。"
}

canvas_internal_secret_status() {
    docker inspect --format '{{json .Config.Env}}' new-api |
        python3 -c '
import json, sys
import re

try:
    environment = json.load(sys.stdin)
    values = [item.split("=", 1)[1] for item in environment if item.startswith("CANVAS_INTERNAL_SECRET=")]
except (TypeError, json.JSONDecodeError):
    sys.exit(11)
if not values:
    sys.exit(10)
secret = values[0]
valid = len(values) == 1 and re.fullmatch(r"[A-Za-z0-9._~:/?@!+=-]{32,}", secret) is not None
sys.exit(0 if valid else 11)'
}

write_canvas_internal_env() {
    local destination=$1
    docker inspect --format '{{json .Config.Env}}' new-api |
        python3 -c '
import json, os, re, secrets, sys

destination = sys.argv[1]
try:
    environment = json.load(sys.stdin)
    values = [item.split("=", 1)[1] for item in environment if item.startswith("CANVAS_INTERNAL_SECRET=")]
except (TypeError, json.JSONDecodeError):
    sys.exit(1)
if not values:
    secret = secrets.token_hex(32)
else:
    secret = values[0]
    if len(values) != 1 or re.fullmatch(r"[A-Za-z0-9._~:/?@!+=-]{32,}", secret) is None:
        sys.exit(1)
try:
    descriptor = os.open(destination, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(descriptor, "w", encoding="ascii") as file:
        file.write("CANVAS_INTERNAL_SECRET=" + secret + "\n")
        os.fchmod(file.fileno(), 0o600)
except OSError:
    sys.exit(1)' "$destination" ||
        die '无法从运行中的 new-api 安全保存 CANVAS_INTERNAL_SECRET。'
}

canvas_internal_env_matches_gateway() {
    local source=$1
    docker inspect --format '{{json .Config.Env}}' new-api |
        python3 -c '
import hmac, json, os, re, stat, sys

try:
    environment = json.load(sys.stdin)
    values = [item.split("=", 1)[1] for item in environment if item.startswith("CANVAS_INTERNAL_SECRET=")]
    current = values[0]
    file_stat = os.stat(sys.argv[1], follow_symlinks=False)
    if not stat.S_ISREG(file_stat.st_mode) or stat.S_IMODE(file_stat.st_mode) != 0o600:
        raise OSError("invalid secret file permissions")
    saved_line = open(sys.argv[1], encoding="utf-8").read().rstrip("\n")
    saved = saved_line.removeprefix("CANVAS_INTERNAL_SECRET=")
    matches = len(values) == 1 and re.fullmatch(r"[A-Za-z0-9._~:/?@!+=-]{32,}", current) is not None and hmac.compare_digest(current, saved)
except (IndexError, OSError, TypeError, UnicodeDecodeError, json.JSONDecodeError):
    matches = False
sys.exit(0 if matches else 1)' "$source"
}

if [[ $MODE == --help || $MODE == -h ]]; then
    say '用法'
    say '  bash deploy.sh --dry-run [发布包目录]'
    say '  bash deploy.sh install [发布包目录]'
    say '  bash deploy.sh reapply'
    say '  bash deploy.sh rollback'
    exit 0
fi
[[ $MODE == install || $MODE == --dry-run || $MODE == reapply || $MODE == rollback ]] || die '未知操作，请用 --help 查看用法。'
[[ $EUID == 0 ]] || die '请在 Ubuntu 的 root shell 运行。'
for cmd in docker curl python3 nginx systemctl flock sha256sum; do command -v "$cmd" >/dev/null || die "缺少命令 $cmd"; done
docker compose version >/dev/null || die '缺少 Docker Compose 插件，请使用 SETUP.md 的手动接入方式。'

discover_compose() {
    project=$(label project)
    service=$(label service)
    workdir=$(label project.working_dir)
    config_files=$(label project.config_files)
    env_files=$(label project.environment_file)
    [[ $project =~ ^[a-z0-9][a-z0-9_-]*$ && $service =~ ^[a-zA-Z0-9_.-]+$ && -d $workdir && -n $config_files ]] ||
        die 'new-api 缺少原 Compose 项目标签，请按 SETUP.md 的手动接入流程检查。'
    [[ $env_files != '<no value>' && $env_files != '<nil>' ]] || env_files=
    make_compose
}

make_compose() {
    compose=(docker compose --project-name "$project" --project-directory "$workdir")
    local file
    local -a list
    if [[ -n $env_files ]]; then
        IFS=, read -r -a list <<< "$env_files"
        for file in "${list[@]}"; do
            [[ $file == /* ]] || file=$workdir/$file
            [[ -f $file ]] || die "Compose 环境文件不存在 $file"
            compose+=(--env-file "$file")
        done
    fi
    IFS=, read -r -a list <<< "$config_files"
    for file in "${list[@]}"; do
        [[ $file == /* ]] || file=$workdir/$file
        [[ -f $file ]] || die "Compose 配置文件不存在 $file"
        compose+=(-f "$file")
    done
}

compose_hash() {
    "${compose[@]}" "$@" config --hash "$service" | awk -v service="$service" '$1 == service { print $2 }'
}

live_hash() { label config-hash; }

ensure_compose_matches() {
    local expected_hash=$1
    local rendered_hash
    rendered_hash=$(compose_hash)
    [[ -n $rendered_hash && $rendered_hash == "$expected_hash" ]] ||
        die '当前 Compose 服务配置已变化，请按 SETUP.md 核查原启动参数与变更。'
}

check_persistent_database() {
    docker inspect new-api | python3 -c '
import json, posixpath, sys
from urllib.parse import unquote, urlsplit

container = json.load(sys.stdin)[0]
config = container["Config"]
env = dict(item.split("=", 1) for item in config.get("Env", []) if "=" in item)
main_db = env.get("SQL_DSN", "")
if main_db and not main_db.startswith("local") and not env.get("LOG_SQL_DSN", "").startswith("local"):
    sys.exit(0)
dsn = env.get("SQLITE_PATH") or "one-api.db"
path = unquote(urlsplit(dsn).path) if dsn.startswith("file:") else dsn.split("?", 1)[0]
path = posixpath.normpath(posixpath.join(config.get("WorkingDir") or "/", path))
for mount in container.get("Mounts", []):
    target = mount["Destination"].rstrip("/") or "/"
    if mount["Type"] in ("bind", "volume") and mount["RW"] and (path == target or path.startswith(target.rstrip("/") + "/")):
        sys.exit(0)
sys.exit(1)' || die 'SQLite 文件需要先持久化到容器卷或宿主机目录。请查阅 SETUP.md。'
}

gateway_status() {
    curl --noproxy '*' -fsS --max-time 5 --resolve aaawinn.xyz:443:127.0.0.1 "$SITE/api/status"
}

gateway_ready() {
    gateway_status |
        python3 -c 'import json,sys; x=json.load(sys.stdin); sys.exit(not (x.get("success") is True and x.get("data", {}).get("canvas_origin") == sys.argv[1]))' "$ORIGIN"
}

gateway_available() {
    gateway_status |
        python3 -c 'import json,sys; sys.exit(json.load(sys.stdin).get("success") is not True)'
}

canvas_ready() {
    local url=$1
    shift
    curl --noproxy '*' -fsS --max-time 5 "$@" "$url/api/hosted/config" |
        python3 -c 'import json,sys; x=json.load(sys.stdin); sys.exit(not (x.get("canvasOrigin") == sys.argv[1] and x.get("dashboardOrigin") == sys.argv[2]))' "$ORIGIN" "$SITE" &&
        curl --noproxy '*' -fsS --max-time 5 "$@" "$url/health" |
        python3 -c 'import json,sys; sys.exit(json.load(sys.stdin).get("ok") is not True)'
}

check_canvas_proxy() {
    canvas_ready "$ORIGIN" --resolve aaawinn.xyz:8443:127.0.0.1
}

gateway_from_canvas_ready() {
    docker exec "$1" node -e '
(async () => {
    const url = new URL("/api/status", process.env.CANVAS_NEW_API_URL);
    const res = await fetch(url, { signal: AbortSignal.timeout(4000) });
    const body = await res.json();
    if (!res.ok || body.success !== true || body.data?.canvas_origin !== process.env.CANVAS_ORIGIN) process.exitCode = 1;
})().catch(() => { process.exitCode = 1; });'
}

retry() {
    local attempt
    for attempt in {1..20}; do
        if "$@" 2>/dev/null; then return 0; fi
        sleep 2
    done
    return 1
}

attach_gateway() {
    if [[ $(docker inspect --format '{{if index .NetworkSettings.Networks "newapi-canvas"}}yes{{end}}' new-api) != yes ]]; then
        docker network connect --alias new-api "$NETWORK" new-api
    fi
}

restore_gateway_networks() {
    python3 - "$run_dir/original.networks.json" <<'PY'
import json
import subprocess
import sys

with open(sys.argv[1], encoding="utf-8") as file:
    prior = json.load(file)
current = json.loads(subprocess.check_output([
    "docker", "inspect", "--format", "{{json .NetworkSettings.Networks}}", "new-api"
]))
for name, endpoint in prior.items():
    if name in current:
        if current[name]["NetworkID"] != endpoint["NetworkID"]:
            sys.exit("原 Docker 网络已被替换，请人工核对 " + name)
        continue
    command = ["docker", "network", "connect"]
    for alias in endpoint.get("Aliases") or []:
        command += ["--alias", alias]
    ipam = endpoint.get("IPAMConfig") or {}
    for field, flag in (("IPv4Address", "--ip"), ("IPv6Address", "--ip6")):
        if ipam.get(field):
            command += [flag, ipam[field]]
    for address in ipam.get("LinkLocalIPs") or []:
        command += ["--link-local-ip", address]
    subprocess.run(command + [endpoint["NetworkID"], "new-api"], check=True)
PY
}

update_gateway() {
    local override=$1
    local expected=$2
    local after
    "${compose[@]}" -f "$override" up -d --no-deps --no-build --pull never --force-recreate "$service" || return
    after=$(image_id new-api) || return
    [[ $after == "$expected" ]] || { say 'new-api 未使用目标镜像。' >&2; return 1; }
    restore_gateway_networks
}

restore_nginx() {
    local before=$run_dir/nginx.before.conf
    if cmp -s -- "$CONF" "$before"; then
        nginx -t && systemctl reload nginx
        return $?
    fi
    cmp -s -- "$CONF" "$run_dir/nginx.installed.conf" || { say '8443 配置存在后续修改，请先人工核对。' >&2; return 1; }
    cp -a -- "$before" "$CONF.canvas-tmp" && mv -f -- "$CONF.canvas-tmp" "$CONF" || return
    if ! nginx -t || ! systemctl reload nginx; then
        cp -a -- "$run_dir/nginx.installed.conf" "$CONF.canvas-tmp" && mv -f -- "$CONF.canvas-tmp" "$CONF"
        nginx -t && systemctl reload nginx
        return 1
    fi
}

rollback_parts() {
    local bad=0
    local original_id
    original_id=$(cat "$run_dir/original.image.id") || return
    if [[ -f $run_dir/nginx.started ]]; then
        restore_nginx || bad=1
    fi
    if [[ -f $run_dir/gateway.started ]]; then
        if [[ $(image_id new-api 2>/dev/null) == "$original_id" ]] && running new-api; then
            restore_gateway_networks || bad=1
        else
            update_gateway "$run_dir/gateway.rollback.yaml" "$original_id" || bad=1
        fi
        retry gateway_available || bad=1
    fi
    if [[ $bad == 0 && -f $run_dir/canvas.id ]]; then
        local id
        id=$(cat "$run_dir/canvas.id")
        if running "$id"; then docker stop "$id" >/dev/null || bad=1; fi
    fi
    return "$bad"
}

read_state() {
    run_dir=$(cat "$STATE/current")
    [[ $run_dir == "$STATE"/run-* && -d $run_dir && ! -L $run_dir ]] || die '部署状态目录无效。'
    mapfile -t saved < "$run_dir/compose.inputs"
    project=${saved[0]} service=${saved[1]} workdir=${saved[2]} config_files=${saved[3]} env_files=${saved[4]-}
    make_compose
}

preflight() {
    running new-api || die '容器 new-api 当前没有运行。'
    if canvas_internal_secret_status; then
        say '运行中的 new-api 有唯一有效的 CANVAS_INTERNAL_SECRET，安装时将复用。'
    else
        local secret_status=$?
        [[ $secret_status == 10 ]] ||
            die '运行中的 new-api 的 CANVAS_INTERNAL_SECRET 重复、无效或无法安全写入 env-file，请检查后重试。'
        say '运行中的 new-api 未配置 CANVAS_INTERNAL_SECRET；预检不会写入密钥，安装时会自动生成并同时配置网关与画布。'
    fi
    discover_compose
    [[ $( "${compose[@]}" ps -q "$service" ) == "$(container_id new-api)" ]] || die 'Compose 服务与运行中的 new-api 容器不一致。'
    rendered_hash=$(compose_hash)
    deployed_hash=$(live_hash)
    [[ -n $rendered_hash ]] || die '无法计算 Compose 服务配置哈希。'
    if [[ $rendered_hash != "$deployed_hash" ]]; then
        say 'Compose 重新解析的配置与容器的部署哈希不同。请按 SETUP.md 核对启动参数、Compose 版本和服务配置。' >&2
        if [[ $MODE != --dry-run && $ACCEPT_COMPOSE_CONFIG != 1 ]]; then
            die '核对后可设置 CANVAS_ACCEPT_COMPOSE_CONFIG=1 执行安装，也可按 SETUP.md 手动接入。'
        fi
    fi
    check_persistent_database
    docker network inspect "$NETWORK" >/dev/null || die "请先创建外部 Docker 网络 $NETWORK，命令见 SETUP.md。"
    [[ -f $CONF && ! -L $CONF ]] || die "找不到专用 8443 配置 $CONF"
    [[ -r /etc/letsencrypt/live/aaawinn.xyz/fullchain.pem && -r /etc/letsencrypt/live/aaawinn.xyz/privkey.pem ]] || die '找不到 aaawinn.xyz 的证书或私钥。'
    [[ -r $SCRIPT_DIR/nginx-8443.conf ]] || die '发布包缺少 Nginx 模板。'
    [[ -r $RELEASE_DIR/gateway/Dockerfile && -r $RELEASE_DIR/gateway/new-api-linux-amd64 ]] ||
        die '发布包缺少网关二进制或 Dockerfile。'
    [[ -r $RELEASE_DIR/runtime/Dockerfile || -r $RELEASE_DIR/canvas-image.tar || -r $RELEASE_DIR/canvas/Dockerfile.hosted ]] ||
        die '发布包缺少画布镜像和构建目录。'
    [[ -f $RELEASE_DIR/SHA256SUMS ]] || die '发布包缺少 SHA256SUMS。'
    (cd -- "$RELEASE_DIR" && sha256sum --strict --quiet -c SHA256SUMS)
    [[ $(docker image inspect --format '{{.Os}}/{{.Architecture}}' "$(image_id new-api)") == linux/amd64 ]] ||
        die '发布包的网关程序要求 linux/amd64 镜像。'
    if [[ $(image_id new-api) != "$VERIFIED_BASE" ]]; then
        say '现有网关镜像与已核对的上游构建不同。请按 SETUP.md 核对镜像版本和数据库备份。' >&2
    fi
    nginx -t
    gateway_available || die '本机 443 的 new-api 未通过状态检查。'
    say "Compose 项目 $project 的服务 $service 已通过检查。"
}

if [[ $MODE == --dry-run ]]; then
    [[ ! -e $STATE/current ]] || die '已有安装记录，请用 reapply 或 rollback。'
    preflight
    configure_gallery
    say '只读检查通过。安装将重建 new-api 服务，然后验证网关和画布后切换 8443。'
    exit
fi

install -d -m 0700 -- "$STATE"
exec 9>"$STATE/deploy.lock"
flock -n 9 || die '另一个部署进程正在运行。'
if [[ $MODE == rollback || $MODE == reapply ]]; then
    [[ -f $STATE/current ]] || die '找不到待处理的部署记录。'
    read_state
    ensure_compose_matches "$(cat "$run_dir/original.rendered-config-hash")"
    target_image=$(cat "$run_dir/gateway.image.id")
    if [[ $MODE == rollback ]]; then
        current_id=$(container_id new-api 2>/dev/null || true)
        current_image=$(image_id new-api 2>/dev/null || true)
        if [[ -f $run_dir/install.complete && $current_image != "$(cat "$run_dir/original.image.id")" ]]; then
            [[ $current_id == "$(cat "$run_dir/gateway.container.id")" && $current_image == "$target_image" ]] ||
                die 'new-api 容器在安装后已被换过，请先人工核对回滚范围。'
        elif [[ -n $current_image && $current_image != "$target_image" && $current_image != "$(cat "$run_dir/original.image.id")" ]]; then
            die 'new-api 镜像已被更换，请先人工核对回滚范围。'
        fi
        if ! cmp -s -- "$CONF" "$run_dir/nginx.installed.conf" && ! cmp -s -- "$CONF" "$run_dir/nginx.before.conf"; then
            die '8443 配置在安装后有改动，请先人工核对回滚范围。'
        fi
        rollback_parts || die "回滚未完成，备份位于 $run_dir"
        mv -- "$STATE/current" "$run_dir/rolled-back"
        say "已恢复原网关镜像和 8443 配置，画布数据保存在 $VOLUME。"
        exit
    fi
    [[ -f $run_dir/install.complete ]] || die '安装未完成，请先执行 rollback。'
    [[ -f $run_dir/canvas-internal.env && ! -L $run_dir/canvas-internal.env ]] ||
        die '此部署记录缺少共享画板内部密钥文件，请回滚后重新安装。'
    canvas_internal_env_matches_gateway "$run_dir/canvas-internal.env" ||
        die '运行中的 new-api 与本次安装保存的画布内部密钥不同，请按 SETUP.md 核对后重新安装。'
    cmp -s -- "$CONF" "$run_dir/nginx.installed.conf" || die '8443 配置存在后续修改，请先人工核对。'
    [[ $(docker image inspect --format '{{.Id}}' "$GATEWAY_IMAGE") == "$target_image" ]] || die '安装镜像的标签已指向其他镜像，请先核对。'
    if [[ $(image_id new-api) != "$target_image" ]]; then
        [[ $(image_id new-api) == "$(cat "$run_dir/original.image.id")" && $(live_hash) == "$(cat "$run_dir/original.rendered-config-hash")" ]] ||
            die '运行中的 new-api 与原 Compose 配置不一致，请先人工核对。'
        update_gateway "$run_dir/gateway.override.yaml" "$target_image"
    fi
    restore_gateway_networks
    attach_gateway
    canvas_id=$(cat "$run_dir/canvas.id")
    if ! running "$canvas_id"; then docker start "$canvas_id" >/dev/null; fi
    retry gateway_ready || die '网关未公开预期的画布入口。'
    retry gateway_from_canvas_ready "$canvas_id" || die '画布容器无法通过 Docker 网络连接网关。'
    retry check_canvas_proxy || die '本机 8443 未通过健康检查。'
    container_id new-api > "$run_dir/gateway.container.id"
    say '网关已使用画布覆盖配置，外部网络已恢复。'
    exit
fi

[[ ! -e $STATE/current ]] || die '已有安装记录，请用 reapply 或 rollback。'
preflight
configure_gallery
stamp=$(date -u +%Y%m%dT%H%M%SZ)
run_dir=$(mktemp -d "$STATE/run-$stamp-XXXXXX")
base_tag=local/new-api:before-canvas-${run_dir##*/}
canvas_name=infinite-canvas-account-${run_dir##*/}
original_id=$(image_id new-api)
original_container=$(container_id new-api)
printf '%s\n' "$project" "$service" "$workdir" "$config_files" "$env_files" > "$run_dir/compose.inputs"
printf '%s\n' "$original_id" > "$run_dir/original.image.id"
printf '%s\n' "$rendered_hash" > "$run_dir/original.rendered-config-hash"
docker inspect --format '{{json .NetworkSettings.Networks}}' new-api > "$run_dir/original.networks.json"
cp -a -- "$CONF" "$run_dir/nginx.before.conf"
install -m 0644 -- "$SCRIPT_DIR/nginx-8443.conf" "$run_dir/nginx.installed.conf"
docker image tag "$original_id" "$base_tag"
docker build --pull=false --network=none --build-arg "NEWAPI_BASE=$base_tag" -t "$GATEWAY_IMAGE" "$RELEASE_DIR/gateway"
if [[ -r $RELEASE_DIR/runtime/Dockerfile ]]; then
    docker build --pull=false --network=none --build-arg "NEWAPI_BASE=$base_tag" -t "$CANVAS_IMAGE" "$RELEASE_DIR/runtime"
elif [[ -r $RELEASE_DIR/canvas-image.tar ]]; then
    docker image load -i "$RELEASE_DIR/canvas-image.tar"
    docker image inspect "$CANVAS_IMAGE" >/dev/null
else
    docker build -f "$RELEASE_DIR/canvas/Dockerfile.hosted" --build-arg "VITE_CANVAS_DASHBOARD_ORIGIN=$SITE" -t "$CANVAS_IMAGE" "$RELEASE_DIR/canvas"
fi
target_image=$(docker image inspect --format '{{.Id}}' "$GATEWAY_IMAGE")
printf '%s\n' "$target_image" > "$run_dir/gateway.image.id"
ensure_compose_matches "$rendered_hash"
[[ $(container_id new-api) == "$original_container" ]] && cmp -s -- "$CONF" "$run_dir/nginx.before.conf" ||
    die '构建期间原网关或 Nginx 配置发生变化。'
write_canvas_internal_env "$run_dir/canvas-internal.env"
printf 'services:\n  "%s":\n    image: "%s"\n    env_file:\n      - "%s"\n    environment:\n      CANVAS_ORIGIN: "%s"\n' "$service" "$GATEWAY_IMAGE" "$run_dir/canvas-internal.env" "$ORIGIN" > "$run_dir/gateway.override.yaml"
printf 'services:\n  "%s":\n    image: "%s"\n    env_file:\n      - "%s"\n' "$service" "$base_tag" "$run_dir/canvas-internal.env" > "$run_dir/gateway.rollback.yaml"

install_failed() {
    local status=$?
    trap - EXIT INT TERM
    if ((status)); then
        say "安装未完成，正在恢复本次改动。备份位于 $run_dir" >&2
        if rollback_parts; then
            mv -- "$STATE/current" "$run_dir/rolled-back"
        else
            say "自动恢复未完成，需要检查 $run_dir。" >&2
        fi
    fi
    exit "$status"
}
printf '%s\n' "$run_dir" > "$STATE/current.tmp"
mv -- "$STATE/current.tmp" "$STATE/current"
trap install_failed EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

docker volume create "$VOLUME" >/dev/null
docker create --name "$canvas_name" --restart unless-stopped --network "$NETWORK" --network-alias canvas-3001 \
    --env-file "$run_dir/canvas-internal.env" \
    -p 127.0.0.1:13005:3000 --mount "type=volume,source=$VOLUME,target=/var/lib/canvas" "${gallery_mount_args[@]}" \
    -e CANVAS_DATA_DIR=/var/lib/canvas -e CANVAS_NEW_API_URL=http://new-api:3000 -e "CANVAS_ORIGIN=$ORIGIN" \
    -e "CANVAS_DASHBOARD_ORIGIN=$SITE" -e CANVAS_WEB_ROOT=/app/apps/web/dist -e PORT=3000 \
    "${gallery_env_args[@]}" "$CANVAS_IMAGE" > "$run_dir/canvas.id"
canvas_id=$(cat "$run_dir/canvas.id")
docker start "$canvas_id" >/dev/null
retry canvas_ready http://127.0.0.1:13005 || die '托管画布未通过本机健康检查。'
docker exec "$canvas_id" node -e '
const fs = require("node:fs");
const path = require("node:path");
const probe = fs.mkdtempSync(path.join(process.env.CANVAS_DATA_DIR, ".write-check-"));
fs.rmdirSync(probe);' || die '画布容器无法写入账户数据卷。'
touch "$run_dir/gateway.started"
update_gateway "$run_dir/gateway.override.yaml" "$target_image"
attach_gateway
retry gateway_ready || die '网关未公开预期的画布入口。'
retry gateway_from_canvas_ready "$canvas_id" || die '画布容器无法通过 Docker 网络连接网关。'
container_id new-api > "$run_dir/gateway.container.id"
touch "$run_dir/nginx.started"
install -m 0644 -- "$run_dir/nginx.installed.conf" "$CONF.canvas-tmp"
mv -f -- "$CONF.canvas-tmp" "$CONF"
nginx -t
systemctl reload nginx
retry check_canvas_proxy || die '本机 8443 未通过健康检查。'
touch "$run_dir/install.complete"
trap - EXIT INT TERM
say "安装完成，画布入口 $ORIGIN"
say "Compose 覆盖与回滚状态保存在 $run_dir"
