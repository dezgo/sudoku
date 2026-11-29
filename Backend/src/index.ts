import type { Env } from './types';
import { jsonError } from './http';
import { authStart, authVerify } from './auth';
import { deleteMe, getMe, getMeGroups, getMeScores, putMe, claimDevice } from './me';
import {
  createGroup,
  getGroupMembers,
  joinGroup,
  leaveGroup,
  renameGroup,
} from './groups';
import { ensureUpcomingDailies, getDailyByPuzzleId, getDailyToday } from './daily';
import { getGroupScores, getGroupStandings, postScore } from './scores';
import { getPrivacyPolicy } from './privacy';
import { getDeleteAccountPage } from './delete-account';
import { getLandingPage } from './landing';
import { getVersion } from './version';
import { getMultiplayerInvitePage } from './multiplayer-invite';
import { getAndroidAssetLinks, getAppleAppSiteAssociation } from './well-known';
import { createSharedPuzzle, getSharedPuzzle, SHARE_NAME_RE } from './shared';
import { postFeedback } from './feedback';
import { postUsage, pruneUsage } from './usage';
import { crewInvitePage, getInvite } from './crew-invite';
import { linkApprove, linkLookup, linkPoll, linkStart } from './link';
import { acceptRequest, getMyInvite, ignoreRequest, introduce, joinCrew, putNote, removeFromCrew } from './crew';
import { getCrew, getEveryone, postPlay, postPulse, prunePresence, ratePlay } from './plays';
import { getAdminReport, sendWeeklyReport } from './report';
import { getStatsPage } from './stats-page';
import { connectCoopGame, createCoopGame, joinCoopGame, listMyCoopGames } from './coop';

export { CoopRoom } from './coop-room';
export { WatchRoom } from './watch-room';
import { connectWatch } from './watch';
import {
  createMultiplayerGame,
  declineMultiplayerGame,
  deletePushToken,
  getMultiplayerGame,
  joinMultiplayerByCode,
  joinMultiplayerGame,
  leaveMultiplayerGame,
  listMyMultiplayerGames,
  postMultiplayerMove,
  processForfeits,
  registerPushToken,
  startMultiplayerGame,
} from './multiplayer';

// Sunday 21:00 UTC = Monday 8am in Sydney during daylight saving (7am otherwise).
// Must match the entry in wrangler.toml [triggers].
const WEEKLY_REPORT_CRON = '0 21 * * SUN';

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    try {
      return await route(req, env, ctx);
    } catch (err) {
      console.error('unhandled error', err);
      return jsonError(500, 'internal_error');
    }
  },

  async scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    if (event.cron === WEEKLY_REPORT_CRON) {
      try {
        await sendWeeklyReport(env);
      } catch (err) {
        console.error('scheduled task: weekly report failed', err);
      }
      try {
        await pruneUsage(env);
      } catch (err) {
        console.error('scheduled task: usage prune failed', err);
      }
      return;
    }
    try {
      await ensureUpcomingDailies(env);
    } catch (err) {
      console.error('scheduled task: dailies failed', err);
    }
    try {
      await processForfeits(env, ctx);
    } catch (err) {
      console.error('scheduled task: forfeits failed', err);
    }
    if (event.cron === '0 * * * *') {
      try {
        await prunePresence(env);
      } catch (err) {
        console.error('scheduled task: presence prune failed', err);
      }
    }
  },
};

