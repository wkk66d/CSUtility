# CSUtility 测试夹具（tests/fixtures）

> **仅用于测试与验收，禁止交付到站点。**
>
> - 真实站点数据 `docs/data/utilities.json` 必须保持空库（`"items": []`），站点不预置任何示例。
> - **不要**把本目录的 `docs/` 复制进真实 `docs/`，也不要把夹具图片放进 `docs/assets/images/`。
> - 验证时只覆盖到 **`docs/` 的临时副本**（见「QA 覆盖步骤」）；结束删除临时目录，并确认真实 `docs/` 未被修改。
> - 本目录随仓库提交仅用于自动化测试与浏览器验收，不会进入 GitHub Pages 部署目录的内容（`tests/` 不在 `docs/` 下）。

这套夹具**故意覆盖边界情况**，用来证明：任意文字（超长/超短/多段/HTML 样式字符/emoji/中日文/超长 token/前后空白）与任意图片（格式、宽高比、透明、动图、大图、缺图）都能被站点正确展示，并且不破坏布局；同时覆盖单阵营地图、单条目地图、同道具多丢法、同侧多道具等导航场景。

## 目录结构

```text
tests/fixtures/
├─ README.md                          # 本文件：夹具清单、覆盖矩阵、QA 覆盖步骤
├─ docs/                              # 覆盖到 docs 临时副本的 payload
│  ├─ data/utilities.json             # 20 条 Profile（与真实数据同 schema，12325 B）
│  └─ assets/images/fixtures/         # 11 张合成测试图，共约 5.01 MiB
│     ├─ wide-1600x500.png
│     ├─ tall-500x1200.png
│     ├─ square-900x900.jpg
│     ├─ transparent-900x600.png
│     ├─ webp-900x600.webp
│     ├─ gif-900x600.gif
│     ├─ large-3000x2000.png
│     └─ card-a-orange / card-b-blue / card-c-sage / card-d-sand（各 1200×800 PNG）
└─ invalid/                           # 4 个非法上传样本 + 说明（见 invalid/README.md）
   ├─ disallowed.svg
   ├─ fake-text.png
   ├─ fake-png-as-jpg.jpg
   ├─ empty.png
   └─ README.md
```

## 数据摘要（`docs/data/utilities.json`）

- 与真实数据同 schema：`version / updatedAt / items[]`，字段为 `id, map, side, utility, throwName, image, text, createdAt, updatedAt`。
- **20 条 / 7 个地图**；数组顺序即前端首次出现顺序：
  `Mirage(4) → Inferno(3) → Dust2(6) → Nuke(2) → Ancient(2) → 極限測試場・カスタムマップ「自訂」🌍(2) → 长名字地图 Long Map Name — …(1)`。
- 阵营覆盖：Mirage、Inferno、Ancient、自定义 Unicode 地图同时含 CT 与 T；**Dust2 仅 T**；**Nuke 与长名字地图仅 CT**。
- 同一道具多丢法：Mirage T `A点警家烟`（2 个丢法）、Inferno T `B点香蕉烟`（2 个丢法）、Dust2 T `A点过点烟`（3 个丢法）。
- 同 map+side 多道具：Dust2 T 有 4 个道具名 / 6 条；全库 20 条 / 7 个地图，叠加超长名称用于测试侧边栏滚动。
- 自定义/超长名称：自定义 Unicode 地图名（日文 + 中文 + emoji）；长名字地图（地图 69 字符）、道具名 120 字符、丢法名 110 字符（中文 + 英文混排）；Dust2 另有一条 45 字符中文丢法名。
- `image` 均为相对 `docs/` 的路径 `assets/images/fixtures/<file>`；覆盖后解析为站点根 `/assets/images/fixtures/...`。
- 所有条目 `createdAt` / `updatedAt` 固定为 `2026-12-15T10:30:00.000Z`，顶层 `updatedAt` 同值，便于比对。
- ID 均为 ASCII 小写 + 连字符；20 个 `id` 唯一；20 组 `map+side+utility+throwName` 唯一。
- 所有字段长度均不超过后端 `FIELD_LIMITS`（map ≤ 80、utility / throwName ≤ 120、text ≤ 20000）。除缺图条目（图片路径只能由直接 JSON 产生）与空白条目的首尾空白（后台保存会 trim，见「注意事项」）外，其余字段值都满足管理后台的创建/保存校验。

