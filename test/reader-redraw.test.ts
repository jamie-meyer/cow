import assert from "node:assert/strict";
import { test } from "node:test";
import { type Row, redrawn, sameRows } from "../src/reader/rows.ts";

// Elements stand in as plain objects: only who they are is compared.
const el = (name: string) => ({ name }) as unknown as HTMLElement;
const rowsOf = (...els: HTMLElement[][]): Row[] => els.map((group) => ({ els: group, text: "" }));

test("rows drawn again as new elements of the same count are a new layout to mark", () => {
  const a = el("a");
  const b = el("b");
  const first = rowsOf([a], [b]);
  // The same elements, read again: nothing to mark again.
  assert.equal(sameRows(first, rowsOf([a], [b])), true);
  // bb's viewer drew the file again: as many lines, as high, but new ones.
  assert.equal(sameRows(first, rowsOf([el("a")], [el("b")])), false);
  assert.equal(sameRows(first, rowsOf([a], [el("b")])), false);
  // More or fewer, or a split diff's row losing a half.
  assert.equal(sameRows(first, rowsOf([a])), false);
  assert.equal(sameRows(rowsOf([a, b]), rowsOf([a])), false);
  assert.equal(sameRows([], []), true);
});

test("only changes to what is drawn count as a redraw, not cow's own marks over it", () => {
  const inLayer = { closest: (selector: string) => (selector === "[data-cow-rd-layer]" ? {} : null) };
  const inFile = { closest: () => null };
  assert.equal(redrawn([{ target: inLayer }]), false);
  assert.equal(redrawn([{ target: inLayer }, { target: inFile }]), true);
  // A text node says where it is through its element.
  assert.equal(redrawn([{ target: { parentElement: inLayer } }]), false);
  assert.equal(redrawn([{ target: { parentElement: inFile } }]), true);
  // A shadow root has no element above it in its tree: it is bb's viewer, not the marks.
  assert.equal(redrawn([{ target: { parentElement: null } }]), true);
  assert.equal(redrawn([]), false);
});
