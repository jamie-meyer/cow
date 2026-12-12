// Judging a glide: how the list's view moved while a key was held, from
// points of [time in ms, scrollTop], one for each time it moved.
//
// The points are the list's scroll events, not samples taken on each frame.
// A sample is read in a task after its frame (setTimeout from
// requestAnimationFrame), and cow's scroller writes on its own frame
// callback: a sample can be late for one write and early for the next, so
// one frame seems to move twice as far and the next not at all, though the
// view moved evenly. A scroll event is fired once in the frame the view
// moved in, with the view's place then, whoever moved it (cow, or the
// browser), so each move is measured against its own time.

/**
 * The largest move between two neighbouring points, the most pixels a
 * millisecond over any of them, how many moved, and over how many frames
 * from the first move to the last. `start` is where the view was before the
 * first point.
 */
export function judgeGlide(points, { start, frameMs }) {
  let last = { time: null, top: start };
  const moves = [];
  for (const [time, top] of points) {
    const move = Math.abs(top - last.top);
    // The browser fires at most one scroll event a frame, and the time each is read at wobbles by a millisecond or
    // two: a move is measured over the whole frames between two events, not the raw gap.
    const gap = last.time === null ? frameMs : Math.max(1, Math.round((time - last.time) / frameMs)) * frameMs;
    moves.push({ time, move, gap });
    last = { time, top };
  }
  const moving = moves.filter((entry) => entry.move > 0.25);
  const first = moving[0]?.time ?? null;
  const end = moving.at(-1)?.time ?? null;
  return {
    largest: Math.round(Math.max(0, ...moves.map((entry) => entry.move)) * 10) / 10,
    perMs: moves.length ? Math.round(Math.max(...moves.map((entry) => entry.move / entry.gap)) * 1000) / 1000 : null,
    moved: moving.length,
    during: first === null ? 0 : Math.round((end - first) / frameMs) + 1,
  };
}

/** The same limits the end-to-end check holds a held key's view to. */
export const glidesWell = (judged, frameMs) =>
  judged.perMs !== null && judged.perMs < 0.6 && judged.largest < Math.max(12, 0.6 * frameMs) && judged.moved >= Math.max(8, judged.during * 0.7);
