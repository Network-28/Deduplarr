import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { reviewReasons } from "../src/plex.js";
import { scoreMedia } from "../src/scoring.js";

async function useConfigDir(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "deduplarr-review-"));
  const previousConfigDir = process.env.CONFIG_DIR;
  process.env.CONFIG_DIR = directory;
  t.after(async () => {
    if (previousConfigDir === undefined) delete process.env.CONFIG_DIR;
    else process.env.CONFIG_DIR = previousConfigDir;
    await rm(directory, { recursive: true, force: true });
  });
  return directory;
}

const MINUTE = 60 * 1000;

function file(mediaId, languages) {
  return {
    id: `1:${mediaId}:p${mediaId}`,
    mediaId,
    audioStreams: languages.map((language) => ({ languageCode: language }))
  };
}

test("a preferred audio language outranks better quality and other preferences", () => {
  const preferences = { audioLanguages: ["english"], containers: ["mkv"], videoCodecs: ["hevc"] };
  const germanUhd = scoreMedia(
    {
      height: 2160,
      width: 3840,
      bitrate: 20000,
      videoCodec: "hevc",
      container: "mkv",
      audioStreams: [{ codec: "truehd", channels: 8, languageCode: "ger", language: "Deutsch" }]
    },
    preferences
  );
  const englishHd = scoreMedia(
    {
      height: 1080,
      width: 1920,
      bitrate: 8000,
      videoCodec: "h264",
      container: "mp4",
      audioStreams: [{ codec: "aac", channels: 2, languageCode: "eng" }]
    },
    preferences
  );

  assert.ok(germanUhd.value > englishHd.value);
  assert.ok(englishHd.preferenceRank > germanUhd.preferenceRank);
  assert.ok(englishHd.reasons.includes("Preferred ENGLISH audio"));
});

test("versions with runtimes more than 5% apart are flagged as possible different cuts", () => {
  const item = { Media: [{ id: "1", duration: 120 * MINUTE }, { id: "2", duration: 135 * MINUTE }] };
  const reasons = reviewReasons(item, [file("1", ["eng"]), file("2", ["eng"])]);
  assert.equal(reasons.length, 1);
  assert.match(reasons[0], /Runtimes differ by 15 min/);
});

test("small runtime differences and split versions are not flagged", () => {
  const close = { Media: [{ id: "1", duration: 120 * MINUTE }, { id: "2", duration: 123 * MINUTE }] };
  assert.deepEqual(reviewReasons(close, [file("1", ["eng"]), file("2", ["eng"])]), []);

  // A cd1/cd2 version without its own duration counts the sum of its parts.
  const split = {
    Media: [
      { id: "1", duration: 120 * MINUTE },
      { id: "2", Part: [{ duration: 60 * MINUTE }, { duration: 61 * MINUTE }] }
    ]
  };
  assert.deepEqual(reviewReasons(split, [file("1", ["eng"]), file("2", ["eng"])]), []);
});

test("a keeper missing an audio language another version has is flagged", () => {
  const item = { Media: [{ id: "1" }, { id: "2" }] };
  const reasons = reviewReasons(item, [file("1", ["ger"]), file("2", ["eng", "ger"])]);
  assert.equal(reasons.length, 1);
  assert.match(reasons[0], /no eng audio/);
});

test("with preferred audio languages set, only those languages are checked", () => {
  const item = { Media: [{ id: "1" }, { id: "2" }] };
  const files = [file("1", ["eng"]), file("2", ["eng", "fre"])];
  assert.deepEqual(reviewReasons(item, files, { audioLanguages: ["english"] }), []);
  assert.equal(reviewReasons(item, files).length, 1);
});

test("a keeper with no known audio language is not flagged", () => {
  const item = { Media: [{ id: "1" }, { id: "2" }] };
  assert.deepEqual(reviewReasons(item, [file("1", ["und"]), file("2", ["eng"])]), []);
});

