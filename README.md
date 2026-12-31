# CSUtility

CS2 道具库：一个部署在 GitHub Pages 的纯静态道具记录站，配一个本地零依赖 Node 后台，用来维护道具池并一键推送到 GitHub。

- 在线站点：<https://wkk66d.github.io/CSUtility/>
- 仓库地址：<https://github.com/wkk66d/CSUtility>

> 初始道具池为空，站点不内置示例数据。通过本地后台添加任意文字与图片，点击「一键 Push 到 GitHub」即可发布。`tests/fixtures/` 中的内容仅用于验证渲染与接口，不会部署到站点。

## 界面预览

以下截图使用 `tests/fixtures/` 中的测试内容渲染，仅用于展示任意文字与图片的呈现效果，不会随站点发布；线上站点初始为空道具池。

![站点桌面端](screenshots/site-desktop.png)

![站点移动端](screenshots/site-mobile.png)

![道具池管理后台](screenshots/admin-edit.png)

## 站点

- 左侧导航比最初版本略窄：`clamp(260px, 18vw, 360px)`（1440 下为 260px，1920 下约 346px，1280/1024 下为 260px），把更多宽度留给右侧内容。
- 导航是一棵**文件夹树**：**地图 → 阵营（CT / T）→ 道具名** 是文件夹，**具体丢法** 是文件，四层逐级缩进并用引导线串联。地图文件夹用折页地图图标；CT / T 文件夹分别用盾牌（CT 蓝）与准星（T 琥珀）图标；道具名文件夹用文件夹图标；丢法用文件图标。
- 默认只展开当前选中的那条路径；点击折叠的文件夹会展开并进入其下第一个丢法（右侧内容同步切换）；再次点击已展开的文件夹只折叠、不改变右侧内容；点击任意丢法文件即切换详情。当前丢法橙色高亮；其所在路径的地图/道具名文件夹图标与引导线变橙，CT/T 图标保持蓝/琥珀、仅折叠箭头与引导线变橙；折叠后仍保留标记。
- 右侧显示选中的具体道具：**文字补充在前（上），图片示意在后（下）**，单列纵向排列；图片框默认 **16:9**，任意分辨率与宽高比的图片都等比完整显示、不裁切，点击可放大查看原比例大图。
- **一个道具可有多张图片**：图片示意按顺序纵向排列；点击任意一张进入灯箱，多图时灯箱底部带上一张 / 下一张按钮与 `N / M` 计数，支持键盘 `←` / `→` 循环切换，关闭后焦点回到原图片；缺图卡片单独回退为「图片暂缺」，全部缺图只显示一个占位。
- 长地图名、长道具名、长段多行文字、特殊字符、任意宽高比的图片都会自动换行或等比完整显示，不裁切、不溢出。
- 选中状态写入 URL hash，可直接分享或刷新恢复，例如 `#map=Mirage&side=T&utility=道具名&throw=丢法名`。
- 本地打开站点时会显示「道具池管理」入口；GitHub Pages 上不显示。站点本身只读取 `docs/data/utilities.json`，不依赖后台在线。

## 本地后台

需要 Node.js 20 或更高版本，无第三方依赖。

```powershell
npm start
# 或双击 start.cmd
```

- 站点预览：<http://127.0.0.1:4173/>
- 道具池管理：<http://127.0.0.1:4173/admin>
- 端口可通过环境变量 `PORT` 修改；服务默认只监听 `127.0.0.1`。

### 道具池管理

- 新增：填写 **地图、阵营、道具名、丢法名** 四个关键词，添加 **图片示意**（可一次多选 / 拖拽多张），填写 **文字补充**，保存后自动生成一条道具 Profile。
- 修改：点击列表中的「编辑」，可修改全部四个关键词、文字；可移除已有图片、追加新图片（移除在保存后生效；新图片追加在当前图片之后）。
- 删除：删除前会二次确认；不再被引用的上传图片会一并清理，种子/静态图片不会被误删。
- 图片：每个道具 **至少 1 张、最多 12 张**；支持 PNG、JPEG、WebP、GIF、AVIF，任意宽高比；单张不超过 12 MiB，单次新增合计不超过 64 MiB；上传文件写入 `docs/assets/images/uploads/`。列表缩略图取第一张图片，并显示图片数量。
- 列表、表单、发布状态都会实时刷新；所有修改直接落盘到 `docs/data/utilities.json`。
- 所有修改类接口都要求 `Content-Type: application/json`；图片以 base64 data URL 提交，服务端会校验声明格式与文件头（拒绝 SVG、伪造扩展名等）。