async function route(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(req.url);
  const { pathname: path } = url;
  const method = req.method;

  // Public landing page at the root — what users see if they hit the URL
  // listed on the app's store page.
  if (path === '/' && method === 'GET') return getLandingPage();

  // Healthcheck — handy for "is the deploy alive?" curls and uptime probes.
  if (path === '/health' && method === 'GET') {
    return new Response('sudoku-api ok', { headers: { 'content-type': 'text/plain' } });
  }

  // Universal Links / App Links well-known files. iOS + Android verify
  // these to allow https://sudoku.appfoundry.cc/m/* to deep-link straight
  // into the app's join-game flow.
  if (path === '/.well-known/apple-app-site-association' && method === 'GET') {
    return getAppleAppSiteAssociation();
  }
  if (path === '/.well-known/assetlinks.json' && method === 'GET') {
    return getAndroidAssetLinks();
  }

  // Version endpoint — clients check on launch to drive the in-app update
  // prompt. Anonymous; bumped via wrangler.toml [vars] on each release.
  if (path === '/v1/version' && method === 'GET') return getVersion(env);

  // Privacy policy — public-facing page required by Play Store / App Store.
  if (path === '/privacy' && method === 'GET') return getPrivacyPolicy();

  // Private usage stats (admins only — the page checks with /v1/admin/report).
  if ((path === '/stats' || path === '/stats/') && method === 'GET') return getStatsPage();

  // Account deletion landing page — required by Play Store for apps that
  // allow account creation.
  if (path === '/delete-account' && method === 'GET') return getDeleteAccountPage();

  // Multiplayer invite landing page. Recipients see the code + store links;
  // once Universal Links land, this'll deep-link straight into the join
  // flow when the app's installed.
  const inviteMatch = path.match(/^\/m\/([A-Za-z0-9]+)$/);
  if (inviteMatch && method === 'GET') return getMultiplayerInvitePage(inviteMatch[1]!);

  // Shared puzzle link: /p/eagle-maple-lantern opens that board in the web app.
  const shareMatch = path.match(/^\/p\/([a-z-]+)\/?$/);
  if (shareMatch && SHARE_NAME_RE.test(shareMatch[1]!) && method === 'GET') {
    return Response.redirect(`${url.origin}/play/?p=${shareMatch[1]}`, 302);
  }

  // Crew invite link: /g/ABC234 — a link preview saying who's inviting, then on
  // to the web app, which explains what connecting shares before asking.
  const groupLinkMatch = path.match(/^\/g\/([A-Za-z0-9]{4,12})\/?$/);
  if (groupLinkMatch && method === 'GET') return crewInvitePage(env, url.origin, groupLinkMatch[1]!);
  const crewInviteMatch = path.match(/^\/v1\/invite\/([A-Za-z0-9]{4,12})$/);
  if (crewInviteMatch && method === 'GET') return getInvite(env, crewInviteMatch[1]!);

  // Co-op invite link: /c/eagle-maple-lantern opens that live game in the web app.
  const coopLinkMatch = path.match(/^\/c\/([a-z-]+)\/?$/);
  if (coopLinkMatch && SHARE_NAME_RE.test(coopLinkMatch[1]!) && method === 'GET') {
    return Response.redirect(`${url.origin}/play/?coop=${coopLinkMatch[1]}`, 302);
  }

  if (path === '/v1/auth/start' && method === 'POST') return authStart(req, env);
  if (path === '/v1/auth/verify' && method === 'POST') return authVerify(req, env);
  if (path === '/v1/auth/link' && method === 'POST') return linkStart(req, env);
  if (path === '/v1/auth/link/poll' && method === 'POST') return linkPoll(req, env);
  if (path === '/v1/auth/link/approve' && method === 'POST') return linkApprove(req, env);
  if (path.startsWith('/v1/auth/link/') && method === 'GET') return linkLookup(req, env, decodeURIComponent(path.slice('/v1/auth/link/'.length)));

  if (path === '/v1/me' && method === 'GET') return getMe(req, env);
  if (path === '/v1/me' && method === 'PUT') return putMe(req, env);
  if (path === '/v1/me' && method === 'DELETE') return deleteMe(req, env);
  if (path === '/v1/me/groups' && method === 'GET') return getMeGroups(req, env);
  if (path === '/v1/me/scores' && method === 'GET') return getMeScores(req, env);
  if (path === '/v1/me/claim-device' && method === 'POST') return claimDevice(req, env);

  if (path === '/v1/groups' && method === 'POST') return createGroup(req, env);
  if (path === '/v1/groups/join' && method === 'POST') return joinGroup(req, env);

  const membersMatch = path.match(/^\/v1\/groups\/([^/]+)\/members$/);
  if (membersMatch && method === 'GET') return getGroupMembers(req, env, membersMatch[1]!);

  const renameMatch = path.match(/^\/v1\/groups\/([^/]+)$/);
  if (renameMatch && method === 'PUT') return renameGroup(req, env, renameMatch[1]!);

  const leaveMatch = path.match(/^\/v1\/groups\/([^/]+)\/members\/me$/);
  if (leaveMatch && method === 'DELETE') return leaveGroup(req, env, leaveMatch[1]!);

  if (path === '/v1/daily/today' && method === 'GET') return getDailyToday(env);
  const dailyMatch = path.match(/^\/v1\/daily\/(\d+)$/);
  if (dailyMatch && method === 'GET') {
    return getDailyByPuzzleId(env, parseInt(dailyMatch[1]!, 10));
  }

  if (path === '/v1/shared' && method === 'POST') return createSharedPuzzle(req, env);
  const sharedMatch = path.match(/^\/v1\/shared\/([a-z-]+)$/);
  if (sharedMatch && method === 'GET') return getSharedPuzzle(env, sharedMatch[1]!);

  if (path === '/v1/coop' && method === 'POST') return createCoopGame(req, env);
  if (path === '/v1/me/coop' && method === 'GET') return listMyCoopGames(req, env);
  const coopJoinMatch = path.match(/^\/v1\/coop\/([a-z-]+)\/join$/);
  if (coopJoinMatch && method === 'POST') return joinCoopGame(req, env, coopJoinMatch[1]!);
  const coopWsMatch = path.match(/^\/v1\/coop\/([a-z-]+)\/ws$/);
  if (coopWsMatch && method === 'GET') return connectCoopGame(req, env, coopWsMatch[1]!, url.searchParams.get('token'));

  if (path === '/v1/feedback' && method === 'POST') return postFeedback(req, env, ctx);
  if (path === '/v1/usage' && method === 'POST') return postUsage(req, env);
  if (path === '/v1/plays' && method === 'POST') return postPlay(req, env);
  const playMatch = path.match(/^\/v1\/plays\/(\d+)$/);
  if (playMatch && method === 'PUT') return ratePlay(req, env, parseInt(playMatch[1]!, 10));
  if (path === '/v1/crew' && method === 'GET') return getCrew(req, env);
  if (path === '/v1/me/invite' && method === 'GET') return getMyInvite(req, env);
  if (path === '/v1/crew/join' && method === 'POST') return joinCrew(req, env);
  if (path === '/v1/crew/introduce' && method === 'POST') return introduce(req, env);
  const acceptMatch = path.match(/^\/v1\/crew\/requests\/([A-Za-z0-9_-]+)\/accept$/);
  if (acceptMatch && method === 'POST') return acceptRequest(req, env, acceptMatch[1]!);
  const ignoreMatch = path.match(/^\/v1\/crew\/requests\/([A-Za-z0-9_-]+)$/);
  if (ignoreMatch && method === 'DELETE') return ignoreRequest(req, env, ignoreMatch[1]!);
  const noteMatch = path.match(/^\/v1\/crew\/notes\/([A-Za-z0-9_-]+)$/);
  if (noteMatch && method === 'PUT') return putNote(req, env, noteMatch[1]!);
  const crewRemoveMatch = path.match(/^\/v1\/crew\/([A-Za-z0-9_-]+)$/);
  if (crewRemoveMatch && method === 'DELETE') return removeFromCrew(req, env, crewRemoveMatch[1]!);
  if (path === '/v1/pulse' && method === 'POST') return postPulse(req, env);
  const watchMatch = path.match(/^\/v1\/watch\/([A-Za-z0-9]+)\/ws$/);
  if (watchMatch && method === 'GET')
    return connectWatch(req, env, watchMatch[1]!, url.searchParams.get('token'), url.searchParams.get('role'));
  if (path === '/v1/everyone' && method === 'GET') return getEveryone(req, env, url.searchParams.get('device_id'));
  if (path === '/v1/admin/report' && method === 'GET') {
    return getAdminReport(req, env, parseInt(url.searchParams.get('days') ?? '7', 10));
  }

  if (path === '/v1/scores' && method === 'POST') return postScore(req, env);
  const groupScoresMatch = path.match(/^\/v1\/groups\/([^/]+)\/scores\/(\d+)$/);
  if (groupScoresMatch && method === 'GET') {
    return getGroupScores(req, env, groupScoresMatch[1]!, parseInt(groupScoresMatch[2]!, 10));
  }

  const standingsMatch = path.match(/^\/v1\/groups\/([^/]+)\/standings$/);
  if (standingsMatch && method === 'GET') {
    const q = url.searchParams;
    return getGroupStandings(
      req,
      env,
      standingsMatch[1]!,
      parseInt(q.get('from') ?? '', 10),
      parseInt(q.get('to') ?? '', 10),
    );
  }

  // ---- Multiplayer (v3) ---------------------------------------------------
  if (path === '/v1/multiplayer/games' && method === 'POST') {
    return createMultiplayerGame(req, env, ctx);
  }
  if (path === '/v1/multiplayer/join-by-code' && method === 'POST') {
    return joinMultiplayerByCode(req, env);
  }
  if (path === '/v1/me/multiplayer/games' && method === 'GET') {
    return listMyMultiplayerGames(req, env);
  }
  const mpJoinMatch = path.match(/^\/v1\/multiplayer\/games\/([^/]+)\/join$/);
  if (mpJoinMatch && method === 'POST') return joinMultiplayerGame(req, env, mpJoinMatch[1]!);
  const mpDeclineMatch = path.match(/^\/v1\/multiplayer\/games\/([^/]+)\/decline$/);
  if (mpDeclineMatch && method === 'POST') return declineMultiplayerGame(req, env, mpDeclineMatch[1]!);
  const mpLeaveMatch = path.match(/^\/v1\/multiplayer\/games\/([^/]+)\/leave$/);
  if (mpLeaveMatch && method === 'POST') return leaveMultiplayerGame(req, env, ctx, mpLeaveMatch[1]!);
  const mpStartMatch = path.match(/^\/v1\/multiplayer\/games\/([^/]+)\/start$/);
  if (mpStartMatch && method === 'POST') return startMultiplayerGame(req, env, ctx, mpStartMatch[1]!);
  const mpMovesMatch = path.match(/^\/v1\/multiplayer\/games\/([^/]+)\/moves$/);
  if (mpMovesMatch && method === 'POST') return postMultiplayerMove(req, env, ctx, mpMovesMatch[1]!);
  const mpGameMatch = path.match(/^\/v1\/multiplayer\/games\/([^/]+)$/);
  if (mpGameMatch && method === 'GET') return getMultiplayerGame(req, env, mpGameMatch[1]!);

  // Push token registration — not multiplayer-specific but the same infra.
  if (path === '/v1/me/push_token' && method === 'POST') return registerPushToken(req, env);
  if (path === '/v1/me/push_token' && method === 'DELETE') return deletePushToken(req, env);

  return jsonError(404, 'not_found');
}
