// Academy (SPEC §13.11b): a learning path from "never played" to the hard
// techniques. The first chapter, The basics, is new: rules, the last empty
// square, scanning for a number, "only one number fits" and pencil marks,
// all without needing pencil marks on the board. Later chapters reuse the
// Coach lessons (coach.ts), grouped by difficulty, each chapter ending with
// a real puzzle at that level.
//
// Basics boards are built from one valid solved grid, shuffled per task
// (digits relabelled, rows/columns swapped inside their bands), so every
// board is a subset of a real solution and can never show an illegal grid.

import { cellsFromGivens, type Cells, type Difficulty, type Grid } from './types';
import type { TutorHighlight, TutorTechnique } from './tutor';

// ---------- Steps ----------

export interface RC {
  row: number;
  col: number;
}

/** Read and tap Next. A board is optional. */
export interface ReadStep {
  kind: 'read';
  text: string[];
  cells?: Cells;
  highlights?: TutorHighlight[];
}

/** Place one number. */
export interface PlaceStep {
  kind: 'place';
  text: string;
  cells: Cells;
  target: RC & { value: number };
  /** The full answer grid, so a correct number elsewhere can be recognised. */
  solution: Grid;
  /** Squares to tint faintly: the row, column or box the task is about. */
  zone?: RC[];
  /** "Show me": the reasoning, drawn on the board. */
  why: { text: string; highlights: TutorHighlight[] };
}

/** Pencil in every number that could go in one square. */
export interface PencilStep {
  kind: 'pencil';
  text: string;
  cells: Cells;
  target: RC;
  answer: number[];
  why: { text: string; highlights: TutorHighlight[] };
}

export type BasicStep = ReadStep | PlaceStep | PencilStep;

export interface BasicLesson {
  id: string; // stored in the same completed-map as Coach techniques
  title: string;
  blurb: string;
  steps: BasicStep[];
}

// ---------- Grid helpers ----------

const BASE: Grid = [
  '534678912',
  '672195348',
  '198342567',
  '859761423',
  '426853791',
  '713924856',
  '961537284',
  '287419635',
  '345286179',
].map((r) => [...r].map(Number));

/** Small seeded RNG so lesson boards are the same every time. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle<T>(xs: T[], r: () => number): T[] {
  const a = [...xs];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** A different-looking valid solution: relabel digits, shuffle bands/stacks and the lines inside them. */
export function solutionFor(seed: number): Grid {
  const r = rng(seed);
  const digits = [0, ...shuffle([1, 2, 3, 4, 5, 6, 7, 8, 9], r)];
  const order = () => shuffle([0, 1, 2], r).flatMap((b) => shuffle([0, 1, 2], r).map((i) => b * 3 + i));
  const rows = order();
  const cols = order();
  return rows.map((sr) => cols.map((sc) => digits[BASE[sr][sc]]));
}

const key = (p: RC) => p.row * 9 + p.col;
const boxOf = (p: RC) => Math.floor(p.row / 3) * 3 + Math.floor(p.col / 3);
const boxCells = (b: number): RC[] =>
  Array.from({ length: 9 }, (_, i) => ({ row: Math.floor(b / 3) * 3 + Math.floor(i / 3), col: (b % 3) * 3 + (i % 3) }));
const rowCells = (row: number): RC[] => Array.from({ length: 9 }, (_, col) => ({ row, col }));
const colCells = (col: number): RC[] => Array.from({ length: 9 }, (_, row) => ({ row, col }));
const sees = (a: RC, b: RC) => a.row === b.row || a.col === b.col || boxOf(a) === boxOf(b);
const peersOf = (p: RC): RC[] => {
  const out: RC[] = [];
  for (let row = 0; row < 9; row++)
    for (let col = 0; col < 9; col++) if ((row !== p.row || col !== p.col) && sees(p, { row, col })) out.push({ row, col });
  return out;
};
const where = (sol: Grid, d: number): RC[] => {
  const out: RC[] = [];
  for (let row = 0; row < 9; row++) for (let col = 0; col < 9; col++) if (sol[row][col] === d) out.push({ row, col });
  return out;
};

/** Cells showing only the solution digits at `shown`. */
function board(sol: Grid, shown: RC[]): Cells {
  const set = new Set(shown.map(key));
  return cellsFromGivens(sol.map((row, r) => row.map((v, c) => (set.has(r * 9 + c) ? v : 0))));
}