### 自动 Push

点击右上角「一键 Push 到 GitHub」，后台会依次执行：

1. `git add -A`（暂存仓库内全部改动，含数据与上传图片）；
2. 有改动时 `git commit`；
3. `git push origin main`。

推送成功后，GitHub Pages 会依据 `main` 分支的 `/docs` 目录自动重新构建，无需额外操作。若没有待发布内容，会提示「没有待发布的修改」；失败时会展示 git 的原始错误信息。

自动 Push 依赖本机 git 对 `origin` 的推送权限。当前工作区已配置 SSH deploy key（`ssh.github.com:443`）；换机器使用时，请先配置好可推送的 remote / 凭据。后台不保存任何 GitHub Token。

## 项目结构

```text
docs/                    # GitHub Pages 静态站点（发布目录）
  index.html / styles.css / app.js
  data/utilities.json    # 道具池数据
  assets/images/         # 静态图片与 uploads/（首次上传后生成）
server/                  # 本地零依赖 Node 后台
  server.mjs             # 入口：静态站点 + /admin + /api
  public/                # 管理后台前端
tests/                   # 自动化测试与任意内容测试夹具（tests/fixtures/）
screenshots/             # README 使用的界面截图
```

## 数据格式

`docs/data/utilities.json`：

```json
{
  "version": 1,
  "updatedAt": "2026-12-15T10:30:00.000Z",
  "items": [
    {
      "id": "…",
      "map": "…",
      "side": "CT",
      "utility": "…",
      "throwName": "…",
      "images": [
        "assets/images/uploads/….png",
        "assets/images/uploads/….jpg"
      ],
      "text": "…",
      "createdAt": "…",
      "updatedAt": "…"
    }
  ]
}
```

- `side` 仅允许 `CT` 或 `T`；`images` 为图片路径数组（相对 `docs/`，顺序即展示顺序），每个道具 1–12 张。
- 旧数据中的单图字段 `image: "…"` 仍可读取并自动视为 `images: ["…"]`；新写入统一使用 `images` 数组。
- 同一组「地图 + 阵营 + 道具名 + 丢法名」不可重复。
- 条目按地图顺序（Mirage、Inferno、Dust2、Nuke、Ancient、Anubis、Vertigo、Overpass、Train，其余在地图之后）及阵营 `CT → T` 稳定排序。

## 本地 API

