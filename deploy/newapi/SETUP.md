# 在 Ubuntu 部署无限画布账户版

主站使用 `https://aaawinn.xyz`。同一个域名的 `8443` 由 Nginx 完整转发到本机 `127.0.0.1:13005` 上的账户画布，包括 `/api/` 和 `/v1/`。画布经 Docker 网络 `newapi-canvas` 访问 `http://new-api:3000`。原静态画布仍可通过原先监听的 `3005` 访问。网关重建期间主站会有短暂停机。发布包中的 Linux 网关程序面向 `x86_64`，二进制基于 New API 的 `68344f62a` 构建并包含画布账户接入改动。

共享画板需要 New API 与画布容器配置相同的 `CANVAS_INTERNAL_SECRET`，值至少 32 字节。自动安装会优先复用正在运行的 `new-api` 容器 `Config.Env` 中唯一有效的值。当前网关未配置该变量时，安装阶段自动生成高熵值。密钥会保存在 `/var/lib/newapi-canvas` 下权限为 `0600` 的 env 文件中，并通过该文件配置重建后的网关和新画布容器。值不会输出到终端或写入镜像。`--dry-run` 始终只读，缺少密钥时只提示安装会生成。

## 下载后首次安装

本机使用 `mysql:3306/new-api` 且日志共用主库时，可在发布包根目录执行 `bash deploy/install-site.sh`。它先预检，导出数据库，在压缩校验成功后安装。安装会短暂重启主站网关。

从主站「聊天 → 生图工作台」打开画布，在「设置 → 渠道」点「一键配置本站模型」。每次点击会按该账号当前可用模型更新列表，并保留同名模型已选择的用途及调用方式。

把 `canvas-account-release.tar.gz` 上传到 Ubuntu 的 `/root`，再执行以下命令。

```bash
sudo -i
cd /root
tar -xzf canvas-account-release.tar.gz
cd canvas-account-release
sha256sum --strict --quiet -c SHA256SUMS
uname -m
docker inspect --format '{{.Config.Image}}  {{index .Config.Labels "com.docker.compose.project"}}  {{index .Config.Labels "com.docker.compose.service"}}' new-api
docker network inspect newapi-canvas >/dev/null 2>&1 || docker network create newapi-canvas
export CANVAS_GALLERY_HOST_ROOT=/root/chatgpt2api/data/images
export CANVAS_GALLERY_ORIGIN=http://43.173.86.228:3005
export CANVAS_GALLERY_REFERENCE_TTL_DAYS=90
bash deploy/deploy.sh --dry-run
```

自动安装使用 Docker Compose v2、系统 Nginx、Python 3 和现有证书。它要求 `/etc/nginx/conf.d/infinite-canvas-8443.conf` 是专用于 8443 且已被 Nginx 加载的常规文件，证书使用 `/etc/letsencrypt/live/aaawinn.xyz/{fullchain,privkey}.pem`。缺少 Compose 项目或服务名称、证书路径不同，或配置文件由同个站点的多个虚拟主机共用，走下文手动接入。

`CANVAS_GALLERY_HOST_ROOT` 是宿主机号池图片目录，画布容器会以只读方式挂载到 `/var/lib/gallery`。`CANVAS_GALLERY_ORIGIN` 必须与号池返回图片 URL 的协议、主机和端口一致。画布只在画布项目最近活动时间未超过 `CANVAS_GALLERY_REFERENCE_TTL_DAYS` 时向号池报告引用路径，超过该时间后允许号池按自己的保留策略清理。画布仅保存图库路径和受控代理地址，不会再保存图库图片副本。

安装创建的画布容器会在 `newapi-canvas` 网络上使用固定别名 `canvas-3001`。要让号池读取引用保护清单，把号池容器接入同一个网络：

```bash
docker network connect --alias chatgpt2api newapi-canvas chatgpt2api 2>/dev/null || true
```

号池配置使用画布容器地址，不使用对外端口：

```yaml
image:
  reference_protection_url: http://canvas-3001:3000/api/gallery/references
  reference_protection_secret: 与 CANVAS_INTERNAL_SECRET 相同
  reference_protection_timeout_secs: 5
  reference_protection_cache_secs: 60
```

修改号池配置后重启号池容器。图片文件仍由号池的 `/root/chatgpt2api/data/images` 提供，画布只读挂载该目录，画布不会再保存第二份原图。

