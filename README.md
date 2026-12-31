# 年会抽奖 · 名字横条滚动版（annual-lottery-name-roll）

面向年会现场大屏（16:9 单屏）的**姓名横条滚动抽奖**程序。点击「开始新一轮」后，候选人的「工号 + 姓名 + 部门」以横条卡片在舞台上持续滚动刷新，点击「停止」（或按空格键）揭晓本轮中奖名单，并实时落库、同步中奖名单 CSV 与抽奖日志。

前端为纯静态 HTML/CSS/JS，无构建步骤；后端为 Python Flask + 本地 SQLite，抽奖在服务端完成，无需外网、无需数据库服务，开箱即用。

## 功能特性

- **横条滚动抽奖**：候选池由服务端 `/api/roll/pool` 提供，横条按人数自动选用单列竖排或完整矩阵排布，落在内部安全框内、一屏显示无滚动条；支持空格键开始 / 停止。
- **奖项与分轮配置**：自定义奖项名称、奖品、总人数、抽取轮数与每轮人数（`roundCounts`），保存时校验「每轮人数之和 = 总人数」；顶栏展示当前奖项进度「已完成 x/y」，并可点「切换 ▾」直接切换当前奖项。
- **奖品物品图**：在「奖项设置」中为每个奖项上传 1:1 正方形奖品图（PNG/JPG/WEBP/GIF，≤5MB），右侧中奖记录上方展示本轮奖品。
- **抽奖结果自动截图**：每轮揭晓名单出现后，前端用 html2canvas 自动截取揭晓画面并静默保存到 `截图备份/`，无需手动操作，也不弹下载框。
- **防重复中奖**：中奖记录 `work_no` 唯一约束，同一候选池内不重复中奖；`drawn_history` 记录已参与过抽奖的人员。
- **名单管理**：支持粘贴或从 Excel 复制文本导入、上传 CSV / TXT，也可一键生成 2000 人演示名单；导入名单会清空中奖记录。
- **大屏适配**：严格 16:9 单屏布局，适配 1920×1080 / 1366×768，页面无滚动条；附带背景音乐（`Bingo.mp3`）与礼物图标 favicon。
- **本地留痕**：中奖记录自动同步 `中奖名单.csv`（UTF-8 BOM，Excel 可直接打开），全过程写入 `抽奖日志.log`，中奖记录栏提供「↓ 导出记录」一键下载 CSV。

## 快速开始

### 环境要求

- Python 3.9+
- 依赖仅 `Flask>=3.0,<4.0`（见 `requirements.txt`）
- 推荐 Chrome / Edge 浏览器，按 F11 全屏使用

### 安装与启动

**macOS / Linux**

```bash
cd annual-lottery-name-roll
python3 -m pip install -r requirements.txt   # 首次运行安装依赖
./start.command                               # 或直接运行 python3 backend/app.py
```

**Windows**

```bat
cd annual-lottery-name-roll
start.bat                     :: 或直接运行 python backend/app.py
```

> `start.command` / `start.bat` 会自动检测本机 Python 与 Flask，缺失时尝试安装依赖。

启动后浏览器打开 <http://127.0.0.1:8000>；停止服务在终端按 `Ctrl+C`。
如需局域网内其他电脑访问，将 `backend/app.py` 末尾 `app.run(host="127.0.0.1", ...)` 改为 `host="0.0.0.0"`，再访问 `http://<本机IP>:8000`。

## 使用说明

1. **导入名单**：点击右上角「名单管理」，粘贴 `工号 姓名 部门`（也可仅姓名，或上传 `demo.csv` 等 CSV/TXT 文件）。首次启动未导入时会提示使用 2000 人演示名单。
2. **设置奖项**：点击「奖项设置」，配置各奖项的奖品、总人数、抽取轮数及每轮人数，并指定当前奖项；可点击「奖品图」列上传 1:1 图片。每轮人数合计必须与总人数一致。抽奖过程中也可通过顶栏「切换 ▾」快速切换当前奖项。
3. **开始抽奖**：点击「开始新一轮」启动横条滚动，再次点击「停止」（或按空格键）揭晓本轮结果；中奖者自动进入右侧中奖记录栏，揭晓画面自动备份到 `截图备份/`。
4. **查看与导出**：点击中奖记录栏「↓ 导出记录」下载中奖名单 CSV；中奖名单 CSV 与抽奖日志也实时保存在项目根目录，可在「名单管理」弹窗中下载。
5. **清空记录**：「清空记录」会重置中奖标记与抽奖状态，可重新组织一轮抽奖（操作前请确认已备份 `lottery.db`）。

