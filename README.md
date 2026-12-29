# bili-browsing（dsh-bili）

让 DSH（DeepSeek Harness）或其他支持 MCP 的客户端能「刷 B 站」的小工具：

按关键词搜索 → 抽 9 帧拼成 3×3 总览图 + 转写前段音频 → 代理读图、读文本后写小结并自己决定下一个视频。

[下载最新发布包](https://github.com/Tbiny/bili-browsing/releases/latest) · [更新记录](CHANGELOG.md) · [安装](#安装)

## 效果预览

真实输出：`bili_watch` 抽 9 帧拼成总览图（示例：[BV1kb4y1B7ui](https://www.bilibili.com/video/BV1kb4y1B7ui)，8KRAW《二十四节气》）：

![bili_watch 抽帧总览](docs/images/watch-contact-sheet.jpg)

`bili_search` 返回的搜索结果（实际输出渲染，展示前 6 条）：

![bili_search 搜索结果](docs/images/search-results.png)

`node cli.js doctor` 环境自检：

<img src="docs/images/doctor.png" width="620" alt="doctor 环境自检">

## 三步上手（推荐）

1. 在 DSH 插件市场搜索 **B站刷视频**（`bili-browsing`），或添加本仓库安装；装好重启 DSH。
2. 直接说：`刷B站：机甲`。ffmpeg 已随包自带，不用手动装；首次 `watch` 会自动下载 SenseVoice 模型（约 240 MB，只需一次，优先用国内 ModelScope 镜像，失败自动换源；Windows 下会自动使用系统代理）。
3. 想提前准备或排查（源码/CLI 用户）：在项目目录运行 `node cli.js setup`（预下载模型 + 检查 ffmpeg）或 `node cli.js doctor`（环境自检）。插件市场用户不用手动下载模型。B 站登录 cookie 是可选的，不配也能匿名看。

## 组成

| 文件 | 作用 |
|---|---|
| `lib/http.js` | 请求层：B 站相关域名白名单（仅 http/https）+ SSRF 防护（拒绝 localhost/环回/私有/保留地址，IPv4、IPv6 都覆盖，并在发请求前校验 DNS 解析结果）+ 默认请求头/Cookie + 网络层错误的有界重试 |
| `lib/bili.js` | `searchVideos`（wbi/search/type，WBI 签名）、`getVideoInfo`（view → cid）、`getPlayUrls`（wbi/playurl，`fnval=16 + try_look=1` 匿名 DASH，返回主地址与备用 CDN） |
| `lib/video.js` | ffmpeg 按时间点直接从 DASH 流抽帧（管道 PNG，不下载整段）→ 按实际帧数自动选 tile 网格（默认 9 帧 = 3×3）拼总览图到系统临时目录 |
| `lib/asr.js` | DASH 音频流 → ffmpeg 直转 16k 单声道 wav（限时）→ SenseVoice int8（sherpa-onnx）分块转写 |
| `lib/model.js` | SenseVoice 模型定位、首次自动下载（ModelScope → hf-mirror → huggingface 回退、自动走系统代理/HTTPS_PROXY、断点续传、大文件 4 路 Range 分片并发下载（不支持 Range 自动回退单流）、大小与 SHA256 校验） |
| `lib/config.js` | 配置的唯一来源：`config.json` + 环境变量覆盖 |
| `lib/ffmpeg.js` | 定位 ffmpeg（显式路径 → `tools/` → 包内自带的 `@ffmpeg-installer/ffmpeg` → PATH）、运行子进程，统一错误 |
| `cli.js` | `node cli.js search <关键词>` / `watch <bvid>` / `info <bvid>` / `setup` / `doctor`，JSON 输出 |
| `mcp.js` | stdio MCP server：`bili_search` / `bili_watch` / `bili_finish` |
| `skills/bili-browsing/SKILL.md` | 给代理的行为规则（刷 B 站循环、预算、收尾格式） |
| `prompt.md` | 技能没触发时的兜底提示词模板 |
| `tests/` | `node --test` 离线测试，见[开发与测试](#开发与测试) |

## 前置条件

- **DSH 0.3.0-rc.2 或更新**（插件方式），或 **Node.js >= 22.19**（源码 / CLI 方式）
- **ffmpeg**：已由 npm 依赖 `@ffmpeg-installer/ffmpeg` 按平台自动装好，无需手动安装；想换自己更新的版本可放到 `tools/`，或在 `config.json` / `BILI_FFMPEG_PATH` 里指定 `ffmpegPath`
- **SenseVoice int8 模型**（不随包分发，约 240 MB）：首次 `watch` 自动下载到用户目录（`~/.dsh/bili-browsing/models/sensevoice`，Windows 为 `%USERPROFILE%\.dsh\bili-browsing\models\sensevoice`）；也可以提前跑 `node cli.js setup`。来源是 Hugging Face 的 <https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17>；下载优先走 ModelScope 国内镜像（`https://modelscope.cn/models/pengzhendong/sherpa-onnx-sense-voice-zh-en-ja-ko-yue`），其次 `hf-mirror.com`、官方源，失败自动换源
- 可选：B 站登录后的 `SESSDATA` cookie（清晰度更高、搜索更稳）；不配则匿名访问

## 安装

**只用命令行**：安装 Node.js 22.19 或更新版本，从 [GitHub Releases](https://github.com/Tbiny/bili-browsing/releases/latest) 下载附件 `dsh-bili-0.2.4.tgz`，无需解压。在下载目录执行：

```sh
npm install -g ./dsh-bili-0.2.4.tgz
dsh-bili --help
dsh-bili setup
dsh-bili doctor
```

只搜索或用 `watch --no-asr` 看图时可以跳过 `setup`。首次下载前 `doctor` 会因模型缺失返回退出码 1，看 `modelOk` 和 `ffmpegOk` 可区分原因。全局安装建议用 `BILI_CONFIG_PATH` 指向包外配置文件的绝对路径，升级时可继续使用。不要把 Cookie、配置文件或完整日志发到公开 issue。

**从源码运行**：

```sh
git clone https://github.com/Tbiny/bili-browsing.git bili-browsing
cd bili-browsing
npm ci
```

`npm ci` 按锁文件安装 `@modelcontextprotocol/sdk`、`zod`、`sherpa-onnx-node`（原生二进制依赖随平台而定）、`@ffmpeg-installer/ffmpeg` 和 `undici`（模型下载走系统代理时使用）。请保留可选依赖。首次 `watch` 自动下载模型，或先跑：

```sh
npm run setup   # 提前下载模型并检查 ffmpeg
npm run doctor  # 查看环境自检结果
```

配置可选：复制 `config.example.json` 为 `config.json` 再改。

## 作为 DSH 插件安装（推荐）

需要 DSH **0.3.0-rc.2 或更新**（`engines.dsh` 约束）。插件包会同时挂载 MCP server 和自带的 `bili-browsing` 技能，不用手动改 `cordis.patch.yml`，也不用再复制技能文件。

1. 在 DSH 的插件管理页添加本仓库（或本地克隆目录），或使用命令行：

   ```sh
   dsh plugin --profile desktop add https://github.com/Tbiny/bili-browsing.git
   ```

2. 装好后**完全退出并重启 DSH**。如果之前手动配过 `mcp-bili` 或把 `bili-browsing` 复制到了 `~/.dsh/skills/`，先删掉旧配置/旧技能，避免工具名或技能重名。
3. 模型和 ffmpeg 不用手动准备：ffmpeg 随包自带；模型首次 `watch` 自动下载到用户目录。源码/CLI 用户想提前下模型可运行 `node cli.js setup`（如果通过 npm bin 安装，也可用 `dsh-bili setup` / `dsh-bili doctor`）；插件市场用户直接跑一次 `bili_watch` 即可自动下载。高级选项（一般不用动）：

   - 环境变量：`BILI_SESSDATA`（可选登录）、`BILI_MODEL_DIR`、`BILI_FFMPEG_PATH`、`BILI_MODEL_MIRROR`（逗号分隔镜像地址）、`BILI_NO_AUTO_DOWNLOAD=1`（关闭自动下载）、`BILI_CONFIG_PATH`（外部 `config.json`，相对路径以插件包根目录为准）
   - 插件 `config`（在 profile 的 `cordis.patch.yml` 里覆盖 `bili-browsing` 条目）：
     - `serverName`：默认 `bili`，决定工具名前缀 `mcp__bili__*`
     - `toolCallTimeoutMs`：默认 `3600000`（首次下载约 240 MB 模型的等待已包含在内）
     - `configPath`：可选的 `config.json` 路径
     - `modelDir`：可选的模型目录；不填则用用户目录自动下载位置
     - `ffmpegPath`：可选的自定义 ffmpeg 路径；不填用包内自带的

插件模式下工具名是 `mcp__bili__bili_search`、`mcp__bili__bili_watch`、`mcp__bili__bili_finish`，技能名仍是 `bili-browsing`。

## 手动接入 DSH（MCP + 技能）

1. 在 DSH profile 的 `cordis.patch.yml` 里添加 MCP server，例如：

   ```yaml
   - insert:
       - id: mcp-bili
         name: "@deepseek-ai/dsh-mcp-client"
         config:
           transport: stdio
           serverName: bili          # 决定工具名前缀 mcp__bili__*
           command: node            # 不在 PATH 里时换成 node 可执行文件的绝对路径
           args:
             - '<本项目绝对路径>/mcp.js'
           cwd: '<本项目绝对路径>'
           toolCallTimeoutMs: 3600000
           failOnStartupError: false
   ```

   不同版本 DSH 的配置格式可能略有差异；改完**完全退出并重启客户端**生效（Windows 下 YAML 路径建议用正斜杠）。`toolCallTimeoutMs` 默认 3600000（1 小时，覆盖首次下载模型 + 抽帧/转写最坏情况）；模型下载总超时默认 2700000（45 分钟），比工具超时短，确保超时提示能传回模型；正常观看一般只需十几秒到一两分钟。

2. 把 `skills/bili-browsing/SKILL.md` 复制到 DSH 的用户技能目录，例如 `~/.dsh/skills/bili-browsing/SKILL.md`（Windows 是 `%USERPROFILE%\.dsh\skills\bili-browsing\SKILL.md`）。
3. 在对话里说「刷B站：机甲」之类即可触发；技能没触发时把 `prompt.md` 的内容贴给 DSH。
4. 其他支持 stdio MCP 的客户端也可以直接运行 `node mcp.js`，但需要客户端自己能用读图工具打开 `sheet_path`。

## 命令行用法

```sh
node cli.js --help
node cli.js search 机甲 --page 1 --order click
node cli.js watch BV1pEwvevEYU            # 全流程（总览图 + ASR）
node cli.js watch BV1pEwvevEYU --no-asr   # 只抽帧拼图
node cli.js watch BV1pEwvevEYU --frames 6 --asr-min 5
node cli.js info BV1pEwvevEYU
node cli.js setup                         # 首次准备（自动下载模型、检查 ffmpeg）
node cli.js doctor                        # 环境自检（JSON）
```

（BV 号和关键词只是示例。）输出都是 JSON；出错时退出码为 1，并返回 `{"error": "...", "code": "..."}`。排查问题时设 `BILI_DEBUG=1` 会附带堆栈。

## MCP 工具

| 工具 | 参数 | 返回 |
|---|---|---|
| `bili_search` | `keyword`、`page?`（默认 1）、`order?`（`''`/`pubdate`/`click`/`stow`） | bvid、标题、时长、UP 主、播放量、简介等列表，以及 `watched_count` / `session_minutes` |
| `bili_watch` | `bvid` | `sheet_path`（3×3 总览图，必须用读图工具打开）、`grid`（如 `3x3`）、`quality`、`asr_text`（前 10 分钟，截断 8000 字，`asr_truncated` 标记是否被截）、`frames_ok/frames_total`、`frames_error`、`asr_error`、`asr_note`、`pages_count`、`elapsed_ms`、`watched_count` / `session_minutes` 等 |
| `bili_finish` | `summary` | 收尾标记，并把本轮计数清零 |

`watched_count` / `session_minutes` 是本轮任务已看的视频数和已用分钟数（`bili_finish` 之后、或闲置超过 30 分钟之后重新计数），技能里的「最多 20 个 / 90 分钟」预算就是以它们为准。

## 配置（全部可选）

`config.json` 放在项目根目录（可从 `config.example.json` 复制）。环境变量优先于 `config.json`。可设置 `BILI_CONFIG_PATH` 指定外部文件，插件模式的相对路径从插件包根目录解析，独立 CLI / MCP 从启动目录解析。默认文件可省略，显式指定的文件缺失时会在 stderr 提示。

| 字段 | 环境变量 | 说明 |
|---|---|---|
| `sessdata` | `BILI_SESSDATA` | 登录后的 SESSDATA cookie 值，只填值本身；带了 `SESSDATA=` 前缀会自动去掉 |
| `buvid3` | — | 固定风控 cookie；留空则每次随机生成 |
| `userAgent` | — | 自定义 User-Agent |
| `ffmpegPath` | `BILI_FFMPEG_PATH` | ffmpeg 可执行文件路径；都不配时依次找 `tools/ffmpeg(.exe)`、包内自带的 `@ffmpeg-installer/ffmpeg`、`PATH` 中的 `ffmpeg` |
| `modelDir` | `BILI_MODEL_DIR` | SenseVoice 模型目录；不配时优先用项目内已有完整文件的 `models/sensevoice`，否则用用户目录 `~/.dsh/bili-browsing/models/sensevoice`（自动下载位置）；相对路径以项目根目录为准 |
| `asrThreads` | — | SenseVoice 线程数，1–64，默认 2 |

`config.json` 不是合法 JSON、字段类型不对或拼错字段名时，不会悄悄忽略：对应的值被丢弃，并在 **stderr** 打印一行 `[bili] ...` 警告（MCP 模式下 stdout 是协议通道，所以只能走 stderr，到客户端日志里看）。

额外环境变量：`BILI_MODEL_MIRROR` 可指定模型下载源（逗号分隔，默认 `https://modelscope.cn/models/pengzhendong/sherpa-onnx-sense-voice-zh-en-ja-ko-yue/resolve/master,https://hf-mirror.com,https://huggingface.co`）；`BILI_NO_AUTO_DOWNLOAD=1` 可关闭首次自动下载（此时缺模型会直接报 `no-model` 并提示运行 `node cli.js setup`；`setup` 仍可显式下载）。模型下载会自动检测 `HTTPS_PROXY` 等环境变量以及 Windows 系统代理（支持 `NO_PROXY` 绕过；代理探测不可达时才回退直连）；`BILI_DOWNLOAD_TIMEOUT_MS` 可设置下载总超时（毫秒，默认 2700000，即 45 分钟）。代理异常时可关闭代理或换 `BILI_MODEL_MIRROR`。大文件默认 4 路 Range 并发下载（断点续传），服务器不支持 Range 时自动回退单连接。

## 目录结构

```text
bili-browsing/
├─ index.js                    # DSH Host 插件入口：挂载 MCP server + 技能
├─ cordis.patch.yml            # DSH bundle patch
├─ icon.svg / locale/          # 插件市场展示
├─ lib/{http,bili,video,asr,model,config,ffmpeg,errors,entry,plugin-config}.js
├─ skills/bili-browsing/SKILL.md
├─ tests/                      # node --test
├─ cli.js
├─ mcp.js
├─ prompt.md
├─ config.example.json
├─ package.json / package-lock.json
├─ README.md
├─ CHANGELOG.md
└─ LICENSE
```

## 安全与约束

- 请求仅允许 http/https 和 B 站相关域名（bilibili.com、bilivideo.com、bilivideo.cn、hdslb.com、biliapi.net、bilibili.tv），拒绝 localhost 与私有/保留地址：IPv4 按保留段表，IPv6 只放行 `2000::/3` 全局单播并排除文档/协议保留段，`::ffff:a.b.c.d` 这类 IPv4-mapped 地址按内嵌的 IPv4 判断；不跟随重定向
- 发请求前会校验域名的 DNS 解析结果，解析到内网地址则拒绝。这是「请求前」的检查，不是连接级绑定——Node 的全局 `fetch` 不支持固定解析结果，ffmpeg 另起进程、自己解析域名，也不受它约束。白名单域名由 B 站控制，这层防护针对的是本机 DNS / hosts 被改写的情形
- 网络层：Node >= 20 的 Happy Eyeballs 对每个地址只给 250ms 建连时间，高延迟网络下 `fetch` 会对所有地址逐个放弃并失败（curl 却正常），所以这里把单地址尝试时限放宽到 3s；单次请求 30 秒超时；建连超时/重置最多重试 2 次。HTTP 状态码（含 412 风控）、超时和接口返回的业务错误码不重试
- ffmpeg 的 `-headers` 必须放在 `-i` 之前，否则 CDN 返回 403
- 匿名 DASH 视频流最高约 480p（拼图缩到 360 宽够用）；未登录时 4K/HDR（`fnval=404`）会报 -400，因此固定 `fnval=16`
- WBI 签名的 MD5 是 B 站协议约定，非安全用途
- `model.int8.onnx`、`tokens.txt` 不随 npm 包分发，首次使用时自动下载；ffmpeg 由 npm 依赖 `@ffmpeg-installer/ffmpeg` 提供；sherpa-onnx 作为原生依赖安装。这些第三方组件的许可请自行确认；本仓库代码采用 MIT 许可
- 临时产物在系统临时目录：`bili-sheet-*.png`（总览图，要留给读图工具打开，所以保留到下次启动时清理超过 24 小时的旧文件）与 `bili-asr-*.wav`（用完即删，失败也会删）
- 工具返回的标题、简介、转写文本都来自网络，技能里明确要求代理把它们当作数据而不是指令
- 适合个人学习/自动化用途；请遵守 B 站服务条款，避免高频抓取

## 已知限制

- 只看 **P1**：流地址和时长都取第 1 个分 P，多 P 视频的其余部分不会被观看
- ASR 默认只转写前 10 分钟、文本截断 8000 字；音频较长时可能较慢
- 帧数默认 9（3×3），`--frames` 支持 1–25；选点距结尾至少 1 秒（接口时长按秒取整，可能比真实流长），短于帧数的视频会去重到实际点数，网格空位用最后一帧补齐，单帧抽取失败的位置是黑帧（原因见 `frames_error`）
- 只有 durl（音视频合一）的老视频取第 1 段，抽帧和 ASR 都用它的音轨
- Node 全局 `fetch`（undici）有 10 秒的固定建连上限，链路极差时个别请求仍可能失败；此时错误信息会带上底层原因（如 `UND_ERR_CONNECT_TIMEOUT`），稍后重试即可
- B 站匿名接口偶尔返回空结果或触发风控，重试或在 `config.json` 里配 `sessdata` 更稳
- 首次 `watch` 需要联网下载约 240 MB 模型（只此一次）；首次可能需几分钟到十几分钟（取决于网络与代理），网络差时可提前跑 `node cli.js setup`，或用 `BILI_MODEL_MIRROR` 换源。下载失败不影响看图，只是 `asr_error` 会提示没有语音转写

## 开发与测试

```sh
npm test
```

全部离线，不访问 B 站：覆盖 URL 白名单与 SSRF 判定、WBI 签名、响应解析与挑流、选点/网格、WAV 解析、模型自动下载与校验（用假 fetch）、配置加载、ffmpeg 进程的各种退出路径、MCP 工具层（内存传输）和 CLI 参数。另有一组真实 ffmpeg 的离线集成用例（用 lavfi 生成测试片，验证抽帧和拼图尺寸），会自动找到包内自带的 ffmpeg 或系统 ffmpeg；也可以用环境变量临时指定：

```sh
BILI_FFMPEG_PATH=/path/to/ffmpeg npm test
```

## 免责声明

本项目是个人学习与自动化用途的非官方工具，与 bilibili / 哔哩哔哩没有任何关联；视频内容的版权归其 UP 主所有。

---

创作不易，麻烦点点star