## Profile 清单（按数组顺序）

| # | id | 地图 | 阵营 | 道具名 | 丢法名 | 图片 | 覆盖点 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | `mirage-ct-a-retake-ct` | Mirage | CT | A点回防烟 | 警家丢法 | `wide-1600x500.png` | 常规条目；宽图 16:5；默认首屏 |
| 2 | `mirage-t-a-ct-a-ramp` | Mirage | T | A点警家烟 | A斜坡丢法 | `square-900x900.jpg` | 常规；方图 1:1 JPG；同道具多丢法 |
| 3 | `mirage-t-a-ct-a-palace` | Mirage | T | A点警家烟 | A宫殿丢法 | `tall-500x1200.png` | 常规；竖图 5:12；同道具多丢法 |
| 4 | `mirage-t-window-t-spawn` | Mirage | T | 中路窗口烟 | T家丢法 | `transparent-900x600.png` | 透明 PNG（真实 alpha，约 41% 像素全透明） |
| 5 | `inferno-ct-a-retake-ct` | Inferno | CT | A点回防烟 | 警家丢法 | `webp-900x600.webp` | 常规；WebP |
| 6 | `inferno-t-b-banana-banana` | Inferno | T | B点香蕉烟 | 香蕉道丢法 | `gif-900x600.gif` | 动态 GIF（3 帧循环，400 ms/帧）；同道具多丢法 |
| 7 | `inferno-t-b-banana-apartments` | Inferno | T | B点香蕉烟 | B二楼丢法 | `large-3000x2000.png` | 大图 3000×2000（4.59 MiB，< 12 MiB）；同道具多丢法 |
| 8 | `dust2-t-a-cross-long` | Dust2 | T | A点过点烟 | A大丢法 | `card-a-orange` | 仅 T 地图；同道具 3 丢法 |
| 9 | `dust2-t-a-cross-short` | Dust2 | T | A点过点烟 | A小丢法 | `card-b-blue` | 仅 T；多丢法；卡片图复用 |
| 10 | `dust2-t-a-cross-very-long-throw-name` | Dust2 | T | A点过点烟 | `A大丢法（超长丢法名称：…用于测试侧边栏与详情页标题换行）`（45 字符） | `card-c-sage` | 超长中文丢法名换行 |
| 11 | `dust2-t-xbox-t-spawn` | Dust2 | T | 中路Xbox烟 | T家丢法 | `card-d-sand` | 仅 T；多道具（侧边栏滚动） |
| 12 | `dust2-t-b-cross-b-tunnels` | Dust2 | T | B点过点烟 | B洞丢法 | `card-a-orange` | 仅 T；多道具 |
| 13 | `dust2-t-b-ct-b-tunnels` | Dust2 | T | B点警家烟 | B洞丢法 | `card-b-blue` | 仅 T；Dust2 T 共 4 道具 / 6 条 |
| 14 | `nuke-ct-a-retake-missing-image` | Nuke | CT | A点回防烟 | 警家丢法 | `missing.png`（**故意不存在**） | **缺图回退**；图片 404 不应破图标/报错 |
| 15 | `nuke-ct-b-retake-ct` | Nuke | CT | B点回防烟 | 警家丢法 | `card-c-sage` | 仅 CT 地图；同地图正常图片对照 |
| 16 | `ancient-ct-a-retake-long-text` | Ancient | CT | A点回防烟（长文本测试） | 警家丢法 | `wide-1600x500.png`（复用） | **1115 字符长文本**：多段、空行、长英文、长 URL / 长 token、`& < > " '`、`<script>`、emoji、日文 |
| 17 | `ancient-t-short-text` | Ancient | T | 短文本测试 | 一行丢法 | `card-d-sand` | **极短单行文本**（无换行，< 40 字符） |
| 18 | `unicode-ct-special-chars` | `極限測試場・カスタムマップ「自訂」🌍` | CT | `特殊字符 & < > " ' 道具名` | `含 HTML <b>标签</b> 与 emoji 🔥🧪 的丢法` | `card-a-orange` | 自定义 Unicode 地图名；名称与正文含 HTML 样式字符、`<script>`、emoji、日文，须原样转义显示 |
| 19 | `unicode-t-whitespace-tabs` | 同上 | T | 空白与制表符测试 | 前导空格与 Tab | `card-b-blue` | **行首/行尾空格、Tab、空行**；应保留且不溢出 |
| 20 | `long-map-ct-long-names` | `长名字地图 Long Map Name — 用来测试侧边栏与标题换行的超长地图名称（含 English Words and Spaces）` | CT | 超长中文 + 英文道具名（120 字符） | 超长中文 + 英文丢法名（110 字符） | `card-c-sage` | **超长地图/道具/丢法名**；仅 CT；**单条目地图（1 item）** |

