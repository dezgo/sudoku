// App-wide state: the iOS ContentView + its stores (GameStore, PuzzleHistory,
// AuthStore, GroupsStore, DailyPuzzleStore, ScoresStore) folded into one
// observable object. Components call `useStore()` and re-render on any
// change — the state is small enough that finer-grained subscriptions would
// be complexity without a payoff.

import { useEffect, useReducer } from 'preact/hooks';
import { Game, type SoundCue } from '../engine/game';
import { difficultyLabel, isDaily, type Difficulty, type Puzzle } from '../engine/types';
import type { TutorHint } from '../engine/tutor';
import { findHint } from '../engine/tutor';
import {
  api,
  ApiError,
  toPuzzle,
  UNAUTHORIZED_EVENT,
  type ApiUser,
  type CrewData,
  type Enjoyment,
  type GroupListItem,
  type Pulse,
  type ScoreSubmission,
} from '../lib/api';
import { playSound } from '../lib/sound';
import { lifelinesUsed, type Lifeline } from '../lib/lifelines';
import {
  KEYS,
  loadHistory,
  loadPrefs,
  loadSaves,
  nextPuzzleId,
  persistHistory,
  persistSaves,
  readJSON,
  writeJSON,
  type GameSave,
  type Prefs,
  type PuzzleResult,
} from '../lib/storage';
import { requestPuzzle } from './puzzles';
import { formatTime, localDailyId } from '../lib/format';
import { deviceId, flushUsage, initUsage, track } from '../lib/usage';

export type Phase = 'home' | 'playing';

/** What kind of game is on screen — for the usage stats only. */
export type GameMode = 'daily' | 'past_daily' | 'practice' | 'shared' | 'coop';

/** Sheets worth counting in the usage stats (the rest are steps inside these). */
const TRACKED_SHEETS = new Set<Sheet['kind']>([
  'newGame', 'games', 'settings', 'leaderboard', 'groupMembers', 'coach', 'history', 'multiplayer', 'feedback', 'share', 'crew', 'everyone',
]);

export type Sheet =
  | { kind: 'newGame' }
  | { kind: 'games' }
  | { kind: 'settings' }
  | { kind: 'signIn'; then?: () => void }
  | { kind: 'solved'; rank: number | null; wasRanked: boolean }
  | { kind: 'completed'; result: PuzzleResult; fanfare: boolean }
  | { kind: 'leaderboard'; puzzleId: number }
  | { kind: 'groupMembers'; group: GroupListItem }
  | { kind: 'groupOnboarding'; mode: 'choose' | 'create' | 'join' }
  | { kind: 'coach' }
  | { kind: 'history' }
  | { kind: 'multiplayer'; gameId?: string }
  | { kind: 'confirmReset' }
  | { kind: 'feedback' }
  | { kind: 'share'; puzzle: Puzzle; seconds?: number }
  | { kind: 'lifelines'; used: Lifeline[] }
  | { kind: 'crew'; tab?: 'recent' | 'favourites'; explain?: boolean }
  | { kind: 'everyone' }
  | { kind: 'person'; id: string }
  | { kind: 'whatsNew' }
  | { kind: 'invite'; code: string }
  | { kind: 'inviteQr' }
  | { kind: 'linkDevice'; code?: string }
  | { kind: 'watch'; id: string; name: string };


interface Identity {
  user: ApiUser;
  token: string;
}

interface DailyCache {
  today: Puzzle;
  tomorrow: Puzzle;
  fetchedAt: number;
}

type Pending = ScoreSubmission & { completed_at: number };

/** Co-op (SPEC §18): the live game this phone is in. */
export interface CoopState {
  name: string;
  me: string;
  players: Record<string, string>; // user id → display name
  online: string[];
  sels: Record<string, number | null>; // where each player is looking (0–80)
  by: (string | null)[]; // who placed each number
  started: boolean;
  connected: boolean;
  /** Lifelines anyone in the game has used — shared, like the board. */
  used: Lifeline[];
}

type CoopMsg =
  | { t: 'state'; values: number[]; by: (string | null)[]; mistakes: number; completed: boolean; used: Lifeline[] }
  | { t: 'used'; used: Lifeline[] }
  | { t: 'cell'; i: number; v: number; by: string | null; mistakes: number }
  | { t: 'presence'; players: Record<string, string>; online: string[]; sels: Record<string, number | null>; started: boolean; elapsed: number }
  | { t: 'sel'; id: string; i: number | null }
  | { t: 'done'; elapsed: number; mistakes: number };

/** Kept on this phone per co-op game: a stable local puzzle id and the player's private notes. */
type CoopLocal = Record<string, { id: number; notes?: number[][]; at: number }>;

type Listener = () => void;

class Store {
  prefs: Prefs = loadPrefs();
  saves: Record<number, GameSave> = loadSaves();
  history: PuzzleResult[] = loadHistory();
  identity: Identity | null = readJSON<Identity | null>(KEYS.identity, null);
  groups: GroupListItem[] = readJSON<GroupListItem[]>(KEYS.groups, []);
  daily: DailyCache | null = readJSON<DailyCache | null>(KEYS.dailyCache, null);
  coachCompleted: Record<string, boolean> = readJSON(KEYS.coach, {});
  /** Academy: the answer to "How much Sudoku have you played?" (null = not asked yet). */
  academyLevel: string | null = readJSON<string | null>(KEYS.academyLevel, null);

  phase: Phase = 'home';
  sheets: Sheet[] = [];
  game: Game | null = null;
  paused = false;
  /** True when the loaded daily is a local stand-in (server unreachable) — unranked. */
  offlineDaily = false;
  loadingPuzzle = false;
  autoPencilPending = false;
  tutor: { hint: TutorHint | null; step: number } | null = null;
  toast: string | null = null;
  /** A newer build is live (see updates.ts). */
  updateReady = false;
  coop: CoopState | null = null;
  private gameMode: GameMode = 'practice';
  /** Hint techniques peeked at in the game on screen — "learnt X-Wing" in the crew feed. */
  private hintTechniques = new Set<string>();
  /** What the crew has been playing (signed in, in a group). */
  crew: CrewData | null = readJSON<CrewData | null>(KEYS.crew, null);
  /** Anonymous live counts: playing right now, solved today's daily. */
  pulse: Pulse | null = null;
  private pulseTimer: number | null = null;
  /** Being watched (this phone is the host): asks waiting for an answer, who's watching, the last reaction. */
  watch: { asks: { id: string; name: string }[]; watchers: { id: string; name: string }[]; reaction: { e: string; name: string; key: number } | null } = {
    asks: [],
    watchers: [],
    reaction: null,
  };
  private watchSocket: WebSocket | null = null;
  private lastBoardSent = '';
  /** The game just solved, for its rating on the Solved sheet. */
  lastPlay: { id: number | null; enjoyment: Enjoyment | null; learnt: boolean | null; techniques: string[] } | null = null;
  private lastColorsTracked = 0;