test("ignored items are saved, cleaned, and can be removed again", async (t) => {
  const directory = await useConfigDir(t);
  const configModule = await import(`../src/config.js?ignore=${Date.now()}`);

  await configModule.setGroupIgnored("1:123", true, "Movie (2020)");
  let config = await configModule.getRuntimeConfig();
  assert.deepEqual(Object.keys(config.ignoredGroups), ["1:123"]);
  assert.equal(config.ignoredGroups["1:123"].title, "Movie (2020)");
  assert.ok(configModule.publicConfig(config).ignoredGroups["1:123"]);

  // A settings save keeps the ignore list.
  await configModule.saveConfig({ plexUrl: "http://plex.example:32400", plexToken: "token" });
  config = await configModule.getRuntimeConfig();
  assert.ok(config.ignoredGroups["1:123"]);

  await assert.rejects(configModule.setGroupIgnored("../etc", true), /Unknown duplicate group/);

  await configModule.setGroupIgnored("1:123", false);
  config = await configModule.getRuntimeConfig();
  assert.deepEqual(config.ignoredGroups, {});
  const stored = JSON.parse(await readFile(path.join(directory, "config.json"), "utf8"));
  assert.deepEqual(stored.ignoredGroups, {});
});

test("scan results and the deletion log are kept on disk", async (t) => {
  const directory = await useConfigDir(t);
  const store = await import(`../src/store.js?store=${Date.now()}`);

  assert.equal((await store.loadScanResults()).size, 0);
  assert.equal(await store.readDeletionLog(), "");

  const job = { id: "a", kind: "media", status: "completed", result: { groups: [], scannedAt: "x" } };
  await store.saveScanResult(job);
  await store.saveScanResult({ id: "b", kind: "plex", status: "completed", result: {} });
  const loaded = await store.loadScanResults();
  assert.deepEqual([...loaded.keys()], ["media"]);
  assert.deepEqual(loaded.get("media"), job);

  await store.appendDeletionLog({ kind: "media", title: "Movie", files: [{ file: "/m/a.mkv" }] });
  await store.appendDeletionLog({ kind: "subtitle", title: "Movie", files: [{ file: "/m/a.srt" }] });
  const lines = (await readFile(path.join(directory, "deletions.log"), "utf8")).trim().split("\n");
  assert.equal(lines.length, 2);
  const first = JSON.parse(lines[0]);
  assert.equal(first.kind, "media");
  assert.equal(first.files[0].file, "/m/a.mkv");
  assert.ok(Date.parse(first.time));
});

test("deleted versions and sidecars are pruned from saved scan results", async () => {
  const { pruneMediaResult, pruneSubtitleResult } = await import("../src/store.js");
  const media = {
    scannedAt: "x",
    stats: { libraries: 1 },
    groups: [
      {
        ratingKey: "1",
        bestFileId: "a",
        suggestedFileId: "a",
        files: [
          { id: "a", mediaId: "10", size: 5 },
          { id: "b", mediaId: "11", size: 3 },
          { id: "c", mediaId: "12", size: 2 }
        ]
      },
      { ratingKey: "2", bestFileId: "d", files: [{ id: "d", mediaId: "20" }, { id: "e", mediaId: "21" }] }
    ]
  };
  let pruned = pruneMediaResult(media, "1", "11");
  assert.deepEqual(pruned.groups[0].files.map((file) => file.id), ["a", "c"]);
  assert.equal(pruned.stats.reclaimableBytes, 2);
  assert.equal(pruned.stats.libraries, 1);
  pruned = pruneMediaResult(pruned, "2", "21");
  assert.equal(pruned.groups.length, 1);
  assert.equal(pruned.stats.groups, 1);

  const subtitles = {
    stats: {},
    groups: [
      { subtitles: [{ streamId: "1" }, { streamId: "2" }] },
      { deleteAll: true, subtitles: [{ streamId: "3" }, { streamId: "4" }] }
    ]
  };
  let prunedSubs = pruneSubtitleResult(subtitles, "1");
  assert.equal(prunedSubs.groups.length, 1);
  prunedSubs = pruneSubtitleResult(prunedSubs, "3");
  assert.deepEqual(prunedSubs.groups[0].subtitles, [{ streamId: "4" }]);
});
