import crypto from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  DEFAULT_TRUSTED_PROXIES,
  cleanTrustedProxies,
  compileTrustedProxies
} from "./network.js";

const CONFIG_DIR = process.env.CONFIG_DIR || path.resolve(process.cwd(), "config");
const CONFIG_FILE = path.join(CONFIG_DIR, "config.json");
const DEFAULT_EXTERNAL_HEADERS = [
  "x-forwarded-user",
  "x-auth-request-user",
  "x-authentik-username",
  "remote-user"
];
const DEFAULT_KEEP_PREFERENCES = {
  containers: [],
  videoCodecs: [],
  audioCodecs: [],
  audioLanguages: []
};
const DEFAULT_SUBTITLE_PREFERENCES = {
  languages: [],
  formats: [],
  flags: [],
  deleteNonPreferredLanguages: false
};
const DEFAULT_SCAN_SCHEDULE = {
  frequency: "off",
  time: "03:00",
  dayOfWeek: 1,
  dayOfMonth: 1,
  lastRunAt: ""
};
const DEFAULT_SCAN_SCHEDULES = {
  media: DEFAULT_SCAN_SCHEDULE,
  subtitles: DEFAULT_SCAN_SCHEDULE
};

const processSessionSecret = crypto.randomBytes(32).toString("hex");
let configLock = Promise.resolve();
let trustedProxyCheck = compileTrustedProxies(DEFAULT_TRUSTED_PROXIES);

// Serialize read-modify-write cycles so a scheduled-run stamp and a settings
// save cannot overwrite each other.
function withConfigLock(task) {
  const run = configLock.then(task, task);
  configLock = run.catch(() => {});
  return run;
}

export function isTrustedProxyAddress(address) {
  return trustedProxyCheck(address);
}

function trustedProxies(value) {
  // An empty list would lock out every external-auth user, so fall back to defaults.
  const cleaned = value === undefined ? [] : cleanTrustedProxies(value);
  return cleaned.length ? cleaned : DEFAULT_TRUSTED_PROXIES;
}

