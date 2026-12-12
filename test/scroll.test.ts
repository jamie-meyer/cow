import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { END_CHASE_MS, FOLLOW_MS, HOLD_SPEED, JUMP_MS, LEAD_STOPS, STEP_MS, STOP_MS, Scroller, type Frames, type Surface, keyReleased, leadEdge, whilePressing } from "../src/scroll.ts";

/** A page of `size` pixels showing `height` of them, and a clock that moves only when told. */
function world({ size = 100_000, height = 500, start = 10_000, hz = 60, reduced = false } = {}) {
  let top = start;
  let now = 0;
  let queue: { id: number; run: () => void }[] = [];
  let next = 1;
  const writes: number[] = [];
  const surface: Surface = {
    read: () => top,
    write: (to) => {
      top = to;
      writes.push(to);
    },
    max: () => size - height,
    height: () => height,
  };
  const frames: Frames = {
    now: () => now,
    request: (run) => {
      queue.push({ id: next, run });
      return next++;
    },
    cancel: (id) => {
      queue = queue.filter((entry) => entry.id !== id);
    },
    reduced: () => reduced,
  };
  const scroller = new Scroller(surface, frames);
  const frameMs = 1000 / hz;
  /** Let `ms` pass, drawing the frames that fall in it; returns where each frame put the page. */
  let frameAt = frameMs;
  const pass = (ms: number): number[] => {
    const seen: number[] = [];
    const end = now + ms;
    // Frames fall on the display's own beat, wherever keys fall between them.
    while (frameAt <= end + 1e-9) {
      now = frameAt;
      frameAt += frameMs;
      const due = queue;
      queue = [];
      for (const entry of due) entry.run();
      seen.push(top);
    }
    now = end;
    return seen;
  };
  return { scroller, pass, top: () => top, writes, moving: () => scroller.moving };
}

const press = (code: string, repeat: boolean, run: () => void) => whilePressing({ code, repeat }, run);

// A key a test leaves held stays held for the next follow, as a real held key does: let every key go between tests.
beforeEach(() => keyReleased(null));

/** Hold a key for `ms`, its repeats every `every` ms after a first delay, then let it go. */
function hold(w: ReturnType<typeof world>, dir: 1 | -1, ms: number, { delay = 300, every = 33, code = dir > 0 ? "KeyJ" : "KeyK" } = {}) {
  const tops: number[] = [];
  press(code, false, () => w.scroller.step(dir, 60));
  let held = 0;
  tops.push(...w.pass(delay));
  held += delay;
  while (held < ms) {
    press(code, true, () => w.scroller.step(dir, 60));
    tops.push(...w.pass(every));
    held += every;
  }
  keyReleased(code);
  return tops;
}

test("one step lands exactly on its target, over several frames", () => {
  const w = world();
  press("KeyJ", false, () => w.scroller.step(1, 60));
  const tops = w.pass(STEP_MS + 50);
  assert.equal(w.top(), 10_060);
  assert.equal(w.moving(), false);
  const moving = tops.filter((top, i) => top !== (i === 0 ? 10_000 : tops[i - 1]));
  assert.ok(moving.length >= 6, `moved on ${moving.length} frames`);
  // Never past the target, and never back.
  for (let i = 1; i < tops.length; i += 1) assert.ok(tops[i]! >= tops[i - 1]! && tops[i]! <= 10_060);
  // Up lands as exactly.
  press("KeyK", false, () => w.scroller.step(-1, 60));
  w.pass(STEP_MS + 50);
  assert.equal(w.top(), 10_000);
});

test("presses in quick succession add up, and each lands on a step", () => {
  const w = world();
  for (let i = 0; i < 3; i += 1) {
    press("KeyJ", false, () => w.scroller.step(1, 60));
    w.pass(40);
  }
  w.pass(STEP_MS + 50);
  assert.equal(w.top(), 10_180);
});

test("a held key moves at the held speed, however fast it repeats, and comes to rest within a short distance", () => {
  for (const every of [16, 33, 83]) {
    const w = world();
    const tops = hold(w, 1, 2000, { every });
    const released = w.top();
    w.pass(STOP_MS + 50);
    const after = w.top() - released;
    // Half of what the stop's time at full speed would cover, and the frame's worth it moved since it was last drawn.
    assert.ok(after >= 0 && after <= (HOLD_SPEED * (STOP_MS / 2 + 1000 / 60)) / 1000 + 0.5, `${after} px after release`);
    // Over a second of steady holding, the speed is the stated one.
    const frames = 60;
    const steady = tops.slice(-frames - 1);
    const speed = (steady.at(-1)! - steady[0]!) / (frames / 60);
    assert.ok(Math.abs(speed - HOLD_SPEED) < 15, `${speed} px/s with repeats every ${every} ms`);
    // Steady: no frame moves much more or less than another.
    const moves = steady.slice(1).map((top, i) => top - steady[i]!);
    assert.ok(Math.max(...moves) - Math.min(...moves) < 1, moves.join(","));
  }
});