> 表中长名称做了缩写；精确文本以 `docs/data/utilities.json` 为准。`card-*` 图片被多条复用（见图片表），画面上的 `CARD A/B/C/D` 大字用于截图时辨认当前显示的是哪张图。

## 图片清单（`docs/assets/images/fixtures/`）

所有图片都是合成的测试色卡，带大号格式/尺寸标注，**不是 CS2 示例图**。

| 文件 | 格式 / 尺寸 | 大小 | 画面识别点 | 被哪些条目使用 |
| --- | --- | --- | --- | --- |
| `wide-1600x500.png` | PNG RGB 1600×500（16:5） | 37,976 B | 橙色块 + 大字 `WIDE 1600 × 500` | #1、#16（复用） |
| `tall-500x1200.png` | PNG RGB 500×1200（5:12） | 33,474 B | 竖版 + 大字 `TALL 500 × 1200` | #3 |
| `square-900x900.jpg` | JPEG RGB 900×900（1:1） | 70,856 B | 沙色方卡 + 大字 `SQUARE 900 × 900` | #2 |
| `transparent-900x600.png` | PNG RGBA 900×600 | 25,560 B | 透明背景 + 大字 `TRANSPARENT`；alpha=0 占 40.9%，alpha<255 占 63.6% | #4 |
| `webp-900x600.webp` | WebP 900×600（lossy q82） | 43,412 B | 蓝色斜纹卡 + 大字 `WEBP 900 × 600` | #5 |
| `gif-900x600.gif` | GIF 900×600，**3 帧动画**（400 ms/帧，无限循环） | 47,449 B | 大字 `GIF` + 移动小球 / `frame n / 3` | #6 |
| `large-3000x2000.png` | PNG RGB 3000×2000（3:2） | 4,808,403 B（4.59 MiB） | 大字 `LARGE 3000 × 2000` + 噪点/斜纹底，远小于 12 MiB 上限 | #7 |
| `card-a-orange-1200x800.png` | PNG RGB 1200×800 | 47,849 B | 橙色底 + `CARD A / ORANGE` | #8、#12、#18 |
| `card-b-blue-1200x800.png` | PNG RGB 1200×800 | 42,407 B | 蓝色底 + `CARD B / BLUE` | #9、#13、#19 |
| `card-c-sage-1200x800.png` | PNG RGB 1200×800 | 47,673 B | 灰绿底 + `CARD C / SAGE` | #10、#15、#20 |
| `card-d-sand-1200x800.png` | PNG RGB 1200×800 | 45,382 B | 沙色底 + `CARD D / SAND` | #11、#17 |

11 张图合计 5,250,441 B ≈ **5.01 MiB**；`tests/fixtures/` 整包（含 JSON、README 与 invalid）约 **5.05 MiB**，远低于「< ~8 MB」与后端 12 MiB 单图上限。

## 覆盖矩阵（需求 → 夹具）

