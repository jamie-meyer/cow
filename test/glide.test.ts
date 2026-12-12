import assert from "node:assert/strict";
import { test } from "node:test";
// @ts-expect-error: a script of the end-to-end run, in plain JavaScript.
import { glidesWell, judgeGlide } from "../scripts/glide.mjs";

/** "ms:value ms:value …", as the run's notes print them. */
const points = (trace: string): [number, number][] => trace.trim().split(/\s+/).map((pair) => pair.split(":").map(Number) as [number, number]);
const FRAME = 17;

test("the run where cow's writes were even passes, though its per-frame samples saw a line in one frame", () => {
  // cow's scrollTop writes on that run, each with its own time; its scroll events matched them.
  const writes = points(
    "307:0.5 318:6 336:15 352:23.2 368:29.9 386:39 402:45.5 420:50.4 436:58.1 452:65.4 469:70.5 484:76.4 502:86.3 518:95 535:104.5 552:113.8 567:122.5 585:131.9 602:140.8 618:149.1 636:157.2 652:162.4 669:166 685:168.4 702:170.2 719:171.4 736:172.2 751:172.7 768:173.1 786:173.4 803:173.6 818:173.7 836:174",
  );
  const judged = judgeGlide(writes, { start: 0, frameMs: FRAME });
  assert.ok(glidesWell(judged, FRAME), JSON.stringify(judged));
  // Its per-frame samples, one late and one early round 583: judged from them, it fails. That was the measuring.
  const samples = points(
    "283:0 300:1 317:6 333:15 350:23 367:30 383:39 400:45 417:50 433:58 450:65 467:71 483:76 500:86 517:95 533:105 550:114 567:123 583:141 600:141 617:149 633:157 650:162 667:166 683:168 700:170 717:171 733:172 750:173 767:173 783:173 800:174",
  );
  assert.equal(judgeGlide(samples, { start: 0, frameMs: FRAME }).largest, 18);
});

test("the runs where cow's view snapped still fail", () => {
  // 1d9c7ec: scroll events, 32 to 65 in one frame.
  const snapped = points(
    "335:1 369:2 385:4 402:9 417:12 435:14 451:22 467:28 485:32 502:65 534:68 551:82 569:90 585:100 601:107 619:114 635:122 651:127 667:145 683:146 700:155 718:168 769:170 785:171 801:172 819:173 867:174",
  );
  const judged = judgeGlide(snapped, { start: 0, frameMs: FRAME });
  assert.equal(judged.largest, 33);
  assert.equal(glidesWell(judged, FRAME), false);
  // 9993b0f: scroll events, 31 to 65.
  const before = points("352:1 383:2 400:4 419:8 435:13 452:18 468:24 484:31 502:65 535:69 551:86 569:99 585:109 602:115 617:121 635:126 652:131 668:145 702:154 718:168 735:170 751:174");
  assert.equal(glidesWell(judgeGlide(before, { start: 0, frameMs: FRAME }), FRAME), false);
  // 0c28c69: no scroll events were recorded; its frames, 2 to 65 and a line a repeat.
  const frames = points("400:0 417:2 433:2 450:2 467:65 483:65 500:65 517:65 533:82 550:82 567:82 583:99 600:99 617:99 633:145 650:145 667:145 683:145 700:168");
  const old = judgeGlide(frames, { start: 0, frameMs: FRAME });
  assert.equal(old.largest, 63);
  assert.equal(glidesWell(old, FRAME), false);
});

test("a move is measured over the whole frames between two points, not a gap shortened by a late reading", () => {
  // 9 pixels a frame, the second point read 3 ms early: still 9 over one frame.
  const judged = judgeGlide([[17, 9], [31, 18], [51, 27]], { start: 0, frameMs: 17 });
  assert.equal(judged.perMs, Math.round((9 / 17) * 1000) / 1000);
  assert.equal(judged.moved, 3);
  assert.equal(judged.during, 3);
});
