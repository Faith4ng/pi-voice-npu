"""OpenVINO GenAI ASR sidecar for the pi-voice-npu extension.

Speaks newline-delimited JSON on stdin/stdout. stdout is reserved for protocol
responses; stray prints and native library logs are redirected to stderr which
the Node side forwards to the pi-voice log.

Request:  {"id": 1, "op": "transcribe", "model": "<dir>", "pcm": "<base64 f32le>", "language": "zh"|null}
          {"id": 2, "op": "ping"}
          {"id": 3, "op": "quit"}
Response: {"id": 1, "ok": true, "text": "...", "language": "zh", "elapsedMs": 123}
          {"id": 1, "ok": false, "error": "..."}
"""

import base64
import gc
import json
import os
import sys
import time
import traceback

# Keep the real stdout for protocol messages; everything else goes to stderr.
_proto_fd = os.dup(1)
os.dup2(2, 1)
_proto = os.fdopen(_proto_fd, "w", encoding="utf-8", buffering=1)

DEVICE = os.environ.get("PI_VOICE_NPU_DEVICE", "NPU")
CACHE_DIR = os.environ.get("PI_VOICE_NPU_CACHE", "")


def send(obj):
    _proto.write(json.dumps(obj, ensure_ascii=False) + "\n")
    _proto.flush()


def log(msg):
    try:
        sys.stderr.write(f"[pi-voice-npu] {msg}\n")
        sys.stderr.flush()
    except Exception:
        pass


class Backend:
    def __init__(self):
        self._ov = None
        self.model_dir = None
        self.pipeline = None
        self.kind = None  # "whisper" | "asr"

    def _ensure_openvino(self):
        if self._ov is None:
            import openvino_genai  # noqa: F401

            self._ov = openvino_genai
        return self._ov

    def load(self, model_dir):
        if self.pipeline is not None and self.model_dir == model_dir:
            return
        self.close()
        ov = self._ensure_openvino()
        t0 = time.time()
        if os.path.exists(os.path.join(model_dir, "openvino_encoder_model.xml")):
            kind = "whisper"
        elif os.path.exists(os.path.join(model_dir, "openvino_audio_encoder_model.xml")):
            kind = "asr"
        else:
            raise RuntimeError(f"no OpenVINO ASR model found in {model_dir}")
        kwargs = {"CACHE_DIR": CACHE_DIR} if CACHE_DIR else {}
        if kind == "whisper":
            pipeline = ov.WhisperPipeline(model_dir, DEVICE, **kwargs)
        else:
            pipeline = ov.ASRPipeline(model_dir, DEVICE, **kwargs)
        self.pipeline = pipeline
        self.model_dir = model_dir
        self.kind = kind
        log(f"loaded {kind} model {model_dir} on {DEVICE} in {time.time() - t0:.1f}s")

    def close(self):
        if self.pipeline is not None:
            self.pipeline = None
            self.model_dir = None
            self.kind = None
            gc.collect()

    def transcribe(self, model_dir, pcm_b64, language, task):
        self.load(model_dir)
        import numpy as np

        raw = base64.b64decode(pcm_b64)
        pcm = np.frombuffer(raw, dtype="<f4").tolist()
        kwargs = {}
        if language:
            kwargs["language"] = language
        if self.kind == "whisper" and task:
            kwargs["task"] = task
        t0 = time.time()
        result = self.pipeline.generate(pcm, **kwargs)
        elapsed = (time.time() - t0) * 1000.0
        text = result.texts[0] if getattr(result, "texts", None) else ""
        detected = ""
        try:
            if hasattr(result, "languages") and result.languages:
                detected = result.languages[0] or ""
            elif hasattr(result, "language") and result.language:
                detected = result.language or ""
        except Exception:
            detected = ""
        return {"text": text, "language": detected, "elapsedMs": round(elapsed, 1)}


def main():
    backend = Backend()
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        rid = None
        try:
            req = json.loads(line)
            rid = req.get("id")
            op = req.get("op")
            if op == "ping":
                send({"id": rid, "ok": True, "pong": True})
            elif op == "load":
                backend.load(req["model"])
                send({"id": rid, "ok": True})
            elif op == "quit":
                send({"id": rid, "ok": True})
                break
            elif op == "transcribe":
                res = backend.transcribe(
                    req["model"], req["pcm"], req.get("language") or None, req.get("task") or "transcribe"
                )
                send({"id": rid, "ok": True, **res})
            else:
                send({"id": rid, "ok": False, "error": f"unknown op {op!r}"})
        except Exception as e:
            detail = f"{type(e).__name__}: {e}"
            log("request failed: " + detail)
            log(traceback.format_exc())
            send({"id": rid, "ok": False, "error": detail})
    backend.close()


if __name__ == "__main__":
    main()