test("repeats do not pile up: when they stop, it stops", () => {
  const w = world();
  hold(w, 1, 1000);
  const released = w.top();
  w.pass(1000);
  assert.ok(w.top() - released <= (HOLD_SPEED * (STOP_MS / 2 + 1000 / 60)) / 1000 + 0.5);
  assert.equal(w.moving(), false);
});

test("a held key whose release never comes stops soon after its repeats do", () => {
  const w = world();
  press("KeyJ", false, () => w.scroller.step(1, 60));
  w.pass(300);
  for (let i = 0; i < 10; i += 1) {
    press("KeyJ", true, () => w.scroller.step(1, 60));
    w.pass(33);
  }
  const last = w.top();
  w.pass(2000);
  assert.ok(w.top() - last < HOLD_SPEED * 0.5, String(w.top() - last));
  assert.equal(w.moving(), false);
});

test("the opposite key turns round at once", () => {
  const w = world();
  press("KeyJ", false, () => w.scroller.step(1, 60));
  w.pass(300);
  for (let i = 0; i < 10; i += 1) {
    press("KeyJ", true, () => w.scroller.step(1, 60));
    w.pass(33);
  }
  const drawn = w.top();
  press("KeyK", false, () => w.scroller.step(-1, 60));
  const turned = w.scroller.destination() + 60;
  // Where it had got to when k came, a moment after the last frame, it goes back from there.
  assert.ok(turned >= drawn && turned - drawn <= HOLD_SPEED / 60 + 0.5);
  const [first, second, third] = w.pass(50);
  assert.ok(first! <= turned && second! < first! && third! < second!, `${turned} → ${first} → ${second} → ${third}`);
  w.pass(STEP_MS);
  assert.equal(w.top(), turned - 60);
  // And the first key's release, late, changes nothing.
  keyReleased("KeyJ");
  w.pass(100);
  assert.equal(w.top(), turned - 60);
});

test("the same at two frame rates", () => {
  const run = (hz: number) => {
    const w = world({ hz });
    const drawn = new Map<number, number>();
    let clock = 0;
    const note = (tops: number[], ms: number) => {
      // Frames fall every 1000/hz ms from the start: name each by its time.
      const first = Math.ceil((clock + 1e-9) / (1000 / hz));
      tops.forEach((top, i) => drawn.set(Math.round(((first + i) * 1000) / hz), top));
      clock += ms;
    };
    press("KeyJ", false, () => w.scroller.step(1, 60));
    note(w.pass(100), 100);
    press("KeyJ", false, () => w.scroller.step(1, 60));
    note(w.pass(300), 300);
    for (let i = 0; i < 25; i += 1) {
      press("KeyJ", true, () => w.scroller.step(1, 60));
      note(w.pass(33), 33);
    }
    keyReleased("KeyJ");
    note(w.pass(200), 200);
    w.scroller.jump(20_000);
    note(w.pass(300), 300);
    return drawn;
  };
  const sixty = run(60);
  const hundredTwenty = run(120);
  let compared = 0;
  for (const [time, top] of sixty) {
    const other = hundredTwenty.get(time);
    if (other === undefined) continue;
    compared += 1;
    assert.ok(Math.abs(top - other) < 0.01, `at ${time} ms: ${top} at 60 fps, ${other} at 120`);
  }
  assert.ok(compared > 50, String(compared));
});

test("a jump takes the same short time however far it goes", () => {
  for (const to of [10_300, 60_000, 0]) {
    const w = world();
    w.scroller.jump(to);
    w.pass(JUMP_MS - 20);
    assert.notEqual(w.top(), to);
    w.pass(40);
    assert.equal(w.top(), to);
  }
  const w = world();
  w.scroller.jump("end");
  w.pass(JUMP_MS + 20);
  assert.equal(w.top(), 100_000 - 500);
});

test("with reduce motion every motion is a jump", () => {
  const w = world({ reduced: true });
  press("KeyJ", false, () => w.scroller.step(1, 60));
  assert.equal(w.top(), 10_060);
  press("KeyJ", true, () => w.scroller.step(1, 60));
  assert.equal(w.top(), 10_120);
  // Let go: a follow while a key is held keeps a margin; this one is the least way.
  keyReleased("KeyJ");
  w.scroller.jump(0);
  assert.equal(w.top(), 0);
  w.scroller.follow(2_000, 2_017);
  assert.equal(w.top(), 2_017 - 500);
  assert.equal(w.pass(100).length > 0 && w.writes.length, 4);
});

