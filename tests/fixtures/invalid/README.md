# 非法上传样本（`tests/fixtures/invalid/`）

仅用于验证图片上传的拒绝逻辑。**永远不要把这里的文件复制进 `docs/`、`$qa/assets/` 或任何站点可访问目录。**

- `disallowed.svg` 含 `<script>`，**不要直接用浏览器打开**（会执行弹窗）；只把它作为上传文件提交。
- 上传校验的完整 QA 步骤、管理后台/API 用法见上一级 [`tests/fixtures/README.md`](../README.md)。

## 文件与预期

| 文件 | 实际内容 | 扩展名 / 声明 MIME | 预期 | 原因与当前实现提示 |
| --- | --- | --- | --- | --- |
| `disallowed.svg` | 合法 SVG（含 `<script>alert('svg-upload-must-be-rejected')</script>`） | `.svg` / `image/svg+xml` | **拒绝**（客户端提示或 400） | SVG 不在允许类型（PNG / JPEG / WebP / GIF / AVIF）内，且含脚本不能作为图片上传/内联。管理后台选择文件时预期提示（客户端校验）「不支持 SVG 图片，请选择 PNG / JPEG / WebP / GIF / AVIF 图片。」；API 返回 400「不支持 SVG 图片，请上传 PNG / JPEG / WebP / GIF / AVIF 图片」。文件选择框默认过滤图片类型，测 SVG 时需切到「所有文件」。 |
| `fake-text.png` | 纯文本（171 B，非图片） | `.png` / `image/png` | **拒绝**（400，服务端；已实测） | 扩展名与声明 MIME 为 PNG，但内容魔数不是 PNG/JPEG/WebP/GIF/AVIF。服务端提示：「无法识别图片内容：仅支持真实的 PNG / JPEG / WebP / GIF / AVIF 图片（不支持 SVG、HTML 或伪造扩展名）」。 |
| `fake-png-as-jpg.jpg` | 真实 PNG 字节（92 B，16×16 橙色 PNG） | `.jpg` / `image/jpeg` | **拒绝**（400，服务端；已实测） | 声明/扩展名为 JPEG，实际内容为 PNG，类型不一致。服务端提示：「图片内容与声明的格式不一致（声明为 JPEG，实际为 PNG），请重新选择图片」。若后台接受，应记录为校验缺陷。 |
| `empty.png` | 0 字节 | `.png` / `image/png` | **拒绝**（客户端提示或 400） | 没有图像数据。管理后台选择文件时预期提示「图片文件为空或无法读取，请重新选择。」；API 返回 400（数据格式/内容为空类提示）。 |

补充：把 `disallowed.svg` 的字节声明成 `image/png`（伪造 MIME）也应被拒绝——服务端按真实魔数识别内容，返回「无法识别图片内容…」。

## 使用方式

1. 用**覆盖了夹具的临时 docs 副本**启动后端（见上级 README 的「QA 覆盖步骤」方式 A，`CSUTILITY_DOCS_DIR=$qa`）。
2. 打开 `http://127.0.0.1:4173/admin` →「新增道具」→ 填写地图/阵营/道具名/丢法名 →「图片示意」选择本目录中的文件（SVG 需在文件对话框中切到「所有文件」）→ 提交。
3. 预期：出现明确的错误提示；**不创建条目**；`$qa/assets/images/uploads/` 不新增文件。
4. 若走 API：按扩展名声明对应 MIME 生成 `data:<mime>;base64,...`（`disallowed.svg` → `image/svg+xml`、`fake-text.png`/`empty.png` → `image/png`、`fake-png-as-jpg.jpg` → `image/jpeg`），`POST /api/utilities` 应返回 400。示例见上级 README。

验证结束后，确认没有把任何 `invalid/` 文件复制进 `docs/` 或 `$qa/assets/`；非法样本不应出现在任何可静态访问的目录中。
