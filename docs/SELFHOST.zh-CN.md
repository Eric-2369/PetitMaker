# 私有部署：地图工作室

本 fork 可以作为单人使用的私有服务部署。用户名、密码哈希和 API Key 都通过环境变量注入。

- **登录页**：用户名加密码登录，密码用 Argon2id 校验，会话 Cookie 有效期 30 天，期间有访问会自动续期。
- **地图库**（`/`）：卡片展示所有云端地图，提供缩略图、最近修改人和时间，可以新建（选择星球和起始地形）、导入 JSON、复制、重命名、导出，删除的地图进回收站。
- **编辑器**（`/m/<地图ID>`）：编辑器画布就是这张云端地图。停笔后自动保存为新版本，别处的修改会实时推送过来，镜头保持不动，改动的区域会闪烁提示。顶部中间的胶囊用于返回地图库、查看同步状态、重命名、查看和恢复历史版本、导出。
- **本地助手 API**：持 `PETIT_API_KEY` 的本地工具（`selfhost/petit.mjs`）可以使用编辑器的全部设计能力，包括地图库管理、地形、道路、物件、蓝图、标注、规则检查、示意图和历史恢复，还能读取你在网页里当前选中的区域。

## 部署（Portainer + Traefik）

1. 构建镜像。在服务器上直接构建用 `docker build -t eric2369/petitmaker:$(date +%Y%m%d) .`。在 arm64 机器上给 amd64 服务器构建时，用：
   ```bash
   docker buildx build --platform linux/amd64 -t eric2369/petitmaker:$(date +%Y%m%d) --load .
   ```
   构建阶段在本机原生运行，产物与平台无关，最终镜像不执行任何命令，所以交叉构建不需要 QEMU。要在本机试跑 amd64 镜像，先执行 `docker run --privileged --rm tonistiigi/binfmt --install amd64` 装上模拟（重启后要重装）。镜像可以用 `docker save … | ssh 服务器 docker load` 传过去，或推送到自己的镜像仓库。
2. 生成密码哈希。在仓库根目录执行以下任一命令，按提示输入密码，输出就是哈希：
   ```bash
   node selfhost/hash-password.mjs                                        # 本机有 Node 24 时
   docker run --rm -it petitmaker:private node selfhost/hash-password.mjs # 只有镜像时
   ```
   输出形如 `$argon2id$v=19$m=65536,t=3,p=4$…$…`。也可以直接沿用其他服务的 argon2id PHC 哈希，例如 open-lark 的哈希，参数顺序不限。
3. 生成 API Key：`openssl rand -hex 32`。
4. 在 Portainer 新建 Stack，把仓库根目录的 [compose.yaml](../compose.yaml) 粘进 Web editor，然后在 Environment variables 中填写：

| 变量 | 值 |
| --- | --- |
| `PETIT_HOST` | 域名，不带协议，例如 `map.example.org` |
| `PETIT_USERNAME` | 登录用户名 |
| `PETIT_PASSWORD_HASH` | 第 2 步的输出，原样粘贴 |
| `PETIT_API_KEY` | 第 3 步的输出，至少 24 个字符 |
| `PETIT_IMAGE` | 镜像名，例如 `eric2369/petitmaker:20261207` |

> 通过 Stack 环境变量注入时，哈希里的 `$` **不用**转义。如果把哈希直接写在 compose 文件里，每个 `$` 要写成 `$$`，和 open-lark 的写法一样。不要把真实值提交到这个公开仓库。

修改用户名或密码哈希并重新部署后，所有已登录的会话立即失效。更换 API Key 后，旧 Key 立即失效。地图、历史版本和缩略图都保存在 `petitmaker-volume` 的 SQLite 中。备份时先停止容器，再备份整个卷。

## 地图库和编辑器

- **新建**：选择星球（禾夏或塔法），再选择从星球原始地形还是平地开始，创建后直接进入编辑器。
- **导入**：选择以前从编辑器导出的 `.json`，旧版本文件会自动迁移。
- **实时协作**：编辑器打开时，本地助手的每次提交都会在几百毫秒内出现在画布上，同时弹出「本地助手 · 说明 · vN」提示，改动区域会闪烁。如果你正在拖动或画标注，会等你松手后再刷新。
- **同时修改**：你和助手同时改同一张图时，会自动合并：地形按格子合并，物件和标注按 ID 合并。改到同一处时以网页上的修改为准，被覆盖的版本在历史里可以恢复。
- **不丢稿**：尚未上传的修改会实时备份在浏览器本地。断网或关闭标签页后，下次打开时会自动恢复并合并上传。
- **暂停同步**：进入星球编辑、地标修复或导览时会暂停同步，结束后自动继续。

## 本地助手连接

本机需要 Node 24。在仓库根目录执行：

```bash
read -rsp 'API Key: ' petit_key && echo
printf '%s' "$petit_key" | node selfhost/petit.mjs connect https://map.example.org main
unset petit_key
node selfhost/petit.mjs maps
```

配置保存在 `~/.config/petitmaker/connection.json`，权限 0600。`connect` 的第二个参数是默认地图，之后可以用 `petit use 地图ID` 切换，或者在单条命令上加 `-m 地图ID`。

常用命令（完整列表见 `node selfhost/petit.mjs help`）：

```bash
node selfhost/petit.mjs maps                                # 地图库
node selfhost/petit.mjs create 春日小镇 --template tafa --flat
node selfhost/petit.mjs status                              # 当前版本、网页观看数
node selfhost/petit.mjs selection                           # 你在网页里选中的东西
node selfhost/petit.mjs tools lay_route                     # 查看工具参数
node selfhost/petit.mjs catalog 花
node selfhost/petit.mjs read inspect_region '{"x1":40,"y1":20,"x2":55,"y2":35}'
node selfhost/petit.mjs image /tmp/area.png '{"x":40,"y":20,"w":16,"h":16}'
node selfhost/petit.mjs preview @/tmp/calls.json            # 在临时副本上预演
node selfhost/petit.mjs apply 7 @/tmp/calls.json 铺设主路    # 基于 v7 提交，带说明
node selfhost/petit.mjs history
node selfhost/petit.mjs restore 8 7
node selfhost/petit.mjs watch                               # 实时查看网页保存和选区变化
```

每批最多 100 个操作，在同一份临时地图上按顺序执行。任何一个工具报错，整批都会丢弃。提交时会检查基础版本，版本冲突就重新读取再规划。如果想让你在网页上看到施工过程，可以按“修地形 → 铺主路 → 摆设施 → 绿化”分批提交，每批写一句说明。需要特殊效果时，可以用 `export` 拿到整张地图，在本机用算法处理后再 `import 基础版本 文件 说明`，不需要重新部署。

只有浏览器会话才有的能力不在 API 里，包括网页编辑器的逐笔撤销和重做、镜头控制、网页内助手的子任务。撤销请用 `restore`。

## 本地验证

```bash
npm ci
VITE_SELFHOST=1 npm run build
npx tsc -p selfhost/tsconfig.json
npx vite build --config selfhost/vite.config.mjs
node --test selfhost/server.test.mjs
```
