import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { join, resolve } from "node:path";

/** Overrides where the runtime data directory lives. */
export const DATA_DIR_ENV = "PI_VOICE_NPU_DATA_DIR";
const DATA_DIR_NAME = "pi-voice-npu";

/**
 * Runtime data (Python venv, OpenVINO models, NPU compile cache) lives outside
 * the package checkout: `pi update --extensions` runs `git clean -fdx` when a
 * git package changes, which would otherwise delete these ignored directories.
 */
export function dataDir(): string {
  const configured = process.env[DATA_DIR_ENV]?.trim();
  return configured ? resolve(configured) : join(getAgentDir(), DATA_DIR_NAME);
}

/** Python interpreter used to launch sidecar/asr_server.py. */
export function pythonPath(): string {
  return join(dataDir(), ".venv", "Scripts", "python.exe");
}

/** Directory holding the deployed OpenVINO IR models. */
export function asrModelsDir(): string {
  return join(dataDir(), "asr-models");
}

/** OpenVINO / NPU compile cache directory passed to the sidecar. */
export function ovCacheDir(): string {
  return join(dataDir(), "ov_cache");
}
