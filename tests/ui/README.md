# CSUtility 浏览器验收测试（tests/ui）

用 `playwright-core` 驱动**系统 Chrome**（不下载浏览器）对真实站点与真实管理后台做端到端验收。
本目录**不**被根目录 `npm test` 收集；`npm test` 只跑零依赖的 API/集成测试（`tests/api.test.mjs`）。
根目录提供 `npm run test:ui`（= `npm --prefix tests run ui`）作为浏览器验收入口。

## 前置条件

- Node.js ≥ 20（本机实测 v24.14.0）
- 系统已安装 Google Chrome（默认 `C:\Program Files\Google\Chrome\Application\chrome.exe`；可用环境变量 `CHROME_PATH` 覆盖）
- 安装测试依赖（仅 `tests/node_modules`，已被 `.gitignore` 忽略）：

```powershell
# 在仓库根目录执行
npm --prefix tests install
```

> 不装依赖直接运行会报 `Cannot find package 'playwright-core'`；本套测试不会下载 Chromium。

## 运行

在仓库根目录执行：

```powershell
# 静态站点验收（12 个用例，约 35–40 秒）
node --test tests/ui/site.test.mjs

# 后台验收（4 个用例，约 30–35 秒）
node --test tests/ui/admin.test.mjs

# 全部（两个文件并行跑，各自使用独立临时目录与临时端口；约 35–45 秒）
node --test tests/ui/*.test.mjs

# 或者（推荐，仓库根目录执行）
npm run test:ui
```

截图输出到仓库根目录的 `qa-artifacts/`（已忽略，不进入交付）；用例失败时会自动打印浏览器 console/pageerror/失败响应/弹窗信息。

## 隔离与安全

- 每个用例用 `os.tmpdir()` 下的临时目录：临时复制真实 `docs/`，按需叠加 `tests/fixtures/docs`，并创建临时 git 仓库 + 裸远程（`main` 分支、本地 `user.name/email`）。
- 真实 `docs/`、真实 git 仓库与真实 remote **只读**、不写入；`site.test.mjs` 末尾会断言真实 `docs/data/utilities.json` 仍是 77 字节空库、真实 `docs/` 无 fixtures/uploads、真实远程未被修改。
- 测试结束会关闭浏览器、停止服务、删除临时目录；不占用固定端口（`PORT=0` 由服务端选空闲端口）。
- 唯一允许的 404 是夹具故意缺失的 `assets/images/fixtures/missing.png`（缺图回退场景）。
- 错误路径用例会**故意**触发 400/409/502（非法图片、重复创建、发布失败），Chrome 会为这些请求打印 "Failed to load resource"；用例只放行这些明确的错误响应，其余 console error / pageerror / 失败请求 / 弹窗一律视为失败。

## 覆盖范围

### `site.test.mjs`（静态站点，12 个用例）