test("the view follows a cursor line held moving: always in view, steadily, never further behind", () => {
  for (const every of [33, 50, 83]) {
    const w = world({ start: 0 });
    const row = 17;
    let line = 20;
    const follow = (repeat: boolean) => press("KeyJ", repeat, () => w.scroller.follow(line * row, line * row + row));
    follow(false);
    const tops = w.pass(300);
    const lags: number[] = [];
    for (let held = 0; held < 2000; held += every) {
      line += 1;
      follow(true);
      for (const top of w.pass(every)) {
        tops.push(top);
        // The cursor line is in view on every frame.
        assert.ok(line * row >= top - 0.5 && line * row + row <= top + 500 + 0.5, `line ${line} at ${top}`);
        lags.push(line * row + row - (top + 500));
      }
    }
    // It does not fall further behind as the key stays down.
    const early = Math.max(...lags.slice(30, 60));
    const late = Math.max(...lags.slice(-30));
    assert.ok(late <= early + row / 2, `${early} then ${late}`);
    // Many small moves, no big one.
    const moves = tops.slice(1).map((top, i) => top - tops[i]!);
    assert.ok(Math.max(...moves) < row, `largest move ${Math.max(...moves)}`);
  }
});

test("a single cursor move into view eases to the nearest place, exactly", () => {
  const w = world({ start: 0 });
  w.scroller.follow(500, 517);
  w.pass(FOLLOW_MS + 20);
  assert.equal(w.top(), 17);
  // Already in view: nothing moves.
  w.scroller.follow(100, 117);
  w.pass(50);
  assert.equal(w.top(), 17);
  // Far: a jump's time.
  w.scroller.follow(9_000, 9_017);
  w.pass(JUMP_MS + 20);
  assert.equal(w.top(), 9_017 - 500);
});

test("content shifting under it moves the motion with it, which still lands a step from where it started", () => {
  const w = world();
  press("KeyJ", false, () => w.scroller.step(1, 60));
  w.pass(50);
  // Something above grew by 17 pixels, and the browser kept what shows in place.
  const surface = (w.scroller as unknown as { surface: Surface }).surface;
  surface.write(surface.read() + 17);
  w.pass(STEP_MS);
  assert.equal(w.top(), 10_077);
  assert.equal(w.moving(), false);
});

test("stopped, it stays where it is", () => {
  const w = world();
  w.scroller.jump(20_000);
  w.pass(50);
  w.scroller.stop();
  const at = w.top();
  w.pass(300);
  assert.equal(w.top(), at);
  assert.equal(w.moving(), false);
});

test("from rest after something else moved it, a step goes from there", () => {
  const w = world();
  press("KeyJ", false, () => w.scroller.step(1, 60));
  w.pass(STEP_MS + 20);
  const surface = (w.scroller as unknown as { surface: Surface }).surface;
  surface.write(5_000);
  w.scroller.jump(4_000);
  w.pass(JUMP_MS + 20);
  assert.equal(w.top(), 4_000);
});

test("gone to the end, it stays with an end that keeps moving off, and stops once the end holds still", () => {
  let top = 0;
  let size = 5000;
  let now = 0;
  let queue: (() => void)[] = [];
  const surface: Surface = { read: () => top, write: (to) => void (top = to), max: () => size - 500, height: () => 500 };
  const frames: Frames = { now: () => now, request: (run) => queue.push(run), cancel: () => undefined, reduced: () => false };
  const scroller = new Scroller(surface, frames);
  const frame = (grow: number) => {
    now += 50;
    size += grow;
    const due = queue;
    queue = [];
    for (const run of due) run();
  };
  scroller.jump("end");
  // Text arrives between every two frames, long after the ease is over: each frame is at the end as it then is.
  for (let i = 0; i < 20; i += 1) {
    frame(30);
    if (now > JUMP_MS) assert.equal(top, size - 500);
  }
  assert.equal(scroller.moving, true);
  // The end holds still: the next frame finds it there and it rests.
  frame(0);
  frame(0);
  assert.equal(scroller.moving, false);
  assert.equal(top, size - 500);
  // It does not chase for ever.
  scroller.jump(0);
  for (let i = 0; i < 10; i += 1) frame(0);
  scroller.jump("end");
  for (let i = 0; i < (JUMP_MS + END_CHASE_MS) / 50 + 3; i += 1) frame(30);
  assert.equal(scroller.moving, false);
});

