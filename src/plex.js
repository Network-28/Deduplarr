import { XMLParser } from "fast-xml-parser";
import { isUnknownLanguage, languagesMatch } from "./language.js";
import { scoreMedia } from "./scoring.js";

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "",
  parseAttributeValue: true
});

const PLEX_HEADERS = {
  Accept: "application/json",
  "X-Plex-Product": "Deduplarr",
  "X-Plex-Version": "0.3.1",
  "X-Plex-Client-Identifier": "deduplarr-local",
  "X-Plex-Platform": "Docker",
  "X-Plex-Device": "Deduplarr"
};

function asArray(value) {
  if (value == null) return [];
  return Array.isArray(value) ? value : [value];
}

function number(value, fallback = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function text(value, fallback = "") {
  return value == null ? fallback : String(value);
}

function extensionFromPath(filePath) {
  const basename = text(filePath).split(/[\\/]/).pop() || "";
  const dot = basename.lastIndexOf(".");
  return dot >= 0 ? basename.slice(dot + 1).toLowerCase() : "";
}

function fileNameFromPath(filePath) {
  return text(filePath).split(/[\\/]/).pop() || text(filePath);
}

function booleanValue(value) {
  if (value === true || value === 1) return true;
  return ["1", "true", "yes"].includes(text(value).trim().toLowerCase());
}

function cleanExtension(value, fallback = "") {
  const aliases = {
    subrip: "srt",
    webvtt: "vtt"
  };
  const cleaned = text(value)
    .trim()
    .replace(/^\./, "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
  return aliases[cleaned] || cleaned || fallback;
}

function streamIdFromKey(stream) {
  const key = text(stream?.key);
  const match = key.match(/\/library\/streams\/([^/?#]+)/i);
  if (!match) return "";
  return decodeURIComponent(match[1]).replace(/\.[a-z0-9]+$/i, "");
}

function streamDeletePath(streamKey) {
  const key = text(streamKey).trim();
  if (!key) return "";

  try {
    const url = new URL(key, "http://plex.local");
    return url.pathname.startsWith("/library/streams/") ? url.pathname : "";
  } catch {
    return key.startsWith("/library/streams/") ? key.split(/[?#]/)[0] : "";
  }
}

function subtitleDeleteTargets(streamId, extension, streamKey) {
  const targets = [];
  const addTarget = (target) => {
    if (target && !targets.includes(target)) targets.push(target);
  };
  const id = text(streamId).trim().replace(/\.[a-z0-9]+$/i, "");
  const ext = cleanExtension(extension, "srt");

  addTarget(streamDeletePath(streamKey));
  if (id) {
    addTarget(`/library/streams/${encodeURIComponent(id)}.${encodeURIComponent(ext)}`);
    addTarget(`/library/streams/${encodeURIComponent(id)}`);
  }
  return targets;
}

function subtitleExtension(stream) {
  const keyExtension = extensionFromPath(text(stream?.key).split(/[?#]/)[0]);
  return cleanExtension(
    keyExtension ||
      stream?.format ||
      stream?.codec ||
      stream?.container ||
      stream?.ext,
    "srt"
  );
}

function subtitleSource(stream) {
  const fields = [
    stream?.source,
    stream?.sourceTitle,
    stream?.providerTitle,
    stream?.displayTitle,
    stream?.extendedDisplayTitle,
    stream?.title
  ]
    .map((value) => text(value).toLowerCase())
    .filter(Boolean);
  const combined = fields.join(" ");

  if (combined.includes("embedded")) return "Embedded";
  if (combined.includes("sidecar") || combined.includes("external")) return "Sidecar";
  if (combined.includes("download")) return "Downloaded";
  if (text(stream?.key).includes("/library/streams/")) return "Sidecar";
  return "Embedded";
}

function isSidecarSubtitle(stream) {
  return (
    number(stream?.streamType || stream?.type) === 3 &&
    subtitleSource(stream) === "Sidecar" &&
    text(stream?.key).includes("/library/streams/")
  );
}

// Placeholder codes such as "und", "zxx" and "mul" collapse to "unknown" so
// they group with untagged sidecars instead of forming their own group.
function normalizeLanguageCode(stream) {
  const known = [stream?.languageCode, stream?.languageTag, stream?.language]
    .map((value) => text(value).trim().toLowerCase())
    .find((value) => value && !isUnknownLanguage([value]));
  return known || "unknown";
}

function subtitleLanguageLabel(stream) {
  return text(stream?.language || stream?.languageCode || stream?.languageTag, "Unknown");
}

function subtitleVariantLabel(record) {
  return [
    record.language,
    record.forced ? "Forced" : "",
    record.hearingImpaired ? "SDH/CC" : ""
  ]
    .filter(Boolean)
    .join(" ");
}

function normalizedPreferenceList(value) {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => text(item).trim().replace(/^\./, "").toLowerCase())
    .filter(Boolean);
}

function subtitleFlagValues(record) {
  const flags = [];
  if (record.selected) flags.push("selected");
  if (record.default) flags.push("default");
  if (record.forced) flags.push("forced");
  if (record.hearingImpaired) flags.push("sdh", "cc", "hearingimpaired");
  else flags.push("standard");
  if (record.canAutoSync) flags.push("autosync", "auto-sync");
  return flags;
}

function subtitlePreferenceMatches(record, preferences = {}) {
  const reasons = [];
  const languages = normalizedPreferenceList(preferences.languages);
  const formats = normalizedPreferenceList(preferences.formats);
  const flags = normalizedPreferenceList(preferences.flags);
  const languageValues = subtitleLanguageValues(record);
  const formatValues = [record.extension, record.codec, record.format]
    .map((value) => cleanExtension(value))
    .filter(Boolean);
  const flagValues = subtitleFlagValues(record);

  for (const preference of languages) {
    if (languagesMatch(preference, languageValues)) {
      reasons.push(`Preferred ${record.language || preference.toUpperCase()}`);
      break;
    }
  }

  for (const preference of formats) {
    if (formatValues.includes(cleanExtension(preference))) {
      reasons.push(`Preferred ${preference.toUpperCase()}`);
      break;
    }
  }

  for (const preference of flags) {
    if (flagValues.includes(preference)) {
      reasons.push(`Preferred ${preference.replace(/-/g, " ")}`);
      break;
    }
  }

  return reasons;
}

function subtitleLanguageValues(record) {
  return [record.languageCode, record.language, record.languageTag]
    .map((value) => text(value).trim())
    .filter(Boolean);
}

function subtitleLanguageMatchesPreferences(record, preferences = {}) {
  const languages = normalizedPreferenceList(preferences.languages);
  const languageValues = subtitleLanguageValues(record);
  return languages.some((preference) => languagesMatch(preference, languageValues));
}

function shouldDeleteAllSubtitleGroup(records, preferences = {}) {
  const languages = normalizedPreferenceList(preferences.languages);
  if (!preferences.deleteNonPreferredLanguages || !languages.length) return false;
  // Untagged sidecars (plain movie.srt) are often the primary subtitle, so an
  // unknown language is never treated as non-preferred.
  if (records.some((record) => isUnknownLanguage(subtitleLanguageValues(record)))) {
    return false;
  }
  return records.every((record) => !subtitleLanguageMatchesPreferences(record, preferences));
}

function normalizeBaseUrl(input) {
  const trimmed = text(input).trim();
  if (!trimmed) throw new Error("Plex URL is required.");
  const withProtocol = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  return withProtocol.replace(/\/+$/, "");
}

function metadataList(container) {
  return asArray(container?.Metadata);
}

function directoryList(container) {
  return asArray(container?.Directory);
}

function activityLibrarySectionId(activity) {
  const context = activity?.context || activity?.Context || {};
  return text(
    activity?.librarySectionId ||
      context.librarySectionID ||
      context.librarySectionId ||
      context.librarySectionKey ||
      context.sectionID ||
      context.sectionId
  );
}

export function isLibraryScanActivity(activity) {
  const type = text(activity?.type).toLowerCase();
  return type.includes("library") && (
    type.includes("update") ||
    type.includes("refresh") ||
    type.includes("scan")
  );
}

export function findLibraryActivity(activities, library) {
  const libraryKey = text(library?.key || library).trim();
  const libraryTitle = text(library?.title).trim().toLowerCase();
  const candidates = asArray(activities);
  const bySection = candidates.filter(
    (activity) => activityLibrarySectionId(activity) === libraryKey
  );

  return (
    bySection.find(isLibraryScanActivity) ||
    candidates.find((activity) => {
      if (!libraryTitle || !isLibraryScanActivity(activity)) return false;
      return [activity?.title, activity?.subtitle]
        .map((value) => text(value).trim().toLowerCase())
        .includes(libraryTitle);
    }) ||
    null
  );
}

function streamGroups(part) {
  const streams = asArray(part?.Stream);
  return {
    video: streams.find((stream) => number(stream.streamType || stream.type) === 1) || {},
    audio: streams.filter((stream) => number(stream.streamType || stream.type) === 2),
    subtitles: streams.filter((stream) => number(stream.streamType || stream.type) === 3)
  };
}

function groupTitle(item) {
  if (item.type === "episode") {
    const show = item.grandparentTitle || "Unknown Show";
    const season = String(number(item.parentIndex)).padStart(2, "0");
    const episode = String(number(item.index)).padStart(2, "0");
    return `${show} - S${season}E${episode} - ${item.title || "Untitled"}`;
  }

  return item.title || "Untitled";
}

function groupSubtitle(item) {
  const parts = [];
  if (item.year) parts.push(item.year);
  if (item.type) parts.push(item.type);
  if (item.originallyAvailableAt) parts.push(item.originallyAvailableAt);
  return parts.join(" | ");
}

function bestAudioStream(audioStreams) {
  return [...audioStreams].sort((a, b) => {
    const channels = number(b.channels) - number(a.channels);
    if (channels !== 0) return channels;
    return number(b.bitrate) - number(a.bitrate);
  })[0] || {};
}

function flattenVersions(item, library, keepPreferences = {}) {
  const mediaItems = asArray(item.Media);
  const records = [];

  mediaItems.forEach((media, mediaIndex) => {
    const parts = asArray(media.Part);

    parts.forEach((part, partIndex) => {
      const streams = streamGroups(part);
      const audio = bestAudioStream(streams.audio);
      const extension = extensionFromPath(part.file) || text(part.container || media.container);
      const record = {
        id: [
          item.ratingKey,
          media.id || mediaIndex,
          part.id || partIndex
        ].join(":"),
        libraryKey: text(library.key),
        libraryTitle: library.title,
        type: item.type,
        ratingKey: text(item.ratingKey),
        metadataKey: item.key || `/library/metadata/${item.ratingKey}`,
        mediaId: text(media.id || ""),
        mediaIndex,
        partId: text(part.id || ""),
        partIndex,
        partKey: text(part.key || ""),
        title: groupTitle(item),
        subtitle: groupSubtitle(item),
        file: text(part.file),
        fileName: fileNameFromPath(part.file),
        extension,
        container: text(part.container || media.container || extension),
        size: number(part.size),
        duration: number(part.duration || media.duration || item.duration),
        bitrate: number(media.bitrate || part.bitrate),
        width: number(media.width || streams.video.width),
        height: number(media.height || streams.video.height),
        videoCodec: text(media.videoCodec || streams.video.codec),
        videoResolution: text(media.videoResolution || ""),
        videoProfile: text(part.videoProfile || media.videoProfile || streams.video.profile),
        audioCodec: text(media.audioCodec || audio.codec),
        audioChannels: number(media.audioChannels || audio.channels),
        audioProfile: text(part.audioProfile || media.audioProfile || audio.profile),
        optimizedForStreaming: Boolean(
          part.optimizedForStreaming || media.optimizedForStreaming
        ),
        exists: part.exists === undefined ? undefined : Boolean(part.exists),
        accessible: part.accessible === undefined ? undefined : Boolean(part.accessible),
        video: streams.video,
        audioStreams: streams.audio,
        subtitleStreams: streams.subtitles
      };

      record.score = scoreMedia(record, keepPreferences);
      records.push(record);
    });
  });

  return records.sort((a, b) => b.score.preferenceRank - a.score.preferenceRank);
}

// Runtimes further apart than this are probably different cuts (theatrical,
// director's, extended) rather than copies of the same thing.
export const RUNTIME_DIFFERENCE_LIMIT = 0.05;

function versionDuration(media) {
  const own = number(media.duration);
  if (own) return own;
  return asArray(media.Part).reduce((sum, part) => sum + number(part.duration), 0);
}

function streamLanguageLabel(stream) {
  return text(stream.language || stream.languageCode || stream.languageTag);
}

function streamLanguageValues(stream) {
  return [stream.languageCode, stream.languageTag, stream.language].filter(Boolean);
}

// Reasons a group should be checked by a person instead of being cleaned up by
// auto mode. Files are sorted so files[0] is the suggested keeper.
export function reviewReasons(item, files, preferences = {}) {
  const reasons = [];

  const durations = asArray(item.Media).map(versionDuration).filter((value) => value > 0);
  if (durations.length > 1) {
    const longest = Math.max(...durations);
    const shortest = Math.min(...durations);
    if ((longest - shortest) / longest > RUNTIME_DIFFERENCE_LIMIT) {
      const minutes = Math.round((longest - shortest) / 60000);
      reasons.push(
        `Runtimes differ by ${minutes} min, so these may be different cuts (theatrical, extended, director's)`
      );
    }
  }

  const keeper = files[0];
  if (keeper) {
    const keeperVersion = keeper.mediaId || keeper.mediaIndex;
    const sameVersion = (file) => (file.mediaId || file.mediaIndex) === keeperVersion;
    const keeperValues = files
      .filter(sameVersion)
      .flatMap((file) => file.audioStreams || [])
      .flatMap(streamLanguageValues);
    const preferred = Array.isArray(preferences.audioLanguages)
      ? preferences.audioLanguages.filter(Boolean)
      : [];

    if (!isUnknownLanguage(keeperValues)) {
      const missing = new Map();
      for (const file of files) {
        if (sameVersion(file)) continue;
        for (const stream of file.audioStreams || []) {
          const values = streamLanguageValues(stream);
          if (isUnknownLanguage(values)) continue;
          if (values.some((value) => languagesMatch(value, keeperValues))) continue;
          if (preferred.length && !preferred.some((language) => languagesMatch(language, values))) {
            continue;
          }
          const label = streamLanguageLabel(stream);
          missing.set(label.toLowerCase(), label);
        }
      }
      if (missing.size) {
        reasons.push(
          `The suggested keeper has no ${[...missing.values()].join(", ")} audio, which another version has`
        );
      }
    }
  }

  return reasons;
}

function duplicateReason(item) {
  return `${asArray(item.Media).length} media versions`;
}

// Bytes freed by deleting every version except the suggested keeper. Parts of
// the keeper's own media version are not reclaimable.
export function groupReclaimableBytes(group) {
  const keeper = group.files.find((file) => file.id === group.bestFileId);
  const keeperMedia = keeper ? keeper.mediaId || keeper.mediaIndex : null;
  return group.files.reduce((sum, file) => {
    if (keeper && (file.mediaId || file.mediaIndex) === keeperMedia) return sum;
    return sum + number(file.size);
  }, 0);
}

function subtitleScore(record, preferences = {}) {
  const reasons = [];
  let value = 0;

  if (record.selected) {
    value += 40;
    reasons.push("Selected in Plex");
  }
  if (record.default) {
    value += 25;
    reasons.push("Default");
  }
  if (record.extension === "srt") {
    value += 10;
    reasons.push("SRT");
  } else if (record.extension === "vtt") {
    value += 8;
    reasons.push("VTT");
  } else if (record.extension) {
    value += 4;
    reasons.push(record.extension.toUpperCase());
  }
  if (record.streamTitle && !/unknown/i.test(record.streamTitle)) {
    value += 5;
    reasons.push("Named");
  }
  if (record.canAutoSync) {
    value += 2;
    reasons.push("Can auto-sync");
  }

  const preferenceReasons = subtitlePreferenceMatches(record, preferences);
  reasons.push(...preferenceReasons);
  const preferenceValue = preferenceReasons.length;

  return {
    value,
    preferenceValue,
    preferenceRank: preferenceValue * 1000 + value,
    preferenceReasons,
    reasons: reasons.length ? reasons : ["Sidecar subtitle"]
  };
}

function subtitleGroupingKey(record) {
  return [
    record.ratingKey,
    record.mediaId || record.mediaIndex,
    record.partId || record.partIndex,
    record.languageCode,
    record.forced ? "forced" : "full",
    record.hearingImpaired ? "sdh" : "standard"
  ].join(":");
}

function subtitleReason(records) {
  const sample = records[0] || {};
  return `${records.length} ${subtitleVariantLabel(sample).toLowerCase()} sidecars`;
}

function subtitleGroupId(sample) {
  return `${sample.libraryKey}:${sample.ratingKey}:${sample.mediaId || sample.mediaIndex}:${sample.partId || sample.partIndex}:${sample.languageCode}:${sample.forced ? "forced" : "full"}:${sample.hearingImpaired ? "sdh" : "standard"}`;
}

function flattenSidecarSubtitles(item, library, subtitlePreferences = {}) {
  const mediaItems = asArray(item.Media);
  const records = [];
  let ignoredNonSidecar = 0;
  let scannedSubtitles = 0;

  mediaItems.forEach((media, mediaIndex) => {
    const parts = asArray(media.Part);

    parts.forEach((part, partIndex) => {
      const streams = streamGroups(part).subtitles;
      scannedSubtitles += streams.length;

      streams.forEach((stream, streamIndex) => {
        if (!isSidecarSubtitle(stream)) {
          ignoredNonSidecar += 1;
          return;
        }

        const streamId = text(streamIdFromKey(stream) || stream.id || "");
        const extension = subtitleExtension(stream);
        const record = {
          id: [
            item.ratingKey,
            media.id || mediaIndex,
            part.id || partIndex,
            streamId || streamIndex
          ].join(":"),
          streamId,
          streamKey: text(stream.key),
          libraryKey: text(library.key),
          libraryTitle: library.title,
          type: item.type,
          ratingKey: text(item.ratingKey),
          metadataKey: item.key || `/library/metadata/${item.ratingKey}`,
          mediaId: text(media.id || ""),
          mediaIndex,
          partId: text(part.id || ""),
          partIndex,
          partKey: text(part.key || ""),
          partFile: text(part.file),
          partFileName: fileNameFromPath(part.file),
          title: groupTitle(item),
          subtitle: groupSubtitle(item),
          streamTitle: text(stream.title || stream.displayTitle || stream.extendedDisplayTitle),
          displayTitle: text(stream.displayTitle || stream.extendedDisplayTitle || stream.title),
          language: subtitleLanguageLabel(stream),
          languageCode: normalizeLanguageCode(stream),
          languageTag: text(stream.languageTag || ""),
          extension,
          codec: cleanExtension(stream.codec || stream.format || extension, extension),
          format: cleanExtension(stream.format || stream.codec || extension, extension),
          source: subtitleSource(stream),
          sidecarPath: text(stream.file || stream.path || stream.location),
          forced: booleanValue(stream.forced),
          hearingImpaired: booleanValue(stream.hearingImpaired || stream.sdh || stream.cc),
          default: booleanValue(stream.default),
          selected: booleanValue(stream.selected),
          canAutoSync: booleanValue(stream.canAutoSync),
          index: number(stream.index, streamIndex)
        };

        record.score = subtitleScore(record, subtitlePreferences);
        records.push(record);
      });
    });
  });

  return {
    records: records.sort((a, b) => b.score.preferenceRank - a.score.preferenceRank),
    scannedSubtitles,
    ignoredNonSidecar
  };
}

function deleteGuardError(message, target) {
  const error = new Error(message);
  error.status = 409;
  error.target = target;
  return error;
}

async function mapLimit(items, limit, mapper) {
  const results = [];
  let index = 0;

  async function worker() {
    while (index < items.length) {
      const current = index;
      index += 1;
      results[current] = await mapper(items[current], current);
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, () => worker())
  );
  return results;
}

export class PlexClient {
  constructor(config) {
    this.baseUrl = normalizeBaseUrl(config.plexUrl);
    this.token = config.plexToken;
    this.pageSize = Math.max(25, Math.min(Number(config.scanPageSize || 200), 1000));
    this.keepPreferences = config.keepPreferences || {};
    this.subtitlePreferences = config.subtitlePreferences || {};
    if (!this.token) throw new Error("Plex token is required.");
  }

  buildUrl(path, params = {}) {
    const url = new URL(path, this.baseUrl);
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null && value !== "") {
        url.searchParams.set(key, String(value));
      }
    }
    url.searchParams.set("X-Plex-Token", this.token);
    return url;
  }

  async requestWithResponse(path, params = {}, options = {}) {
    const response = await fetch(this.buildUrl(path, params), {
      method: options.method || "GET",
      headers: {
        ...PLEX_HEADERS,
        "X-Plex-Token": this.token,
        ...(options.headers || {})
      }
    });
    const body = await response.text();

    if (!response.ok) {
      const error = new Error(
        `Plex API ${response.status} ${response.statusText}: ${body.slice(0, 300)}`
      );
      error.status = response.status;
      error.responseStatusText = response.statusText;
      error.responseBody = body.slice(0, 1000);
      error.target = path;
      throw error;
    }

    if (!body) return { data: {}, response };

    try {
      return { data: JSON.parse(body), response };
    } catch {
      return { data: parser.parse(body), response };
    }
  }

  async request(path, params = {}, options = {}) {
    const { data } = await this.requestWithResponse(path, params, options);
    return data;
  }

  async serverInfo() {
    const data = await this.request("/");
    const container = data.MediaContainer || data;
    return {
      friendlyName: container.friendlyName || container.serverName || "Plex Media Server",
      machineIdentifier: container.machineIdentifier || "",
      version: container.version || "",
      platform: container.platform || "",
      platformVersion: container.platformVersion || ""
    };
  }

  async libraries() {
    const data = await this.request("/library/sections");
    const container = data.MediaContainer || data;
    return directoryList(container).map((directory) => ({
      key: text(directory.key),
      title: text(directory.title),
      type: text(directory.type),
      agent: text(directory.agent),
      scanner: text(directory.scanner),
      refreshing: booleanValue(directory.refreshing),
      uuid: text(directory.uuid),
      scannedAt: number(directory.scannedAt),
      locations: asArray(directory.Location).map((location) => text(location.path))
    }));
  }

  async activities() {
    const data = await this.request("/activities");
    const container = data.MediaContainer || data;
    return asArray(container.Activity).map((activity) => ({
      uuid: text(activity.uuid),
      type: text(activity.type),
      cancellable: booleanValue(activity.cancellable),
      title: text(activity.title),
      subtitle: text(activity.subtitle),
      progress: number(activity.progress, -1),
      context: activity.Context || activity.context || {},
      librarySectionId: activityLibrarySectionId(activity)
    }));
  }

  async refreshLibrary(library) {
    const libraryKey = text(library?.key).trim();
    if (!libraryKey) throw new Error("Plex library key is required.");

    const { response } = await this.requestWithResponse(
      `/library/sections/${encodeURIComponent(libraryKey)}/refresh`,
      {},
      { method: "POST" }
    );

    return {
      libraryKey,
      libraryTitle: text(library?.title, `Library ${libraryKey}`),
      activityId: text(response.headers.get("X-Plex-Activity"))
    };
  }

  async listSectionItems(library, onlyDuplicates = true, onPage = () => {}) {
    const type =
      library.type === "movie" ? 1 : library.type === "show" ? 4 : undefined;
    const items = [];
    let start = 0;
    let total = Infinity;

    while (start < total) {
      const params = {
        "X-Plex-Container-Start": start,
        "X-Plex-Container-Size": this.pageSize,
        includeGuids: 1,
        includeAdvanced: 1,
        includeMeta: 1,
        checkFiles: 1,
        ...(type ? { type } : {}),
        ...(onlyDuplicates ? { duplicate: 1 } : {})
      };

      const data = await this.request(`/library/sections/${library.key}/all`, params);
      const container = data.MediaContainer || data;
      const page = metadataList(container);
      items.push(...page);

      const size = number(container.size, page.length);
      // Without totalSize, keep paging until Plex returns a short page.
      if (container.totalSize !== undefined) {
        total = number(container.totalSize, start + size);
      } else {
        total = size < this.pageSize ? start + size : Infinity;
      }
      onPage({
        loaded: items.length,
        total,
        library
      });
      if (size === 0) break;
      start += size;
    }

    return items;
  }

  async itemDetails(ratingKey) {
    const data = await this.request(`/library/metadata/${encodeURIComponent(ratingKey)}`, {
      includeGuids: 1,
      includeAdvanced: 1,
      checkFiles: 1
    });
    const container = data.MediaContainer || data;
    return metadataList(container)[0] || null;
  }

  async duplicates(libraryKeys = [], options = {}) {
    const onProgress =
      typeof options.onProgress === "function" ? options.onProgress : () => {};
    const libraries = await this.libraries();
    const selected = libraries.filter((library) => {
      const supported = ["movie", "show", "video"].includes(library.type);
      const requested =
        libraryKeys.length === 0 || libraryKeys.includes(String(library.key));
      return supported && requested;
    });

    const allGroups = [];
    const errors = [];
    const totalLibraries = Math.max(selected.length, 1);
    onProgress({
      progress: selected.length ? 5 : 100,
      message: selected.length
        ? `Found ${selected.length} supported libraries`
        : "No supported libraries selected"
    });

    for (const [libraryIndex, library] of selected.entries()) {
      let items = [];
      const libraryBase = 5 + (libraryIndex / totalLibraries) * 90;
      const librarySpan = 90 / totalLibraries;
      const progressAt = (fraction) =>
        Math.round(libraryBase + librarySpan * Math.max(0, Math.min(1, fraction)));

      onProgress({
        progress: progressAt(0.05),
        message: `Reading ${library.title}`
      });

      try {
        items = await this.listSectionItems(library, true, ({ loaded, total }) => {
          const fraction = total ? Math.min(loaded / total, 1) : 0.2;
          onProgress({
            progress: progressAt(0.05 + fraction * 0.25),
            message: `Reading ${library.title}: ${loaded}/${total || "?"} items`
          });
        });
      } catch {
        try {
          items = await this.listSectionItems(library, false, ({ loaded, total }) => {
            const fraction = total ? Math.min(loaded / total, 1) : 0.2;
            onProgress({
              progress: progressAt(0.05 + fraction * 0.25),
              message: `Reading ${library.title}: ${loaded}/${total || "?"} items`
            });
          });
        } catch (fallbackError) {
          errors.push({
            library: library.title,
            message: fallbackError.message
          });
          continue;
        }
      }

      let detailedCount = 0;
      const detailFailures = [];
      onProgress({
        progress: progressAt(0.35),
        message: `Inspecting ${items.length} duplicate candidates in ${library.title}`
      });
      const detailed = await mapLimit(items, 5, async (item) => {
        try {
          if (!item.ratingKey) return item;
          return (await this.itemDetails(item.ratingKey)) || item;
        } catch (error) {
          detailFailures.push(`${groupTitle(item)}: ${error.message}`);
          return item;
        } finally {
          detailedCount += 1;
          const detailFraction = items.length ? detailedCount / items.length : 1;
          onProgress({
            progress: progressAt(0.35 + detailFraction * 0.45),
            message: `Inspecting ${library.title}: ${detailedCount}/${items.length} items`
          });
        }
      });
      if (detailFailures.length) {
        errors.push({
          library: library.title,
          message: `${detailFailures.length} of ${items.length} items could not be inspected and may be missing from results (first: ${detailFailures[0]})`
        });
      }

      onProgress({
        progress: progressAt(0.84),
        message: `Scoring duplicates in ${library.title}`
      });
      for (const item of detailed) {
        // Only multiple media versions are duplicates. Several parts of one
        // version (cd1/cd2) are a single copy, and deleting "the other part"
        // would delete that whole version.
        if (asArray(item.Media).length < 2) continue;
        const files = flattenVersions(item, library, this.keepPreferences);

        allGroups.push({
          id: `${library.key}:${item.ratingKey}`,
          ratingKey: text(item.ratingKey),
          libraryKey: text(library.key),
          libraryTitle: library.title,
          type: item.type,
          title: groupTitle(item),
          subtitle: groupSubtitle(item),
          thumb: item.thumb || item.grandparentThumb || "",
          art: item.art || item.grandparentArt || "",
          year: item.year || "",
          duration: number(item.duration),
          reason: duplicateReason(item),
          reviewReasons: reviewReasons(item, files, this.keepPreferences),
          bestFileId: files[0]?.id || "",
          suggestedFileId: files[0]?.id || "",
          files
        });
      }

      onProgress({
        progress: progressAt(1),
        message: `Finished ${library.title}`
      });
    }

    const files = allGroups.flatMap((group) => group.files);
    onProgress({
      progress: 100,
      message: `Scan complete: ${allGroups.length} duplicate groups`
    });
    return {
      groups: allGroups.sort((a, b) => a.title.localeCompare(b.title)),
      stats: {
        libraries: selected.length,
        groups: allGroups.length,
        files: files.length,
        reclaimableBytes: allGroups.reduce(
          (sum, group) => sum + groupReclaimableBytes(group),
          0
        )
      },
      errors
    };
  }

  async subtitleDuplicates(libraryKeys = [], options = {}) {
    const onProgress =
      typeof options.onProgress === "function" ? options.onProgress : () => {};
    const libraries = await this.libraries();
    const selected = libraries.filter((library) => {
      const supported = ["movie", "show", "video"].includes(library.type);
      const requested =
        libraryKeys.length === 0 || libraryKeys.includes(String(library.key));
      return supported && requested;
    });

    const allGroups = [];
    const errors = [];
    let totalItems = 0;
    let totalSubtitleStreams = 0;
    let totalSidecars = 0;
    let ignoredNonSidecar = 0;
    const totalLibraries = Math.max(selected.length, 1);

    onProgress({
      progress: selected.length ? 5 : 100,
      message: selected.length
        ? `Found ${selected.length} supported libraries`
        : "No supported libraries selected"
    });

    for (const [libraryIndex, library] of selected.entries()) {
      let items = [];
      const libraryBase = 5 + (libraryIndex / totalLibraries) * 90;
      const librarySpan = 90 / totalLibraries;
      const progressAt = (fraction) =>
        Math.round(libraryBase + librarySpan * Math.max(0, Math.min(1, fraction)));

      onProgress({
        progress: progressAt(0.05),
        message: `Reading subtitles in ${library.title}`
      });

      try {
        items = await this.listSectionItems(library, false, ({ loaded, total }) => {
          const fraction = total ? Math.min(loaded / total, 1) : 0.2;
          onProgress({
            progress: progressAt(0.05 + fraction * 0.25),
            message: `Reading ${library.title}: ${loaded}/${total || "?"} items`
          });
        });
      } catch (error) {
        errors.push({
          library: library.title,
          message: error.message
        });
        continue;
      }

      totalItems += items.length;
      let detailedCount = 0;
      const detailFailures = [];
      onProgress({
        progress: progressAt(0.35),
        message: `Inspecting ${items.length} items in ${library.title}`
      });
      const detailed = await mapLimit(items, 5, async (item) => {
        try {
          if (!item.ratingKey) return item;
          return (await this.itemDetails(item.ratingKey)) || item;
        } catch (error) {
          detailFailures.push(`${groupTitle(item)}: ${error.message}`);
          return item;
        } finally {
          detailedCount += 1;
          const detailFraction = items.length ? detailedCount / items.length : 1;
          onProgress({
            progress: progressAt(0.35 + detailFraction * 0.45),
            message: `Inspecting ${library.title}: ${detailedCount}/${items.length} items`
          });
        }
      });
      if (detailFailures.length) {
        errors.push({
          library: library.title,
          message: `${detailFailures.length} of ${items.length} items could not be inspected and may be missing from results (first: ${detailFailures[0]})`
        });
      }

      onProgress({
        progress: progressAt(0.84),
        message: `Grouping subtitle sidecars in ${library.title}`
      });

      for (const item of detailed) {
        const { records, scannedSubtitles, ignoredNonSidecar: ignored } =
          flattenSidecarSubtitles(item, library, this.subtitlePreferences);
        totalSubtitleStreams += scannedSubtitles;
        totalSidecars += records.length;
        ignoredNonSidecar += ignored;

        const grouped = new Map();
        for (const record of records) {
          const key = subtitleGroupingKey(record);
          if (!grouped.has(key)) grouped.set(key, []);
          grouped.get(key).push(record);
        }

        for (const recordsInGroup of grouped.values()) {
          const deleteAll = shouldDeleteAllSubtitleGroup(
            recordsInGroup,
            this.subtitlePreferences
          );
          if (recordsInGroup.length < 2 && !deleteAll) continue;
          const sample = recordsInGroup[0];
          allGroups.push({
            id: subtitleGroupId(sample),
            ratingKey: sample.ratingKey,
            libraryKey: sample.libraryKey,
            libraryTitle: sample.libraryTitle,
            type: sample.type,
            title: sample.title,
            subtitle: sample.subtitle,
            partFile: sample.partFile,
            partFileName: sample.partFileName,
            language: sample.language,
            languageCode: sample.languageCode,
            forced: sample.forced,
            hearingImpaired: sample.hearingImpaired,
            deleteAll,
            reason: deleteAll ? "non-preferred language" : subtitleReason(recordsInGroup),
            suggestedSubtitleId: deleteAll ? "" : recordsInGroup[0]?.id || "",
            subtitles: recordsInGroup
          });
        }
      }

      onProgress({
        progress: progressAt(1),
        message: `Finished ${library.title}`
      });
    }

    onProgress({
      progress: 100,
      message: `Scan complete: ${allGroups.length} subtitle groups`
    });
    return {
      groups: allGroups.sort((a, b) => a.title.localeCompare(b.title)),
      stats: {
        libraries: selected.length,
        items: totalItems,
        groups: allGroups.length,
        subtitleStreams: totalSubtitleStreams,
        sidecars: totalSidecars,
        duplicateSidecars: allGroups.reduce(
          (sum, group) => sum + Math.max((group.subtitles || []).length - 1, 0),
          0
        ),
        cleanupSidecars: allGroups.reduce(
          (sum, group) =>
            sum +
            (group.deleteAll
              ? (group.subtitles || []).length
              : Math.max((group.subtitles || []).length - 1, 0)),
          0
        ),
        ignoredNonSidecar
      },
      errors
    };
  }

  async deleteMedia(ratingKey, mediaId, { keepMediaId = "" } = {}) {
    const metadataId = text(ratingKey).trim();
    const versionId = text(mediaId).trim();
    if (!metadataId || !versionId) {
      throw new Error("A Plex metadata key and media ID are required for version deletion.");
    }

    const target = `/library/metadata/${encodeURIComponent(metadataId)}/media/${encodeURIComponent(versionId)}`;
    const item = await this.itemDetails(metadataId);
    if (!item) return { deleted: false, alreadyAbsent: true, target };

    // Re-check against Plex's current state so a stale or tampered request
    // can never remove the kept version or the last remaining copy.
    const mediaIds = asArray(item.Media).map((media) => text(media.id));
    const keepId = text(keepMediaId).trim();
    if (!mediaIds.includes(versionId)) return { deleted: false, alreadyAbsent: true, target };
    if (mediaIds.length < 2) {
      throw deleteGuardError(
        "Refusing to delete the only remaining media version of this item.",
        target
      );
    }
    if (keepId && keepId === versionId) {
      throw deleteGuardError("Refusing to delete the media version selected to keep.", target);
    }
    if (keepId && !mediaIds.includes(keepId)) {
      throw deleteGuardError(
        "The media version selected to keep no longer exists in Plex. Rescan before deleting.",
        target
      );
    }

    await this.request(target, {}, { method: "DELETE" });
    const filesOf = (id) =>
      asArray(asArray(item.Media).find((media) => text(media.id) === id)?.Part).map((part) => ({
        file: text(part.file),
        size: number(part.size)
      }));
    return {
      deleted: true,
      target,
      title: groupTitle(item),
      deletedFiles: filesOf(versionId),
      keptFiles: keepId ? filesOf(keepId) : []
    };
  }

  async deleteSubtitleStream(streamId, extension = "srt", streamKey = "", options = {}) {
    const targets = subtitleDeleteTargets(streamId, extension, streamKey);
    if (!targets.length) {
      throw new Error("A Plex subtitle stream ID is required for subtitle deletion.");
    }

    // The first target is the stream's own key. The others are guesses that
    // only matter when Plex no longer knows that key, and Plex answers some of
    // them with 400 rather than 404, so only the first answer is authoritative.
    let firstError;
    for (const [index, target] of targets.entries()) {
      try {
        await this.request(target, {}, { method: "DELETE" });
        return { deleted: true, target };
      } catch (error) {
        if (index === 0) {
          if (error.status !== 404) throw error;
          firstError = error;
        } else if (![400, 404].includes(error.status)) {
          throw error;
        }
      }
    }

    const absent = {
      deleted: false,
      alreadyAbsent: true,
      target: targets.at(-1),
      attemptedTargets: targets
    };

    const ratingKey = text(options.ratingKey).trim();
    if (!ratingKey) return absent;

    // Plex no longer has this stream ID. Check the item's current streams:
    // the sidecar may be gone, or Plex may have re-added it under a new ID.
    const item = await this.itemDetails(ratingKey);
    if (!item) return absent;

    const id = text(streamId).trim().replace(/\.[a-z0-9]+$/i, "");
    const sidecars = asArray(item.Media)
      .flatMap((media) => asArray(media.Part))
      .flatMap((part) => streamGroups(part).subtitles)
      .filter(isSidecarSubtitle);

    if (id && sidecars.some((stream) => text(streamIdFromKey(stream) || stream.id) === id)) {
      throw firstError;
    }

    const sidecarPath = text(options.sidecarPath).trim();
    const moved = sidecarPath
      ? sidecars.find(
          (stream) => text(stream.file || stream.path || stream.location).trim() === sidecarPath
        )
      : null;
    const movedTarget = moved ? streamDeletePath(moved.key) : "";
    if (!movedTarget) return absent;

    await this.request(movedTarget, {}, { method: "DELETE" });
    return { deleted: true, target: movedTarget, previousTarget: targets[0] };
  }
}
