import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { writeLog } from "./log.js";

const PACKAGE_ROOT = fileURLToPath(new URL("../", import.meta.url));
const PYTHON = join(PACKAGE_ROOT, ".venv", "Scripts", "python.exe");
const SIDECAR = join(PACKAGE_ROOT, "sidecar", "asr_server.py");
const CACHE_DIR = join(PACKAGE_ROOT, "ov_cache");
const DEVICE = process.env.PI_VOICE_NPU_DEVICE ?? "NPU";
const REQUEST_TIMEOUT_MS = 10 * 60 * 1000;

/** True for a directory holding an OpenVINO GenAI ASR model. */
export function isOpenVinoModelDir(path: string): boolean {
  return existsSync(join(path, "openvino_encoder_model.xml")) ||
    existsSync(join(path, "openvino_audio_encoder_model.xml"));
}

type SidecarResponse = {
  id?: number;
  ok?: boolean;
  text?: string;
  language?: string;
  error?: string;
  elapsedMs?: number;
};

type PendingRequest = {
  resolve: (response: SidecarResponse) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

/**
 * ASR backend that runs a model through the OpenVINO GenAI Python sidecar.
 * The sidecar keeps one pipeline loaded on the NPU and switches models on
 * request; one backend instance per loaded model keeps lifetime simple.
 */
export class OpenVinoAsrBackend {
  private child: ChildProcessWithoutNullStreams | undefined;
  private stdoutBuffer = "";
  private stderrBuffer = "";
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private disposed = false;

  constructor(
    private readonly modelDir: string,
    readonly capabilities: { languages: readonly string[] },
  ) {}

  async prepare(): Promise<void> {
    if (this.disposed) throw new Error("Transcription backend has been disposed");
    this.start();
    await this.request({ op: "load", model: this.modelDir });
  }

  private start(): void {
    if (this.child && !this.disposed) return;
    if (this.disposed) throw new Error("Transcription backend has been disposed");
    writeLog("info", "voice", `starting OpenVINO ASR sidecar (${DEVICE}) for ${this.modelDir}`);
    const child = spawn(PYTHON, [SIDECAR], {
      cwd: PACKAGE_ROOT,
      env: {
        ...process.env,
        PYTHONUTF8: "1",
        PYTHONIOENCODING: "utf-8",
        PI_VOICE_NPU_DEVICE: DEVICE,
        PI_VOICE_NPU_CACHE: CACHE_DIR,
      },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child = child;
    this.stdoutBuffer = "";
    this.stderrBuffer = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.onStdout(chunk));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => this.onStderr(chunk));
    child.on("error", (error) => this.onExit(child, `sidecar error: ${error.message}`));
    child.on("exit", (code, signal) => this.onExit(child, `sidecar exited (code ${code}, signal ${signal})`));
    child.stdin.on("error", () => undefined);
  }

  private onStdout(chunk: string): void {
    this.stdoutBuffer += chunk;
    let index: number;
    while ((index = this.stdoutBuffer.indexOf("\n")) >= 0) {
      const line = this.stdoutBuffer.slice(0, index).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(index + 1);
      if (!line) continue;
      let message: SidecarResponse;
      try {
        message = JSON.parse(line) as SidecarResponse;
      } catch {
        writeLog("debug", "voice", `npu: ${line}`);
        continue;
      }
      const id = message.id;
      const pending = id === undefined ? undefined : this.pending.get(id);
      if (!pending || id === undefined) continue;
      this.pending.delete(id);
      clearTimeout(pending.timer);
      if (message.ok) pending.resolve(message);
      else pending.reject(new Error(message.error ?? "OpenVINO transcription failed"));
    }
  }

  private onStderr(chunk: string): void {
    this.stderrBuffer += chunk;
    let index: number;
    while ((index = this.stderrBuffer.indexOf("\n")) >= 0) {
      const line = this.stderrBuffer.slice(0, index).trim();
      this.stderrBuffer = this.stderrBuffer.slice(index + 1);
      if (line) writeLog("debug", "voice", `npu: ${line}`);
    }
    if (this.stderrBuffer.length > 8192) this.stderrBuffer = this.stderrBuffer.slice(-1024);
  }

  private onExit(child: ChildProcessWithoutNullStreams, reason: string): void {
    if (this.child !== child) return;
    this.child = undefined;
    this.stdoutBuffer = "";
    this.stderrBuffer = "";
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(new Error(`OpenVINO ASR sidecar stopped: ${reason}`));
      this.pending.delete(id);
    }
    if (!this.disposed) writeLog("warn", "voice", reason);
  }

  private request(payload: Record<string, unknown>): Promise<SidecarResponse> {
    return new Promise((resolve, reject) => {
      const child = this.child;
      if (!child) {
        reject(new Error("OpenVINO ASR sidecar is not running"));
        return;
      }
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("OpenVINO transcription timed out"));
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer });
      try {
        child.stdin.write(JSON.stringify({ id, ...payload }) + "\n");
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  async transcribe(
    pcm: Float32Array,
    language?: string,
  ): Promise<{ text: string; language: string }> {
    this.start();
    const bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
    const response = await this.request({
      op: "transcribe",
      model: this.modelDir,
      pcm: Buffer.from(bytes).toString("base64"),
      language: language ?? null,
      task: "transcribe",
    });
    if (response.elapsedMs !== undefined) {
      writeLog("debug", "voice", `npu transcribed in ${response.elapsedMs} ms`);
    }
    return { text: response.text ?? "", language: response.language ?? "" };
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    const child = this.child;
    this.child = undefined;
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(new Error("OpenVINO ASR backend disposed"));
      this.pending.delete(id);
    }
    if (!child) return;
    try {
      child.stdin.write(JSON.stringify({ id: this.nextId++, op: "quit" }) + "\n");
      child.stdin.end();
    } catch {
      // The process is already gone; the kill below finishes it.
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          // Already exited.
        }
        resolve();
      }, 1500);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}
