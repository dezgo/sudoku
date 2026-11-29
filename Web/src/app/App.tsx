import { LinkDeviceSheet } from '../ui/DeviceLink';
import { useEffect } from 'preact/hooks';
import { store, useStore, type Sheet } from './store';
import { warmBuffers } from './puzzles';
import { applyUpdate, startUpdateChecks } from './updates';
import { api } from '../lib/api';
import { applyColors } from '../lib/colors';
import { Home } from '../ui/Home';
import { Play } from '../ui/Play';
import { AcademySheet } from '../ui/Academy';
import { InviteQrSheet } from '../ui/InviteQr';
import { CrewSheet, EveryoneSheet, InviteSheet, PersonSheet, WhatsNewSheet } from '../ui/Crew';
import { WatchSheet } from '../ui/Watch';
import { LifelinesSheet } from '../ui/Lifelines';
import { HistorySheet } from '../ui/History';
import { MultiplayerSheet } from '../ui/Multiplayer';
import { CompletedSheet, ConfirmResetSheet, GamesSheet, NewGameSheet, ShareSheet, SolvedSheet } from '../ui/sheets';
import { FeedbackSheet, GroupMembersSheet, GroupOnboardingSheet, LeaderboardSheet, SettingsSheet, SignInSheet } from '../ui/social';

function renderSheet(sheet: Sheet, i: number) {
  switch (sheet.kind) {
    case 'newGame':
      return <NewGameSheet key={i} />;
    case 'games':
      return <GamesSheet key={i} />;
    case 'settings':
      return <SettingsSheet key={i} />;
    case 'feedback':
      return <FeedbackSheet key={i} />;
    case 'signIn':
      return <SignInSheet key={i} then={sheet.then} />;
    case 'solved':
      return <SolvedSheet key={i} rank={sheet.rank} wasRanked={sheet.wasRanked} />;
    case 'completed':
      return <CompletedSheet key={i} result={sheet.result} fanfare={sheet.fanfare} />;
    case 'leaderboard':
      return <LeaderboardSheet key={i} puzzleId={sheet.puzzleId} />;
    case 'groupMembers':
      return <GroupMembersSheet key={i} group={sheet.group} />;
    case 'groupOnboarding':
      return <GroupOnboardingSheet key={i} mode={sheet.mode} />;
    case 'coach':
      return <AcademySheet key={i} />;
    case 'history':
      return <HistorySheet key={i} />;
    case 'multiplayer':
      return <MultiplayerSheet key={i} gameId={sheet.gameId} />;
    case 'confirmReset':
      return <ConfirmResetSheet key={i} />;
    case 'lifelines':
      return <LifelinesSheet key={i} used={sheet.used} />;
    case 'share':
      return <ShareSheet key={i} puzzle={sheet.puzzle} seconds={sheet.seconds} />;
    case 'crew':
      return <CrewSheet key={i} tab={sheet.tab} explain={sheet.explain} />;
    case 'everyone':
      return <EveryoneSheet key={i} />;
    case 'invite':
      return <InviteSheet key={i} code={sheet.code} />;
    case 'inviteQr':
      return <InviteQrSheet key={i} />;
    case 'linkDevice':
      return <LinkDeviceSheet key={i} code={sheet.code} />;
    case 'whatsNew':
      return <WhatsNewSheet key={i} />;
    case 'person':
      return <PersonSheet key={i} id={sheet.id} />;
    case 'watch':
      return <WatchSheet key={i} id={sheet.id} name={sheet.name} />;
  }
}

/** `/play/?join=CODE` — the web counterpart of the apps' /m/<code> universal link. */
function handleJoinLink() {
  const params = new URLSearchParams(location.search);
  const code = params.get('join');
  if (!code) return;
  history.replaceState(null, '', location.pathname);
  const join = async () => {
    try {
      const g = await api.mpJoinByCode(store.token!, code.toUpperCase());
      store.open({ kind: 'multiplayer', gameId: g.id });
    } catch {
      store.showToast("Couldn't join that game — it may have started or ended.");
      store.open({ kind: 'multiplayer' });
    }
  };
  if (store.token) void join();
  else store.open({ kind: 'signIn', then: () => void join() });
}