const hl = (ps: RC[], kind: TutorHighlight['kind'], label?: string): TutorHighlight[] =>
  ps.map((p) => ({ ...p, kind, candidates: new Set<number>(), label }));

const list = (ns: number[]) => {
  const s = [...ns].sort((a, b) => a - b).map(String);
  return s.length <= 1 ? s.join('') : `${s.slice(0, -1).join(', ')} and ${s[s.length - 1]}`;
};

/** A few scattered cells outside `avoid`, so the board looks like a real game rather than one lonely line. */
function scatter(sol: Grid, avoid: RC[], n: number, r: () => number, ok: (p: RC) => boolean = () => true): RC[] {
  const taken = new Set(avoid.map(key));
  const all: RC[] = [];
  for (let row = 0; row < 9; row++) for (let col = 0; col < 9; col++) if (!taken.has(row * 9 + col)) all.push({ row, col });
  return shuffle(all, r)
    .filter(ok)
    .slice(0, n);
}

// ---------- Task builders ----------

type UnitKind = 'row' | 'column' | 'box';
const unitCells = (u: UnitKind, i: number) => (u === 'row' ? rowCells(i) : u === 'column' ? colCells(i) : boxCells(i));

/** One empty square left in a row, column or box. */
export function lastSquare(seed: number, unit: UnitKind, index: number, text: string): PlaceStep {
  const r = rng(seed * 7 + 1);
  const sol = solutionFor(seed);
  const cells = unitCells(unit, index);
  const target = cells[Math.floor(r() * 9)];
  const unitShown = cells.filter((p) => key(p) !== key(target));
  // Extra scenery that can't hand the answer over by another route: nothing
  // in the target's other two units.
  const extra = scatter(sol, cells, 10, r, (p) => !sees(p, target));
  const value = sol[target.row][target.col];
  return {
    kind: 'place',
    text,
    cells: board(sol, [...unitShown, ...extra]),
    target: { ...target, value },
    solution: sol,
    zone: cells,
    why: {
      text: `This ${unit} already has ${list(unitShown.map((p) => sol[p.row][p.col]))}. The only number missing is ${value}.`,
      highlights: [...hl(unitShown, 'focus'), ...hl([target], 'target')],
    },
  };
}

/**
 * Scanning: in a box (or row/column), number `d` fits in only one empty
 * square. The other empty squares are ruled out by a `d` in their row or
 * column; `blockers` of them are ruled out that way, the rest are filled.
 */
export function scan(seed: number, unit: UnitKind, index: number, empties: number, text: string): PlaceStep {
  const r = rng(seed * 13 + 5);
  const sol = solutionFor(seed);
  const cells = unitCells(unit, index);
  const target = cells[Math.floor(r() * 9)];
  const d = sol[target.row][target.col];
  const others = shuffle(
    cells.filter((p) => key(p) !== key(target)),
    r,
  );
  const empty = others.slice(0, empties - 1);
  const filled = others.slice(empties - 1);
  const dAt = where(sol, d);
  // For each empty square, find a `d` elsewhere that rules it out: same row
  // or column for a box; for a row, the square's column or box (and so on).
  const blockers = new Map<number, RC>();
  for (const p of empty) {
    const options = dAt.filter((q) => key(q) !== key(target) && sees(p, q) && !cells.some((c) => key(c) === key(q)));
    const pick = options.find((q) => blockers.has(key(q))) ?? options[Math.floor(r() * options.length)];
    blockers.set(key(pick), pick);
  }
  const blockerList = [...blockers.values()];
  const extra = scatter(sol, [...cells, ...blockerList], 8, r, (p) => sol[p.row][p.col] !== d);
  const where1 = unit === 'box' ? 'box' : unit;
  return {
    kind: 'place',
    text,
    cells: board(sol, [...filled, ...blockerList, ...extra]),
    target: { ...target, value: d },
    solution: sol,
    zone: cells,
    why: {
      text: `Each ${d} rules out its whole row, column and box. The ${d}s shown cover every empty square in this ${where1} except one, so the ${d} goes there.`,
      highlights: [...hl(blockerList, 'eliminator'), ...hl(empty, 'focus'), ...hl([target], 'target')],
    },
  };
}

