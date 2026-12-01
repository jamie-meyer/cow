// Keeping an open file current: what counts as newer, and reading again
// when asked without losing a check or using a read that came too late.

import assert from "node:assert/strict";
import { test } from "node:test";
import { Freshness, type Read, clockTime, isNewer } from "../src/reader/fresh.ts";

const text = (sha: string): Read => ({ type: "text", sha });

test("a read is newer when its sha differs from what is shown, whatever its length or lines", () => {
  assert.equal(isNewer("aaa", text("bbb")), true);
  assert.equal(isNewer("aaa", text("aaa")), false);
  assert.equal(isNewer("aaa", { type: "image", sha: "ccc" }), true);
  // A diff is a change a thread made, never the file now; text cow holds has no file.
  assert.equal(isNewer("aaa", { type: "diff" }), false);
  assert.equal(isNewer(null, text("bbb")), false);
  assert.equal(isNewer("", text("bbb")), false);
});

/** A read the test finishes by hand. */
function reads() {
  const pending: ((value: Read) => void)[] = [];
  const failing: ((cause: unknown) => void)[] = [];
  let count = 0;
  return {
    read: () =>
      new Promise<Read>((resolve, reject) => {
        count += 1;
        pending.push(resolve);
        failing.push(reject);
      }),
    finish: async (value: Read) => {
      failing.shift();
      pending.shift()!(value);
      await new Promise((resolve) => setImmediate(resolve));
    },
    fail: async () => {
      pending.shift();
      failing.shift()!(new Error("gone for a moment"));
      await new Promise((resolve) => setImmediate(resolve));
    },
    get count() {
      return count;
    },
  };
}

test("a changed file is shown once, and then this watch is done", async () => {
  const r = reads();
  const shown: Read[] = [];
  const watch = new Freshness("one", r.read, (next) => shown.push(next));
  watch.check();
  await r.finish(text("one"));
  assert.deepEqual(shown, []);
  watch.check();
  await r.finish(text("two"));
  assert.deepEqual(shown, [text("two")]);
  watch.check();
  assert.equal(r.count, 2);
});

test("a check while a read runs reads again after it: the running read may predate the change", async () => {
  const r = reads();
  const shown: Read[] = [];
  const watch = new Freshness("one", r.read, (next) => shown.push(next));
  watch.check();
  // The window comes back while the timer's read is out.
  watch.check();
  watch.check();
  assert.equal(r.count, 1);
  await r.finish(text("one"));
  assert.equal(r.count, 2);
  await r.finish(text("two"));
  assert.deepEqual(shown, [text("two")]);
});

test("a read that fails keeps what is shown, and a check asked meanwhile still happens", async () => {
  const r = reads();
  const shown: Read[] = [];
  const watch = new Freshness("one", r.read, (next) => shown.push(next));
  watch.check();
  watch.check();
  await r.fail();
  assert.equal(r.count, 2);
  await r.finish(text("two"));
  assert.deepEqual(shown, [text("two")]);
});

test("a read that comes back after the watch stopped is not used", async () => {
  const r = reads();
  const shown: Read[] = [];
  const watch = new Freshness("one", r.read, (next) => shown.push(next));
  watch.check();
  watch.stop();
  await r.finish(text("two"));
  assert.deepEqual(shown, []);
  watch.check();
  assert.equal(r.count, 1);
});

test("the time a file was read again, as the heading gives it", () => {
  assert.equal(clockTime(new Date(2026, 11, 1, 9, 5, 7)), "09:05:07");
  assert.equal(clockTime(new Date(2026, 11, 1, 23, 59, 0)), "23:59:00");
});

test("opening a file reads it from bb every time: nothing of a file's content is kept between reads", async () => {
  const { FileSource } = await import("../src/reader/files.ts");
  let disk = "first\nversion\n";
  const asked: string[] = [];
  const sdk = {
    files: {
      read: async (args: { path: string }) => {
        asked.push(args.path);
        return { content: disk, contentEncoding: "utf8", sizeBytes: disk.length, sha256: `sha:${disk}` };
      },
    },
  };
  const source = new FileSource(sdk as never);
  const file = { root: "host" as const, rootPath: null, relPath: "/w/notes.md", absPath: "/w/notes.md", hostId: null, environmentId: null, threadId: null };
  const before = await source.read(file);
  disk = "first version\n";
  const after = await source.read(file);
  assert.deepEqual(asked, ["/w/notes.md", "/w/notes.md"]);
  assert.equal(after.type === "text" && after.content, "first version\n");
  // Same length, other line breaks: still newer.
  assert.equal(isNewer(before.type === "text" ? before.sha : null, after), true);
});

test("each version of a file has a name of its own for bb's viewer, ending as the file's name does", async () => {
  const { viewerPath } = await import("../src/reader/kind.ts");
  const shaA = "a".repeat(64);
  const shaB = "b".repeat(64);
  // A rewrite of the same length, the same path: another name.
  assert.notEqual(viewerPath("docs/notes.md", shaA, "x\ny"), viewerPath("docs/notes.md", shaB, "x y"));
  assert.equal(viewerPath("docs/notes.md", shaA, "x\ny"), `cow-reader/${shaA}/docs/notes.md`);
  // The same text has the same name, so its highlighting is used again.
  assert.equal(viewerPath("docs/notes.md", shaA, "x\ny"), viewerPath("docs/notes.md", shaA, "x\ny"));
  // Two files with the same path under different roots, and different text: different names.
  assert.notEqual(viewerPath("README.md", shaA, "one"), viewerPath("README.md", shaB, "two"));
  // An absolute path stays under the folder; the end, which the viewer highlights by, is kept.
  assert.equal(viewerPath("/w/src/a.ts", shaA, ""), `cow-reader/${shaA}/w/src/a.ts`);
  assert.ok(viewerPath("src/a.test.ts", shaA, "").endsWith("/src/a.test.ts"));
  // No sha: the text itself decides, so a same-length rewrite still gets a name of its own.
  assert.notEqual(viewerPath("a.md", "", "A paragraph\nwrapped"), viewerPath("a.md", "", "A paragraph wrapped"));
  assert.notEqual(viewerPath("a.md", "", "ab\ncd"), viewerPath("a.md", "", "ab cd"));
  assert.equal(viewerPath("a.md", "", "ab\ncd"), viewerPath("a.md", "", "ab\ncd"));
});
