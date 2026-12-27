# 架构与实现说明

pi-voice-npu = 上游 `@earendil-works/pi-voice` v0.2.0 + 一个把 Whisper 放到 Intel NPU 上的最小补丁层。

## 调用链

```text
快捷键 / /voice
   │
   ▼
pi-voice runtime（上游）
   ├─ @handy-computer/recorder 录音（WASAPI，16 kHz mono）
   ├─ Silero VAD（transcribe.cpp，GGUF：models/silero-vad-v6.2-F32.gguf）
   ├─ 长音频分段（chunking）
   ▼
TranscribeCppBackend（src/transcription.ts）
   │  isOpenVinoModelDir(modelPath)?
   │    ├─ 否 → transcribe.cpp（上游行为：GGUF 模型）
   │    └─ 是 → OpenVinoAsrBackend（src/ov-whisper.ts）
   ▼
node:child_process spawn
   $DATA_DIR/.venv/Scripts/python.exe sidecar/asr_server.py   （懒启动，一次会话常驻）
   │  stdin/stdout：每行一个 JSON，base64 的 f32le PCM
   ▼
sidecar/asr_server.py
   └─ openvino_genai.WhisperPipeline(model_dir, DEVICE, CACHE_DIR=ov_cache)
         └─ .generate(pcm_list, language=?, task="transcribe")
               └─ Intel NPU（默认），可用 PI_VOICE_NPU_DEVICE 改 GPU/CPU
```

模型路径解析：`src/models.ts` 的 `OPENVINO_MODEL_DIRS` 与 `src/ov-whisper.ts` 的 Python / 缓存路径通过 `src/data-paths.ts` 解析到数据目录（默认 `~/.pi/agent/pi-voice-npu`，可用 `PI_VOICE_NPU_DATA_DIR` 覆盖）：`$DATA_DIR/asr-models/<dir>`、`$DATA_DIR/.venv/Scripts/python.exe`、`$DATA_DIR/ov_cache/`。`sidecar/asr_server.py`、`models/`（Silero VAD）等仍随包解析（`PACKAGE_ROOT`）。

> 数据与代码分离的原因：`pi update --extensions` 对 git 包更新时执行 `git reset --hard` + `git clean -fdx`，会删除包 checkout 内所有未跟踪（包括被 `.gitignore` 忽略）的文件，因此 `.venv/`、`asr-models/`、`ov_cache/` 不能放在包内。

## sidecar 协议

`sidecar/asr_server.py` 在 stdin/stdout 上使用换行分隔的 JSON（JSON-lines）。为避免原生库（OpenVINO/ONNX）的杂散输出污染 stdout，启动时先 `os.dup(1)` 保留协议通道，再把 fd 1 重定向到 stderr；stdout 只写协议响应，其余全部落到 stderr（Node 侧以 `npu:` 前缀写入 `~/.pi/agent/pi-voice.log`）。

请求：

```json
{"id": 1, "op": "transcribe", "model": "<dir>", "pcm": "<base64 f32le>", "language": "zh"|null, "task": "transcribe"}
{"id": 2, "op": "ping"}
{"id": 3, "op": "load", "model": "<dir>"}
{"id": 4, "op": "quit"}
```

响应：

```json
{"id": 1, "ok": true, "text": "...", "language": "zh", "elapsedMs": 123}
{"id": 1, "ok": false, "error": "RuntimeError: ..."}
```

| op | 作用 |
| --- | --- |
| `ping` | 存活检查，返回 `pong: true` |
| `load` | 预加载 `WhisperPipeline`（`prepare()` 调用） |
| `transcribe` | 首次使用时按需 `load`；`pcm` 为 base64 编码的 float32 小端 PCM，16 kHz mono；`language` 为空时由 Whisper 自动检测，`language` 字段回传检测结果 |
| `quit` | 退出循环并做 `gc.collect()` |

模型类型由目录内容判断：含 `openvino_encoder_model.xml` → `WhisperPipeline`；含 `openvino_audio_encoder_model.xml` → `ASRPipeline`。

环境变量：

| 变量 | 由谁设置 | 默认 | 说明 |
| --- | --- | --- | --- |
| `PI_VOICE_NPU_DEVICE` | `ov-whisper.ts` 传给 sidecar | `NPU` | 推理设备 |
| `PI_VOICE_NPU_CACHE` | `ov-whisper.ts` 固定为 `<数据目录>/ov_cache` | — | OpenVINO 编译缓存目录 |
| `PI_VOICE_NPU_DATA_DIR` | `data-paths.ts` 模块读取 | `~/.pi/agent/pi-voice-npu` | 运行时数据目录（`.venv`、`asr-models`、`ov_cache`） |
| `PYTHONUTF8` / `PYTHONIOENCODING` | `ov-whisper.ts` | `1` / `utf-8` | 保证中文 JSON 正确 |

## 生命周期

1. `OpenVinoAsrBackend` 在第一个 `prepare()` / `transcribe()` 时 `spawn` 一次 sidecar；之后沿用同一进程与同一 `WhisperPipeline`。
2. 切换模型（`/voice-settings`）会 dispose 旧 backend（发 `quit`，超时 1.5 s 后 kill），新模型按需重建。
3. 录音空闲时**不卸载**模型（见下节 `transcription-service.ts` 补丁）。
4. Pi 退出时 `session_shutdown` → `dispose()`，sidecar 收到 `quit` 后退出。
5. 请求默认 10 分钟超时；sidecar 异常退出会拒绝所有 pending 请求并记录日志。

## 与上游 v0.2.0 的差异

上游包文件（npm `@earendil-works/pi-voice@0.2.0`）与本项目 diff 只有这 3 个文件改动 + 3 个新增：