后台接口仅供本机管理后台使用，绑定 `127.0.0.1`，不开放 CORS。除 `GET` 外的请求（包括 `DELETE` 与 `POST /api/publish`）都要求 `Content-Type: application/json`，并拒绝跨站 `Origin`。出错时返回 `{ error, fields?, detail? }`，其中 `detail` 为便于排查的 git/校验细节。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/health` | 健康检查 |
| GET | `/api/utilities` | 读取完整道具池 |
| POST | `/api/utilities` | 新增 Profile（`imageDataUrls` 为 1–12 张图片 data URL），返回 `{ item }` |
| PUT | `/api/utilities/:id` | 修改关键词、文字；`keepImages` 指定保留/重排的已有图片，`imageDataUrls` 追加新图片，返回 `{ item }` |
| DELETE | `/api/utilities/:id` | 删除 Profile（需带 JSON Content-Type），返回 `{ deletedId, imagesRemoved }` |
| GET | `/api/status` | 当前分支、待发布改动数、领先提交数、最近提交、Pages 地址 |
| POST | `/api/publish` | 一键提交并推送，返回 `{ status: "pushed" \| "clean", … }`；push 失败返回 502 与 `detail`，本地提交会保留，重试即可继续推送 |

各接口的字段上限：地图 80 字符、道具名/丢法名 120 字符、文字补充 20000 字符（按 Unicode 码点计，保留换行与制表符，不做 HTML 转义）；保存时会去除各关键词与文字的首尾空白，内部换行、空行与 Tab 保留。图片规则：每个道具 1–12 张；单张解码后不超过 12 MiB；单次请求新增图片合计不超过 64 MiB（保留的已有图片不计入）；请求体上限 96 MiB；图片错误字段为 `imageDataUrls`，保留图片列表错误字段为 `keepImages`。为兼容旧数据/旧调用，读取时接受单图字段 `image`，写入时接受旧字段 `imageDataUrl`（`imageDataUrls` 优先）。测试时可用 `CSUTILITY_DOCS_DIR`、`CSUTILITY_REPO_DIR` 指向临时目录与临时 git 仓库，避免污染本仓库；`CSUTILITY_PAGES_URL` 可覆盖状态接口中的线上地址；`PORT` 可修改端口。

## 测试

项目包含两套测试，均在临时目录中运行，不会改动真实 `docs/`、真实 git 历史或远端。

### API 与集成测试（零依赖）

```powershell
npm test
```

`tests/api.test.mjs` 会启动真实后端，并在临时目录中复制站点数据、创建临时 git 仓库与裸远程，覆盖：CRUD 与校验、重复项、任意文字（超长、多段、特殊字符、emoji）、多图（1–12 张、`imageDataUrls`/`keepImages`、顺序与保留/移除、旧 `image`/`imageDataUrl` 兼容、逐张格式与大小校验、64 MiB 新增合计与 96 MiB 请求上限、替换/删除后的引用清理、共享引用与静态图保护、失败回滚）、并发、状态查询、自动 Push 的提交推送、clean 与失败重试路径，以及路径穿越、跨站与 Content-Type 限制。

`tests/fixtures/` 是仅测试使用的任意内容夹具（20 条 Profile、11 张不同宽高比/格式图片、非法上传样例），不会打进 `docs/`；夹具保留旧单图 `image` 字段，用于验证向后兼容，多图场景由测试动态构造。

### 浏览器验收测试（Playwright + 系统 Chrome）

```powershell
npm --prefix tests install
npm run test:ui
```

`tests/ui/` 包含 16 个用例（12 个站点 + 4 个后台），覆盖：文件夹树结构与展开/折叠（初始仅展开活动路径、点折叠文件夹展开并选中首叶、折叠已展开文件夹仅收起、折叠后保留详情与活动祖先标记、键盘与焦点）、语义图标（地图折页、CT 蓝盾、T 琥珀准星、道具名文件夹、丢法文件及激活态）、详情单列（01 文字补充在上、02 图片示意在下、16:9 画框、任意比例 contain 不裁切、缺图回退 16:9）、多图画廊（多张 16:9 卡片、2 有效 + 1 缺图、全缺图/零图回退、灯箱上一张/下一张/计数/方向键循环/焦点回归、单图隐藏画廊控件）、任意文字与任意图片（宽/高/方/透明/WebP/GIF/AVIF/大图）、深链、空库、6 个视口的响应式（新侧栏宽度、移动端树封顶内部滚动、无小字/无横向溢出）、GitHub Pages 子路径模拟，以及后台多图创建（多选/拖拽）、编辑保留/移除/追加、替换、删除清理、发布、失败重试、移动端与空库流程。详细说明与截图清单见 [`tests/ui/README.md`](tests/ui/README.md)。

## 说明

- 本站按用户要求不预置 CS2 示例道具；任意文字与图片的显示能力通过测试夹具和浏览器验收验证。
- 本地后台是单用户工具，不带登录鉴权，请保持仅本机使用，不要把管理接口直接暴露到公网。
- 自动 Push 以 `main` 分支与 `origin` 为准；若远端已领先或存在冲突，需先手动同步再发布。
