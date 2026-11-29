// Academy (SPEC §13.11b): the learning path. A first visit asks how much
// Sudoku the player has played and starts them at the right chapter; the
// basics lessons run here (BasicPlay), the technique lessons are the Coach's
// (CoachPlay), and each level's chapter ends with a real puzzle.

import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { useStore } from '../app/store';
import {
  CHAPTERS,
  LEVELS,
  clash,
  itemId,
  nextUp,
  pathIds,
  startIndex,
  type BasicLesson,
  type BasicStep,
  type Chapter,
  type LevelId,
  type PathItem,
  type RC,
} from '../engine/academy';
import { validScenarios, type CoachScenario } from '../engine/coach';
import { techniqueLabel, type TutorHighlight } from '../engine/tutor';
import { cloneCells, difficultyLabel, type Cells, type Difficulty } from '../engine/types';
import { playSound } from '../lib/sound';
import { track } from '../lib/usage';
import { Board } from './Board';
import { CoachPlay } from './Coach';
import { Icon } from './icons';
import { Sheet } from './Sheet';

type Store = ReturnType<typeof useStore>;

/** The path with any technique whose boards don't validate left out. */
function liveChapters(scenarios: CoachScenario[]): Chapter[] {
  const ok = new Set(scenarios.map((s) => s.technique));
  return CHAPTERS.map((c) => ({ ...c, items: c.items.filter((i) => i.kind !== 'technique' || ok.has(i.technique)) })).filter(
    (c) => c.items.length > 0,
  );
}

function solvedTier(s: Store, d: Difficulty): boolean {
  return s.history.some((r) => r.puzzle?.difficulty === d);
}

function isDone(s: Store, item: PathItem): boolean {
  return item.kind === 'puzzle' ? solvedTier(s, item.difficulty) : !!s.coachCompleted[itemId(item)];
}

function itemTitle(item: PathItem): string {
  return item.kind === 'basic' ? item.lesson.title : item.kind === 'technique' ? techniqueLabel(item.technique) : item.title;
}

