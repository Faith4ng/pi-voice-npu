# 安装与配置（Windows + Intel NPU）

面向想从零跑起 pi-voice-npu 的用户。已有环境可跳过对应步骤；所有命令都在包根目录执行（Git Bash 语法，PowerShell 下自行替换 `$HOME` 和路径分隔符）。

## 0. 前置条件

| 依赖 | 验证命令 | 期望 |
| --- | --- | --- |
| Windows 10/11 x64 | `cmd /c ver` | — |
| Intel NPU 驱动 | 任务管理器 → 性能 → NPU | 能看到 "Intel(R) AI Boost" |
| Node.js ≥ 22 | `node --version` | `v22.x` 及以上 |
| Pi | `pi --version` | 任意可运行版本 |
| uv | `uv --version` | 任意版本 |
| Git | `git --version` | 任意版本 |

没有 uv 时安装（PowerShell）：

```powershell
powershell -ExecutionPolicy ByPass -c "irm https://astral.sh/uv/install.ps1 | iex"
```

## 1. 获取扩展

两种方式任选其一：

```bash
# 方式 A（推荐）：Pi 包管理，登记进 ~/.pi/agent/settings.json
# 克隆位置：~/.pi/agent/git/github.com/Faith4ng/pi-voice-npu
pi install git:github.com/Faith4ng/pi-voice-npu

# 方式 B：手动克隆到全局扩展自动发现目录
git clone https://github.com/Faith4ng/pi-voice-npu "$HOME/.pi/agent/extensions/pi-voice-npu"
```

进入包根目录：

```bash
# 方式 A
cd "$HOME/.pi/agent/git/github.com/Faith4ng/pi-voice-npu"
# 方式 B
cd "$HOME/.pi/agent/extensions/pi-voice-npu"
```

> 注意：`.venv/`、`asr-models/`、`ov_cache/` 是相对**包根目录**解析的（`src/ov-whisper.ts`、`src/models.ts` 中的 `PACKAGE_ROOT`），所以 Python 环境和模型必须建在当前这份 checkout 里。
>
> 方式 A 下 `pi update --extensions` 会重置 git checkout，但 `.gitignore` 忽略的未跟踪目录（`.venv/`、`asr-models/`、`ov_cache/`）不受影响。

## 2. 安装 Node 依赖

```bash
npm install --ignore-scripts
```

只安装 `package.json` 里的 `dependencies`（`transcribe-cpp`、`@handy-computer/recorder`、`@huggingface/hub`、`opencc-js`），不执行生命周期脚本。

## 3. 创建 Python 环境

sidecar 需要 Python 3.12，依赖锁在 `requirements.txt`：

```bash
uv venv --python 3.12 .venv
uv pip install --python .venv/Scripts/python.exe -r requirements.txt
```

验证：

```bash
.venv/Scripts/python.exe -c "import openvino as ov, openvino_genai, numpy; c=ov.Core(); print('devices:', c.available_devices); print('NPU:', c.get_property('NPU','FULL_DEVICE_NAME') if 'NPU' in c.available_devices else 'missing')"
```

期望输出类似（设备列表里要有 `NPU`）：

```text
devices: ['CPU', 'GPU', 'NPU']
NPU: Intel(R) AI Boost
```

## 4. 下载 OpenVINO 模型

模型权重不进 git（`asr-models/` 已被 `.gitignore` 忽略），需要单独下载。两者至少下一个：

```bash
# 默认模型（约 790 MB）——速度快
.venv/Scripts/hf.exe download OpenVINO/whisper-large-v3-turbo-int8-ov \
  --local-dir asr-models/whisper-large-v3-turbo-int8-ov

# 可选模型（约 1.5 GB）——更准确
.venv/Scripts/hf.exe download OpenVINO/whisper-large-v3-int8-ov \
  --local-dir asr-models/whisper-large-v3-int8-ov
```

国内网络可以先设置镜像：

```bash
export HF_ENDPOINT=https://hf-mirror.com
```

验证目录里有关键文件：

```bash
ls asr-models/whisper-large-v3-turbo-int8-ov/openvino_encoder_model.{xml,bin} \
   asr-models/whisper-large-v3-turbo-int8-ov/openvino_decoder_model.{xml,bin}
```

