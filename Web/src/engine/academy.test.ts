import { describe, it, expect } from 'vitest';
import { BASICS, CHAPTERS, LEVELS, clash, itemId, nextUp, pathIds, solutionFor, startIndex } from './academy';
import { candidates, type Cells } from './types';
import { ALL_TECHNIQUES } from './tutor';
import { validScenarios } from './coach';

function validSolution(g: number[][]) {
  const ok = (xs: number[]) => [...xs].sort().join('') === '123456789';
  for (let i = 0; i < 9; i++) {
    if (!ok(g[i])) return false;
    if (!ok(g.map((r) => r[i]))) return false;
    const br = Math.floor(i / 3) * 3, bc = (i % 3) * 3;
    if (!ok([0, 1, 2].flatMap((a) => [0, 1, 2].map((b) => g[br + a][bc + b])))) return false;
  }
  return true;
}

/** Every given matches the solution and nothing repeats. */
function consistent(cells: Cells, sol: number[][]) {
  return cells.every((row, r) => row.every((c, k) => c.value === null || c.value === sol[r][k]));
}

/** Places `value` must go by single-square or single-spot logic. */
function forced(cells: Cells, row: number, col: number, value: number): boolean {
  const cand = candidates(row, col, cells);
  if (!cand.has(value)) return false;
  if (cand.size === 1) return true;
  const units = [
    Array.from({ length: 9 }, (_, c) => [row, c]),
    Array.from({ length: 9 }, (_, r) => [r, col]),
    Array.from({ length: 9 }, (_, i) => [Math.floor(row / 3) * 3 + Math.floor(i / 3), Math.floor(col / 3) * 3 + (i % 3)]),
  ];
  return units.some((u) => u.filter(([r, c]) => cells[r][c].value === null && candidates(r, c, cells).has(value)).length === 1);
}

describe('Academy', () => {
  it('shuffled solutions stay valid', () => {
    for (let s = 0; s < 50; s++) expect(validSolution(solutionFor(s))).toBe(true);
  });

  it('every basics task is legal and its answer can be found from the board', () => {
    for (const l of BASICS)
      for (const st of l.steps) {
        if (st.kind === 'place') {
          expect(consistent(st.cells, st.solution), l.id).toBe(true);
          expect(st.cells[st.target.row][st.target.col].value).toBeNull();
          expect(st.solution[st.target.row][st.target.col]).toBe(st.target.value);
          expect(forced(st.cells, st.target.row, st.target.col, st.target.value), `${l.id}: ${st.text}`).toBe(true);
        }
        if (st.kind === 'pencil') {
          expect(st.cells[st.target.row][st.target.col].value).toBeNull();
          expect([...candidates(st.target.row, st.target.col, st.cells)].sort()).toEqual(st.answer);
          expect(st.answer.length).toBeGreaterThanOrEqual(2);
          expect(st.answer.length).toBeLessThanOrEqual(4);
        }
      }
  });

  it('scan tasks really need scanning: the target square has more than one candidate', () => {
    const scanLesson = BASICS.find((l) => l.id === 'basics.scan')!;
    for (const st of scanLesson.steps)
      if (st.kind === 'place') expect(candidates(st.target.row, st.target.col, st.cells).size).toBeGreaterThan(1);
  });

  it('the path covers every Coach lesson once', () => {
    const ids = pathIds();
    expect(new Set(ids).size).toBe(ids.length);
    for (const sc of validScenarios()) expect(ids).toContain(sc.technique);
    for (const c of CHAPTERS) for (const i of c.items) if (i.kind === 'technique') expect(ALL_TECHNIQUES).toContain(i.technique);
  });

  it('levels start where they say and skip what came before', () => {
    expect(startIndex('new')).toBe(0);
    for (const lv of LEVELS) expect(startIndex(lv.id)).toBeGreaterThanOrEqual(0);
    expect(nextUp(() => false, 'easy')).toBe('nakedPair');
    expect(nextUp(() => false, 'rules')).toBe('basics.scan');
    expect(nextUp((id) => id === 'nakedPair', 'easy')).toBe('pointingPair');
    expect(nextUp(() => true, 'new')).toBeNull();
    expect(itemId(CHAPTERS[0].items[CHAPTERS[0].items.length - 1])).toBe('puzzle.easy');
  });

  it('clash names the line', () => {
    const st = BASICS[1].steps[0];
    if (st.kind !== 'place') throw new Error();
    const someGiven = st.cells.flat().find((c) => c.value !== null)!.value!;
    // Put that number in the target's row: find a given in the target row.
    const rowGiven = st.cells[st.target.row].find((c) => c.value !== null)!.value!;
    expect(clash(st.cells, st.target, rowGiven)?.text).toMatch(/row|box/);
    expect(someGiven).toBeGreaterThan(0);
  });
});