1. **文件夹树结构**：地图 / 阵营 / 道具名是带折叠箭头的可展开节点（`aria-expanded`、`aria-controls`、`data-kind`；地图用折页地图图标、阵营用 CT 蓝盾 / T 琥珀准星、道具名用文件夹图标），丢法是带文件图标的文件（`aria-current`）；旧的 `.nav-label/.nav-map/.nav-side/.nav-utility/.nav-throw` 扁平导航已不存在；只渲染可用阵营（Dust2 仅 T、Nuke/长地图仅 CT，无禁用按钮）；初始只展开当前路径（Mirage → CT → 道具名 → 丢法）；点折叠文件夹 → 展开中间层并选中其第一个丢法（右侧/hash 同步）；点已展开文件夹 → 只折叠、右侧/hash 不变且活动祖先标记保留；重新展开活动祖先 → 自动选中其第一个丢法；多点开的分支可同时保持展开；长名称在 260px 侧栏内换行；缺图回退。
2. **键盘与焦点**：Enter/Space 展开/折叠/选文件；Tab 按可见行顺序移动（map → side → utility → file）；切换不重建 DOM（节点身份保持）、焦点不丢失；`aria-current` 仅一个；折叠后活动文件隐藏但保留 `aria-current`/祖先标记；点击文件夹行获得焦点。
3. **语义图标**：地图行 `.tree-map-icon` + `data-icon="map"`（无通用文件夹图标；活动祖先橙色 `rgb(240,106,59)`，空闲米色）；CT 行 `.tree-side-icon--ct` + `data-icon="shield"` + `#icon-shield`（始终 CT 蓝 `rgb(124,179,255)`）；T 行 `.tree-side-icon--t` + `data-icon="crosshair"` + `#icon-crosshair`（始终 T 琥珀 `rgb(255,178,92)`）；道具名文件夹 `.tree-folder-icon--closed/--open` + `data-icon="folder"`（活动祖先橙、空闲米色、展开/折叠图标切换）；丢法 `.tree-file-icon` + `data-icon="file"`（当前橙色、非当前米色）；每行仅一种图标族；语义图标 18px、chevron 16px；活动祖先的 chevron/引导线橙色而标签米色；侧栏语义色不因激活而改变。
4. **详情单列布局**：DOM 与视觉均为 `01 文字补充` 在上、`02 图片示意` 在下；`.detail-grid` 为 flex column（无 grid 两栏）；文字面板 top < 图片面板 top 且不重叠、同左缘同宽；`.detail max-width:1120px`（1440/1920 达到 1120）；`.profile-text max-width:42em`；图片框/兜底框/card 16:9（ratio≈1.778）；`object-fit: contain`：宽图上下留白、竖图/方图左右留白、3:2 图左右留白，均完整不裁切不变形；缺图兜底 16:9；灯箱保持图片**自然比例**（竖图 5:12、宽图 3.2:1，不是 16:9）。
5. 6 个视口：1440×900、1280×800、1024×768、768×1024、390×844、1920×1080 —— 侧栏 `clamp(260px, 18vw, 360px)`：**1440/1280/1024 = 260px，1920 ≈ 345.6px（18vw）**；**所有视口均为单列**（文字在上图片在下），无两栏；各视口均验证 16:9 图片框/卡片、`detail ≤1120px`、文字 42em、无横向溢出；≤900 顶栏式布局且 `.nav` 高度封顶 `min(48vh, 400px)` 内部滚动；品牌与本地后台入口固定在视口内；所有可见文字 ≥16px。
6. 20 条夹具全部逐条渲染：超长中英文地图/道具/丢法名、1115 字多段长文本（空行/Tab/长 URL/长 token）、`<script>`/`<b>`/`& < > " '` 原样显示且不注入、emoji/日文、极短文本；11 张图（宽/竖/方/透明/WebP/GIF/大图/卡片）自然尺寸正确、16:9 框内 `contain` 不变形；透明 PNG 保留 alpha；GIF 实际播放（页面截图像素变化）；缺图回退稳定；树中当前文件始终是唯一 `aria-current` 且祖先标记正确；每条都校验单列顺序与 16:9 框。
7. 灯箱：点击打开、Esc / 关闭按钮 / 点击背景关闭、关闭后焦点回到图片按钮、图片按**原始宽高比**完整适配视口（1440 与 390；与页面 16:9 框无关）；通过树选中对应丢法。
8. 深链：从真实树点击得到 hash；新标签页打开 + 刷新恢复，且**只展开活动路径**；`hashchange` 切换会展开目标路径并**保留已打开的其他分支**；不存在/过期/未知道具的 hash 回退到第一条并规范化 hash（仅展开第一条路径）。
9. 空库：树只显示 `—` 占位（无任何 map/side/utility/file 行）、右侧 `暂无道具`、旧扁平导航不存在、无破版、后台入口本地可见、1440/390 截图。
10. 移动端 390：树初始只展开活动路径；`.nav` 封顶 400px 且内部滚动；点最后一张地图时自动滚动只发生在 `.nav`（页面 `scrollY` 保持 0）；四层点击；长文本/长名称/特殊字符/竖图/缺图全部无横向溢出、可滚动阅读；16:9 框与文字在上布局保持。
11. **多图画廊 + 灯箱画廊**（独立临时库，含 3 图 / 2 有效+1 缺图 / 全缺图 / `images: []` / 单图 / 旧版 `image` 夹具）：`.image-gallery[data-image-count][data-valid-count]`、`figure.image-card[data-image-index][data-image-state=loaded|failed|empty]` 纵向堆叠（gap 22px、每张 16:9、`contain` 不裁切）、顺序与自然尺寸（1200×800 / 900×900 / 500×1200…）；失败卡片保留为「图片暂缺」16:9 回退且按钮隐藏；2 有效 + 1 缺图 → 画廊只有 2 个有效条目、卡片 aria 用原始索引（第 3 张/共 3 张）；灯箱 `data-index/data-total` 与 `#lightbox-counter` 用有效索引（2 / 2、1 / 2，18px）；`#lightbox-prev`/`#lightbox-next` 与 `ArrowLeft/ArrowRight` 循环切换；`#lightbox-controls` 单图隐藏；从第 N 张打开、Esc/背景/× 关闭后焦点回到原卡片按钮；灯箱按自然比例；全部缺图 → 恰一张回退卡（failed）/ `images: []` → 一张空回退卡（empty），均不可开灯箱；旧版单图夹具仍走 1 张卡片、灯箱无导航。
12. GitHub Pages 子路径模拟：用静态服务器把临时 `docs/` 挂在 `/CSUtility/`，并用 `--host-resolver-rules` 把 `wkk66d.github.io` 映射到本机（非 localhost 主机）——验证数据/图片/样式/脚本都从 `/CSUtility/` 相对路径加载、深链与刷新可用、缺图回退可用、**「道具池管理」入口在 GitHub Pages 主机上隐藏**。

### `admin.test.mjs`（管理后台）