test("a held key's cursor followed after its handler has returned, as the page draws it, still eases", () => {
  // The page moves the cursor in the key's handler and follows it when the move is drawn, a moment later.
  const w = world({ start: 0 });
  const row = 17;
  let line = 20;
  const key = (repeat: boolean) => {
    press("KeyJ", repeat, () => {
      line += 1;
    });
    w.scroller.follow(line * row, line * row + row);
  };
  key(false);
  const tops = [...w.pass(300)];
  for (let held = 0; held < 1500; held += 50) {
    key(true);
    tops.push(...w.pass(50));
  }
  keyReleased("KeyJ");
  const moves = tops.slice(1).map((top, i) => top - tops[i]!);
  // Never a line in one frame, and moving on most frames once it moves.
  assert.ok(Math.max(...moves) < row / 2, `largest move ${Math.max(...moves)}`);
  const first = moves.findIndex((move) => move > 0);
  assert.ok(moves.slice(first).filter((move) => move > 0.25).length >= moves.slice(first).length * 0.7);
  // Let go, the next follow has no margin again: the least way.
  const atRest = w.top();
  w.scroller.follow(atRest + 500, atRest + 517);
  w.pass(FOLLOW_MS + 20);
  assert.equal(w.top(), atRest + 17);
});

/**
 * Hold j over a list `height` high whose rows are `rows(i)` pixels, the key repeating every 50 ms after
 * 300, as the end-to-end check holds it, the cursor followed after the key's handler returns, as the
 * page draws it. Returns each frame's place and whether the cursor line was in view on it.
 */
function holdOverList(height: number, rows: (i: number) => number) {
  const tops = [0];
  for (let i = 0; i < 400; i += 1) tops.push(tops[i]! + rows(i));
  const w = world({ size: tops.at(-1)!, height, start: 0 });
  let line = 0;
  const key = (repeat: boolean) => {
    press("KeyJ", repeat, () => {
      line += 1;
    });
    w.scroller.follow(tops[line]!, tops[line + 1]!);
  };
  const frames: { top: number; inView: boolean }[] = [];
  const record = (seen: number[]) => {
    for (const top of seen) frames.push({ top, inView: tops[line]! >= top - 1 && tops[line + 1]! <= top + height + 1 });
  };
  key(false);
  record(w.pass(300));
  for (let held = 300; held < 2000; held += 50) {
    key(true);
    record(w.pass(50));
  }
  keyReleased("KeyJ");
  record(w.pass(500));
  const moves = frames.slice(1).map((frame, i) => Math.abs(frame.top - frames[i]!.top));
  const first = moves.findIndex((move) => move > 0);
  const last = moves.length - 1 - [...moves].reverse().findIndex((move) => move > 0);
  return { frames, moves, during: last - first + 1, moved: moves.filter((move) => move > 0.25).length };
}

test("held over a short list or a tall one, the view never moves more than half a line a frame, nor faster than the end-to-end check allows", () => {
  // The end-to-end check: a 17-pixel line every 50 ms is 0.34 pixels a millisecond; it allows less than
  // 0.6 a millisecond, less than 12 pixels in one frame, and moving on at least 70% of the frames from
  // the first move to the last. Its list is 97 pixels high.
  const frameMs = 1000 / 60;
  for (const height of [97, 500]) {
    const { frames, moves, during, moved } = holdOverList(height, () => 17);
    const largest = Math.max(...moves);
    assert.ok(largest < 17 / 2, `${height}: largest move ${largest}`);
    assert.ok(largest / frameMs < 0.6, `${height}: ${largest / frameMs} pixels a millisecond`);
    assert.ok(moved >= Math.max(8, during * 0.7), `${height}: moved on ${moved} of ${during}`);
    assert.ok(frames.every((frame) => frame.inView), `${height}: the cursor line left the view`);
    assert.ok(frames.at(-1)!.top > 100, `${height}: it went along, to ${frames.at(-1)!.top}`);
  }
});

test("held over lines of two heights, a taller line does not throw the view on: still in view, never a line at once", () => {
  for (const height of [97, 500]) {
    const { frames, moves } = holdOverList(height, (i) => (i % 5 === 3 ? 34 : 17));
    assert.ok(Math.max(...moves) < 12, `${height}: largest move ${Math.max(...moves)}`);
    assert.ok(frames.every((frame) => frame.inView), `${height}: the cursor line left the view`);
  }
});

