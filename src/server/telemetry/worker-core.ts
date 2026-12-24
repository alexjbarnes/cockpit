/**
 * The telemetry worker's logic, kept apart from its thread bootstrap
 * (worker.ts) so it can be tested in-process.
 */

import { createReadStream } from "node:fs";
import { gunzipSync } from "node:zlib";
import { TelemetryDb, TelemetryDbError } from "./db";
import { type ParsedBatch, parseOtlp } from "./otlp";
import { decodeOtlpProtobuf } from "./otlp-proto";
import type { WorkerInit, WorkerRequest, WorkerResponse } from "./protocol";
import { loadSqlite, type SqliteLoad } from "./sqlite";

const DEFAULT_PRUNE_EVERY_MS = 10 * 60 * 1000;
/** Ceiling on what a gzip body may inflate to. */
const MAX_INFLATED_BYTES = 256 * 1024 * 1024;
/** The spawn id cockpit's own records are stored under. */
export const LOCAL_SPAWN = "cockpit";

export function openStore(init: WorkerInit, load: () => SqliteLoad = () => loadSqlite()): { db: TelemetryDb } | { reason: string } {
  const loaded = load();
  if (!loaded.sqlite) return { reason: loaded.reason };
  try {
    return { db: TelemetryDb.open(init.file, loaded.sqlite, init.options) };
  } catch (err) {
    const why =
      err instanceof TelemetryDbError ? err.message : `could not open ${init.file}: ${err instanceof Error ? err.message : String(err)}`;
    return { reason: why };
  }
}

export interface WorkerCore {
  handle(msg: WorkerRequest): void;
  /** One full pruning pass, yielding between steps. */
  prune(): Promise<void>;
  /** Prune now and then on a timer. Returns a function that stops the timer. */
  startPruning(): () => void;
  /** Build the Insights indexes a store from before them lacks, one at a time
   *  so batches and questions are still handled between them. */
  buildIndexes(): Promise<void>;
}

/** Read a file through without keeping it, so the disk cache holds it. The
 *  first index build reads every record, and doing the disk's part here, off
 *  the worker's thread, leaves it only the quick part to hold the worker for. */
async function readThrough(file: string): Promise<void> {
  for await (const _chunk of createReadStream(file, { highWaterMark: 4 * 1024 * 1024 })) {
    // only the cache matters
  }
}

export function createWorkerCore(db: TelemetryDb, post: (r: WorkerResponse) => void, opts: { pruneEveryMs?: number } = {}): WorkerCore {
  let pruning: Promise<void> | null = null;

  const prune = (): Promise<void> => {
    if (pruning) return pruning;
    const pass = (async () => {
      try {
        while (!db.pruneStep().done) await new Promise((resolve) => setImmediate(resolve));
      } catch (err) {
        console.error("[telemetry] pruning failed:", err instanceof Error ? err.message : err);
      }
    })();
    // Cleared in a callback rather than inside the pass: a pass with nothing
    // to do finishes before `pruning` is even assigned, and clearing it there
    // would leave the finished pass in place, so no pass ever ran again.
    pruning = pass.finally(() => {
      pruning = null;
    });
    return pruning;
  };

  const handle = (msg: WorkerRequest): void => {
    switch (msg.type) {
      case "ingest": {
        const bytes = msg.body.byteLength;
        try {
          let raw = Buffer.from(msg.body.buffer, msg.body.byteOffset, msg.body.byteLength);
          if (msg.meta.gzip) raw = gunzipSync(raw, { maxOutputLength: MAX_INFLATED_BYTES });
          const payload = msg.meta.encoding === "protobuf" ? decodeOtlpProtobuf(msg.meta.kind, raw) : JSON.parse(raw.toString("utf8"));
          const batch = parseOtlp(msg.meta.kind, payload, msg.meta.receivedMs);
          const records = db.ingest({ sessionId: msg.meta.sessionId, spawnId: msg.meta.spawnId, receivedMs: msg.meta.receivedMs }, batch);
          post({ type: "ack", bytes, records, skipped: batch.skipped });
        } catch (err) {
          post({ type: "ack", bytes, records: 0, skipped: 0, error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }
      case "ingest-local": {
        try {
          const batch: ParsedBatch = {
            sources: [{ resource: { "service.name": "cockpit" }, scope: {} }],
            records: msg.records.map((r) => ({ signal: "log" as const, ...r, source: 0 })),
            skipped: 0,
          };
          const records = db.ingest({ sessionId: msg.sessionId, spawnId: LOCAL_SPAWN, receivedMs: msg.receivedMs }, batch);
          post({ type: "ack", bytes: 0, records, skipped: 0 });
        } catch (err) {
          post({ type: "ack", bytes: 0, records: 0, skipped: 0, error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }
      case "query":
      case "stats":
      case "insights":
        try {
          const result =
            msg.type === "query" ? db.query(msg.query) : msg.type === "stats" ? db.stats(msg.sessionId) : db.insights(msg.query);
          post({ type: "result", id: msg.id, result });
        } catch (err) {
          post({ type: "result", id: msg.id, error: err instanceof Error ? err.message : String(err) });
        }
    }
  };

  const startPruning = (): (() => void) => {
    void prune();
    const timer = setInterval(() => void prune(), opts.pruneEveryMs ?? DEFAULT_PRUNE_EVERY_MS);
    return () => clearInterval(timer);
  };

  const buildIndexes = async (): Promise<void> => {
    try {
      if (db.missingIndexes().length === 0) return;
      const started = Date.now();
      await prune();
      await readThrough(db.file);
      let built = 0;
      while (db.buildNextIndex()) {
        built++;
        await new Promise((resolve) => setImmediate(resolve));
      }
      console.log(`[telemetry] built ${built} insights indexes in ${Math.round((Date.now() - started) / 1000)}s`);
    } catch (err) {
      // Insights still works without them, slowly; the next start tries again.
      console.error("[telemetry] building insights indexes failed:", err instanceof Error ? err.message : err);
    }
  };

  return { handle, prune, startPruning, buildIndexes };
}