| 覆盖点 | 对应夹具 |
| --- | --- |
| 超长中文/英文 地图、道具名、丢法名（换行压力） | #20（地图 69 / 道具 120 / 丢法 110 字符，中英混排）；#10（45 字符中文丢法）；#18（特殊字符 + HTML 标签样式 + emoji 名称） |
| 常规 Mirage / Inferno 条目 | #1–#7 |
| ≥1000 字符长文本：多段、空行、长英文、长 URL、长连续 token、`& < > " '`、`<script>`、emoji、中日文 | #16（1115 字符；去空白后 1037 字符；`<script>alert('xss')</script>` 与 `<img src=x onerror=alert(1)>` 均按字面出现） |
| 极短单行文本 | #17（无换行，< 40 字符） |
| 前导/尾随空格、Tab、空行 | #19（首行前 2 空格、行尾空格、两处 Tab、空行；前端 `white-space: pre-wrap`） |
| HTML 样式字符 / XSS 防护（名称与正文） | #18、#16（`<b>`、`<script>`、`& < > " '`、`&amp;`） |
| emoji / 中文 / 日文 / 自定义 Unicode 地图名 | #18、#19、#16 |
| 宽图 1600×500 PNG | #1（#16 复用） |
| 竖图 500×1200 PNG | #3 |
| 方图 900×900 JPG | #2 |
| 透明 PNG（真实 alpha） | #4 |
| WebP | #5 |
| 动态 GIF | #6（3 帧动画） |
| 大图 3000×2000 PNG（数 MB，< 12 MiB） | #7（4.59 MiB） |
| 缺图回退 | #14 → `assets/images/fixtures/missing.png` 故意缺失 |
| 仅 T / 仅 CT 地图 | Dust2 仅 T；Nuke、长名字地图仅 CT |
| 同一道具多丢法 | Mirage T `A点警家烟` ×2（#2/#3）；Inferno T `B点香蕉烟` ×2（#6/#7）；Dust2 T `A点过点烟` ×3（#8/#9/#10） |
| 同侧多道具 / 侧边栏滚动 | Dust2 T 4 个道具 / 6 条（#8–#13）；整库 20 条 / 7 个地图；超长名称进一步拉高列表 |
| 单条目地图 | #20 所在的长名字地图（1 个地图 / 1 个道具 / 1 个丢法） |
| 自定义地图名（非标准地图） | `極限測試場・カスタムマップ「自訂」🌍`、长名字地图；按数组顺序排在标准地图之后 |
| 唯一性 | 20 个 `id` 唯一；20 组 `map+side+utility+throwName` 唯一；无重复 |
| 非法上传校验 | `invalid/` 4 个样本（SVG、文本伪装 PNG、PNG 伪装 JPG、空文件） |

## QA 覆盖步骤（PowerShell，仓库根目录执行）

### 1) 复制真实 `docs/` 到临时目录，再覆盖夹具

```powershell
$qa = Join-Path $env:TEMP 'csutility-qa-docs'
if (Test-Path $qa) { Remove-Item -Recurse -Force $qa }

# 1. 真实 docs 的完整副本（含 index.html / app.js / styles.css / 空库 JSON）
robocopy docs $qa /E /NFL /NDL /NJH /NJS /NP | Out-Null
# 2. 覆盖夹具：data/utilities.json + assets/images/fixtures/*
robocopy tests\fixtures\docs $qa /E /NFL /NDL /NJH /NJS /NP | Out-Null

# 自检：应输出 12325 与 False（missing.png 必须不存在）
(Get-Item (Join-Path $qa 'data\utilities.json')).Length
Test-Path (Join-Path $qa 'assets\images\fixtures\missing.png')
(Get-ChildItem (Join-Path $qa 'assets\images\fixtures')).Count   # 应为 11
```

- `robocopy` 退出码 **0–7 都算成功**（1/3 表示有文件复制），不要当报错；`| Out-Null` 只是静默输出。
- 也可以只用 PowerShell 复制（已实测可正确合并覆盖）：

  ```powershell
  Copy-Item -Recurse -Force docs $qa
  Copy-Item -Recurse -Force (Join-Path 'tests/fixtures/docs' '*') $qa
  ```

- 关键点：只覆盖 `$qa`，**不要**在仓库 `docs/` 上覆盖。`tests/fixtures/docs` 只提供 `data/utilities.json` 和 `assets/images/fixtures/*`；`$qa` 的其余文件来自真实 `docs/`。
- 自检：`$qa/data/utilities.json` 为 12325 B / 20 条；11 张 fixtures 图存在；`missing.png` 不存在；真实 `docs/data/utilities.json` 仍是空库。

### 2) 启动服务（二选一）

**A. 后端 + 管理后台（推荐：可同时验证 `/admin`、上传与 API）**

```powershell
$env:CSUTILITY_DOCS_DIR = $qa
$env:PORT = '4173'          # 可选；默认 4173，被占用时换一个
npm start                   # 等价于 node server/server.mjs

# 站点：http://127.0.0.1:4173/
# 后台：http://127.0.0.1:4173/admin
```

