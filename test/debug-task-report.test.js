import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { appendTaskReport } from "../src/debug/task-report.js";

test("task reports remain optional when there is no active debug session", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "mc-task-report-"));
  const previousDirectory = process.cwd();
  try {
    process.chdir(directory);
    await assert.doesNotReject(appendTaskReport("task-warning", {}, {}));
  } finally {
    process.chdir(previousDirectory);
    await rm(directory, { recursive: true, force: true });
  }
});
