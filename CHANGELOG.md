# Changelog

## 0.2.0-npu.2 - 2026-12-27

### Changed

- 运行时数据（`.venv/`、`asr-models/`、`ov_cache/`）从扩展包目录迁移到独立数据目录（默认 `~/.pi/agent/pi-voice-npu`，可用 `PI_VOICE_NPU_DATA_DIR` 覆盖）；新增 `src/data-paths.ts` 统一解析。`pi update --extensions` 对 git 包执行 `git clean -fdx` 会删除包内被忽略目录，数据与代码分离后可安全更新。
- `src/models.ts`、`src/ov-whisper.ts` 改为从数据目录解析模型、Python 环境和编译缓存；`sidecar/asr_server.py` 与 `models/` 等仍随包分发。
- 文档：`README.md`、`docs/SETUP.md`、`docs/ARCHITECTURE.md` 改为数据目录布局，并修正“`.gitignore` 忽略目录不受 `pi update --extensions` 影响”的错误说明。

## 0.2.0-npu.1 - 2026-12-27

首个公开版本：fork 自 [`@earendil-works/pi-voice`](https://github.com/earendil-works/pi-voice) v0.2.0。

### Added

- OpenVINO GenAI Python sidecar（`sidecar/asr_server.py`），在 Intel NPU 上运行 `whisper-large-v3-turbo` 与 `whisper-large-v3`（INT8 OpenVINO IR）模型。
- Node 侧 sidecar 客户端（`src/ov-whisper.ts`）：懒启动、JSON-lines IPC、请求超时、stderr 写入 `~/.pi/agent/pi-voice.log`。
- `PI_VOICE_NPU_DEVICE` 环境变量，可在 `NPU` / `GPU` / `CPU` 间切换。
- `requirements.txt`（openvino 2026.5.1、openvino-genai 2026.5.1、numpy 2.5.5、huggingface_hub 2.8.0）。
- 文档：中文 `README.md`、`docs/SETUP.md`、`docs/ARCHITECTURE.md`、本 `CHANGELOG.md`。

### Changed

- `src/models.ts`：新增 `OPENVINO_MODEL_DIRS` 映射，模型选择器把包内 `asr-models/*-int8-ov` 视为已下载，不再访问 Hugging Face。
- `src/transcription.ts`：`TranscribeCppBackend` 对 OpenVINO 模型目录委托给 `OpenVinoAsrBackend`；其余 GGUF 模型与 Silero VAD 仍走 transcribe.cpp。
- `src/transcription-service.ts`：空闲时保持后端常驻，不再每次录音后卸载并重载模型。
- `package.json`：更名为 `pi-voice-npu`，版本 `0.2.0-npu.1`，仓库信息指向本 fork。