- 后端会从 `$qa` 读取/写入数据与图片；`GET /api/utilities` 应返回夹具的 20 条，内容与顺序原样保留。
- **本次验证不要点击「一键 Push」**：默认 `CSUTILITY_REPO_DIR` 是真实仓库，夹具验证不需要发布；若要测发布，把 `CSUTILITY_REPO_DIR` 也指向临时 git 仓库（自动化测试即如此）。
- 通过后台新增/编辑/删除只会改动 `$qa/data/utilities.json` 与 `$qa/assets/images/uploads/`，不触碰真实 `docs/`。

**B. 纯静态预览（只验证前端展示；没有 `/admin` 与 `/api`）**

```powershell
python -m http.server 4173 --bind 127.0.0.1 --directory $qa
# 打开 http://127.0.0.1:4173/
```

- 静态模式下左下角「道具池管理」链接会 404（`/admin` 由后端提供），不要点击；需要后台/上传时用 A。
- Chrome headless 若访问 `127.0.0.1` 报 `ERR_NAME_NOT_RESOLVED`（本机系统代理影响），加 `--no-proxy-server`；正常桌面浏览器不受影响。
- **移动端 390px 验证提示**：本机 Chrome headless 用 `--window-size=390,844` 时窗口最小宽度约为 500px，会按 500px 布局再裁成 390px 截图，看起来像「右侧被裁」；这不是页面溢出。请用 Playwright/CDP 设置真实 viewport（`Emulation.setDeviceMetricsOverride`，390×844）验证，或直接用桌面浏览器 DevTools 设备模式。夹具自检即用 CDP Emulation，390px 下未出现横向溢出。
- 用完 `Ctrl+C` 停止服务；不要把这个临时服务当作交付服务。

### 3) 验收清单与预期

**A. 数据加载与四层导航**

1. 打开 `/`：默认落在 Mirage / CT / A点回防烟 / 警家丢法；四层导航（地图 / 阵营 / 道具名 / 丢法）均出现；20 条数据全部可点达；控制台无报错。
2. 地图顺序：Mirage → Inferno → Dust2 → Nuke → Ancient → `極限測試場・カスタムマップ「自訂」🌍` → 长名字地图（纯读取时 = JSON 首次出现顺序）。
3. 单阵营地图：Dust2 的 CT 按钮应为**禁用**状态（仅 T 可选）；Nuke 与长名字地图的 T 按钮应为**禁用**状态（仅 CT 可选）；道具/丢法列表仍正常。
4. 同一道具多丢法：Mirage T / `A点警家烟`（A斜坡丢法、A宫殿丢法）；Inferno T / `B点香蕉烟`（香蕉道丢法、B二楼丢法）；Dust2 T / `A点过点烟`（A大丢法、A小丢法、超长中文丢法名）——逐一点击，内容正确切换、无丢项。
5. 单条目地图：长名字地图只有 1 个道具、1 个丢法；进入/切出正常。
6. 侧边栏滚动：Dust2 T（4 道具 / 6 条）与整库 20 条 + 超长名称会超过一屏；侧边栏可独立滚动，底部「道具池管理」可到达，不遮挡/不截断内容。

**B. 任意文字**

7. `#16 ancient-ct-a-retake-long-text`：滚动到底可读到 `END-OF-LONG-TEXT-FIXTURE`；段落间空行保留；长英文在列内换行；长 URL 与长连续 token 换行且不产生横向滚动条；`<script>alert('xss')</script>`、`<b>…</b>`、`<img src=x onerror=alert(1)>`、`&amp;` 等**按字面显示，不弹窗、不执行、不生成元素**；emoji 🔥🧪 与日文正常；正文可选中/复制。
8. `#18 unicode-ct-special-chars`：自定义地图名（日文 + 中文 + emoji）、道具名（`& < > " '`）、丢法名（`<b>`、emoji）在侧边栏、面包屑、H1、丢法行、标签页标题均按字面显示且不破版；正文 `<script>` 不执行。
9. `#19 unicode-t-whitespace-tabs`：行首两个空格、行尾空格、两处 Tab（明显间隔）、空行均保留（`pre-wrap`）；不溢出。
10. `#17 ancient-t-short-text`：仅一行短文本，无多余占位/空段落；面板不被异常拉伸。
11. 长名称（#20、#10）：侧边栏、面包屑、H1、丢法行、标签页标题自动换行/合理截断，不溢出、不重叠、不产生页面横向滚动；390px 视口复查。

