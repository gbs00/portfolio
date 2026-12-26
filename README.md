# Tim · 作品集

个人作品集静态站，以 Notion Database（Gallery 视图）为唯一内容编辑端，通过 GitHub Actions 每周自动同步并发布到 GitHub Pages。

- 网站：[portfolio.gbs00.cc](https://portfolio.gbs00.cc/)
- 仓库：[gbs00/portfolio](https://github.com/gbs00/portfolio)

## 本地预览与验证

```sh
npm run build
npm test
npm run check
npm run scan
npm run dev
```

打开 http://127.0.0.1:4173/ 。无需安装 npm 依赖；构建、同步与回归测试使用 Node.js 22+ 内置模块，页面检查使用 Python 3.10+，`npm run sync` 与 `npm test` 需本机安装 Python `Pillow`。GitHub Actions 运行环境为 Ubuntu 24.04 + Node.js 24 + `python3-pil`。

- `dist/index.html`：作品汇总主页，按 `displayOrder` 数值升序展示全部已发布作品。
- `dist/portfolio.html`：同一作品汇总主页的兼容入口。
- `dist/projects/<slug>/index.html`：每件作品的独立图文详情页（固定头部框架 + Notion 自由正文）。
- `data/projects.json`：线上作品快照（唯一构建输入，含元数据与结构化正文 AST）。
- `data/media-manifest.json`：已公开图片的内容 SHA-256 与尺寸清单（仅存公开文件哈希，不含任何私有凭据或签名链接）。
- `data/analytics.json`：公开 GA4 衡量 ID 与正式站点地址。
- `public/assets/`：已本地化的封面、正文插图及派生预览图。
- `src/`：样式表与 GA4 浏览器埋点源码。
- `scripts/`：Notion 同步、Pillow 图片处理、静态渲染、构建与安全校验脚本。
- `dist/`：构建产物，不提交 Git；清空后可由 `npm run build` 恢复。

构建采用「暂存校验 + 失败回滚」：先渲染到临时目录，运行 `scripts/check.py` 校验页面结构、外链协议白名单、素材一致性、顺序、GA4 配置与敏感信息扫描，全部通过后再替换 `dist`。

大尺寸静态图片（>150 KB 且非动画）自动由 Pillow 生成最长边 1280 px 的 JPEG 预览图（仅在体积小于原图时启用），点击仍可查看原图；所有支持的图片格式（含静态与动画 GIF/WebP/APNG）均自动剥离 EXIF/XMP/文本注释元数据、纠正方向并限制单文件 ≤ 5 MB 与像素上限，仅接受 Notion 托管文件，SVG 默认拒绝。

## Notion 内容配置与同步

### Database 属性设计

在 Notion 中创建一个 Database，推荐建立两个视图：
1. **Gallery（画廊视图）**：卡片预览绑定 **`Cover` 属性**，日常点击卡片直接进入 Page 编辑详情图文。
2. **待发布作品（Gallery 视图）**：筛选 `Status = Published`，按 `Order` 升序排列，用于快速查看下次定时发布的内容。

| 属性名 | Notion 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `Name` | Title | 是 | 作品名称 |
| `Status` | Select | 是 | 仅允许 `Draft` / `Published` / `Archived` |
| `Order` | Number | 是 | 展示顺序，建议用 `10, 20, 30...` 便于中间插入 |
| `Slug` | Text | 是 | URL 路径标识（小写字母/数字/短横线，已发布作品默认不可修改） |
| `URL` | URL | 是 | 作品外部访问链接（仅 `http://` / `https://`） |
| `Summary` | Text | 否 | 卡片简介（正文为空时亦作详情回退） |
| `Tags` | Multi-select | 否 | 作品标签 |
| `Cover` | Files & media | 否 | 封面图片（免费版单文件 ≤ 5 MB） |
| `Format` | Select | 否 | 作品形式（如 网页应用 / 桌面工具 / 浏览器扩展） |
| `Headline` | Text | 否 | 详情页副标题 |
| `Kicker` | Text | 否 | 详情页眉标（大写英文短语） |
| `Action` | Text | 否 | 访问按钮文案（如 体验吃点啥 / 查看项目仓库） |
| `Destination` | Text | 否 | 元数据栏“访问入口”显示名，留空自动取 URL 域名 |

### 详情页正文支持的 Notion 块

- 标题（`Heading 1` 自动降级为 `h2` 保证单 `h1`，支持 `Heading 2`、`Heading 3`）
- 段落、粗体、斜体、删除线、行内代码、链接（仅 `http:` / `https:` / `mailto:`）
- 无序列表、有序列表（最多 2 层嵌套）
- 引用（Quote）、高亮块（Callout，含 Emoji 图标）、代码块（Code）、表格（Table）、分割线（Divider）
- 图片（Image，自动本地化并生成预览图，正文支持多图）
- 书签（Bookmark 自动降级为链接段落）；其他未支持块将记录告警并安全跳过

### 同步状态机与安全保护

- `Published`：校验完整字段与正文并更新线上快照；已发布作品修改 `Slug` 默认中止（需显式设置 `ALLOW_SLUG_CHANGE=1`）。
- `Draft`（已有历史版本）：**完整冻结线上旧版**（保留旧顺序、旧正文与旧素材，不混入任何草稿改动），避免编辑到一半碰上定时发布。
- `Draft`（全新未发布）：跳过，允许字段尚未填完。
- `Archived`：明确下架并清理不再被引用的页面和素材。
- **防误删与并发保护**：固定使用 `Notion-Version: 2026-12-01` 并显式请求 `filter_properties`；若历史 UUID 无故从查询消失（误删/进回收站/权限丢失）、分页返回 `incomplete`、同步过程中 `last_edited_time` 发生变化，或最终可见作品为 0，均直接中止同步并保留线上旧版。

### 本地手动同步

在环境变量或被 `.gitignore` 忽略的 `.local/notion.json` 中配置只读 Integration 凭据：

```json
{"token":"ntn_你的只读IntegrationToken","dataSourceId":"你的DataSourceUUID"}
```

```sh
npm run sync
```

## 自动同步与发布（GitHub Actions）

统一工作流位于 [portfolio.yml](.github/workflows/portfolio.yml)，在仓库 Secrets 中配置：
- `NOTION_TOKEN`（Internal Integration 只读 Token）
- `NOTION_DATA_SOURCE_ID`（Notion Data Source UUID）

触发方式：
- **每周定时发布**：每周一北京时间 **07:25**（UTC 周日 `23:25`，cron `25 23 * * 0`）自动执行 `sync -> test -> scan -> commit & push -> build -> deploy`。若内容无变化则跳过提交与部署。
- **手动触发（`workflow_dispatch`，仅限 `main`）**：
  - `sync`：从 Notion 同步，有变更时提交并发布；
  - `sync-force-deploy`：同步后强制重建并发布；
  - `deploy-only`：跳过 Notion 同步，仅重建并发布当前 `main`（用于上次提交成功但部署失败后的快速恢复）。
- **代码推送（`push main`）**：跳过 Notion 同步，直接运行 `build + deploy`。

> **提示（GitHub 公开仓库 60 天规则）**：若仓库连续 60 天无任何提交活动，GitHub 会自动停用定时工作流。建议设置双月外部提醒；如被停用，可在仓库 Actions → `Sync and publish portfolio` 页面点击 **Enable workflow** 重新启用。

## GA4 访问统计

`data/analytics.json` 保存公开的 GA4 衡量 ID 和正式网站地址，也可以在构建时用 `GA4_MEASUREMENT_ID` 覆盖。`src/analytics.js` 仅在 `siteUrl` 对应的正式站点地址（当前为 `https://portfolio.gbs00.cc/`）下启用，本地预览自动静默。

| 事件 | 触发时机 | 主要参数 |
| --- | --- | --- |
| `page_view` | 主页或作品详情页打开 | `page_type`、详情页的 `project_id` / `project_name` |
| `project_open` | 点击作品卡片或下一个作品 | `project_id`、`project_name`、`position`、`placement` |
| `project_outbound` | 点击详情页访问作品按钮 | `project_id`、`project_name`、`placement`、`link_url` |
| `profile_click` | 点击顶部或底部个人入口 | `profile`（blog / github）、`placement` |

- 调试：在正式网址后加 `?ga_debug=1`（`?ga_debug=0` 关闭）。
- 排除自己访问：在正式网址后加 `?analytics=off`（`?analytics=on` 恢复）。