/** A square whose row, column and box already hold the other eight numbers. */
export function onlyOne(seed: number, text: string): PlaceStep {
  const r = rng(seed * 31 + 3);
  const sol = solutionFor(seed);
  const target = { row: Math.floor(r() * 9), col: Math.floor(r() * 9) };
  const value = sol[target.row][target.col];
  const peers = shuffle(peersOf(target), r);
  // One peer per other digit, taken from the shuffled list.
  const shown: RC[] = [];
  const covered = new Set<number>();
  for (const p of peers) {
    const v = sol[p.row][p.col];
    if (v !== value && !covered.has(v)) {
      covered.add(v);
      shown.push(p);
    }
  }
  const extra = scatter(sol, [...peersOf(target), target], 10, r);
  return {
    kind: 'place',
    text,
    cells: board(sol, [...shown, ...extra]),
    target: { ...target, value },
    solution: sol,
    why: {
      text: `Its row, column and box hold ${list([...covered])} between them. That leaves only ${value}.`,
      highlights: [...hl(shown, 'eliminator'), ...hl([target], 'target')],
    },
  };
}

/** Pencil in what could go in one square (2–4 possibilities). */
export function pencilTask(seed: number, text: string): PencilStep {
  const r = rng(seed * 17 + 11);
  const sol = solutionFor(seed);
  const target = { row: Math.floor(r() * 9), col: Math.floor(r() * 9) };
  const value = sol[target.row][target.col];
  const peers = shuffle(peersOf(target), r);
  const wanted = 6 - Math.floor(r() * 2); // rule out 5–6 of the other eight numbers
  const shown: RC[] = [];
  const covered = new Set<number>();
  for (const p of peers) {
    const v = sol[p.row][p.col];
    if (v !== value && !covered.has(v) && covered.size < wanted) {
      covered.add(v);
      shown.push(p);
    }
  }
  // Fill out the neighbourhood with repeats of digits already covered, so it reads like a game.
  for (const p of peers) if (shown.length < 12 && covered.has(sol[p.row][p.col]) && !shown.some((s) => key(s) === key(p))) shown.push(p);
  const answer = [1, 2, 3, 4, 5, 6, 7, 8, 9].filter((n) => !covered.has(n));
  return {
    kind: 'pencil',
    text,
    cells: board(sol, shown),
    target,
    answer,
    why: {
      text: `Its row, column and box already have ${list([...covered])}. Everything else could still go here: ${list(answer)}.`,
      highlights: [...hl(shown, 'eliminator'), ...hl([target], 'target')],
    },
  };
}

// ---------- The basics ----------

/** Turn a task into a worked example: its reasoning shown, nothing to do. */
function worked(step: PlaceStep, text: (d: number) => string): ReadStep {
  return { kind: 'read', text: [text(step.target.value)], cells: step.cells, highlights: step.why.highlights };
}

function introBoard(): Cells {
  const sol = solutionFor(2);
  const r = rng(99);
  return board(sol, scatter(sol, [], 30, r));
}

const intro = introBoard();