**C. 任意图片**

12. 逐一打开并核对画面与尺寸：宽图 #1、竖图 #3、方图 JPG #2、透明 PNG #4、WebP #5、GIF #6、大图 #7。预期：等比完整显示（contain，不裁切、不变形）；透明图四周透出卡片底色；GIF 持续播放（3 帧循环）；大图正常加载（4.59 MiB，< 12 MiB）。
13. 点击图片打开灯箱：宽/竖/方/透明/GIF/大图都按原始宽高比缩放完整显示、不超出视口、不裁切；Esc / 关闭按钮 / 点击背景可关闭；关闭后焦点回到图片按钮；无控制台报错。
14. `#14 nuke-ct-a-retake-missing-image`（Nuke / CT / A点回防烟 / 警家丢法）：图片区显示缺图占位（当前实现为「图片暂缺」），**不出现破图标 / alt 溢出 / 布局塌陷**；不应打开灯箱（按钮隐藏）；文字补充正常；切到同地图其他条目再切回仍正常；仅应有预期内的 `missing.png` 404 请求，无未捕获异常。
15. 缺图条目的 404 是**故意**的：不要创建 `missing.png`，不要把 404 当缺陷；要验证的是回退 UI 与稳定性。

**D. 响应式 / 深链 / 空库**

16. 1440×900：详情为两栏（图片示意 + 文字补充），长文本列不挤压图片列；页面无横向滚动条。
17. 390×844（用 DevTools 设备模式或 Playwright/CDP 设置 390×844 viewport；不要仅用 headless `--window-size`，原因见上文「移动端 390px 验证提示」）：长名称（#20）与长文本（#16）无横向溢出；顶部导航面板与详情可用；图片完整显示（不裁切）。
18. 深链/刷新：对 #16、#18、#20 复制地址栏 hash 后新开标签访问，应恢复同一地图/阵营/道具/丢法（长名称与 Unicode 经 URL 编码）；刷新同页保持选中。
19. 空库对照（不使用夹具）：直接 `npm start` 打开真实空库，应显示空状态（四层导航 + 暂无道具）；验证夹具时改回 `CSUTILITY_DOCS_DIR=$qa` 重开即可。

**E. 后端 API 与上传（使用覆盖后的临时 docs）**

20. `GET /api/health` → `{"ok":true}`；`GET /api/utilities` → 20 条，字段/内容/顺序与夹具 JSON 完全一致（含 `missing.png` 路径、1115 字符长文本、特殊字符、超长名称）。
21. 通过 `/admin` 或 API 上传 `invalid/` 下文件：应被拒绝并给出明确错误，不新增条目、不写入 `$qa/assets/images/uploads/`（见下表与 `invalid/README.md`）。
22. （可选）通过 `/admin` 上传 7 张合法图片：应成功、展示正常；删除条目后未被引用的上传图被清理。**注意**：该操作会改写 `$qa/data/utilities.json`，后端会按「地图顺序 + 阵营 CT→T」重排（未知地图排在标准地图之后并按名称排序）；这是后端写入的预期行为。验证后重跑第 1 步覆盖即可还原。

## 非法上传样本（`tests/fixtures/invalid/`）

> `invalid/` 只用于上传校验测试；**永远不要**把其中的文件复制进 `docs/` 或 `$qa/assets/`。`disallowed.svg` 含脚本，**不要直接用浏览器打开**（会执行弹窗）；只把它当上传文件使用。