/**
 * `/play/#signin=<token>` — the store app's shell hands over the sign-in the
 * old native app had, once, so updating the app doesn't sign anyone out. In
 * the fragment so it never reaches a server log; removed from the address at once.
 */
function handleAppHandoff() {
  const m = /(?:^#|&)signin=([^&]+)/.exec(location.hash);
  if (!m) return;
  history.replaceState(null, '', location.pathname + location.search);
  void store.adoptToken(decodeURIComponent(m[1]));
}

/**
 * `/play/?link=K7P4QM` — another device's sign-in QR, read by the phone's own
 * camera app instead of the in-app scanner. Works where that opens the same
 * storage as the app (Android); otherwise the sheet says where to scan from.
 */
function handleDeviceLink() {
  const code = new URLSearchParams(location.search).get('link');
  if (!code) return;
  history.replaceState(null, '', location.pathname);
  store.open({ kind: 'linkDevice', code });
}

/** `/play/?game=<id>` — the iPhone app opening a multiplayer game from a notification. */
function handleGameLink() {
  const id = new URLSearchParams(location.search).get('game');
  if (!id) return;
  history.replaceState(null, '', location.pathname);
  if (store.token) store.open({ kind: 'multiplayer', gameId: id });
}

/** `/play/?group=ABC234` — a friend's invite (the Worker redirects /g/<code> here): sign in, then join. */
function handleGroupLink() {
  const code = new URLSearchParams(location.search).get('group');
  if (!code) return;
  history.replaceState(null, '', location.pathname);
  // Say exactly what connecting shares before anything is sent.
  store.open({ kind: 'invite', code });
}

/** `/play/?p=eagle-maple-lantern` — a shared puzzle (the Worker redirects /p/<name> here). */
function handleShareLink() {
  const params = new URLSearchParams(location.search);
  const coop = params.get('coop');
  if (coop) {
    // `/play/?coop=<name>` — a co-op invite (the Worker redirects /c/<name> here).
    history.replaceState(null, '', location.pathname);
    void store.startCoop(coop.toLowerCase());
    return;
  }
  const name = params.get('p');
  if (!name) return;
  history.replaceState(null, '', location.pathname);
  void store.startShared(name.toLowerCase());
}

export function App() {
  const s = useStore();

  useEffect(() => {
    void s.launch();
    warmBuffers();
    startUpdateChecks();
    handleAppHandoff();
    handleJoinLink();
    handleGameLink();
    handleGroupLink();
    handleShareLink();
    handleDeviceLink();
  }, []);

  // Inside the iPhone app: tell the shell who's signed in, so it can register
  // for game notifications under that account (see iOS/Sudoku/ShellApp.swift).
  useEffect(() => {
    const shell = (window as unknown as { webkit?: { messageHandlers?: { sudokuShell?: { postMessage(m: unknown): void } } } })
      .webkit?.messageHandlers?.sudokuShell;
    if (!shell) return;
    shell.postMessage(s.token ? { type: 'signedIn', token: s.token } : { type: 'signedOut' });
  }, [s.token]);

  // Chosen colours go on <html> inline, so they win in light and dark alike.
  useEffect(() => applyColors(s.prefs.colors), [s.prefs.colors]);

  // Appearance: "system" leaves the media query in charge.
  useEffect(() => {
    const root = document.documentElement;
    if (s.prefs.appearance === 'system') root.removeAttribute('data-theme');
    else root.setAttribute('data-theme', s.prefs.appearance);
  }, [s.prefs.appearance]);

  return (
    <>
      {s.updateReady && (
        <div class="update-bar" role="status">
          <span>A new version of Sudoku Crew is ready — tap to get it.</span>
          <button class="btn compact primary" onClick={applyUpdate}>
            Update
          </button>
        </div>
      )}
      {s.phase === 'playing' && s.game ? <Play /> : <Home />}
      {s.sheets.map(renderSheet)}
      {s.loadingPuzzle && (
        <div class="veil">
          <div class="card">
            <div class="spinner" style={{ margin: '0 auto 10px' }} />
            Building your puzzle…
          </div>
        </div>
      )}
      {s.toast && (
        <div class="toast" role="status">
          {s.toast}
        </div>
      )}
    </>
  );
}