先按当前数据库备份流程保存 New API 主库和独立的日志库（如果配置了）。网关启动会执行应用自身的迁移。若为 SQLite，网关所用文件需要在绑定目录或数据卷中。现有库只在容器可写层时，先停止写入，用 `docker cp` 离线备份完整数据库目录，再将原数据库文件迁入绑定目录或卷并按原启动方式验证。下面的回滚恢复服务配置和镜像，数据库恢复使用你保存的数据库备份。

如果核对通过，运行安装。

```bash
bash deploy/deploy.sh install
```

脚本在切换前构建镜像。网关镜像以服务器上运行的原网关镜像为基础，覆盖其中的 `/new-api` 程序。默认用发布包内的 `runtime/` 离线构建画布镜像，构建过程也使用现有本机网关镜像。缺少 `runtime/` 时使用发布包里的 `canvas-image.tar`，或从 `canvas/Dockerfile.hosted` 联网构建。安装期间依次验证本机画布、数据卷可写、443 主站、两个容器之间的连通性和 8443 本机入口。

已核对的上游 Linux 镜像标签为 `hide-model-test`，其 amd64 镜像配置 ID 为 `sha256:e1ab59034234bbf2050edbed129ee53f505798ee1f3e636f4babe9f9aec8e7ae`，对应源码提交 `68344f62af966660fbb938f852e6353f0de09b22`。可用 `docker inspect --format '{{.Image}}' new-api` 核对运行镜像。镜像 ID 有差异时，先确认原版本和数据库备份。脚本会在网关切换前完成镜像构建和画布本机检查。

### Compose 配置哈希有差异

先用下面的只读命令确认原项目目录、配置文件顺序和自定义环境文件，并还原原启动时的 shell 环境。Compose 版本不同也可能产生不同的配置哈希。配置文件、运行参数或挂载后来改过时，按实际部署核对。需要看完整配置时，请在本机保存到 root 私有文件，配置中可能有数据库和缓存凭据。

```bash
docker compose version
docker inspect --format '{{index .Config.Labels "com.docker.compose.project.working_dir"}}' new-api
docker inspect --format '{{index .Config.Labels "com.docker.compose.project.config_files"}}' new-api
docker inspect --format '{{index .Config.Labels "com.docker.compose.project.environment_file"}}' new-api
docker inspect --format '{{json .Mounts}}' new-api
```

确认当前 Compose 服务配置可以安全重建现有容器后，可以执行 `CANVAS_ACCEPT_COMPOSE_CONFIG=1 bash deploy/deploy.sh install`。如果差异来自无法复原的参数，使用原启动方式手动接入。安装后脚本以本次核对过的 Compose 配置为基线，后续配置出现变化时需要人工核对。

## 安装后的检查

在服务器上执行下面的检查，分别验证 Nginx 路由和网关入口。请求使用本机回环地址并保留线上域名和 TLS 证书验证。

```bash
curl --noproxy '*' --resolve aaawinn.xyz:8443:127.0.0.1 -fsS https://aaawinn.xyz:8443/health
curl --noproxy '*' --resolve aaawinn.xyz:8443:127.0.0.1 -fsS https://aaawinn.xyz:8443/api/hosted/config
curl --noproxy '*' --resolve aaawinn.xyz:443:127.0.0.1 -fsS https://aaawinn.xyz/api/status |
  python3 -c 'import json,sys; print(json.load(sys.stdin)["data"]["canvas_origin"])'
curl --noproxy '*' --resolve aaawinn.xyz:8443:127.0.0.1 -sS -o /dev/null -w '%{http_code}\n' https://aaawinn.xyz:8443/v1/models
```

预期依次得到 `{"ok":true}`、画布地址和主站地址、`https://aaawinn.xyz:8443`，以及无画布会话时的 `401`。随后从外部浏览器打开主站，登录后从聊天页进入画布。创建一个测试画布，刷新或换同账号的浏览器后确认仍可访问，再用另一个账号检查画布列表。8443 从外部不通而本机检查正常时，请核对 DNS、服务器端口和网络防火墙，或客户端代理对 8443 的转发。

## 重建、恢复和升级