1. 1440：20 条夹具列表、7 个地图分组与 CT/T 计数、缩略图取首图（19 张加载 + 缺图回退图标；旧单图无「N 张图」标记）、状态栏、新建多图管理器默认态（`0 / 12 张`、添加图片、卡片列表隐藏、提示文案）、无溢出、文字 ≥16px。
2. 1440 全生命周期：真实多图管理器创建（dropzone 多选 AVIF+PNG、`继续添加` 第 3 张、移除中间待保存卡片 → 2 张；保存生成 Profile 并切编辑态：2 张「当前图片」卡片、列表首图缩略图 + `2 张图` 标记；站点显示 2 张堆叠卡片）→ 编辑四关键词（含阵营 T→CT）+文字（图片顺序不变、无上传增删）→ 替换（移除第 1 张当前图 + 新增 WebP → 保存后保留 PNG 在前、WebP 在后；旧 AVIF 上传清理、站点 2 卡）→ 删除（取消/确认；全部上传清理；表单复位 `0 / 12 张`）→ 一键 Push（远端数据 canonical、无 uploads 残留）→ clean 发布 → 破坏 remote 发布失败弹窗（本地提交保留）→ 重试成功；旧夹具单图编辑显示为 1 张 existing 卡片并保留 `images:[fixture]`。
3. 390：移动端列表与缩略图；多选 2 张 → 移除 1 张 → 保存；编辑文字+阵营；移除当前图 + 新增 WebP；删除弹窗不超视口；删除；一键 Push；卡片不超视口、无横向溢出/小字。
4. 空池：空状态；空表单校验（`请至少保留或添加 1 张图片作为示意图`）；SVG/0 字节客户端拒绝；伪造 PNG 卡片预览回退 + 服务端 400；拖拽（合成 DragEvent/DataTransfer）2 张 → 首条多图 Profile；重复创建 409（待保存卡片保留、不写上传）；覆盖 1440 与 390 空状态截图。

## 截图（`qa-artifacts/`，git-ignored）

- `site-populated-1440.png`、`site-dust2-1440.png`、`site-missing-image-1440.png`、`site-long-names-1440.png`、`site-special-chars-1440.png`、`site-sidebar-bottom-1440.png`
- 详情单列/16:9：`site-detail-layout-1440.png`、`site-detail-layout-image-1440.png`、`site-detail-image-1440.png`、`site-detail-wide-1440.png`、`site-detail-tall-1440.png`、`site-detail-fallback-1440.png`
- 语义图标：`site-tree-icons-1440.png`
- 多图/画廊：`site-gallery-three-1440.png`、`site-gallery-mixed-1440.png`、`site-gallery-all-missing-1440.png`、`site-gallery-empty-1440.png`、`site-lightbox-gallery-{1,2}-1440.png`、`admin-create-images-1440.png`、`admin-replace-images-1440.png`、`admin-empty-fake-card-1440.png`、`admin-empty-dragdrop-cards-1440.png`、`admin-mobile-create-images-390.png`
- 文件夹树：`site-tree-collapsed-ancestor-1440.png`、`site-tree-collapsed-map-1440.png`、`site-tree-keyboard-1440.png`、`site-tree-*.png`
- `site-viewport-{width}x{height}.png`（6 个视口）、`site-mobile-full-390.png`
- `site-img-*.png`（宽/竖/方/透明/WebP/GIF/大图/缺图/长文本/特殊字符/空白/短文本/长名称）、`site-lightbox-*.png`
- `site-empty-1440x900.png`、`site-empty-390x844.png`、`site-pages-subpath-*.png`
- `site-admin-created-1440.png`、`site-admin-edited-1440.png`、`site-admin-replaced-1440.png`、`site-admin-published-edit-1440.png`
- `admin-populated-1440.png`、`admin-create-filled-1440.png`、`admin-create-preview-1440.png`、`admin-delete-dialog-1440.png`、`admin-published-1440.png`、`admin-clean-publish-1440.png`、`admin-publish-error-1440.png`、`admin-retry-published-1440.png`
- `admin-empty-1440.png`、`admin-empty-390.png`、`admin-empty-validation-1440.png`、`admin-empty-fake-preview-1440.png`、`admin-empty-invalid-upload-1440.png`、`admin-empty-created-1440.png`、`admin-empty-duplicate-1440.png`
- `admin-mobile-populated-390.png`、`admin-mobile-create-preview-390.png`、`admin-mobile-created-row-390.png`、`admin-mobile-created-390.png`、`admin-mobile-delete-dialog-390.png`、`admin-mobile-published-390.png`

## 故障排查

- **Chrome 未找到**：安装 Chrome 或设置 `CHROME_PATH`（例如 `$env:CHROME_PATH = 'D:\Chrome\chrome.exe'`）。
- **`ERR_NAME_NOT_RESOLVED` / 页面打不开**：测试启动 Chrome 时已带 `--no-proxy-server`；若本机策略强制代理，请为该进程放行 `127.0.0.1`。
- **子路径用例**：只把 `wkk66d.github.io` 映射到 `127.0.0.1`，不会访问外网或真实 GitHub Pages。
- **想保留截图做证据**：直接运行用例即可；`qa-artifacts/` 已有历史截图会被覆盖同名文件，旧文件不会自动清理，需要时手动删除。