| 文件 | 实际内容 | 预期结果 | 原因 / 当前实现提示 |
| --- | --- | --- | --- |
| `disallowed.svg` | 合法 SVG 图片（内含 `<script>alert('svg-upload-must-be-rejected')</script>`） | **拒绝** | SVG 不在允许类型（PNG/JPEG/WebP/GIF/AVIF）内，且含脚本。管理后台在选择文件阶段即提示（客户端校验）：「不支持 SVG 图片，请选择 PNG / JPEG / WebP / GIF / AVIF 图片。」；若走 API，服务端返回 400「不支持 SVG 图片，请上传 …」。文件选择框默认过滤图片类型，测 SVG 时需把文件类型切到「所有文件」。 |
| `fake-text.png` | 纯文本（171 B），扩展名 `.png` | **拒绝**（400） | 声明 `image/png` 但魔数/内容不是图片：服务端「无法识别图片内容：仅支持真实的 PNG / JPEG / WebP / GIF / AVIF 图片（不支持 SVG、HTML 或伪造扩展名）」（已实测 400）。预期管理后台展示该错误、不创建条目。 |
| `fake-png-as-jpg.jpg` | 真实 PNG 字节（92 B），扩展名 `.jpg` | **拒绝**（400） | 声明/扩展名为 JPEG，实际内容是 PNG：服务端「图片内容与声明的格式不一致（声明为 JPEG，实际为 PNG），请重新选择图片」（已实测 400）。若后台接受，记录为校验缺陷。 |
| `empty.png` | 0 字节 | **拒绝** | 无图像数据。管理后台选择文件时预期提示「图片文件为空或无法读取，请重新选择。」；若走 API，服务端 400（数据格式/内容为空类提示）。 |

**通过管理后台上传**：先按上文方式 A 启动（`CSUTILITY_DOCS_DIR=$qa`），打开 `http://127.0.0.1:4173/admin` →「新增道具」→ 填四个关键词 → 在「图片示意」选择 `tests/fixtures/invalid/` 中的文件 →（必要时切到「所有文件」）→ 提交。预期：表单/提示显示错误，条目未创建，`$qa/assets/images/uploads/` 无新增文件。

**通过 API 快速验证**（以 `fake-text.png` 为例；`map/utility/throwName` 使用 ASCII，避免终端编码干扰）：

```powershell
$raw = [IO.File]::ReadAllBytes('tests/fixtures/invalid/fake-text.png')
$body = @{
  map = 'Invalid Upload QA'; side = 'T'; utility = 'fake-text'; throwName = 'text-as-png'
  text = 'invalid upload fixture'
  imageDataUrl = 'data:image/png;base64,' + [Convert]::ToBase64String($raw)
} | ConvertTo-Json
try {
  Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:4173/api/utilities' -ContentType 'application/json' -Body $body
} catch {
  $_.ErrorDetails.Message    # 预期 400 + 「无法识别图片内容…」
}
```

`disallowed.svg` 的 data URL MIME 为 `image/svg+xml`；`fake-png-as-jpg.jpg` 为 `image/jpeg`；`empty.png` 为 `image/png`（空 base64）。用 API 测试时把 `invalid/` 文件按扩展名声明对应 MIME 即可；也可以把 SVG 字节声明成 `image/png`，同样应被拒绝（内容识别失败）。

## 清理与防污染（每次 QA 后）

```powershell
# 1. 停止服务（Ctrl+C）后删除临时副本
Remove-Item -Recurse -Force (Join-Path $env:TEMP 'csutility-qa-docs')
Remove-Item Env:CSUTILITY_DOCS_DIR -ErrorAction SilentlyContinue

# 2. 确认真实 docs 未被夹具污染（交付前必须全部符合预期）
(Get-Content docs\data\utilities.json -Raw -Encoding UTF8 | ConvertFrom-Json).items.Count   # 应为 0（空库）
Test-Path docs\assets\images\fixtures                                                     # 应为 False
git status --short docs                                                                    # 不应出现 fixtures 相关文件
```

- 交付状态：真实 `docs/data/utilities.json` 为空库（`items: []`）；`docs/assets/images/fixtures/` 不存在；`missing.png` 不存在。
- 如果验证过程中通过真实 `docs` 启动过后端并上传过图片，请检查 `docs/assets/images/uploads/` 与 `docs/data/utilities.json`，恢复为空库/清理上传（或按仓库工作流处理）；**本夹具的验证不需要改动真实 `docs`**。

## 已验证记录（夹具自检，2026-12-15）

