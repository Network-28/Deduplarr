import crypto from "node:crypto";
import { appendFile, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { groupReclaimableBytes } from "./plex.js";

const SCAN_RESULT_KINDS = ["media", "subtitles"];

function configDir() {
  return process.env.CONFIG_DIR || path.resolve(process.cwd(), "config");
}

export function deletionLogPath() {
  return path.join(configDir(), "deletions.log");
}

function scanResultPath(kind) {
  return path.join(configDir(), "scan-results", `${kind}.json`);
}

async function writeFileAtomic(file, contents) {
  await mkdir(path.dirname(file), { recursive: true });
  const temporaryFile = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    await writeFile(temporaryFile, contents, { encoding: "utf8", mode: 0o600 });
    await rename(temporaryFile, file);
  } finally {
    await rm(temporaryFile, { force: true });
  }
}

// One JSON object per line, appended after every successful delete, so there
// is a record of what was removed even after the container restarts.
export async function appendDeletionLog(entry) {
  const line = JSON.stringify({ time: new Date().toISOString(), ...entry });
  await mkdir(configDir(), { recursive: true });
  await appendFile(deletionLogPath(), `${line}\n`, { encoding: "utf8", mode: 0o600 });
}

export async function readDeletionLog() {
  try {
    return await readFile(deletionLogPath(), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return "";
    throw error;
  }
}

// Keep the newest completed scan of each kind on disk so scheduled results
// survive a container restart.
export async function saveScanResult(job) {
  if (!SCAN_RESULT_KINDS.includes(job?.kind)) return;
  await writeFileAtomic(scanResultPath(job.kind), JSON.stringify(job));
}

export async function loadScanResults() {
  const results = new Map();
  for (const kind of SCAN_RESULT_KINDS) {
    try {
      const job = JSON.parse(await readFile(scanResultPath(kind), "utf8"));
      if (job?.kind === kind && job.status === "completed" && job.result) {
        results.set(kind, job);
      }
    } catch (error) {
      if (error.code !== "ENOENT") {
        console.warn(`Could not load saved ${kind} scan results:`, error.message || error);
      }
    }
  }
  return results;
}

// Drop a deleted media version from a saved scan result, so results loaded
// later (or after a restart) don't offer files that are already gone.
export function pruneMediaResult(result, ratingKey, mediaId) {
  if (!result?.groups) return result;
  const groups = [];
  for (const group of result.groups) {
    if (group.ratingKey !== ratingKey) {
      groups.push(group);
      continue;
    }
    const files = group.files.filter((file) => file.mediaId !== mediaId);
    if (new Set(files.map((file) => file.mediaId || file.id)).size < 2) continue;
    const keep = (id) => (files.some((file) => file.id === id) ? id : files[0]?.id || "");
    groups.push({
      ...group,
      files,
      bestFileId: keep(group.bestFileId),
      suggestedFileId: keep(group.suggestedFileId)
    });
  }
  return {
    ...result,
    groups,
    stats: {
      ...result.stats,
      groups: groups.length,
      files: groups.reduce((sum, group) => sum + group.files.length, 0),
      reclaimableBytes: groups.reduce((sum, group) => sum + groupReclaimableBytes(group), 0)
    }
  };
}

export function pruneSubtitleResult(result, streamId) {
  if (!result?.groups) return result;
  const groups = [];
  for (const group of result.groups) {
    const subtitles = (group.subtitles || []).filter((subtitle) => subtitle.streamId !== streamId);
    if (!subtitles.length || (subtitles.length < 2 && !group.deleteAll)) continue;
    groups.push(subtitles.length === group.subtitles.length ? group : { ...group, subtitles });
  }
  return {
    ...result,
    groups,
    stats: { ...result.stats, groups: groups.length }
  };
}