export function AcademySheet() {
  const s = useStore();
  const scenarios = useMemo(() => validScenarios(), []);
  const chapters = useMemo(() => liveChapters(scenarios), [scenarios]);
  const [active, setActive] = useState<PathItem | null>(null);
  const [picking, setPicking] = useState(false);
  const [showEarlier, setShowEarlier] = useState(false);

  const level = (LEVELS.some((l) => l.id === s.academyLevel) ? s.academyLevel : null) as LevelId | null;
  const all = chapters.flatMap((c) => c.items);
  const byId = (id: string | null) => (id ? (all.find((i) => itemId(i) === id) ?? null) : null);
  const done = (id: string) => {
    const it = byId(id);
    return it ? isDone(s, it) : false;
  };

  const open = (item: PathItem) => {
    if (item.kind === 'puzzle') {
      track('feature', { f: 'academy_puzzle', difficulty: item.difficulty });
      s.closeAll();
      void s.newGame(item.difficulty);
      return;
    }
    track('feature', { f: item.kind === 'basic' ? 'academy_basic' : 'coach_lesson', technique: itemId(item) });
    setActive(item);
  };

  /** After finishing `item`: the next lesson along the path, if there is one. */
  const after = (item: PathItem): PathItem | null => {
    const ids = pathIds(chapters);
    return byId(ids[ids.indexOf(itemId(item)) + 1] ?? null);
  };
  const nextFrom = (item: PathItem) => {
    const n = after(item);
    return n ? () => open(n) : undefined;
  };

  if (active?.kind === 'basic')
    return (
      <BasicPlay
        key={active.lesson.id}
        lesson={active.lesson}
        next={after(active)}
        onBack={() => setActive(null)}
        onNext={nextFrom(active)}
      />
    );
  if (active?.kind === 'technique') {
    const sc = scenarios.find((x) => x.technique === active.technique)!;
    return <CoachPlay key={sc.id} scenario={sc} backLabel="Academy" onBack={() => setActive(null)} onNext={nextFrom(active)} />;
  }

  if (!level || picking)
    return (
      <Sheet title="Academy">
        <p style={{ marginTop: 4 }}>
          <b>How much Sudoku have you played?</b>
        </p>
        <p class="muted" style={{ marginTop: 0 }}>
          We’ll start you in the right place. You can always go back to earlier lessons.
        </p>
        <div class="group">
          {LEVELS.map((l) => (
            <button
              key={l.id}
              class="row"
              onClick={() => {
                s.setAcademyLevel(l.id);
                setPicking(false);
              }}
            >
              <div class="grow">{l.label}</div>
              {level === l.id ? <Icon name="check" size={18} /> : <Icon name="chevronRight" size={18} />}
            </button>
          ))}
        </div>
      </Sheet>
    );

  const upNextId = nextUp(done, level, chapters);
  const upNext = byId(upNextId);
  const start = startIndex(level, chapters);
  const ids = pathIds(chapters);
  const startChapter = chapters.find((c) => c.items.some((i) => itemId(i) === ids[start]))!;
  const doneCount = all.filter((i) => isDone(s, i)).length;

  return (
    <Sheet title="Academy">
      {upNext ? (
        <div class="academy-next">
          <div class="sub">{doneCount === 0 ? 'Start here' : 'Up next'}</div>
          <div class="academy-next-title">{itemTitle(upNext)}</div>
          <button class="btn primary" onClick={() => open(upNext)}>
            {upNext.kind === 'puzzle'
              ? `Play ${/^[AEIOU]/.test(difficultyLabel[upNext.difficulty]) ? 'an' : 'a'} ${difficultyLabel[upNext.difficulty]} puzzle` : doneCount === 0 ? 'Start' : 'Continue'}
          </button>
        </div>
      ) : (
        <div class="academy-next">
          <div style={{ color: 'var(--gold)' }}>
            <Icon name="trophy" size={40} />
          </div>
          <div class="academy-next-title">You’ve finished the Academy</div>
          <div class="sub">Every lesson is still here if you want a refresher.</div>
        </div>
      )}

      {start > 0 && !showEarlier && (
        <div class="group" style={{ marginTop: 18 }}>
          <button class="row" onClick={() => setShowEarlier(true)}>
            <div class="grow">
              <div>Earlier lessons</div>
              <div class="sub">Optional — the basics and anything before your start.</div>
            </div>
            <span class="muted">
              <Icon name="chevronRight" size={18} />
            </span>
          </button>
        </div>
      )}

      {chapters.map((c) => {
        const before = ids.indexOf(itemId(c.items[c.items.length - 1])) < start;
        if (before && !showEarlier) return null;
        return (
          <div key={c.id}>
            <div class="section-title">
              {c.title}
              {c.id === startChapter.id && <span class="academy-tag">Your start</span>}
              {before && <span class="academy-tag quiet">Optional</span>}
            </div>
            <div class="group">
              {c.items.map((item) => {
                const id = itemId(item);
                const d = isDone(s, item);
                return (
                  <button key={id} class={`row${id === upNextId ? ' academy-current' : ''}`} onClick={() => open(item)}>
                    <div class="grow">
                      <div>{itemTitle(item)}</div>
                      <div class="sub">
                        {item.kind === 'basic' ? item.lesson.blurb : item.kind === 'puzzle' ? item.blurb : c.blurb}
                      </div>
                    </div>
                    {d ? (
                      <span style={{ color: 'var(--gold)' }}>
                        <Icon name={item.kind === 'puzzle' ? 'seal' : 'trophy'} size={20} />
                      </span>
                    ) : (
                      <span class="muted">
                        <Icon name={item.kind === 'puzzle' ? 'play' : 'chevronRight'} size={18} />
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        );
      })}

      <div class="stack center" style={{ marginTop: 18 }}>
        <button class="link" onClick={() => setPicking(true)}>
          Change where I start
        </button>
      </div>
    </Sheet>
  );
}

// ---------- A basics lesson ----------

function BasicPlay({
  lesson,
  next,
  onBack,
  onNext,
}: {
  lesson: BasicLesson;
  next: PathItem | null;
  onBack: () => void;
  onNext?: () => void;
}) {
  const s = useStore();
  const [i, setI] = useState(0);
  const [finished, setFinished] = useState(false);
  const step = lesson.steps[i];
  const top = useRef<HTMLDivElement>(null);
  // Each step starts at the top, so its instructions are never scrolled away.
  useEffect(() => {
    top.current?.closest('.sheet-body')?.scrollTo(0, 0);
  }, [i, finished]);

  const forward = () => {
    if (i < lesson.steps.length - 1) setI(i + 1);
    else {
      s.markCoachComplete(lesson.id);
      if (s.prefs.sound) playSound('solved');
      setFinished(true);
    }
  };

  return (
    <Sheet
      title={lesson.title}
      left={
        <button class="link" onClick={onBack}>
          <span style={{ display: 'inline-flex', alignItems: 'center' }}>
            <Icon name="chevronLeft" size={18} /> Academy
          </span>
        </button>
      }
    >
      <div ref={top} />
      {finished ? (
        <div class="stack center" style={{ marginTop: 24 }}>
          <div style={{ color: 'var(--gold)' }}>
            <Icon name="trophy" size={52} />
          </div>
          <b>Lesson done: {lesson.title}</b>
          {onNext && next ? (
            <>
              <button class="btn primary" onClick={onNext}>
                {next.kind === 'puzzle' ? next.title : 'Next lesson'}
              </button>
              <button class="link" onClick={onBack}>
                Back to Academy
              </button>
            </>
          ) : (
            <button class="btn primary" onClick={onBack}>
              Back to Academy
            </button>
          )}
        </div>
      ) : (
        <>
          <div class="academy-dots" aria-label={`Step ${i + 1} of ${lesson.steps.length}`}>
            {lesson.steps.map((_, k) => (
              <span key={k} class={k < i ? 'done' : k === i ? 'on' : ''} />
            ))}
          </div>
          {step.kind === 'read' ? (
            <ReadView step={step} onBack={i > 0 ? () => setI(i - 1) : undefined} onNext={forward} />
          ) : (
            <TaskView key={i} step={step} onNext={forward} />
          )}
        </>
      )}
    </Sheet>
  );
}

function ReadView({ step, onBack, onNext }: { step: Extract<BasicStep, { kind: 'read' }>; onBack?: () => void; onNext: () => void }) {
  return (
    <>
      <div class="coach-intro coach-lesson">
        {step.text.map((p, k) => (
          <p key={k}>{p}</p>
        ))}
      </div>
      {step.cells && <Board mini cells={step.cells} look={() => ({})} tutor={step.highlights ?? null} />}
      <div class="tutor-ctrls">
        {onBack && (
          <button class="btn" onClick={onBack}>
            Back
          </button>
        )}
        <button class="btn primary" onClick={onNext}>
          Next
        </button>
      </div>
    </>
  );
}

const same = (a: RC | null, b: RC) => !!a && a.row === b.row && a.col === b.col;

function TaskView({ step, onNext }: { step: Extract<BasicStep, { kind: 'place' | 'pencil' }>; onNext: () => void }) {
  const s = useStore();
  const pencil = step.kind === 'pencil';
  const [cells, setCells] = useState<Cells>(() => cloneCells(step.cells));
  const [sel, setSel] = useState<RC | null>(pencil ? step.target : null);
  const [msg, setMsg] = useState<{ text: string; tone: 'bad' | 'good' } | null>(null);
  const [wrong, setWrong] = useState<RC | null>(null);
  const [clashAt, setClashAt] = useState<RC | null>(null);
  const [showing, setShowing] = useState(false);
  const [done, setDone] = useState(false);
  const zone = step.kind === 'place' ? (step.zone ?? []) : [];

  const succeed = (text: string) => {
    setDone(true);
    setMsg({ text, tone: 'good' });
    if (s.prefs.sound) playSound('unitComplete');
  };

  const enter = (n: number) => {
    if (done || !sel) return;
    const cell = cells[sel.row][sel.col];
    if (cell.isFixed) return;
    const next = cloneCells(cells);
    // Clear an earlier wrong guess before anything else.
    if (wrong) next[wrong.row][wrong.col].value = null;
    setWrong(null);
    setClashAt(null);
    const target = next[sel.row][sel.col];

    if (step.kind === 'pencil') {
      if (target.notes.has(n)) {
        target.notes.delete(n);
        setMsg(null);
      } else {
        const c = clash(next, sel, n);
        if (c) {
          setMsg({ text: `${c.text} So ${n} can’t go here.`, tone: 'bad' });
          setClashAt(c.with);
          setCells(next);
          return;
        }
        target.notes.add(n);
        setMsg(null);
      }
      setCells(next);
      const notes = [...target.notes].sort((a, b) => a - b).join();
      if (notes === step.answer.join()) succeed(`That’s all of them: ${step.answer.join(', ')}.`);
      return;
    }

    // Placing a number.
    target.value = n;
    target.notes = new Set();
    setCells(next);
    const c = clash(next, sel, n);
    if (same(sel, step.target) && n === step.target.value) {
      succeed('That’s it!');
    } else if (c) {
      setWrong(sel);
      setClashAt(c.with);
      setMsg({ text: c.text, tone: 'bad' });
      if (s.prefs.sound) playSound('mistake');
    } else if (step.solution[sel.row][sel.col] === n) {
      // Right number, but not the square this task is about. Keep it.
      next[sel.row][sel.col].isFixed = true;
      setCells(next);
      setMsg({
        text: zone.length ? 'Correct — nice spot! But there’s one to find in the shaded squares too.' : 'Correct — nice spot! There’s another one to find too.',
        tone: 'good',
      });
    } else {
      setWrong(sel);
      setMsg({
        text: same(sel, step.target)
          ? `${n} isn’t in its row, column or box yet, but that doesn’t prove it goes here. Look for the number that has nowhere else to go.`
          : 'That one isn’t certain yet. Look again, or tap Show me.',
        tone: 'bad',
      });
    }
  };

  const erase = () => {
    if (done || !sel || cells[sel.row][sel.col].isFixed) return;
    const next = cloneCells(cells);
    next[sel.row][sel.col].value = null;
    next[sel.row][sel.col].notes = new Set();
    setCells(next);
    setWrong(null);
    setClashAt(null);
    setMsg(null);
  };

  const highlights: TutorHighlight[] | null = showing ? step.why.highlights : null;
  const selVal = sel ? cells[sel.row][sel.col].value : null;

  return (
    <div class="academy-task">
      <div class="coach-intro">{step.text}</div>
      <Board
        mini
        cells={showing ? step.cells : cells}
        tutor={highlights}
        onTap={pencil ? undefined : (r, c) => setSel(same(sel, { row: r, col: c }) ? null : { row: r, col: c })}
        look={(r, c) => {
          const p = { row: r, col: c };
          const v = cells[r][c].value;
          return {
            sel: same(sel, p),
            match: selVal !== null && v === selVal && !same(sel, p),
            zone: zone.some((z) => same(z, p)),
            err: same(wrong, p) || same(clashAt, p),
            locked: cells[r][c].isFixed,
          };
        }}
      />
      {showing ? (
        <div class="sheet-body" style={{ padding: 0 }}>
          <p class="tutor-narr" aria-live="polite">
            {step.why.text}
          </p>
          <div class="tutor-ctrls">
            <button class="btn primary" onClick={() => setShowing(false)}>
              Now you try
            </button>
          </div>
        </div>
      ) : done ? (
        <div class="stack center">
          <div class="academy-msg good">{msg?.text}</div>
          <button class="btn primary" onClick={onNext}>
            Next
          </button>
        </div>
      ) : (
        <>
          <div class={`academy-msg ${msg?.tone ?? ''}`} aria-live="polite">
            {msg?.text ?? (pencil ? '' : sel ? 'Now tap a number.' : 'Tap an empty square.')}
          </div>
          <div class="pad" style={{ margin: '0 auto' }}>
            <div class="pad-digits">
              {[1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => (
                <button key={n} class="pad-digit" onClick={() => enter(n)}>
                  {n}
                </button>
              ))}
            </div>
            <div class="pad-tools">
              {pencil && (
                <button class="tool on" disabled>
                  <Icon name="pencil" size={17} /> Pencil
                </button>
              )}
              <button class="tool" onClick={erase}>
                <Icon name="erase" size={17} /> Erase
              </button>
              <button
                class="tool"
                onClick={() => {
                  track('feature', { f: 'academy_show_me' });
                  setShowing(true);
                }}
              >
                <Icon name="cap" size={17} /> Show me
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