- JSON：`json.load` 通过；20 条；9 个字段齐全且值类型正确；`id` 与 `map+side+utility+throwName` 均唯一；`map/utility/throwName ≤ FIELD_LIMITS`；长文本 1115 字符（非空白 1037）；12 个不同 `image` 路径 = 11 个存在的图片文件 + 故意缺失的 `missing.png`（`missing.png` 不存在，其余 11 个文件全部存在）。
- 图片：Pillow 逐个打开校验尺寸/格式/帧数；`transparent-900x600.png` 实测 alpha=0 占 40.9%；`gif-900x600.gif` 为 3 帧动画；`large-3000x2000.png` 为 4.59 MiB（< 12 MiB）；11 张图合计 5.01 MiB，整包 5.05 MiB。
- 覆盖 + 真实前端（Chrome headless，临时 `$qa`）：20 条全部加载；11 张图片全部按覆盖路径加载成功且 `naturalWidth/naturalHeight` 与声明一致；`missing.png` 触发「图片暂缺」回退且 `image-button` 隐藏、无破图；长文本中的 `<script>` 在 DOM 中为 `&lt;script&gt;` 文本、无注入元素；空白/Tab 由 `white-space: pre-wrap` 保留；长名称换行且页面无横向溢出（桌面 1440 窗口：`document.scrollWidth == innerWidth == 1424`；CDP 模拟 390×844 视口：`scrollWidth == innerWidth == 390`）；Dust2 CT 禁用、Nuke T 禁用、长名字地图 T 禁用；单条目/自定义地图可正常选中；Dust2 T 的 3 个丢法、Mirage T / Inferno T 的 2 个丢法均出现在对应列表。
- 后端（`CSUTILITY_DOCS_DIR=$qa`，不触碰真实 `docs`）：`GET /` → 200（临时 docs 的前端页）；`GET /data/utilities.json` → 12325 B 夹具数据；`GET /assets/images/fixtures/wide-1600x500.png` → 200；`GET /assets/images/fixtures/missing.png` → 404；`GET /api/utilities` 返回 20 条且与夹具逐字段一致、顺序一致（含 `missing.png`、120 字符道具名、特殊字符、1115 字符文本）；`invalid/` 4 个样本全部被拒绝（400；SVG / 空文件管理后台侧还会更早拦截）；7 张合法图片（含 4.59 MiB 大图、WebP、GIF、透明 PNG）上传成功并可从 `$qa/assets/images/uploads/` 访问；删除条目后上传文件被清理；真实 `docs/data/utilities.json`（仍为 77 B 空库）与 `docs/` 其余文件在验证前后保持一致。
- 说明：本记录是夹具侧自检；最终前端/后台/响应的完整验收由独立验收任务执行，并以最终代码为准。

## 注意事项

- **仅测试用**：夹具内容（地图名、道具名、文本、图片）均为人工构造的边界数据，不是 CS2 示例库，不会部署；真实站点保持空库，由用户在本地后台自行添加内容。
- `missing.png` **故意不存在**，不要创建；缺图是特性测试，不是资源缺失。
- `card-*` 图片被多条复用；如需「一条一图」可在 QA 副本中自行替换，但不影响本夹具的覆盖目标。
- `image` 路径相对 `docs/` 根：覆盖后是 `/assets/images/fixtures/<file>`；直接原地覆盖真实 `docs/` 会让这些图片在部署后 404 且污染交付，所以只能覆盖临时副本。
- 后端行为备注（与夹具相关）：
  - 读（`GET /api/utilities` / 静态站点）按 JSON 原样返回，保持夹具顺序；管理后台**新增/编辑/删除**后会按地图顺序（Mirage、Inferno、Dust2、Nuke、Ancient、Anubis、Vertigo、Overpass、Train，其余地图在后并按名称排序）+ 阵营 `CT → T` 稳定排序；未知地图相对顺序可能变化，属后端写入的预期行为。
  - 后台保存会 `trim` 字段首尾空白（`map/utility/throwName/text`），因此 #19 的行首/行尾空格与 Tab 若经后台保存会被裁掉；纯读取/展示时保留。需要验证空白保留时，请直接使用夹具 JSON，不要经后台保存。
  - #14 的缺图路径无法通过管理后台创建（图片必填，且只接受 `assets/images/uploads/` 上传）；它只能以直接 JSON（本夹具）方式出现。
  - 超过 `FIELD_LIMITS` 的输入会被后台拒绝；本夹具所有名称都在限制内，便于在后台按原值保存（#20 道具名正好 120 字符，处于上限内）。
- 自动化测试（`tests/*.test.mjs`）与独立验收优先使用本夹具；任何对夹具的修改请同步更新 `invalid/README.md` 与本文件的清单/覆盖矩阵。