/**
 * Hold j over a list like cow's: lines of 17 pixels (a 5-pixel gap between groups), and between blocks of
 * them `skip` empty sections' headings (24 pixels each, a 17-pixel line under a 6-pixel margin and a rule),
 * which are drawn but are no stop, then a heading that is a stop. The view is told where the stops ahead
 * and behind are, as the list tells it.
 */
function holdOverStops(height: number, skip: number) {
  const stops: { top: number; bottom: number }[] = [];
  let y = 4;
  for (let block = 0; block < 5; block += 1) {
    for (let i = 0; i < 6; i += 1) {
      if (i === 3) y += 5;
      stops.push({ top: y, bottom: y + 17 });
      y += 17;
    }
    y += 24 * skip + 7;
    stops.push({ top: y, bottom: y + 17 });
    y += 17;
  }
  const w = world({ size: y + 6, height, start: 0 });
  let at = 0;
  const key = (repeat: boolean) => {
    press("KeyJ", repeat, () => {
      at = Math.min(at + 1, stops.length - 1);
    });
    const around = (dir: 1 | -1) => Array.from({ length: LEAD_STOPS }, (_, i) => stops[at + dir * (i + 1)]).filter((stop) => stop !== undefined);
    w.scroller.follow(stops[at]!.top, stops[at]!.bottom, { before: around(-1), after: around(1) });
  };
  const frames: { top: number; inView: boolean }[] = [];
  const record = (seen: number[]) => {
    for (const top of seen) frames.push({ top, inView: stops[at]!.top >= top - 1 && stops[at]!.bottom <= top + height + 1 });
  };
  key(false);
  record(w.pass(300));
  for (let held = 300; held < 2000; held += 50) {
    key(true);
    record(w.pass(50));
  }
  keyReleased("KeyJ");
  record(w.pass(500));
  const moves = frames.slice(1).map((frame, i) => Math.abs(frame.top - frames[i]!.top));
  const first = moves.findIndex((move) => move > 0);
  const last = moves.length - 1 - [...moves].reverse().findIndex((move) => move > 0);
  return { frames, moves, during: last - first + 1, moved: moves.filter((move) => move > 0.25).length };
}

test("held over stops with headings between them that are no stop, the view leads, so the cursor is in view and nothing jumps", () => {
  const frameMs = 1000 / 60;
  // Up to two such headings, in the end-to-end check's 97-pixel list as in taller ones; three in a tall one.
  for (const [height, skip] of [[97, 0], [97, 1], [97, 2], [150, 2], [300, 2], [500, 1], [500, 3]] as const) {
    const { frames, moves, during, moved } = holdOverStops(height, skip);
    const largest = Math.max(...moves);
    assert.ok(largest < 12 && largest / frameMs < 0.6, `${height} px, ${skip} skipped: largest move ${largest}`);
    assert.ok(moved >= Math.max(8, during * 0.7), `${height} px, ${skip} skipped: moved on ${moved} of ${during}`);
    assert.ok(frames.every((frame) => frame.inView), `${height} px, ${skip} skipped: the cursor line left the view`);
  }
});

test("where a line and the next stop do not fit in the view together, the line is still never let out of view", () => {
  // 97 pixels, three headings skipped: from the line's top to the next stop's bottom is 17 + 3 × 24 + 7 + 17 =
  // 113 pixels, more than shows, so landing there moves the view at least 16 pixels in one frame. The line
  // stays in view; the move is a jump, and no ease can avoid it.
  const { frames, moves } = holdOverStops(97, 3);
  assert.ok(frames.every((frame) => frame.inView));
  assert.ok(Math.max(...moves) >= 113 - 97);
});

test("a held key's view leads to the stops ahead that fit with the line, and no further than the line's own edge", () => {
  // Going down from a line at 100..117 in a view 97 high, a margin of 40 and lines of 17.
  assert.equal(leadEdge(1, 100, 117, 40, 17, 97, []), 157);
  // The next stops fit with the line: lead to the last that does, a line past it.
  assert.equal(leadEdge(1, 100, 117, 40, 17, 97, [{ top: 117, bottom: 134 }, { top: 158, bottom: 175 }]), 192);
  // One does not: as far as the line's top stays in view.
  assert.equal(leadEdge(1, 100, 117, 40, 17, 97, [{ top: 117, bottom: 134 }, { top: 190, bottom: 213 }]), 197);
  // Going up, the same the other way.
  assert.equal(leadEdge(-1, 100, 117, 40, 17, 97, [{ top: 83, bottom: 100 }]), 60);
  assert.equal(leadEdge(-1, 300, 317, 40, 17, 97, [{ top: 200, bottom: 217 }]), 220);
});