## 数据与持久化

| 文件 | 说明 |
| --- | --- |
| `lottery.db` | SQLite 数据库，首次启动自动创建，**不要提交到 Git** |
| `中奖名单.csv` | 以数据库为准自动生成，UTF-8 BOM 编码 |
| `抽奖日志.log` | 服务启动、抽取、清空等全过程日志 |
| `奖品图/` | 上传的 1:1 奖品图片（随奖项配置引用） |
| `截图备份/` | 每轮揭晓名单自动截取的 PNG 备份，`yyyyMMdd_HHmmss_奖项_第N轮.png` |

数据库表结构：

- `user_list`：`work_no`（工号，主键）/ `name` / `dept` / `is_won`
- `winner_list`：`id` / `work_no`（唯一，防重复）/ `name` / `dept` / `award` / `prize` / `round` / `won_at`
- `lottery_state`：`key` / `value`（JSON 状态，如奖项、当前奖项、轮次、`drawn_history`）

备份数据只需复制 `lottery.db`（建议同时保留 `中奖名单.csv`）。

## 目录结构

```text
annual-lottery-name-roll/
├── backend/app.py       # Flask 后端与 SQLite 数据层
├── index.html           # 大屏页面
├── styles.css           # 16:9 单屏样式
├── app.js               # 滚动、抽奖、奖项切换、矩阵排布与自动截图
├── html2canvas.min.js   # 揭晓画面截图库（MIT）
├── demo.csv             # 示例名单（19 人，可直接导入测试）
├── Bingo.mp3            # 背景音乐
├── favicon.ico          # 标签页图标
├── start.command        # macOS / Linux 一键启动
├── start.bat            # Windows 一键启动
├── requirements.txt     # Python 依赖
├── .gitignore           # 忽略运行时数据库、日志与中奖名单
└── LICENSE              # 版权声明
```

## API 一览

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/health` | 健康检查 |
| GET | `/api/state` | 全量状态（奖项、当前奖项、进度、中奖记录、统计） |
| GET | `/api/winners` | 中奖记录 |
| GET | `/api/roll/pool` | 刷新并返回滚动候选池 |
| POST | `/api/draw` | 按当前奖项与轮次抽取并落库（`count`、`award`） |
| POST | `/api/clear` | 清空中奖记录与抽奖状态 |
| POST | `/api/roster/import` | 导入名单（`people` 数组） |
| POST | `/api/roster/demo` | 生成 2000 人演示名单 |
| GET | `/api/awards` | 获取奖项配置与进度 |
| POST | `/api/awards/save` | 保存奖项（`awards` 数组，含 `roundCounts`、`image`，可切当前奖项） |
| POST | `/api/awards/image` | 上传 1:1 奖品图（≤5MB） |
| GET | `/api/prize-image/<filename>` | 读取奖品图 |
| POST | `/api/screenshot/save` | 保存揭晓画面截图（base64 PNG） |
| GET | `/api/screenshots` | 已备份的揭晓截图列表 |
| GET | `/api/local-files` | 中奖条数、日志行数与截图数量 |
| GET | `/api/download/winners` | 下载中奖名单 CSV |
| GET | `/api/download/log` | 下载抽奖日志 |

## 常见问题

- **页面样式或音乐没更新**：浏览器缓存了静态资源，可用 `Cmd/Ctrl + Shift + R` 强制刷新。
- **提示「抽奖池已空」**：所有人员都已中奖或参与过历史抽取，点击「清空记录」或导入新名单。
- **奖项保存失败并提示合计不符**：每个奖项的「每轮人数」之和必须等于「总人数」。
- **如何确保不重复中奖**：服务端 `winner_list.work_no` 设了 `UNIQUE` 约束，并由 `drawn_history` 过滤候选池，刷新页面后状态仍从 SQLite 读取。

## 版权

Copyright © 2016-2026 cousin_zan. All Rights Reserved. 详见 [LICENSE](LICENSE)。