export const BASICS: BasicLesson[] = [
  {
    id: 'basics.rules',
    title: 'How Sudoku works',
    blurb: 'The one rule, in a minute.',
    steps: [
      {
        kind: 'read',
        text: [
          'A Sudoku is a 9 × 9 grid of squares. Some already have a number in them. Your job is to fill in the rest.',
          'There’s no maths. The numbers could just as well be colours or letters — you never add anything up.',
        ],
        cells: intro,
      },
      {
        kind: 'read',
        text: ['Each line of squares going across is a row. There are nine rows.'],
        cells: intro,
        highlights: hl(rowCells(3), 'focus'),
      },
      {
        kind: 'read',
        text: ['Each line going down is a column. There are nine of those too.'],
        cells: intro,
        highlights: hl(colCells(5), 'focus'),
      },
      {
        kind: 'read',
        text: ['The thicker lines split the grid into nine boxes, each 3 × 3.'],
        cells: intro,
        highlights: hl(boxCells(6), 'focus'),
      },
      {
        kind: 'read',
        text: [
          'Here’s the whole rule: every row, every column and every box must end up with each number from 1 to 9 exactly once.',
          'So a number can never repeat in a row, a column or a box. That’s all you need to solve any puzzle.',
          'The numbers you start with are fixed. Every puzzle has exactly one answer, and you can always find it by reasoning — never by guessing.',
        ],
        cells: intro,
      },
    ],
  },
  {
    id: 'basics.last',
    title: 'The last empty square',
    blurb: 'Your first numbers.',
    steps: [
      lastSquare(3, 'row', 2, 'This row has one empty square. Which number is missing from it? Tap the empty square, then tap the number.'),
      lastSquare(4, 'column', 6, 'Same idea in a column. Find the one number it’s missing.'),
      lastSquare(5, 'box', 4, 'And in a box. Which number from 1 to 9 isn’t there yet?'),
      {
        kind: 'read',
        text: [
          'Nice. In a real game, a row, column or box with only one empty square is a gift — always fill it in.',
          'Most squares aren’t that easy, though. Next: how to find a number when there are lots of gaps.',
        ],
      },
    ],
  },
  {
    id: 'basics.scan',
    title: 'Scanning for a number',
    blurb: 'The move you’ll use most.',
    steps: [
      {
        kind: 'read',
        text: [
          'Pick a number — say 7 — and a box that doesn’t have one yet.',
          'Any 7 already on the board rules out its whole row and column. Look along those lines into the box and cross off the squares they pass through.',
          'If only one square in the box is left, the 7 goes there.',
        ],
      },
      worked(
        scan(6, 'box', 0, 4, ''),
        (d) => `An example with ${d}. The ${d}s in orange rule out their rows and columns, which covers every empty square in the top-left box except the green one. So the ${d} goes there.`,
      ),
      scan(7, 'box', 4, 3, 'One number fits in only one of this box’s empty squares. Look at the numbers in the rows and columns that run through the box. Can you find it?'),
      scan(8, 'box', 8, 4, 'Try another box.'),
      scan(9, 'box', 2, 5, 'One more — this box has more gaps.'),
      scan(10, 'row', 4, 4, 'It works for rows too. In this row, one number fits in only one square. Check each empty square’s column and box.'),
      scan(11, 'column', 3, 4, 'And columns.'),
    ],
  },
  {
    id: 'basics.only',
    title: 'Only one number fits',
    blurb: 'The same idea, the other way round.',
    steps: [
      {
        kind: 'read',
        text: [
          'Scanning asks “where can this number go?”. You can also ask a square “which number can go here?”.',
          'Check the square’s row, column and box. Every number you see there is ruled out. If eight different numbers are ruled out, the ninth is the answer.',
        ],
      },
      onlyOne(12, 'Find a square where only one number can go, and place it. (Tip: look for a square with lots of numbers around it.)'),
      onlyOne(13, 'Another one.'),
      onlyOne(14, 'And one more.'),
    ],
  },
  {
    id: 'basics.pencil',
    title: 'Pencil marks',
    blurb: 'Notes for when you’re not sure yet.',
    steps: [
      {
        kind: 'read',
        text: [
          'Often a square could still be two or three numbers. Pencil marks are small notes in the corner of a square listing what it could be.',
          'As you place numbers elsewhere, you cross pencil marks off. When a square is down to one, that’s its number.',
          'To add one: turn on Pencil, tap a square, then tap numbers. Tap a number again to remove it.',
        ],
      },
      pencilTask(15, 'Pencil in every number that could still go in the green square. Pencil is already on.'),
      pencilTask(16, 'Again — this square has a different set.'),
      {
        kind: 'read',
        text: [
          'Pencilling every square by hand takes a while. In a game, the wand button at the top fills in pencil marks for every empty square for you.',
          'From here on, lessons start from a board that’s already pencilled in.',
        ],
      },
    ],
  },
];

// ---------- The path ----------

export type PathItem =
  | { kind: 'basic'; lesson: BasicLesson }
  | { kind: 'technique'; technique: TutorTechnique }
  | { kind: 'puzzle'; difficulty: Difficulty; title: string; blurb: string };

export interface Chapter {
  id: string;
  title: string;
  blurb: string;
  items: PathItem[];
}

const t = (technique: TutorTechnique): PathItem => ({ kind: 'technique', technique });