`src/ov-whisper.ts` 的 `isOpenVinoModelDir()` 以 `openvino_encoder_model.xml`（或 `openvino_audio_encoder_model.xml`）判断一个目录是不是 OpenVINO 模型目录。

## 5. 烟雾测试 sidecar

不启动 Pi，直接验证 sidecar 能起来并响应协议：

```bash
printf '{"id":1,"op":"ping"}\n{"id":2,"op":"quit"}\n' | .venv/Scripts/python.exe sidecar/asr_server.py
```

期望输出（stdout 只有协议响应）：

```text
{"id": 1, "ok": true, "pong": true}
{"id": 2, "ok": true}
```

## 6. 在 Pi 中验证

1. 重启 Pi，或在 Pi 里执行 `/reload`。
2. 执行 `/voice-settings`：模型列表里 `whisper-large-v3-turbo` / `whisper-large-v3` 应显示为已在磁盘上，不会触发下载。
3. 选择一个已下载的模型，确认快捷键（默认 `Ctrl+Alt+Z`，也可在设置里改）。
4. 按快捷键说一句话，再按一次停止；文字应直接进入输入框。
5. 打开 `~/.pi/agent/pi-voice.log`，应能找到 `starting OpenVINO ASR sidecar (NPU) for …` 与 `npu transcribed in … ms` 之类的记录。

首次录音会触发 NPU 编译，需要几秒；之后 `ov_cache/` 生成编译产物，后续录音只需推理时间。

## 配置项速查

| 位置 / 环境变量 | 默认 | 说明 |
| --- | --- | --- |
| `~/.pi/agent/pi-voice.json` | — | 设置文件（快捷键、首选语言、麦克风、模型路径等） |
| `~/.pi/agent/pi-voice.log` | — | 运行日志，sidecar 输出带 `npu:` 前缀 |
| `PI_VOICE_NPU_DEVICE` | `NPU` | 推理设备：`NPU` / `GPU` / `CPU` |
| `PI_VOICE_DEBUG` | — | `1` 开启 debug 日志和 `/voice-onboarding` |
| `PI_VOICE_FFMPEG_PATH` | — | ffmpeg 可执行文件路径（`transcribe_file` 使用） |
| `HF_ENDPOINT` | — | Hugging Face 下载镜像 |

`PI_VOICE_NPU_CACHE` 由 `src/ov-whisper.ts` 固定传给 sidecar 为 `<包根>/ov_cache`，无需手动设置。

## 常见问题

### `no OpenVINO ASR model found in <dir>`
模型目录里没有 `openvino_encoder_model.xml`。检查是否下载完整、目录名是否与 `src/models.ts` 中 `OPENVINO_MODEL_DIRS` 一致：

- `asr-models/whisper-large-v3-turbo-int8-ov`
- `asr-models/whisper-large-v3-int8-ov`

### `starting OpenVINO ASR sidecar (NPU)` 后报错或超时
1. 用上面的步骤 5 单独运行 sidecar，看 stderr 报错。
2. 确认 `.venv/Scripts/python.exe` 存在；没有就回到步骤 3。
3. 确认 NPU 驱动正常；把 `PI_VOICE_NPU_DEVICE=CPU` 试一次，能跑说明是 NPU/驱动问题。

### 首次加载 / 转写特别慢
第一次加载需要把模型编译成 NPU blob 写入 `ov_cache/`。本机上 `ov_cache/` 可能增长到数 GB。删除 `ov_cache/` 后下次会重新编译。

### `transcribe_file` 说找不到 ffmpeg
安装 FFmpeg（例如 PowerShell：`winget install Gyan.FFmpeg`），或设置 `PI_VOICE_FFMPEG_PATH` 指向 `ffmpeg.exe`。

### 更新扩展

```bash
# 方式 A
pi update --extensions
# 方式 B
git pull --ff-only
```

更新后如果 `requirements.txt` 有变化，重新执行步骤 3。

### 卸载

```bash
# 方式 A
pi remove git:github.com/Faith4ng/pi-voice-npu
# 方式 B
rm -rf "$HOME/.pi/agent/extensions/pi-voice-npu"
```

`~/.pi/agent/pi-voice.json` 和 `~/.pi/agent/pi-voice.log` 可按需保留或删除。