export function normalizePlexUrl(value) {
  const trimmed = String(value || "").trim();
  if (!trimmed) return "";
  const withProtocol = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  try {
    const url = new URL(withProtocol);
    return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, "")}`.toLowerCase();
  } catch {
    return withProtocol.replace(/\/+$/, "").toLowerCase();
  }
}

// A stored Plex token must never be sent to a different server than the one it
// was saved for, so changing the URL requires re-entering the token.
export function assertTokenForPlexUrl({ plexUrl, plexToken }, stored) {
  const nextUrl = normalizePlexUrl(plexUrl);
  const reusesStoredToken = plexToken === undefined || String(plexToken).trim() === "";
  if (!nextUrl || !reusesStoredToken || !stored.plexToken) return;
  if (nextUrl === normalizePlexUrl(stored.plexUrl)) return;

  const error = new Error("Re-enter the Plex token when changing the Plex URL.");
  error.status = 400;
  throw error;
}

function cleanExternalHeaders(value) {
  const source = Array.isArray(value)
    ? value
    : String(value || DEFAULT_EXTERNAL_HEADERS.join(",")).split(",");

  const headers = source
    .map((header) => String(header).trim().toLowerCase())
    .filter(Boolean);

  return headers.length ? [...new Set(headers)] : DEFAULT_EXTERNAL_HEADERS;
}

function authMode(value) {
  return value === "external" ? "external" : "builtin";
}

function selectionMode(value) {
  return value === "auto" ? "auto" : "manual";
}

function scanFrequency(value) {
  return ["daily", "weekly", "monthly"].includes(value) ? value : "off";
}

function scanTime(value, fallback = DEFAULT_SCAN_SCHEDULE.time) {
  const raw = String(value || "").trim();
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(raw) ? raw : fallback;
}

function scanDayOfWeek(value, fallback = DEFAULT_SCAN_SCHEDULE.dayOfWeek) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 6) return fallback;
  return parsed;
}

function scanDayOfMonth(value, fallback = DEFAULT_SCAN_SCHEDULE.dayOfMonth) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 31) return fallback;
  return parsed;
}

function scanLastRunAt(value = "") {
  const raw = String(value || "").trim();
  return Number.isNaN(Date.parse(raw)) ? "" : raw;
}

function cleanPreferenceList(value) {
  const source = Array.isArray(value) ? value : String(value || "").split(",");
  return [
    ...new Set(
      source
        .map((item) => String(item).trim().replace(/^\./, "").toLowerCase())
        .filter(Boolean)
    )
  ];
}

function keepPreferences(value = {}) {
  return {
    containers: cleanPreferenceList(value.containers),
    videoCodecs: cleanPreferenceList(value.videoCodecs),
    audioCodecs: cleanPreferenceList(value.audioCodecs),
    audioLanguages: cleanPreferenceList(value.audioLanguages)
  };
}

function subtitlePreferences(value = {}) {
  return {
    languages: cleanPreferenceList(value.languages),
    formats: cleanPreferenceList(value.formats),
    flags: cleanPreferenceList(value.flags),
    deleteNonPreferredLanguages: Boolean(value.deleteNonPreferredLanguages)
  };
}

function scanSchedule(value = {}, fallback = DEFAULT_SCAN_SCHEDULE) {
  return {
    frequency: scanFrequency(value.frequency),
    time: scanTime(value.time, fallback.time),
    dayOfWeek: scanDayOfWeek(value.dayOfWeek, fallback.dayOfWeek),
    dayOfMonth: scanDayOfMonth(value.dayOfMonth, fallback.dayOfMonth),
    lastRunAt: scanLastRunAt(value.lastRunAt || fallback.lastRunAt)
  };
}

function scanSchedules(value = {}, fallback = DEFAULT_SCAN_SCHEDULES) {
  return {
    media: scanSchedule(value.media || {}, fallback.media || DEFAULT_SCAN_SCHEDULE),
    subtitles: scanSchedule(value.subtitles || {}, fallback.subtitles || DEFAULT_SCAN_SCHEDULE)
  };
}

const IGNORED_GROUP_ID = /^[\w.-]{1,64}:[\w.-]{1,64}$/;

// Items the user keeps every version of on purpose (for example a 4K copy
// plus a 1080p copy for remote streaming). Keyed by "libraryKey:ratingKey".
function ignoredGroups(value = {}) {
  const result = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return result;
  for (const [id, entry] of Object.entries(value)) {
    if (!IGNORED_GROUP_ID.test(id)) continue;
    result[id] = {
      title: String(entry?.title || "").slice(0, 300),
      ignoredAt: scanLastRunAt(entry?.ignoredAt)
    };
  }
  return result;
}

export function isValidGroupId(id) {
  return IGNORED_GROUP_ID.test(String(id || ""));
}

export function defaultAuthConfig(storedAuth = {}) {
  return {
    mode: authMode(storedAuth.mode),
    username: String(storedAuth.username || "admin"),
    passwordHash: storedAuth.passwordHash || "",
    externalUserHeaders: cleanExternalHeaders(storedAuth.externalUserHeaders),
    trustedProxies: trustedProxies(storedAuth.trustedProxies),
    sessionVersion: Number.isInteger(storedAuth.sessionVersion) ? storedAuth.sessionVersion : 0
  };
}

export async function readStoredConfig() {
  try {
    const raw = await readFile(CONFIG_FILE, "utf8");
    return JSON.parse(raw);
  } catch (error) {
    if (error.code === "ENOENT") return {};
    throw error;
  }
}

async function writeStoredConfig(next) {
  await mkdir(CONFIG_DIR, { recursive: true });
  const temporaryFile = `${CONFIG_FILE}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    await writeFile(temporaryFile, `${JSON.stringify(next, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600
    });
    await rename(temporaryFile, CONFIG_FILE);
  } finally {
    await rm(temporaryFile, { force: true });
  }
}

async function ensureSessionSecret(stored) {
  if (process.env.SESSION_SECRET || stored.sessionSecret) return stored;

  // Persist a generated secret so sessions survive restarts before the first save.
  return withConfigLock(async () => {
    const current = await readStoredConfig();
    if (current.sessionSecret) return current;
    const next = { ...current, sessionSecret: processSessionSecret };
    await writeStoredConfig(next);
    return next;
  });
}

export async function getRuntimeConfig() {
  const stored = await ensureSessionSecret(await readStoredConfig());
  const auth = defaultAuthConfig(stored.auth);
  trustedProxyCheck = compileTrustedProxies(auth.trustedProxies);

  return {
    plexUrl: stored.plexUrl || "",
    plexToken: stored.plexToken || "",
    allowDeletes: Boolean(stored.allowDeletes),
    scanPageSize: Number(stored.scanPageSize || 200),
    selectionMode: selectionMode(stored.selectionMode),
    keepPreferences: keepPreferences(stored.keepPreferences || DEFAULT_KEEP_PREFERENCES),
    subtitlePreferences: subtitlePreferences(
      stored.subtitlePreferences || DEFAULT_SUBTITLE_PREFERENCES
    ),
    scanSchedules: scanSchedules(stored.scanSchedules || DEFAULT_SCAN_SCHEDULES),
    ignoredGroups: ignoredGroups(stored.ignoredGroups),
    auth,
    sessionSecret:
      process.env.SESSION_SECRET || stored.sessionSecret || processSessionSecret
  };
}

export function saveConfig(input, options = {}) {
  return withConfigLock(() => saveConfigUnlocked(input, options));
}

async function saveConfigUnlocked(input, options = {}) {
  const current = await readStoredConfig();
  assertTokenForPlexUrl(input, current);
  const currentAuth = defaultAuthConfig(current.auth);
  const nextAuth = {
    ...currentAuth,
    mode: input.authMode === undefined ? currentAuth.mode : authMode(input.authMode),
    username: input.authUsername?.trim() || currentAuth.username,
    externalUserHeaders:
      input.externalUserHeaders === undefined
        ? currentAuth.externalUserHeaders
        : cleanExternalHeaders(input.externalUserHeaders),
    trustedProxies:
      input.trustedProxies === undefined
        ? currentAuth.trustedProxies
        : trustedProxies(input.trustedProxies)
  };

  if (options.passwordHash) {
    nextAuth.passwordHash = options.passwordHash;
  }

  // Invalidate existing sessions whenever the identity or credentials change.
  if (
    options.passwordHash ||
    nextAuth.username !== currentAuth.username ||
    nextAuth.mode !== currentAuth.mode
  ) {
    nextAuth.sessionVersion = currentAuth.sessionVersion + 1;
  }

  const next = {
    ...current,
    plexUrl: input.plexUrl?.trim() || current.plexUrl || "",
    plexToken:
      input.plexToken === undefined
        ? current.plexToken || ""
        : input.plexToken.trim(),
    allowDeletes:
      input.allowDeletes === undefined
        ? Boolean(current.allowDeletes)
        : Boolean(input.allowDeletes),
    scanPageSize: Number(input.scanPageSize || current.scanPageSize || 200),
    selectionMode:
      input.selectionMode === undefined
        ? selectionMode(current.selectionMode)
        : selectionMode(input.selectionMode),
    keepPreferences:
      input.keepPreferences === undefined
        ? keepPreferences(current.keepPreferences || DEFAULT_KEEP_PREFERENCES)
        : keepPreferences(input.keepPreferences),
    subtitlePreferences:
      input.subtitlePreferences === undefined
        ? subtitlePreferences(current.subtitlePreferences || DEFAULT_SUBTITLE_PREFERENCES)
        : subtitlePreferences(input.subtitlePreferences),
    scanSchedules:
      input.scanSchedules === undefined
        ? scanSchedules(current.scanSchedules || DEFAULT_SCAN_SCHEDULES)
        : scanSchedules(
            input.scanSchedules,
            scanSchedules(current.scanSchedules || DEFAULT_SCAN_SCHEDULES)
          ),
    auth: nextAuth,
    sessionSecret:
      current.sessionSecret || process.env.SESSION_SECRET || processSessionSecret
  };

  await writeStoredConfig(next);
  trustedProxyCheck = compileTrustedProxies(nextAuth.trustedProxies);
  return next;
}

export function markScheduledScanRun(kind, startedAt = new Date().toISOString()) {
  return withConfigLock(() => markScheduledScanRunUnlocked(kind, startedAt));
}

async function markScheduledScanRunUnlocked(kind, startedAt) {
  const current = await readStoredConfig();
  const schedules = scanSchedules(current.scanSchedules || DEFAULT_SCAN_SCHEDULES);
  if (!["media", "subtitles"].includes(kind)) return scanSchedules(schedules);

  schedules[kind] = {
    ...schedules[kind],
    lastRunAt: startedAt
  };

  await writeStoredConfig({
    ...current,
    scanSchedules: schedules
  });
  return schedules;
}

export function setGroupIgnored(groupId, ignored, title = "") {
  return withConfigLock(async () => {
    const id = String(groupId || "");
    if (!isValidGroupId(id)) {
      const error = new Error("Unknown duplicate group.");
      error.status = 400;
      throw error;
    }
    const current = await readStoredConfig();
    const groups = ignoredGroups(current.ignoredGroups);
    if (ignored) {
      groups[id] = { title: String(title || "").slice(0, 300), ignoredAt: new Date().toISOString() };
    } else {
      delete groups[id];
    }
    await writeStoredConfig({ ...current, ignoredGroups: groups });
    return groups;
  });
}

export function publicConfig(config) {
  return {
    plexUrl: config.plexUrl,
    hasToken: Boolean(config.plexToken),
    allowDeletes: Boolean(config.allowDeletes),
    scanPageSize: config.scanPageSize,
    selectionMode: config.selectionMode,
    keepPreferences: config.keepPreferences,
    subtitlePreferences: config.subtitlePreferences,
    scanSchedules: config.scanSchedules,
    ignoredGroups: config.ignoredGroups || {},
    serverTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
    auth: {
      mode: config.auth.mode,
      username: config.auth.username,
      externalUserHeaders: config.auth.externalUserHeaders,
      trustedProxies: config.auth.trustedProxies,
      defaultPassword: !config.auth.passwordHash
    }
  };
}