  private listeners = new Set<Listener>();
  private timer: number | null = null;
  private wasAutoPaused = false;
  /** The co-op game's Game object — never written to the solo saves. */
  private coopGame: Game | null = null;
  private coopSocket: WebSocket | null = null;
  private coopRetry: number | null = null;
  private autoPencilTimer: number | null = null;

  constructor() {
    window.addEventListener(UNAUTHORIZED_EVENT, () => this.signOut());
    initUsage(() => this.token);
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) this.enterBackground();
      else this.enterForeground();
    });
    // pagehide is the last reliable moment on iOS when a PWA is swiped away.
    window.addEventListener('pagehide', () => this.saveProgress());
  }

  // --- Plumbing ---

  subscribe(l: Listener): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  emit(): void {
    // Co-op: tell the room about any lifeline this phone has newly used.
    const c = this.coop;
    if (c?.connected && this.game === this.coopGame && this.game)
      for (const k of lifelinesUsed(this.game))
        if (!c.used.includes(k)) {
          this.coopSend({ t: 'used', k });
          c.used = [...c.used, k]; // the room echoes the full list back
        }
    for (const l of this.listeners) l();
  }

  /** Lifelines used in the game on screen — the whole team's, in co-op. */
  get lifelines(): Lifeline[] {
    if (!this.game) return [];
    const mine = lifelinesUsed(this.game);
    if (!this.coop || this.game !== this.coopGame) return mine;
    return [...new Set([...this.coop.used, ...mine])];
  }

  get token(): string | null {
    return this.identity?.token ?? null;
  }

  get todayId(): number {
    return this.daily?.today.id ?? localDailyId();
  }

  showToast(msg: string, ms = 2600): void {
    this.toast = msg;
    this.emit();
    setTimeout(() => {
      if (this.toast === msg) {
        this.toast = null;
        this.emit();
      }
    }, ms);
  }

  // --- Sheets ---

  open(sheet: Sheet): void {
    if (TRACKED_SHEETS.has(sheet.kind)) track('screen', { s: sheet.kind });
    this.sheets = [...this.sheets, sheet];
    this.emit();
  }

  close(): void {
    this.sheets = this.sheets.slice(0, -1);
    this.emit();
  }

  closeAll(): void {
    this.sheets = [];
    this.emit();
  }

  // --- Preferences ---

  setPref<K extends keyof Prefs>(key: K, value: Prefs[K]): void {
    this.prefs = { ...this.prefs, [key]: value };
    writeJSON(KEYS.prefs, this.prefs);
    // Colour pickers fire on every drag step — count one change per half-minute.
    if (key === 'colors') {
      if (Date.now() - this.lastColorsTracked > 30_000) track('setting', { key });
      this.lastColorsTracked = Date.now();
    } else if (key !== 'difficulty') track('setting', { key, value });
    // Co-op always shows right and wrong — both players see the same board.
    if (this.game && key === 'highlightMistakes' && this.game !== this.coopGame)
      this.game.setHighlightMistakes(value as boolean);
    if (this.game && key === 'highlightConstraints') this.game.setHighlightConstraints(value as boolean);
    this.saveProgress();
    if (key === 'crewCanWatch' || key === 'shareActivity') {
      this.syncWatchHost();
      void this.sendPulse();
    }
    this.emit();
  }

  // --- Timer (SPEC §12) ---

  private startTimer(): void {
    this.stopTimer();
    this.timer = window.setInterval(() => {
      const g = this.game;
      if (!g || this.paused || this.phase !== 'playing' || g.isSolved) return;
      if (this.watch.asks.length) return; // "Ash would like to watch" is on screen: nobody loses time deciding
      if (this.coop && !this.coop.started) return; // co-op clock waits for a partner or a first move
      g.elapsedSeconds++;
      // Persist every 5s so a killed tab loses little time.
      if (g.elapsedSeconds % 5 === 0) this.saveProgress();
      this.emit();
    }, 1000);
  }

  private stopTimer(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
  }

  togglePause(): void {
    this.paused = !this.paused;
    this.wasAutoPaused = false;
    this.cancelAutoPencil();
    this.saveProgress();
    this.emit();
  }

  private enterBackground(): void {
    this.saveProgress();
    this.syncWatchHost(); // a hidden phone can't be watched; ends it for watchers
    if (this.phase !== 'playing' || this.paused) return;
    // Cancel the interval outright rather than relying on the paused flag —
    // browsers batch throttled timers and can fire a burst on return.
    this.paused = true;
    this.wasAutoPaused = true;
    this.stopTimer();
    this.emit();
  }

  private enterForeground(): void {
    track('open');
    void this.sendPulse();
    this.syncWatchHost();
    if (this.coop && !this.coopSocket) this.connectCoop();
    void this.refreshDaily();
    if (this.token) void this.refreshGroups();
    if (!this.wasAutoPaused) return;
    this.paused = false;
    this.wasAutoPaused = false;
    this.startTimer();
    this.emit();
  }

  // --- Saves / history ---

  private onSound = (cue: SoundCue) => {
    if (this.prefs.sound) playSound(cue);
  };

  saveProgress(): void {
    const g = this.game;
    if (!g || g.puzzle.id === 0 || g === this.coopGame) return;
    if (g.hasProgress && !g.isSolved) {
      this.saves = {
        ...this.saves,
        [g.puzzle.id]: { puzzle: g.puzzle, ...g.snapshot(), lastPlayedAt: Date.now() },
      };
    } else if (this.saves[g.puzzle.id]) {
      const { [g.puzzle.id]: _gone, ...rest } = this.saves;
      this.saves = rest;
    } else return;
    persistSaves(this.saves);
  }

  get inProgress(): GameSave[] {
    return Object.values(this.saves).sort((a, b) => b.lastPlayedAt - a.lastPlayedAt);
  }

  get mostRecent(): GameSave | null {
    return this.inProgress[0] ?? null;
  }

  resultFor(puzzleId: number): PuzzleResult | undefined {
    return this.history.find((r) => r.puzzleID === puzzleId);
  }

  clearHistory(): void {
    this.history = [];
    persistHistory(this.history);
    this.emit();
  }

  private loadPuzzle(p: Puzzle, mode: GameMode): void {
    this.saveProgress();
    this.leaveCoop();
    const save = this.saves[p.id];
    this.gameMode = mode;
    if (!save || this.game?.puzzle.id !== p.id) this.hintTechniques = new Set();
    track(save ? 'game_resume' : 'game_start', { mode, difficulty: p.difficulty });
    const g = new Game(
      p,
      { highlightMistakes: this.prefs.highlightMistakes, highlightConstraints: this.prefs.highlightConstraints },
      save,
    );
    g.onSound = this.onSound;
    this.game = g;
    this.paused = false;
    this.wasAutoPaused = false;
    this.tutor = null;
    this.cancelAutoPencil();
    this.phase = 'playing';
    this.startTimer();
    this.emit();
    void this.sendPulse(); // count this player as "playing now" straight away
    this.syncWatchHost();
  }

  resume(save: GameSave, mode?: GameMode): void {
    this.offlineDaily = false;
    const p = save.puzzle;
    this.loadPuzzle(p, mode ?? (isDaily(p) ? (p.id === this.todayId ? 'daily' : 'past_daily') : 'practice'));
  }

  async newGame(difficulty: Difficulty): Promise<void> {
    this.setPref('difficulty', difficulty);
    this.loadingPuzzle = true;
    this.emit();
    try {
      const p = await requestPuzzle(difficulty, nextPuzzleId());
      this.offlineDaily = false;
      this.loadPuzzle(p, 'practice');
    } finally {
      this.loadingPuzzle = false;
      this.emit();
    }
  }

  /** Open a puzzle a friend shared (/p/<name>), resuming it if already started here. */
  async startShared(name: string, intro?: string): Promise<void> {
    this.loadingPuzzle = true;
    this.emit();
    try {
      const r = await api.shared(name);
      const key = JSON.stringify(r.givens);
      const save = Object.values(this.saves).find((sv) => !isDaily(sv.puzzle) && JSON.stringify(sv.puzzle.givens) === key);
      if (save) this.resume(save, 'shared');
      else {
        this.offlineDaily = false;
        this.loadPuzzle({ id: nextPuzzleId(), difficulty: r.difficulty, givens: r.givens, solution: r.solution }, 'shared');
      }
      const who = r.shared_by ?? 'A friend';
      this.showToast(
        intro ??
        (r.sharer_seconds
          ? `${who} did this ${difficultyLabel[r.difficulty]} puzzle in ${formatTime(r.sharer_seconds)}. Your turn!`
          : `${who} shared this ${difficultyLabel[r.difficulty]} puzzle with you.`),
        5000,
      );
    } catch (e) {
      this.showToast(
        e instanceof ApiError && e.kind === 'offline' ? "You're offline." : "That puzzle link didn't work.",
      );
    } finally {
      this.loadingPuzzle = false;
      this.emit();
    }
  }

  // --- Co-op (SPEC §18) ---

  private selIndex(): number | null {
    const s = this.game?.selected;
    return s ? s.row * 9 + s.col : null;
  }

  /** Join (if new) and open a live co-op game. */
  async startCoop(name: string): Promise<void> {
    if (!this.token) {
      this.open({ kind: 'signIn', then: () => void this.startCoop(name) });
      return;
    }
    this.loadingPuzzle = true;
    this.emit();
    try {
      const d = await api.coopJoin(this.token, name);
      this.saveProgress();
      this.leaveCoop();
      const local = readJSON<CoopLocal>(KEYS.coop, {});
      const id = local[name]?.id ?? nextPuzzleId();
      this.gameMode = 'coop';
      this.hintTechniques = new Set();
      track(local[name] ? 'game_resume' : 'game_start', { mode: 'coop', difficulty: d.difficulty, players: d.players.length });
      const g = new Game(
        { id, difficulty: d.difficulty, givens: d.givens, solution: d.solution },
        { highlightMistakes: true, highlightConstraints: this.prefs.highlightConstraints },
      );
      local[name]?.notes?.forEach((n, i) => {
        const cell = g.cells[Math.floor(i / 9)][i % 9];
        if (!cell.isFixed) cell.notes = new Set(n);
      });
      g.onSound = this.onSound;
      g.eraseCorrectAllowed = false;
      this.game = g;
      this.coopGame = g;
      this.coop = {
        name,
        me: this.identity!.user.id,
        players: Object.fromEntries(d.players.map((p) => [p.id, p.display_name ?? 'Player'])),
        online: [],
        sels: {},
        by: Array(81).fill(null),
        started: false,
        connected: false,
        used: [],
      };
      this.saveCoopNotes();
      this.paused = false;
      this.wasAutoPaused = false;
      this.tutor = null;
      this.offlineDaily = false;
      this.cancelAutoPencil();
      this.sheets = [];
      this.phase = 'playing';
      this.startTimer();
      this.connectCoop();
      void this.sendPulse();
    } catch (e) {
      const d = e instanceof ApiError ? e.detail : undefined;
      this.showToast(
        e instanceof ApiError && e.kind === 'offline'
          ? "You're offline."
          : d === 'game_full'
            ? 'That game already has 4 players.'
            : d === 'game_finished'
              ? "That game's already been solved."
              : "That co-op link didn't work.",
      );
    } finally {
      this.loadingPuzzle = false;
      this.emit();
    }
  }

  private connectCoop(): void {
    const c = this.coop;
    if (!c || !this.token) return;
    if (this.coopRetry !== null) clearTimeout(this.coopRetry);
    this.coopRetry = null;
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${location.host}/v1/coop/${c.name}/ws?token=${encodeURIComponent(this.token)}`);
    this.coopSocket = ws;
    ws.onopen = () => {
      if (!this.coop || this.coopSocket !== ws) return;
      this.coop.connected = true;
      this.coopSend({ t: 'sel', i: this.selIndex() });
      this.emit();
    };
    ws.onmessage = (e) => {
      try {
        this.onCoopMessage(JSON.parse(e.data as string) as CoopMsg);
      } catch {
        /* malformed frame */
      }
    };
    ws.onclose = () => {
      if (this.coopSocket !== ws) return;
      this.coopSocket = null;
      if (!this.coop) return;
      this.coop.connected = false;
      this.emit();
      // Keep trying while the game is on screen; returning to the app also reconnects.
      if (!document.hidden) this.coopRetry = window.setTimeout(() => this.connectCoop(), 2000);
    };
  }

  private coopSend(msg: unknown): void {
    if (this.coopSocket?.readyState === WebSocket.OPEN) this.coopSocket.send(JSON.stringify(msg));
  }

  private onCoopMessage(m: CoopMsg): void {
    const c = this.coop;
    const g = this.game;
    if (!c || !g || g !== this.coopGame) return;
    const wasSolved = g.isSolved;
    const at = (i: number) => [Math.floor(i / 9), i % 9] as const;
    switch (m.t) {
      case 'state':
        m.values.forEach((v, i) => g.applyRemote(...at(i), v || null));
        c.by = m.by;
        c.used = m.used ?? [];
        g.mistakeCount = m.mistakes;
        break;
      case 'used':
        c.used = m.used;
        break;
      case 'cell':
        g.applyRemote(...at(m.i), m.v || null);
        c.by = c.by.map((b, k) => (k === m.i ? m.by : b));
        g.mistakeCount = m.mistakes;
        if (m.v) c.started = true; // the server starts the clock on the first number
        if (m.v && m.by && m.by !== c.me && !g.isSolved) this.onSound('place');
        break;
      case 'presence':
        c.players = m.players;
        c.online = m.online;
        c.sels = m.sels;
        c.started = m.started;
        g.elapsedSeconds = m.elapsed;
        break;
      case 'sel':
        c.sels = { ...c.sels, [m.id]: m.i };
        break;
      case 'done': {
        g.elapsedSeconds = m.elapsed;
        g.mistakeCount = m.mistakes;
        const r = this.resultFor(g.puzzle.id);
        if (r) {
          r.elapsedSeconds = m.elapsed;
          r.mistakes = m.mistakes;
          r.lifelines = this.lifelines;
          persistHistory(this.history);
        }
        break;
      }
    }
    // Solved by anyone (or already solved when we arrived): record it once.
    if (!wasSolved && g.isSolved && !this.resultFor(g.puzzle.id)) this.onSolved(g);
    this.emit();
  }

  private saveCoopNotes(): void {
    const c = this.coop;
    const g = this.coopGame;
    if (!c || !g) return;
    const local = readJSON<CoopLocal>(KEYS.coop, {});
    local[c.name] = { id: g.puzzle.id, notes: g.cells.flat().map((x) => [...x.notes]), at: Date.now() };
    // The 20 most recent games are plenty.
    writeJSON(KEYS.coop, Object.fromEntries(Object.entries(local).sort((a, b) => b[1].at - a[1].at).slice(0, 20)));
  }

  leaveCoop(): void {
    if (!this.coop) return;
    this.saveCoopNotes();
    this.coop = null;
    const ws = this.coopSocket;
    this.coopSocket = null;
    ws?.close();
    if (this.coopRetry !== null) clearTimeout(this.coopRetry);
    this.coopRetry = null;
  }

  /** Resolve today's daily (cache → server → local stand-in) and play it. */
  async startDaily(): Promise<void> {
    this.loadingPuzzle = true;
    this.emit();
    try {
      let today = this.cachedToday();
      if (!today) {
        await this.refreshDaily();
        today = this.cachedToday();
      }
      if (today) {
        this.offlineDaily = false;
        this.loadPuzzle(today, 'daily');
      } else {
        // Offline with no cache: a local puzzle under today's id so the
        // player has *something*. Marked unranked; never posted.
        const p = await requestPuzzle('medium', localDailyId());
        this.offlineDaily = true;
        this.loadPuzzle(p, 'daily');
      }
    } finally {
      this.loadingPuzzle = false;
      this.emit();
    }
  }

  /** Play a past daily from the server (or resume its save). */
  async startPastDaily(puzzleId: number): Promise<void> {
    const save = this.saves[puzzleId];
    if (save) return this.resume(save, puzzleId === this.todayId ? 'daily' : 'past_daily');
    this.loadingPuzzle = true;
    this.emit();
    try {
      const p = toPuzzle(await api.daily(puzzleId));
      this.offlineDaily = false;
      this.loadPuzzle(p, puzzleId === this.todayId ? 'daily' : 'past_daily');
    } catch (e) {
      this.showToast(e instanceof ApiError && e.kind === 'offline' ? "You're offline." : "Couldn't load that puzzle.");
    } finally {
      this.loadingPuzzle = false;
      this.emit();
    }
  }

  private cachedToday(): Puzzle | null {
    const d = this.daily;
    if (!d) return null;
    const local = localDailyId();
    // The server's "today" is Sydney time; within a day of the device's date
    // is close enough. Tomorrow's cached puzzle covers the midnight rollover.
    if (Math.abs(d.today.id - local) <= 1 && d.today.id >= local) return d.today;
    if (d.tomorrow.id === local) return d.tomorrow;
    if (Math.abs(d.today.id - local) <= 1) return d.today;
    return null;
  }

  async refreshDaily(): Promise<void> {
    try {
      const r = await api.dailyToday();
      this.daily = { today: toPuzzle(r.today), tomorrow: toPuzzle(r.tomorrow), fetchedAt: Date.now() };
      writeJSON(KEYS.dailyCache, this.daily);
      this.emit();
    } catch {
      /* cached / fallback daily still works */
    }
  }

  goHome(): void {
    // Back from a finished game: the crew may have played meanwhile.
    if (this.game?.isSolved) void this.refreshCrew();
    this.saveProgress();
    this.leaveCoop();
    this.cancelAutoPencil();
    this.tutor = null;
    this.phase = 'home';
    this.stopTimer();
    this.syncWatchHost();
    this.emit();
    void this.sendPulse();
  }

  confirmReset(): void {
    this.game?.reset();
    this.pushWatchBoard();
    this.paused = false;
    this.saveProgress();
    this.startTimer();
    this.emit();
  }

  // --- Moves (each saves + checks for solve) ---

  /** Wrap a game mutation: cancels a pending auto-pencil, saves, detects the solve. */
  act(fn: (g: Game) => void): void {
    const g = this.game;
    if (!g || this.paused || g.isSolved) return;
    if (this.coop && !this.coop.connected) {
      this.showToast('Reconnecting to the game…');
      return;
    }
    const before = JSON.stringify(g.snapshot().cells.map((r) => r.map((c) => [c.value, [...c.notes]])));
    const values = this.coop ? g.cells.flat().map((c) => c.value) : null;
    const sel = this.selIndex();
    fn(g);
    const after = JSON.stringify(g.snapshot().cells.map((r) => r.map((c) => [c.value, [...c.notes]])));
    if (before !== after) this.cancelAutoPencil();
    if (values) {
      // Co-op: numbers go to the room; notes stay on this phone.
      g.cells.flat().forEach((c, i) => {
        if (c.value !== values[i]) this.coopSend(c.value === null ? { t: 'clear', i } : { t: 'place', i, v: c.value });
      });
      if (this.selIndex() !== sel) this.coopSend({ t: 'sel', i: this.selIndex() });
      this.saveCoopNotes();
    }
    if (g.isSolved) this.onSolved(g);
    else {
      this.saveProgress();
      this.pushWatchBoard();
    }
    this.emit();
  }

  private onSolved(g: Game): void {
    this.stopTimer();
    void this.sendPulse();
    this.pushWatchBoard();
    this.syncWatchHost(); // tells watchers "done" and closes
    this.tutor = null;
    const result: PuzzleResult = {
      puzzleID: g.puzzle.id,
      completedAt: Date.now(),
      elapsedSeconds: g.elapsedSeconds,
      mistakes: g.mistakeCount,
      puzzle: g.puzzle,
      lifelines: this.lifelines,
    };
    track('game_finish', {
      mode: this.coop ? 'coop' : this.gameMode,
      difficulty: g.puzzle.difficulty,
      seconds: g.elapsedSeconds,
      mistakes: g.mistakeCount,
      lifelines: result.lifelines,
    });
    this.recordPlay(g);
    this.history = [result, ...this.history.filter((r) => r.puzzleID !== g.puzzle.id)];
    persistHistory(this.history);
    this.saveProgress(); // solved → removes the save
    const ranked = isDaily(g.puzzle) && !this.offlineDaily && !this.coop;
    this.sheets = [{ kind: 'solved', rank: null, wasRanked: ranked }];
    if (ranked) {
      void this.submitScore({
        puzzle_id: g.puzzle.id,
        elapsed_seconds: g.elapsedSeconds,
        mistakes: g.mistakeCount,
        hints_used: g.hintsUsed,
        pencil_assists_used: g.pencilAssistsUsed,
        highlight_mistakes_was_on: g.highlightMistakesEverOn,
        highlight_rules_was_on: g.highlightConstraintsEverOn,
      });
    }
  }

  // --- Crew (finished games, ratings, feed) ---

  /** Tell the crew about a finished game — unless the player turned that off. */
  private recordPlay(g: Game): void {
    this.lastPlay = null;
    if (!this.prefs.shareActivity || this.offlineDaily) return;
    const mode: GameMode = this.coop ? 'coop' : this.gameMode;
    const daily = isDaily(g.puzzle) && !this.coop;
    // Without an account only dailies and shared boards can be rated: other
    // boards have no name anyone else could open.
    if (!this.token && !daily && mode !== 'shared') return;
    const play = { id: null as number | null, enjoyment: null as Enjoyment | null, learnt: null as boolean | null, techniques: [...this.hintTechniques] };
    this.lastPlay = play;
    const token = this.token;
    const device = token ? undefined : deviceId();
    api
      .postPlay(token, {
        device_id: device,
        mode: daily ? (g.puzzle.id === this.todayId ? 'daily' : 'past_daily') : mode === 'daily' || mode === 'past_daily' ? 'practice' : mode,
        difficulty: g.puzzle.difficulty,
        ...(daily ? { puzzle_id: g.puzzle.id } : { givens: g.puzzle.givens }),
        techniques: play.techniques,
        completed_at: Date.now(),
      })
      .then((r) => {
        play.id = r.id;
        // Rated before the post came back: send the answers now.
        if (r.id !== null && (play.enjoyment !== null || play.learnt !== null))
          void api.ratePlay(token, r.id, { enjoyment: play.enjoyment, learnt: play.learnt, device_id: device }).catch(() => {});
      })
      .catch(() => {
        /* best effort — the feed just won't show this one */
      });
  }

  /** Answer "How was it?" / "Learn anything?" on the Solved sheet. Tapping the same answer again clears it. */
  ratePlay(answer: { enjoyment?: Enjoyment; learnt?: boolean }): void {
    const play = this.lastPlay;
    if (!play) return;
    const change: { enjoyment?: Enjoyment | null; learnt?: boolean | null } = {};
    if (answer.enjoyment !== undefined) change.enjoyment = play.enjoyment = play.enjoyment === answer.enjoyment ? null : answer.enjoyment;
    if (answer.learnt !== undefined) change.learnt = play.learnt = play.learnt === answer.learnt ? null : answer.learnt;
    track('feature', { f: 'rated', ...change });
    if (play.id !== null)
      void api.ratePlay(this.token, play.id, { ...change, device_id: this.token ? undefined : deviceId() }).catch(() => {});
    this.emit();
  }

  // --- Being watched (watch-room.ts) ---

  /** Host a watch room while a solo game is on screen and the player allows crew asks. */
  private syncWatchHost(): void {
    const g = this.game;
    const should =
      !!this.token &&
      this.crewMates.length > 0 &&
      this.prefs.shareActivity &&
      this.prefs.crewCanWatch &&
      this.phase === 'playing' &&
      !!g &&
      !g.isSolved &&
      !this.coop &&
      !document.hidden;
    if (should && !this.watchSocket) this.openWatchHost();
    else if (!should && this.watchSocket) this.closeWatchHost(g?.isSolved ? 'done' : 'stop');
  }

  private openWatchHost(): void {
    const me = this.identity!.user.id;
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${location.host}/v1/watch/${me}/ws?role=host&token=${encodeURIComponent(this.token!)}`);
    this.watchSocket = ws;
    this.lastBoardSent = '';
    ws.onmessage = (e) => {
      let m: { t: string; id?: string; name?: string; e?: string };
      try {
        m = JSON.parse(e.data as string);
      } catch {
        return;
      }
      if (m.t === 'ask' && m.id) {
        if (this.prefs.alwaysAllowWatch) this.allowWatcher(m.id, m.name ?? 'Someone');
        else if (!this.watch.asks.some((a) => a.id === m.id)) {
          this.watch.asks = [...this.watch.asks, { id: m.id, name: m.name || 'Someone' }];
          const id = m.id;
          // Unanswered for 15 seconds counts as "not now".
          setTimeout(() => {
            if (this.watch.asks.some((a) => a.id === id)) this.denyWatcher(id);
          }, 15_000);
        }
      } else if (m.t === 'gone' && m.id) {
        this.watch.asks = this.watch.asks.filter((a) => a.id !== m.id);
        this.watch.watchers = this.watch.watchers.filter((a) => a.id !== m.id);
      } else if (m.t === 'react' && m.e) {
        const key = Date.now();
        this.watch.reaction = { e: m.e, name: m.name || 'Someone', key };
        setTimeout(() => {
          if (this.watch.reaction?.key === key) {
            this.watch.reaction = null;
            this.emit();
          }
        }, 2600);
      }
      this.emit();
    };
    ws.onclose = () => {
      if (this.watchSocket !== ws) return;
      this.watchSocket = null;
      this.watch = { asks: [], watchers: [], reaction: null };
      this.emit();
    };
  }

  private closeWatchHost(why: 'stop' | 'done'): void {
    const ws = this.watchSocket;
    this.watchSocket = null;
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: why }));
    ws?.close();
    this.watch = { asks: [], watchers: [], reaction: null };
  }

  private watchSend(msg: unknown): void {
    if (this.watchSocket?.readyState === WebSocket.OPEN) this.watchSocket.send(JSON.stringify(msg));
  }

  allowWatcher(id: string, name?: string): void {
    const ask = this.watch.asks.find((a) => a.id === id);
    this.watch.asks = this.watch.asks.filter((a) => a.id !== id);
    if (!this.watch.watchers.some((w) => w.id === id)) this.watch.watchers = [...this.watch.watchers, { id, name: ask?.name ?? name ?? 'Someone' }];
    this.watchSend({ t: 'allow', id });
    track('feature', { f: 'watch_allowed' });
    this.lastBoardSent = '';
    this.pushWatchBoard();
    this.emit();
  }

  denyWatcher(id: string): void {
    this.watch.asks = this.watch.asks.filter((a) => a.id !== id);
    this.watchSend({ t: 'deny', id });
    this.emit();
  }

  stopWatchers(): void {
    this.watchSend({ t: 'stop' });
    this.watch.watchers = [];
    this.emit();
  }

  /** Send the board to anyone watching — numbers, pencil marks and where the player is looking. */
  private pushWatchBoard(): void {
    const g = this.game;
    if (!g || !this.watch.watchers.length || g === this.coopGame) return;
    const cells = g.cells.flat();
    const msg = JSON.stringify({
      t: 'board',
      difficulty: g.puzzle.difficulty,
      daily: isDaily(g.puzzle),
      fixed: cells.map((c) => (c.isFixed ? 1 : 0)),
      values: cells.map((c) => c.value ?? 0),
      notes: cells.map((c) => [...c.notes].sort()),
      sel: this.selIndex(),
      solved: g.isSolved,
    });
    if (msg === this.lastBoardSent) return;
    this.lastBoardSent = msg;
    if (this.watchSocket?.readyState === WebSocket.OPEN) this.watchSocket.send(msg);
  }

  /** Heartbeat for "playing right now": on launch, on return, and every minute while the app is on screen. */
  private async sendPulse(): Promise<void> {
    if (document.hidden) return;
    try {
      this.pulse = await api.pulse(this.token, {
        device_id: deviceId(),
        playing: this.phase === 'playing' && !this.paused && !!this.game && !this.game.isSolved,
        visible: this.prefs.shareActivity,
        watchable: this.prefs.shareActivity && this.prefs.crewCanWatch,
      });
      this.emit();
    } catch {
      /* offline: keep the last numbers */
    }
  }

  private startPulse(): void {
    void this.sendPulse();
    if (this.pulseTimer === null) this.pulseTimer = window.setInterval(() => void this.sendPulse(), 60_000);
  }

  /** The people in my crew (not me). */
  get crewMates() {
    return this.crew?.people.filter((p) => !p.you) ?? [];
  }

  async refreshCrew(): Promise<void> {
    if (!this.token) {
      if (this.crew) {
        this.crew = null;
        writeJSON(KEYS.crew, this.crew);
        this.emit();
      }
      return;
    }
    try {
      this.crew = await api.crew(this.token);
      writeJSON(KEYS.crew, this.crew);
      this.emit();
    } catch {
      /* keep what we had */
    }
  }

  /** Save my private note on someone ("" clears it). */
  async saveNote(userId: string, note: string): Promise<boolean> {
    if (!this.token || !this.crew) return false;
    try {
      await api.crewNote(this.token, userId, note);
      const notes = { ...this.crew.notes };
      if (note.trim()) notes[userId] = note.trim().slice(0, 200);
      else delete notes[userId];
      this.crew = { ...this.crew, notes };
      writeJSON(KEYS.crew, this.crew);
      track('feature', { f: 'crew_note' });
      this.emit();
      return true;
    } catch (e) {
      this.showToast(e instanceof ApiError && e.kind === 'offline' ? "You're offline." : "Couldn't save the note. Try again.");
      return false;
    }
  }

  /** Answer "Bec wants to connect". Ignoring is silent — they just keep waiting. */
  async answerRequest(userId: string, accept: boolean): Promise<void> {
    if (!this.token) return;
    try {
      if (accept) {
        const r = await api.crewAccept(this.token, userId);
        if (r?.status === 'waiting') {
          const name = this.crew?.requests.find((q) => q.id === userId)?.name ?? 'they';
          this.showToast(`Done. You’ll be connected once ${name} says yes too.`, 5000);
        }
      } else await api.crewIgnore(this.token, userId);
      track('feature', { f: accept ? 'crew_accept' : 'crew_ignore' });
      await this.refreshCrew();
    } catch (e) {
      this.showToast(e instanceof ApiError && e.kind === 'offline' ? "You're offline." : "That didn't work. Try again.");
    }
  }

  /**
   * Introduce two people in my crew. They each get asked; nothing tells me
   * whether they were already connected.
   */
  async introduce(a: string, b: string): Promise<boolean> {
    if (!this.token) return false;
    try {
      await api.crewIntroduce(this.token, a, b);
      track('feature', { f: 'crew_introduce' });
      if (this.crew) {
        const pair = a < b ? `${a}|${b}` : `${b}|${a}`;
        this.crew = { ...this.crew, introduced: [...(this.crew.introduced ?? []), pair] };
        writeJSON(KEYS.crew, this.crew);
        this.emit();
      }
      return true;
    } catch (e) {
      this.showToast(e instanceof ApiError && e.kind === 'offline' ? "You're offline." : "That didn't work. Try again.");
      return false;
    }
  }

  /** Remove someone from my crew — both ways, quietly. */
  async removeFromCrew(userId: string): Promise<void> {
    if (!this.token) return;
    try {
      await api.crewRemove(this.token, userId);
      await this.refreshCrew();
    } catch (e) {
      this.showToast(e instanceof ApiError && e.kind === 'offline' ? "You're offline." : "Couldn't remove them. Try again.");
    }
  }

  /** The link a friend taps to join: your group if you have one, else just the app. */
  inviteLink(): { text: string; url: string } {
    const code = this.crew?.invite_code;
    return code
      ? {
          text: 'Come play the daily sudoku with me! It’s free, and just between the two of us:',
          url: `${location.origin}/g/${code}`,
        }
      : { text: 'Come play sudoku with me! A free daily puzzle:', url: `${location.origin}/play/` };
  }

  /** Arrived from a friend's /g/<code> link: connect the two of us. */
  async joinGroupByLink(code: string): Promise<void> {
    if (!this.token) return;
    try {
      const r = await api.crewJoin(this.token, code.toUpperCase());
      track('feature', { f: r.status === 'requested' ? 'crew_request' : 'joined_by_link' });
      await this.refreshCrew();
      this.showToast(
        r.status === 'requested'
          ? `Asked ${r.name} to connect. You’ll see each other’s games once they accept.`
          : r.status === 'already'
            ? `You and ${r.name} are already in each other’s crew.`
            : `You and ${r.name} are now connected.`,
        6000,
      );
      this.open({ kind: 'crew', explain: true });
    } catch (e) {
      this.showToast(
        e instanceof ApiError && e.kind === 'offline'
          ? "You're offline — try the link again later."
          : e instanceof ApiError && e.detail === 'thats_you'
            ? "That's your own invite link — send it to a friend."
            : "That invite link didn't work. Ask your friend for a new one.",
      );
    }
  }

  /** Play a board from the crew feed or favourites. */
  tryFromCrew(item: { puzzle_id: number | null; name: string | null; who?: string; enjoyment?: Enjoyment | null }): void {
    track('feature', { f: 'crew_try' });
    this.closeAll();
    if (item.puzzle_id !== null) void this.startPastDaily(item.puzzle_id);
    else if (item.name) {
      const feeling = item.enjoyment === 3 ? ' and loved it' : item.enjoyment === 2 ? ' and enjoyed it' : '';
      void this.startShared(item.name, item.who ? `${item.who} played this one${feeling}. Your turn!` : 'A crew favourite. Enjoy!');
    }
  }

  // --- Assists ---

  tapAutoPencil(): void {
    if (!this.game || this.paused || this.game.isSolved) return;
    this.cancelAutoPencil();
    track('feature', { f: 'auto_pencil' });
    this.autoPencilPending = true;
    // 3s cancel window so the player never sees marks they're about to undo (SPEC §13.11).
    this.autoPencilTimer = window.setTimeout(() => {
      this.autoPencilTimer = null;
      this.autoPencilPending = false;
      if (this.game?.autoPencil()) {
        this.saveProgress();
        this.pushWatchBoard();
      }
      this.emit();
    }, 3000);
    this.emit();
  }

  cancelAutoPencil(): void {
    if (this.autoPencilTimer !== null) clearTimeout(this.autoPencilTimer);
    this.autoPencilTimer = null;
    if (this.autoPencilPending) {
      this.autoPencilPending = false;
      this.emit();
    }
  }

  openTutor(): void {
    const g = this.game;
    if (!g || this.paused || g.isSolved) return;
    const hint = findHint(g.cells);
    track('feature', { f: 'hint', found: !!hint, technique: hint?.technique ?? null });
    if (hint) this.hintTechniques.add(hint.technique);
    // Charged on peek, not on apply — the idea is in their head either way.
    if (hint) {
      g.noteHintViewed();
      this.saveProgress();
    }
    this.tutor = { hint, step: 0 };
    this.emit();
  }

  tutorStep(delta: number): void {
    if (!this.tutor?.hint) return;
    const n = this.tutor.hint.steps.length;
    this.tutor = { ...this.tutor, step: Math.max(0, Math.min(n - 1, this.tutor.step + delta)) };
    this.emit();
  }

  applyTutor(): void {
    const hint = this.tutor?.hint;
    this.tutor = null;
    if (hint) this.act((g) => g.applyTutorHint(hint));
    else this.emit();
  }

  closeTutor(): void {
    this.tutor = null;
    this.emit();
  }

  // --- Identity ---

  async startSignIn(email: string): Promise<void> {
    await api.authStart(email.trim().toLowerCase());
    writeJSON(KEYS.pendingSignIn, { email: email.trim(), sentAt: Date.now() });
  }

  /**
   * A code sent in the last 15 minutes (its lifetime on the server) that
   * hasn't been used yet. Fetching the code means leaving the app for the
   * mail app, and the phone often throws the page away meanwhile — so the
   * sign-in sheet must be able to come back at "Enter code" rather than
   * starting over. Starting over sends a new code, which cancels the one
   * already in the inbox (Derek's dad got stuck in exactly that loop,
   * 30 Oct 2026).
   */
  pendingSignIn(): { email: string; sentAt: number } | null {
    const p = readJSON<{ email: string; sentAt: number } | null>(KEYS.pendingSignIn, null);
    if (!p || this.token || Date.now() - p.sentAt > 15 * 60 * 1000) return null;
    return p;
  }

  clearPendingSignIn(): void {
    writeJSON(KEYS.pendingSignIn, null);
  }

  /** Returns true when the new account still needs a display name. */
  async verifySignIn(email: string, code: string): Promise<boolean> {
    const r = await api.authVerify(email.trim().toLowerCase(), code.trim());
    this.identity = { user: r.user, token: r.token };
    writeJSON(KEYS.identity, this.identity);
    this.clearPendingSignIn();
    this.emit();
    void this.afterSignIn();
    return r.needs_display_name || !r.user.display_name;
  }

  /** Signed in by another device approving this one's code. Returns true when it still needs a display name. */
  signedInByLink(r: { token: string; user: ApiUser; needs_display_name: boolean }): boolean {
    this.identity = { user: r.user, token: r.token };
    writeJSON(KEYS.identity, this.identity);
    this.clearPendingSignIn();
    track('feature', { f: 'signed_in_by_link' });
    this.emit();
    void this.afterSignIn();
    return r.needs_display_name || !r.user.display_name;
  }

  /**
   * Sign in with a token handed over by the store app's shell (the old native
   * app kept the player's sign-in; the wrapper passes it once so they don't
   * have to sign in again). Ignored if already signed in or the token is stale.
   */
  async adoptToken(token: string): Promise<void> {
    if (this.token) return;
    try {
      const user = await api.me(token);
      this.identity = { user, token };
      writeJSON(KEYS.identity, this.identity);
      this.emit();
      void this.afterSignIn();
    } catch {
      // Expired or revoked — they'll just sign in as normal.
    }
  }

  async setDisplayName(name: string): Promise<void> {
    if (!this.token) return;
    const user = await api.putMe(this.token, name.trim());
    this.identity = { ...this.identity!, user };
    writeJSON(KEYS.identity, this.identity);
    this.emit();
  }

  private async afterSignIn(): Promise<void> {
    await Promise.all([this.refreshGroups(), this.flushPending(), this.syncRemoteHistory(), this.claimDevice()]);
  }

  /** Games finished here while signed out move to the account (the crew sees them). */
  private async claimDevice(): Promise<void> {
    if (!this.token) return;
    try {
      await api.claimDevice(this.token, deviceId());
    } catch {
      /* best effort: retried on the next sign-in */
    }
  }

  signOut(): void {
    if (this.watchSocket) this.closeWatchHost('stop');
    this.identity = null;
    this.groups = [];
    this.crew = null;
    writeJSON(KEYS.crew, this.crew);
    this.lastPlay = null;
    writeJSON(KEYS.identity, null);
    writeJSON(KEYS.groups, null);
    this.emit();
  }

  async deleteAccount(): Promise<void> {
    if (!this.token) return;
    await api.deleteMe(this.token);
    this.signOut();
  }

  async refreshGroups(): Promise<void> {
    if (!this.token) return;
    try {
      this.groups = await api.meGroups(this.token);
      writeJSON(KEYS.groups, this.groups);
      this.emit();
      // Joined, left or started a crew anywhere: the crew view follows.
      await this.refreshCrew();
    } catch {
      /* keep the cached list */
    }
  }

  /** Pull completed dailies from the server so a new device shows its history. Local wins on conflict. */
  async syncRemoteHistory(): Promise<void> {
    if (!this.token) return;
    try {
      const remote = await api.meScores(this.token);
      const have = new Set(this.history.map((r) => r.puzzleID));
      const added = remote
        .filter((s) => !have.has(s.puzzle_id))
        .map(
          (s): PuzzleResult => ({
            puzzleID: s.puzzle_id,
            completedAt: s.completed_at,
            elapsedSeconds: s.elapsed_seconds,
            mistakes: s.mistakes,
            puzzle: { id: s.puzzle_id, difficulty: s.difficulty, givens: s.givens, solution: s.solution },
          }),
        );
      if (!added.length) return;
      this.history = [...this.history, ...added].sort((a, b) => b.completedAt - a.completedAt);
      persistHistory(this.history);
      this.emit();
    } catch {
      /* best effort */
    }
  }

  // --- Scores ---

  private async submitScore(s: ScoreSubmission): Promise<void> {
    if (!this.token) {
      this.enqueue(s);
      return;
    }
    try {
      const rank = await api.postScore(this.token, s);
      const top = this.sheets[this.sheets.length - 1];
      if (top?.kind === 'solved') {
        this.sheets = [...this.sheets.slice(0, -1), { ...top, rank }];
        this.emit();
      }
    } catch {
      this.enqueue(s);
    }
  }

  private enqueue(s: ScoreSubmission): void {
    const q = readJSON<Pending[]>(KEYS.pendingScores, []);
    q.push({ ...s, completed_at: Date.now() });
    writeJSON(KEYS.pendingScores, q);
  }

  async flushPending(): Promise<void> {
    if (!this.token) return;
    const q = readJSON<Pending[]>(KEYS.pendingScores, []);
    if (!q.length) return;
    const remaining: Pending[] = [];
    for (const item of q) {
      try {
        // Sent with its own solve time, so a month of signed-out dailies lands on the right days.
        await api.postScore(this.token, item);
      } catch (e) {
        // Retry only transient failures; a 4xx will never succeed.
        if (e instanceof ApiError && (e.kind === 'offline' || e.status >= 500)) remaining.push(item);
      }
    }
    writeJSON(KEYS.pendingScores, remaining);
  }

  // --- Coach ---

  markCoachComplete(technique: string): void {
    if (!this.coachCompleted[technique]) track('feature', { f: 'coach_done', technique });
    this.coachCompleted = { ...this.coachCompleted, [technique]: true };
    writeJSON(KEYS.coach, this.coachCompleted);
    this.emit();
  }

  setAcademyLevel(level: string | null): void {
    if (level) track('feature', { f: 'academy_level', level });
    this.academyLevel = level;
    writeJSON(KEYS.academyLevel, level);
    this.emit();
  }

  // --- Launch ---

  async launch(): Promise<void> {
    track('open');
    void flushUsage();
    this.startPulse();
    // Came back from the mail app to a fresh page: pick the sign-in up where it was.
    if (this.pendingSignIn() && !this.sheets.some((s) => s.kind === 'signIn')) this.open({ kind: 'signIn' });
    await Promise.all([
      this.refreshDaily(),
      this.token ? this.refreshGroups() : null,
      this.token ? this.flushPending() : null,
      this.token ? this.syncRemoteHistory() : null,
    ]);
  }
}

export const store = new Store();

export function useStore(): Store {
  const [, force] = useReducer((n: number, _: void) => n + 1, 0);
  useEffect(() => store.subscribe(() => force()), []);
  return store;
}
