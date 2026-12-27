# pi-voice-npu

在 **Intel NPU** 上本地运行 Whisper 的 [Pi](https://pi.dev) 语音输入扩展：按一下快捷键说话，转写结果直接写进 Pi 的输入框。

本项目是 [`@earendil-works/pi-voice`](https://github.com/earendil-works/pi-voice) v0.2.0 的 fork。录音、VAD、长音频切分、设置界面等全部沿用上游；只把 Whisper 推理换成了 **OpenVINO GenAI Python sidecar**，在 Intel NPU 上执行 `whisper-large-v3` / `whisper-large-v3-turbo`（INT8）。Silero VAD 仍然走 transcribe.cpp。

## 特性

- **NPU 加速**：Whisper 编码器 / 解码器在 Intel NPU 上推理（OpenVINO 2026.5.1）。
- **快**：12 秒中文语音端到端约 0.55 s（turbo）/ 1.4 s（large-v3）；5～6 秒的日常短句约 0.7～1.0 s。
- **模型常驻**：sidecar 在第一次录音时懒启动，之后整个 Pi 会话保持模型在 NPU 上，只付一次加载时间（turbo 约 3–5 s，large-v3 约 10 s，与第一次录音重叠）。
- **完全本地**：转写不需要网络和外网 API，模型权重放在独立数据目录（默认 `~/.pi/agent/pi-voice-npu`）内，不随扩展代码更新。
- **保留上游全部功能**：快捷键 / `/voice` 录音、`/voice-settings` 设置、简体中文转换、VAD、长音频分段、`transcribe_file` 文件转写工具。

## 相对上游的改动

只改了 3 个上游文件并新增 3 个文件，详见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)：

| 文件 | 改动 |
| --- | --- |
| `src/models.ts` | 把两个 Whisper 目录映射到数据目录 `asr-models/*-int8-ov`，模型选择器直接视为"已下载" |
| `src/transcription.ts` | 检测到 OpenVINO 模型目录时，把请求委托给 `OpenVinoAsrBackend`（不经过 transcribe.cpp） |
| `src/transcription-service.ts` | idle 时不再卸载模型（否则每次按键都要重新 spawn + 加载 NPU 编译缓存，耗时数秒） |
| `src/ov-whisper.ts` | **新增**：sidecar 的 Node 客户端（spawn、JSON-lines IPC、生命周期管理），从数据目录启动 Python 与缓存 |
| `src/data-paths.ts` | **新增**：统一解析数据目录（`PI_VOICE_NPU_DATA_DIR`，默认 `~/.pi/agent/pi-voice-npu`）下的 `.venv`、`asr-models`、`ov_cache` |
| `sidecar/asr_server.py` | **新增**：常驻 Python sidecar，`WhisperPipeline(dir, "NPU", CACHE_DIR=…)` + `generate()` |

## 目录结构

```text
pi-voice-npu/
├── index.ts                  # Pi 扩展入口（由 package.json 的 pi.extensions 指向 src/index.ts）
├── src/                      # 上游 pi-voice 源码 + NPU 补丁
│   └── ov-whisper.ts         # 新增：OpenVINO sidecar 客户端
├── sidecar/
│   └── asr_server.py         # 新增：OpenVINO GenAI Python sidecar
├── catalog/                  # 上游模型目录（语言列表、推荐配置）
├── models/                   # 上游自带的 Silero VAD (GGUF, 1.2 MB)
├── requirements.txt          # sidecar 的 Python 依赖（openvino-genai 等）
├── docs/
│   ├── SETUP.md              # 详细安装、验证与排障
│   └── ARCHITECTURE.md       # 架构、sidecar 协议、补丁细节、性能数据
└── ...
```

运行时数据放在独立数据目录（默认 `~/.pi/agent/pi-voice-npu`，可用 `PI_VOICE_NPU_DATA_DIR` 覆盖），不随扩展代码一起更新：

```text
~/.pi/agent/pi-voice-npu/
├── .venv/                    # Python 3.12 虚拟环境
├── asr-models/               # 需自行下载的 OpenVINO IR 模型
└── ov_cache/                 # OpenVINO NPU 编译缓存，可随时删除
```

## 环境要求

- **Windows 10/11 x64**：目前 `ov-whisper.ts` 固定使用 `<数据目录>/.venv/Scripts/python.exe`，仅支持 Windows。
- **Intel NPU**（Core Ultra 系列，实测 Core Ultra 7 258V / Intel AI Boost）。没有 NPU 时可用 `PI_VOICE_NPU_DEVICE=GPU` 或 `CPU` 回退到核显 / CPU。
- **Node.js ≥ 22**
- 已安装可用的 [Pi](https://pi.dev)（`@earendil-works/pi-coding-agent`）
- [uv](https://docs.astral.sh/uv/)：管理 Python 3.12 虚拟环境（不用 conda）
- 磁盘：两个模型合计约 2.3 GB；首次运行后 `ov_cache/` 还会占用数 GB（可删除重建）

## 快速开始

先设定运行时数据目录（Python 环境、模型、缓存都放在这里，与扩展代码分离，避免 `pi update --extensions` 清理包内文件时被删）：

```bash
# Git Bash；默认 ~/.pi/agent/pi-voice-npu，可用 PI_VOICE_NPU_DATA_DIR 覆盖
DATA_DIR="$HOME/.pi/agent/pi-voice-npu"
```

Python 环境 `.venv/`、模型 `asr-models/`、缓存 `ov_cache/` 都在数据目录下（默认 `~/.pi/agent/pi-voice-npu`）。

### 1. 安装扩展

任选其一：

```bash
# 方式 A（推荐）：用 Pi 包管理安装，会克隆到 ~/.pi/agent/git/github.com/Faith4ng/pi-voice-npu
pi install git:github.com/Faith4ng/pi-voice-npu

# 方式 B：手动克隆到 Pi 的全局扩展自动发现目录
git clone https://github.com/Faith4ng/pi-voice-npu "$HOME/.pi/agent/extensions/pi-voice-npu"
```

然后 `cd` 进入包根目录（方式 A 是 `~/.pi/agent/git/github.com/Faith4ng/pi-voice-npu`，方式 B 是 `~/.pi/agent/extensions/pi-voice-npu`），继续下面步骤。

### 2. 安装 Node 依赖（在包根目录执行）

```bash
npm install --ignore-scripts
```

### 3. 创建 Python 环境（在包根目录执行）

```bash
uv venv --python 3.12 "$DATA_DIR/.venv"
uv pip install --python "$DATA_DIR/.venv/Scripts/python.exe" -r requirements.txt
```

### 4. 下载 OpenVINO 模型

```bash
# 默认模型（约 790 MB）：速度快
"$DATA_DIR/.venv/Scripts/hf.exe" download OpenVINO/whisper-large-v3-turbo-int8-ov \
  --local-dir "$DATA_DIR/asr-models/whisper-large-v3-turbo-int8-ov"

# 可选模型（约 1.5 GB）：更准
"$DATA_DIR/.venv/Scripts/hf.exe" download OpenVINO/whisper-large-v3-int8-ov \
  --local-dir "$DATA_DIR/asr-models/whisper-large-v3-int8-ov"
```

至少下载其中一个。国内网络慢可以先 `export HF_ENDPOINT=https://hf-mirror.com`。

### 5. 在 Pi 中启用

重启 Pi，或在 Pi 里执行 `/reload`（扩展位于自动发现目录或已通过 `pi install` 注册）。然后执行 `/voice-settings` 选择模型，两个 OpenVINO 模型会被识别为已在磁盘上，默认 `whisper-large-v3-turbo`。按快捷键（默认 `Ctrl+Alt+Z`，可在 `/voice-settings` 修改）即可开始录音。

更细的步骤和验证命令见 [docs/SETUP.md](docs/SETUP.md)。

## 使用

扩展注册了：

- **快捷键**（默认 `Ctrl+Alt+Z`，本机当前配置为 `F9`）：开始 / 停止录音；
- **`/voice`**：与快捷键等价。录音中 `Space` 停止并转写，`Escape` 放弃；
- **`/voice-settings`**（别名 `/transcribe`）：首选语言、模型、转写语言、麦克风、快捷键；
- **`transcribe_file` 工具**：代理可调用它转写本地音视频文件。需要 `ffmpeg`；不在 `PATH` 时用 `PI_VOICE_FFMPEG_PATH` 指定；
- `PI_VOICE_DEBUG=1` 时额外提供 `/voice-onboarding` 调试命令。

### 模型

| `/voice-settings` 中的模型 id | 目录 | 12.2 s 中文语音耗时 | 说明 |
| --- | --- | --- | --- |
| `whisper-large-v3-turbo`（默认） | `$DATA_DIR/asr-models/whisper-large-v3-turbo-int8-ov` | ~0.55 s | 最快；生僻词偶有误听 |
| `whisper-large-v3` | `$DATA_DIR/asr-models/whisper-large-v3-int8-ov` | ~1.4 s | 更准 |

两者都来自 Hugging Face 的 `OpenVINO/whisper-large-v3-turbo-int8-ov` 和 `OpenVINO/whisper-large-v3-int8-ov`。模型选择写入 `~/.pi/agent/pi-voice.json`。

## 配置

| 位置 / 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `~/.pi/agent/pi-voice.json` | — | 扩展设置（快捷键、语言、麦克风、当前模型等） |
| `~/.pi/agent/pi-voice.log` | — | 扩展日志；sidecar 的 stderr / 计时以 `npu:` 前缀写入 |
| `PI_VOICE_NPU_DATA_DIR` | `~/.pi/agent/pi-voice-npu` | 运行时数据目录（`.venv/`、`asr-models/`、`ov_cache/`） |
| `PI_VOICE_NPU_DEVICE` | `NPU` | OpenVINO 推理设备，可设为 `GPU` 或 `CPU` 调试 |
| `PI_VOICE_DEBUG` | 未设置 | 设为 `1` 开启 debug 日志和 `/voice-onboarding` |
| `PI_VOICE_FFMPEG_PATH` | — | `transcribe_file` 使用的 ffmpeg 路径（不在 `PATH` 时） |
| `HF_ENDPOINT` | — | 下载模型时的 Hugging Face 镜像，如 `https://hf-mirror.com` |

> `PI_VOICE_NPU_CACHE` 由 Node 侧固定传给 sidecar 为 `<数据目录>/ov_cache`，不需要手动设置；要改数据目录用 `PI_VOICE_NPU_DATA_DIR`。

## 性能（实测）

测试机：ASUS Zenbook S 14，Intel Core Ultra 7 258V（Lunar Lake，Intel AI Boost NPU），OpenVINO 2026.5.1。

| 指标 | whisper-large-v3-turbo | whisper-large-v3 |
| --- | --- | --- |
| 12.2 s 中文语音转写 | ~0.55 s | ~1.4 s |
| 首次加载模型到 NPU（含编译缓存） | ~3–5 s | ~10 s |
| 5.7 s 短句：encoder / decoder / 特征提取 | ~318 ms / ~4 ms per token / 12–28 ms | ~318 ms / ~19 ms per token / 12–28 ms |

更多性能拆解见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

## 已知限制

- **仅 Windows**：sidecar 的 Python 路径固定为 `<数据目录>/.venv/Scripts/python.exe`。
- **不提供独立的语种识别**：OpenVINO 路径下 `identifyLanguage` 不可用；不指定转写语言时由 Whisper 解码器自行检测并在结果中返回检测到的语言。
- **首次加载慢**：首次记录后 NPU 编译需要时间（缓存到 `ov_cache/`，之后快；实测缓存目录可增长到数 GB，可随时删除，下次加载重新编译）。
- **任务管理器 NPU 占用看起来很低**：单次 NPU 推理通常只有几百毫秒，短于任务管理器约 1 s 的采样间隔，偶见一两个采样点的占用峰值是正常的。
- 模型切换通过重启 sidecar 完成，切换当次会再付一次加载时间。

## 排障

| 现象 | 处理 |
| --- | --- |
| `no OpenVINO ASR model found in …` | 模型没下载到 `$DATA_DIR/asr-models/<dir>`，见 [docs/SETUP.md](docs/SETUP.md) |
| `OpenVINO ASR sidecar exited` / 转写超时 | `PI_VOICE_DEBUG=1` 启动 Pi，查看 `~/.pi/agent/pi-voice.log` 里的 `npu:` 行；确认 `$DATA_DIR/.venv/Scripts/python.exe` 存在且已安装 `requirements.txt` |
| `transcribe_file` 报缺 ffmpeg | 安装 ffmpeg（`winget install Gyan.FFmpeg`）或设置 `PI_VOICE_FFMPEG_PATH` |
| 没有 NPU / 想用核显 | 设 `PI_VOICE_NPU_DEVICE=GPU`（或 `CPU`） |
| 下载模型很慢 | `export HF_ENDPOINT=https://hf-mirror.com` 后重试 |
| 想清缓存 | 删除 `$DATA_DIR/ov_cache/`，下次加载会自动重建 |

## 文档

- [docs/SETUP.md](docs/SETUP.md) — 详细安装、验证命令与问题排查
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — 架构、sidecar 协议、上游补丁清单、性能数据、升级上游的方法
- [CHANGELOG.md](CHANGELOG.md) — 版本记录

## 许可证与致谢

MIT License，见 [LICENSE](./LICENSE)。

- 上游项目：[`earendil-works/pi-voice`](https://github.com/earendil-works/pi-voice)（Copyright (c) 2026 Earendil Works contributors，MIT）
- Whisper OpenVINO INT8 模型：[OpenVINO/whisper-large-v3-turbo-int8-ov](https://huggingface.co/OpenVINO/whisper-large-v3-turbo-int8-ov)、[OpenVINO/whisper-large-v3-int8-ov](https://huggingface.co/OpenVINO/whisper-large-v3-int8-ov)
- Silero VAD：见 [models/README.md](./models/README.md)
- 推理运行时：[OpenVINO GenAI](https://github.com/openvinotoolkit/openvino.genai)

本 fork 的修改同样以 MIT 发布。