自动安装保存在 `/var/lib/newapi-canvas`，其中有覆盖文件、原镜像引用、原 Nginx 配置和 Docker 网络端点信息。原 Compose 文件由原部署继续管理。日常 Compose 操作需将 `gateway.override.yaml` 放在原有 `-f` 参数最后，并用原项目目录和原环境文件。若原 Compose 命令已重建了同一版本的原网关，执行下面的命令恢复画布网关和网络连接。

```bash
cd /root/canvas-account-release
bash deploy/deploy.sh reapply
```

如需恢复原网关和 8443 配置，执行下面的命令。脚本保留 `infinite-canvas-account-data`，且停止账户画布容器。后续安装复用同一个卷。

```bash
cd /root/canvas-account-release
bash deploy/deploy.sh rollback
```

安装失败后脚本会自动尝试回滚并报告备份目录。自动回滚中断时，处理日志中的失败原因后再次执行 `rollback`。若当前 Compose 文件或 8443 文件已变更，先对照备份进行合并，避免覆盖同期修改。升级画布发布包时，先按现有流程备份账户卷，回滚上一版，再从新解压目录执行预检和安装。容器保持一份运行实例，卷内保留每个账号的工作区。上一版占用 13005 时先停止上一版容器。

## 手动接入

适用于 `docker run`、systemd 等原部署方式，也可用于不符合自动安装条件的 Compose。以下命令在 Ubuntu root Shell 和发布包根目录执行。先确认原网关运行并备份数据库，保留原启动脚本、环境文件和镜像。监控系统自动重建容器时，在切换期间暂停其重建动作。

手动接入时，可以先在 `new-api` 的 `Config.Env` 中配置至少 32 字节的 `CANVAS_INTERNAL_SECRET`，也可以由自动安装在安装阶段生成。画布容器通过 root 私有 env 文件加载同一个值。New API 与画布的值必须完全一致。

### 准备镜像和画布

```bash
umask 077
backup_dir=$(mktemp -d /root/canvas-manual.XXXXXX)
orig_id=$(docker inspect --format '{{.Image}}' new-api)
orig_tag="local/new-api:before-canvas-${backup_dir##*.}"
docker image tag "$orig_id" "$orig_tag"
docker inspect new-api > "$backup_dir/new-api.inspect.json"
printf '%s\n' "$orig_tag" > "$backup_dir/original.image"
conf=/etc/nginx/conf.d/infinite-canvas-8443.conf
cp -a "$conf" "$backup_dir/nginx.before.conf"
docker network inspect newapi-canvas >/dev/null 2>&1 || docker network create newapi-canvas
docker build --pull=false --network=none --build-arg "NEWAPI_BASE=$orig_tag" -t local/new-api:canvas-account-v1 gateway
if test -r runtime/Dockerfile; then
  docker build --pull=false --network=none --build-arg "NEWAPI_BASE=$orig_tag" -t local/infinite-canvas:canvas-account-v1 runtime
elif test -r canvas-image.tar; then
  docker image load -i canvas-image.tar
  docker image inspect local/infinite-canvas:canvas-account-v1 >/dev/null
else
  docker build -f canvas/Dockerfile.hosted --build-arg VITE_CANVAS_DASHBOARD_ORIGIN=https://aaawinn.xyz \
    -t local/infinite-canvas:canvas-account-v1 canvas
fi
docker volume create infinite-canvas-account-data
canvas_name="infinite-canvas-account-${backup_dir##*.}"
printf '%s\n' "$canvas_name" > "$backup_dir/canvas.name"
docker run -d --name "$canvas_name" --restart unless-stopped --network newapi-canvas \
  --network-alias canvas-3001 \
  -p 127.0.0.1:13005:3000 \
  --mount type=volume,source=infinite-canvas-account-data,target=/var/lib/canvas \
  --mount type=bind,source=/root/chatgpt2api/data/images,target=/var/lib/gallery,readonly \
  -e CANVAS_DATA_DIR=/var/lib/canvas \
  -e CANVAS_NEW_API_URL=http://new-api:3000 \
  -e CANVAS_ORIGIN=https://aaawinn.xyz:8443 \
  -e CANVAS_DASHBOARD_ORIGIN=https://aaawinn.xyz \
  -e CANVAS_GALLERY_ORIGIN=http://43.173.86.228:3005 \
  -e CANVAS_GALLERY_ROOT=/var/lib/gallery \
  -e CANVAS_GALLERY_PATH_PREFIX=/images/ \
  -e CANVAS_GALLERY_REFERENCE_TTL_DAYS=90 \
  local/infinite-canvas:canvas-account-v1
curl --noproxy '*' -fsS http://127.0.0.1:13005/health
docker exec "$canvas_name" node -e 'const fs=require("node:fs"); const probe=fs.mkdtempSync(process.env.CANVAS_DATA_DIR+"/.write-check-"); fs.rmdirSync(probe)'
```