### `src/models.ts`
- 新增 `OPENVINO_MODEL_DIRS`（`whisper-large-v3-turbo` → `<数据目录>/asr-models/whisper-large-v3-turbo-int8-ov`，`whisper-large-v3` → `<数据目录>/asr-models/whisper-large-v3-int8-ov`）、`openVinoModelPresent()`、`findOpenVinoCatalogModel()`。
- `findCachedCatalogModel()`：两个目录若已存在模型文件，直接返回该目录，模型选择器显示为已下载。
- `downloadCatalogModel()`：OpenVINO 模型不访问 Hugging Face；存在则直接返回，缺失则抛错提示恢复目录。
- `findIncompleteDownload()`：OpenVINO 模型恒返回 `undefined`。

### `src/transcription.ts`
- `TranscribeCppBackend` 构造时若 `isOpenVinoModelDir(modelPath)`，创建 `OpenVinoAsrBackend`，语言列表取自对应 catalog 条目。
- `prepare()` / `transcribe()` / `dispose()` 在 `ov` 存在时委托给它；`startStream()` 返回 `undefined`，上游走批量转写路径（与上游 Qwen3-ASR 一致）。
- `identifyLanguage()` 在 OpenVINO 路径下直接抛错（不提供独立语种识别）。
- 其余 GGUF 模型、Silero VAD 行为不变。

### `src/transcription-service.ts`
- `process()` 的 idle 分支不再调用 `unloadAll()`。上游这样做是为了释放常驻 GGUF 内存；对 OpenVINO 而言每次按键都要重新 spawn sidecar + 读 NPU 编译缓存（实测 4–12 s），所以保持 backend 常驻直到 shutdown 或切换模型。

### 新增文件
- `src/data-paths.ts`：解析运行时数据目录（`PI_VOICE_NPU_DATA_DIR`，默认 `getAgentDir()/pi-voice-npu`）及其下的 `.venv/Scripts/python.exe`、`asr-models/`、`ov_cache/`。
- `src/ov-whisper.ts`：`isOpenVinoModelDir()` 与 `OpenVinoAsrBackend`（同 `transcribe.cpp` 后端的 `prepare` / `transcribe` / `dispose` 接口，带 `capabilities.languages`）。负责 spawn、JSON-lines 读写、per-request 超时、stderr 转发到 `writeLog("debug", "voice", "npu: …")`。
- `sidecar/asr_server.py`：见上文协议。

### 其它
- `package.json`：更名为 `pi-voice-npu`，版本 `0.2.0-npu.2`，仓库信息指向本 fork；移除上游缺失的测试/目录脚本与 `devDependencies`（上游 npm 包不带 `scripts/` 与 `tsconfig`）；`files` 增加 `sidecar`、`requirements.txt`。
- 新增 `requirements.txt`、`.gitignore`、`README.md`（重写）、`docs/SETUP.md`、`docs/ARCHITECTURE.md`、`CHANGELOG.md`；移除原 `README-NPU.md`（内容并入 README 与本文件）。

## 性能数据

测试机：ASUS Zenbook S 14，Intel Core Ultra 7 258V（Lunar Lake，Intel AI Boost NPU），OpenVINO 2026.5.1，2026-12 实测。

- 12.2 s 中文语音：turbo 约 0.55 s，large-v3 约 1.4 s（端到端）。
- 5.7 s 短句（WhisperPerfMetrics）：
  - encoder 约 318 ms（Whisper 总是编码补齐到 30 s 的 mel 窗口，与音频长短无关）
  - decoder 约 4 ms/token（turbo，4 层）或约 19 ms/token（large-v3，32 层）
  - 特征提取约 12–28 ms
  - 合计约 0.42 s（turbo）/ 0.77 s（large-v3）
- 首次加载模型到 NPU（已有编译缓存）：turbo 约 3–5 s，large-v3 约 10 s；与第一次录音重叠。
- 任务管理器里 NPU 占用常常很低：单次推理不到 1 s，短于约 1 s 的采样周期，偶见约 45% 的刷新是正常的。

## 升级上游 pi-voice

1. 用新版本 npm 包覆盖上游文件：`src/`、`catalog/`、`models/`、`index.ts`、`package.json`。
2. 重新应用本文件列出的 3 处补丁（`models.ts`、`transcription.ts`、`transcription-service.ts`），保留 `src/ov-whisper.ts` 与 `sidecar/`。
3. 对照上游 diff 检查 `OpenVinoAsrBackend` 接口是否仍匹配 `TranscribeCppBackend`。
4. 如果 `requirements.txt` 需要跟着 OpenVINO 版本升级，更新并在本机重新跑 `uv pip install`。
5. 重新验证：sidecar ping、`/voice-settings` 识别模型、一次实录。

## 设计取舍

- **为什么数据目录与包分离**：`pi update --extensions` 更新 git 包会 `git clean -fdx`，把包内被 `.gitignore` 忽略的 `.venv/`、`asr-models/`、`ov_cache/` 一并删除；放在 `~/.pi/agent/pi-voice-npu`（`PI_VOICE_NPU_DATA_DIR` 可覆盖）后，扩展代码可以随包更新而重新安装数据保留。
- **为什么常驻而不是每次按键重载**：NPU 模型加载/编译耗时秒级，远大于推理本身；常驻后后续录音只付推理时间。
- **为什么用 Python sidecar 而不是转成 GGUF 给 transcribe.cpp**：Intel NPU 目前只能通过 OpenVINO 利用；Node 侧没有 OpenVINO 绑定，常驻 Python 进程是成本最低的桥接方式。
- **为什么只支持 Windows**：`ov-whisper.ts` 直接拼 `.venv/Scripts/python.exe`（位于数据目录）。要跨平台只需把 Python 路径改为按平台选择（macOS/Linux 为 `.venv/bin/python`）。