export const CHAPTERS: Chapter[] = [
  {
    id: 'basics',
    title: 'The basics',
    blurb: 'Never played? Start here.',
    items: [
      ...BASICS.map((lesson): PathItem => ({ kind: 'basic', lesson })),
      { kind: 'puzzle', difficulty: 'easy', title: 'Your first puzzle', blurb: 'Solve an Easy puzzle.' },
    ],
  },
  {
    id: 'singles',
    title: 'Singles with pencil marks',
    blurb: 'Reading a pencilled-in board.',
    items: [t('nakedSingle'), t('hiddenSingle')],
  },
  {
    id: 'pairs',
    title: 'Pairs and pointing',
    blurb: 'What you need for Medium.',
    items: [
      t('nakedPair'),
      t('pointingPair'),
      t('boxLineReduction'),
      t('hiddenPair'),
      { kind: 'puzzle', difficulty: 'medium', title: 'Try a Medium', blurb: 'Solve a Medium puzzle.' },
    ],
  },
  {
    id: 'sets',
    title: 'Triples and quads',
    blurb: 'Pairs, but bigger.',
    items: [t('nakedTriple'), t('hiddenTriple'), t('nakedQuad')],
  },
  {
    id: 'shapes',
    title: 'Shapes across the board',
    blurb: 'One number, seen from far away.',
    items: [t('xWing'), t('skyscraper'), t('twoStringKite'), t('emptyRectangle'), t('swordfish')],
  },
  {
    id: 'wings',
    title: 'Wings',
    blurb: 'Cells with two pencil marks working together.',
    items: [
      t('xyWing'),
      t('xyzWing'),
      t('wWing'),
      { kind: 'puzzle', difficulty: 'hard', title: 'Try a Hard', blurb: 'Solve a Hard puzzle.' },
    ],
  },
  {
    id: 'expert',
    title: 'Expert moves',
    blurb: 'For the toughest puzzles.',
    items: [
      t('finnedXWing'),
      t('finnedSwordfish'),
      t('uniqueRectangle'),
      { kind: 'puzzle', difficulty: 'expert', title: 'Take on an Expert', blurb: 'Solve an Expert puzzle.' },
    ],
  },
];

export function itemId(item: PathItem): string {
  return item.kind === 'basic' ? item.lesson.id : item.kind === 'technique' ? item.technique : `puzzle.${item.difficulty}`;
}

/** Where each answer to "How much Sudoku have you played?" starts. */
export const LEVELS = [
  { id: 'new', label: 'Never, or hardly ever', chapter: 'basics' },
  { id: 'rules', label: 'I know the rules but get stuck', chapter: 'basics', item: 'basics.scan' },
  { id: 'easy', label: 'I can solve Easy puzzles', chapter: 'pairs' },
  { id: 'medium', label: 'I can solve Medium puzzles', chapter: 'sets' },
  { id: 'hard', label: 'I can solve Hard puzzles', chapter: 'expert' },
] as const;

export type LevelId = (typeof LEVELS)[number]['id'];

/** Item ids in path order. */
export function pathIds(chapters: Chapter[] = CHAPTERS): string[] {
  return chapters.flatMap((c) => c.items.map(itemId));
}

/** Index in the path where this level starts. */
export function startIndex(level: LevelId, chapters: Chapter[] = CHAPTERS): number {
  const lv = LEVELS.find((l) => l.id === level)!;
  const ids = pathIds(chapters);
  const first = 'item' in lv ? lv.item : chapters.find((c) => c.id === lv.chapter)!.items.map(itemId)[0];
  return Math.max(0, ids.indexOf(first));
}

/** The first item at or after the start that isn't done; null when all done. */
export function nextUp(done: (id: string) => boolean, level: LevelId, chapters: Chapter[] = CHAPTERS): string | null {
  const ids = pathIds(chapters);
  const from = startIndex(level, chapters);
  return ids.slice(from).find((id) => !done(id)) ?? ids.find((id) => !done(id)) ?? null;
}

// ---------- Checking answers (pure, so they can be tested) ----------

/** Why a placed number is wrong, in plain words, or null when it's legal. */
export function clash(cells: Cells, at: RC, value: number): { text: string; with: RC } | null {
  for (const p of peersOf(at)) {
    if (cells[p.row][p.col].value === value) {
      const where = p.row === at.row ? 'row' : p.col === at.col ? 'column' : 'box';
      return { text: `There’s already a ${value} in that ${where}.`, with: p };
    }
  }
  return null;
}