如果原 8443 所在文件不同，先将上面的 `conf` 改为实际文件。文件同时服务其他虚拟主机时，仅在其 8443 的 `server` 块中应用 `deploy/nginx-8443.conf` 的代理配置，并保留现有 TLS 证书和其他服务配置。记录 `backup_dir` 路径供回滚使用。私有 inspect 文件可能含有凭据，用于本机核对原网络、启动参数和持久化挂载。

### 更换网关并切换 Nginx

- **原服务通过 Compose 启动。** 在原启动命令里附加一个私有覆盖文件，服务名填实际的 Compose 服务名。覆盖 `image` 为 `local/new-api:canvas-account-v1`，增加环境变量 `CANVAS_ORIGIN=https://aaawinn.xyz:8443`，保留其余参数。运行原 Compose 命令并在 `up` 后加 `-d --no-deps --no-build --pull never --force-recreate <服务名>`。核对所有原来的网络，尤其是曾经手动附加的网络。
- **原服务通过 `docker run` 或 systemd 启动。** 在原启动命令中将镜像参数替换为 `local/new-api:canvas-account-v1`，在镜像前增加 `-e CANVAS_ORIGIN=https://aaawinn.xyz:8443`。原容器仍需命名为 `new-api`。复制原脚本或 unit 后保留端口映射、环境文件、挂载、网络、运行用户、入口指令和命令参数。手动运行时可先用 `docker stop new-api` 和 `docker rename new-api "new-api-before-canvas-${backup_dir##*.}"` 保留原容器，然后执行修改后的命令。原容器占用自定义固定 IP 时，在记录网络名称、原别名和 IP 后断开相应网络，回滚时按记录接回。systemd 如包含轮转容器的逻辑，先保存原 unit 并按原维护方式切换。

网关容器启动后，恢复原网络并接入画布网络。

```bash
docker inspect --format '{{json .NetworkSettings.Networks}}' new-api
if test "$(docker inspect --format '{{if index .NetworkSettings.Networks "newapi-canvas"}}yes{{end}}' new-api)" != yes; then
  docker network connect --alias new-api newapi-canvas new-api
fi
docker exec "$canvas_name" node -e 'fetch("http://new-api:3000/api/status").then(r=>r.json()).then(x=>{if(x.data?.canvas_origin!=="https://aaawinn.xyz:8443") process.exitCode=1;})'
```

Compose 下的覆盖文件格式如下，将 `实际服务名` 替换为原服务名。

```yaml
services:
  实际服务名:
    image: local/new-api:canvas-account-v1
    environment:
      CANVAS_ORIGIN: https://aaawinn.xyz:8443
```

确认主站 `/api/status` 已返回画布地址后，替换专用 8443 配置并验证。共用配置文件使用上面说明的块级编辑方式。

```bash
install -m 0644 deploy/nginx-8443.conf "$conf.canvas-tmp"
mv -f "$conf.canvas-tmp" "$conf"
nginx -t && systemctl reload nginx
curl --noproxy '*' --resolve aaawinn.xyz:8443:127.0.0.1 -fsS https://aaawinn.xyz:8443/health
```

### 手动回滚

对照自己的备份恢复 8443 配置，并执行 `nginx -t && systemctl reload nginx`。如期间有人修改该文件，合并本次修改的部分。回滚 Compose 时，用原启动配置和原镜像，重建原服务，并按原 inspect 信息恢复手动网络连接。使用 systemd 时恢复原 unit，执行 `systemctl daemon-reload` 后按原方式启动。保留了旧容器的 `docker run` 部署，可停止并改名本次创建的 `new-api`，把保留的原容器改回 `new-api`，恢复原网络后用 `docker start new-api` 启动。确认主站和之前的 8443 入口可用后，用 `docker stop "$canvas_name"` 停止本次画布服务，并保留账户卷。
