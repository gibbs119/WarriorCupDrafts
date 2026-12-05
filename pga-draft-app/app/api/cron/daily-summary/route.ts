import { NextRequest, NextResponse } from 'next/server';
import { SCORING_PLAYERS, UNSTARTED_POINTS, TOP_10_POINTS } from '@/lib/constants';
import { calculatePoints } from '@/lib/scoring';
import { getAdminServices, pushToAllUsers } from '@/lib/fcm-admin';
import { requireAdmin } from '@/lib/adminAuth';
import { fetchLeaderboardRaw, parseLeaderboard } from '@/lib/espn';

// Cron: runs at midnight UTC = 8 PM ET every day (schedule: "0 0 * * *")
// Generates a daily AI summary of tournament activity and stores it in Firebase.
// Round 4 generates an extended championship recap including score progression
// and draft grades vs results analysis.
// Uses OpenAI API (gpt-4o-mini) and Firebase Admin SDK (bypasses security rules).

// ── OpenAI ────────────────────────────────────────────────────────────────────
async function callAI(prompt: string, maxTokens = 1500, temperature = 0.95): Promise<string | null> {
  const apiKey = process.env.OPENAI_API_KEY ?? '';
  if (!apiKey) {
    console.error('[daily-summary] OPENAI_API_KEY not set');
    return null;
  }

  try {
    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: 'gpt-4o-mini',
        messages: [{ role: 'user', content: prompt }],
        max_tokens: maxTokens,
        temperature,
      }),
    });

    if (!res.ok) {
      const err = await res.text();
      console.error('[daily-summary] OpenAI error:', res.status, err);
      return null;
    }

    const data = await res.json();
    return data.choices?.[0]?.message?.content ?? null;
  } catch (e) {
    console.error('[daily-summary] OpenAI fetch error:', e);
    return null;
  }
}

export async function GET(req: NextRequest) {
  // Verify cron secret
  const auth = req.headers.get('authorization');
  if (auth !== `Bearer ${process.env.CRON_SECRET}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  return generateSummary();
}

// Also allow admin to trigger manually from the admin UI.
// Previously this accepted a shared secret sent from the browser
// (NEXT_PUBLIC_ADMIN_SEED_SECRET — baked into the public client bundle).
// Now the admin's own ID token + role are verified; no secret is involved.
// GET (the Vercel cron) still uses CRON_SECRET, as it should.
export async function POST(req: NextRequest) {
  const admin = await requireAdmin(req);
  if (admin instanceof NextResponse) return admin;

  const { tournamentId, round } = await req.json();
  return generateSummary(tournamentId, typeof round === 'number' ? round : undefined);
}

async function generateSummary(forceTournamentId?: string, forceRound?: number) {
  try {
    // Use Admin SDK for all Firebase operations — bypasses security rules
    const { db: adminDb, messaging } = getAdminServices();

    // Find the currently active tournament
    const tournamentsSnap = await adminDb.ref('tournaments').get();
    if (!tournamentsSnap.exists()) return NextResponse.json({ error: 'No tournaments' });

    const tournaments = Object.values(tournamentsSnap.val()) as Array<{
      id: string; name: string; status: string; cutLine: number; maxPicks: number;
    }>;

    const activeTournament = forceTournamentId
      ? tournaments.find((t) => t.id === forceTournamentId)
      : tournaments.find((t) => t.status === 'active');

    if (!activeTournament) {
      return NextResponse.json({ skipped: true, reason: 'No active tournament' });
    }

    const tournamentId = activeTournament.id;
    const today = new Date().toISOString().split('T')[0]; // YYYY-MM-DD

    // Check if we already generated today's summary (unless force-triggered by admin)
    if (!forceTournamentId) {
      const existingSnap = await adminDb.ref(`dailySummaries/${tournamentId}/${today}`).get();
      if (existingSnap.exists()) {
        return NextResponse.json({ skipped: true, reason: 'Already generated today' });
      }
    }

    // Load core data
    const [draftSnap, usersSnap, playersSnap, tournamentSnap] = await Promise.all([
      adminDb.ref(`drafts/${tournamentId}`).get(),
      adminDb.ref('users').get(),
      adminDb.ref(`players/${tournamentId}`).get(),
      adminDb.ref(`tournaments/${tournamentId}`).get(),
    ]);

    if (!draftSnap.exists()) return NextResponse.json({ error: 'No draft' });

    const draftState = draftSnap.val();
    const users = usersSnap.exists()
      ? (Object.values(usersSnap.val()) as Array<{ uid: string; username: string }>)
      : [];
    const tournamentMeta = tournamentSnap.exists() ? tournamentSnap.val() : null;
    const espnEventId = tournamentMeta?.espnEventId;

    // Fetch fresh ESPN scores to avoid stale Firebase player cache (same fix as live-odds).
    // Firebase player data can persist from a prior completed tournament with wrong round/scores.
    type PlayerData = {
      name?: string; status?: string; position?: number | null; positionDisplay?: string;
      score?: string; thru?: string; currentRound?: number; round?: number;
      roundScores?: (string | null)[];
    };
    let playersMap: Record<string, PlayerData> = {};
    let playerSource = 'none';
    if (espnEventId) {
      try {
        const espnResult = await fetchLeaderboardRaw(espnEventId);
        if (espnResult) {
          const { players: espnPlayers } = parseLeaderboard(espnResult.data as never);
          const count = Object.keys(espnPlayers).length;
          console.log(`[daily-summary] ESPN fetch (eventId=${espnEventId}): ${count} players`);
          if (count > 0) {
            playersMap = espnPlayers as Record<string, PlayerData>;
            playerSource = `ESPN (${count} players)`;
          }
        } else {
          console.warn(`[daily-summary] ESPN fetch returned null for eventId=${espnEventId}`);
        }
      } catch (e) {
        console.warn('[daily-summary] ESPN fetch failed:', e);
      }
    } else {
      console.warn('[daily-summary] No espnEventId on tournament — cannot fetch live scores');
    }
    if (Object.keys(playersMap).length === 0) {
      playersMap = playersSnap.exists() ? (playersSnap.val() as Record<string, PlayerData>) : {};
      playerSource = playersSnap.exists() ? `Firebase (${Object.keys(playersMap).length} players)` : 'empty';
      console.log(`[daily-summary] Using Firebase player data: ${playerSource}`);
    }

    const picks = draftState.picks ?? [];

    // Build name-based fallback lookup for picks stored without ESPN IDs
    // (same normalization as scoring.ts buildNameLookup).
    const nameLookup = new Map<string, PlayerData>();
    for (const pd of Object.values(playersMap)) {
      if (pd.name) {
        const key = pd.name.toLowerCase().normalize('NFD')
          .replace(/[̀-ͯ]/g, '').replace(/\./g, '')
          .replace(/[-–]/g, ' ').replace(/\s+/g, ' ').trim();
        nameLookup.set(key, pd);
      }
    }

    // Derive cut line from live player data (same logic as leaderboard page).
    // After the cut: active survivors hold positions 1..N → N is the cut line.
    // Fall back to the stored tournament value, then 65.
    const allPlayers = Object.values(playersMap);
    const cutHasBeenMade = allPlayers.some(p => p.status === 'cut');
    const cutLine = (() => {
      if (!cutHasBeenMade) return activeTournament.cutLine ?? 65;
      const survivors = allPlayers.filter(
        p => p.status === 'active' && typeof p.position === 'number' && p.position !== null
      ).length;
      return survivors > 0 ? survivors : (activeTournament.cutLine ?? 65);
    })();

    // Derive round: admin can override via forceRound; otherwise infer from player data
    let currentRound: number;
    if (forceRound && forceRound >= 1 && forceRound <= 4) {
      currentRound = forceRound;
    } else {
      const playerValues = Object.values(playersMap);
      currentRound = playerValues.length > 0
        ? Math.max(1, ...playerValues.map(p => p.currentRound ?? p.round ?? 1).filter(r => r > 0 && r <= 4))
        : 1;
    }
    const dayLabel = currentRound === 1 ? 'Round 1'
      : currentRound === 2 ? 'Round 2'
      : currentRound === 3 ? 'Round 3'
      : 'Final Round';

    const isFinalRound = currentRound === 4;

    // For Round 4: also load trend snapshots and draft grades
    let trendSnapshotsRaw: Record<string, { timestamp: number; hour: string; scores: Record<string, number> }> = {};
    let draftGradesRaw: Record<string, { userId: string; username: string; grade: string; winPct: number; summary: string }> = {};

    if (isFinalRound) {
      const [trendSnap, gradesSnap] = await Promise.all([
        adminDb.ref(`trendSnapshots/${tournamentId}`).get(),
        adminDb.ref(`draftGrades/${tournamentId}`).get(),
      ]);
      if (trendSnap.exists()) trendSnapshotsRaw = trendSnap.val();
      if (gradesSnap.exists()) draftGradesRaw = gradesSnap.val();
    }

    // Build team summaries with live scores
    interface PlayerEntry {
      name: string;
      position: string;
      score: string;
      thru: string;
      status: string;
      points: number;
      currentRoundScore: string | null;  // this round's score for hero/zero identification
      r4Score?: string | null;
    }

    interface TeamEntry {
      userId: string;
      username: string;
      players: PlayerEntry[];
      top3Score: number;
      rank: number;
    }

    const teams: TeamEntry[] = [];

    for (const user of users) {
      const myPicks = picks.filter((p: { userId: string }) => p.userId === user.uid);
      if (myPicks.length === 0) continue;

      const players: PlayerEntry[] = myPicks.map((p: { playerName: string; playerId: string }) => {
        const nameKey = p.playerName.toLowerCase().normalize('NFD')
          .replace(/[̀-ͯ]/g, '').replace(/\./g, '')
          .replace(/[-–]/g, ' ').replace(/\s+/g, ' ').trim();
        const pd: PlayerData = playersMap[p.playerId] ?? nameLookup.get(nameKey) ?? {};
        const position = typeof pd.position === 'number' ? pd.position : null;
        const status = pd.status ?? 'active';
        const points = calculatePoints(position, status, cutLine);

        const currentRoundScore = pd.roundScores?.[currentRound - 1] ?? null;
        const r4Score = pd.roundScores?.[3] ?? null;

        return {
          name: p.playerName,
          position: pd.positionDisplay ?? '-',
          score: pd.score ?? '-',
          thru: pd.thru ?? '-',
          status,
          points,
          currentRoundScore,
          r4Score,
        };
      });

      const sorted = [...players].sort((a, b) => a.points - b.points);
      const top3 = sorted.slice(0, SCORING_PLAYERS);
      const top3Score = top3.reduce((sum, p) => sum + (p.points < UNSTARTED_POINTS ? p.points : 0), 0);

      teams.push({ userId: user.uid, username: user.username, players, top3Score, rank: 0 });
    }

    // Rank teams
    teams.sort((a, b) => a.top3Score - b.top3Score);
    teams.forEach((t, i) => { t.rank = i + 1; });

    const totalTeams = teams.length;

    // ── Scoring system explanation (plain English, used in all prompts) ────────
    // IMPORTANT: TOP_10_POINTS are negative (e.g. T1 = -25). Position 11+ = positive.
    // Lower team total = WINNING. Most negative = champion.
    const scoringRules = [
      `League: ${totalTeams} teams. Each team drafts ${activeTournament.maxPicks} golfers; the BEST 3 count.`,
      `HOW POINTS WORK (lower = better, negative = great):`,
      `  • Finish T1  → ${TOP_10_POINTS[0]} pts (best possible)`,
      `  • Finish T2  → ${TOP_10_POINTS[1]} pts`,
      `  • Finish T3  → ${TOP_10_POINTS[2]} pts`,
      `  • Finish T5  → ${TOP_10_POINTS[4]} pts`,
      `  • Finish T10 → ${TOP_10_POINTS[9]} pts`,
      `  • Finish T11+ → position number as positive pts (e.g. T15 = +15 pts, bad)`,
      `  • Missed cut / WD → ${activeTournament.cutLine + 1} pts (worst outcome)`,
      `The team with the LOWEST (most negative) 3-player total WINS the tournament.`,
    ].join('\n');

    // ── Plain-English standings block (used in R1–R3 prompts) ─────────────────
    const ordinal = (n: number) => {
      const s = ['th','st','nd','rd'];
      const v = n % 100;
      return n + (s[(v - 20) % 10] || s[v] || s[0]);
    };

    const teamsBlock = teams.map((t) => {
      const sorted = [...t.players].sort((a, b) => a.points - b.points);
      const top3  = sorted.slice(0, SCORING_PLAYERS);
      const bench = sorted.slice(top3.length);
      const scoreLabel = t.top3Score < 0
        ? `${t.top3Score} pts (negative = great, top-10 bonuses)`
        : `+${t.top3Score} pts`;
      const pline = (p: PlayerEntry, counting: boolean) => {
        if (p.points >= 9000) return `    [${counting ? 'counts' : 'bench'}] ${p.name}: not yet scored`;
        const pLabel = p.points < 0
          ? `${p.points} pts (top-10 bonus!)`
          : p.status === 'cut' ? `+${p.points} pts (missed cut — worst)`
          : p.status !== 'active' ? `${p.status.toUpperCase()}`
          : `+${p.points} pts (position ${p.position})`;
        const roundPart = p.currentRoundScore && p.currentRoundScore !== '-'
          ? `, R${currentRound}: ${p.currentRoundScore}`
          : '';
        return `    [${counting ? 'counts' : 'bench'}] ${p.name}: ${p.position || 'NS'}${roundPart} — ${pLabel}`;
      };
      return [
        `${ordinal(t.rank)}: ${t.username} — ${scoreLabel}`,
        ...top3.map(p => pline(p, true)),
        ...bench.map(p => pline(p, false)),
      ].join('\n');
    }).join('\n\n');

    // ── Build extra context blocks for Round 4 ────────────────────────────────

    let progressionBlock = '';
    let gradesBlock = '';

    if (isFinalRound) {
      // Score progression: show as RANKINGS at each snapshot (not raw scores)
      // This prevents the AI from misinterpreting negative fantasy points as golf scores
      const snapshots = Object.values(trendSnapshotsRaw)
        .sort((a, b) => a.timestamp - b.timestamp);

      if (snapshots.length > 0) {
        const lines = snapshots.map(snap => {
          const ranked = teams
            .map(t => ({ username: t.username, score: snap.scores[t.userId] ?? 9999 }))
            .sort((a, b) => a.score - b.score);
          const display = ranked.map((t, i) => `${i + 1}.${t.username}`).join(' → ');
          return `${snap.hour}: ${display}`;
        });
        progressionBlock = [
          'Standings order at each hourly snapshot (1st = leading = BEST):',
          ...lines,
        ].join('\n');
      }

      // Draft grades vs final results — plain-English sentences
      const gradeLookup = (t: TeamEntry) =>
        Object.values(draftGradesRaw).find(
          (gr) => gr.userId === t.userId || gr.username === t.username
        );

      const teamsWithGrades = teams.map(t => ({ ...t, g: gradeLookup(t) }));
      const sortedByWinPct = [...teamsWithGrades]
        .sort((a, b) => (b.g?.winPct ?? 0) - (a.g?.winPct ?? 0));
      const projectedRankMap = Object.fromEntries(sortedByWinPct.map((t, i) => [t.userId, i + 1]));

      const gradeLines = teams.map(t => {
        const g = gradeLookup(t);
        const finishLabel = t.rank === 1 ? 'WON THE TOURNAMENT'
          : t.rank === totalTeams ? `finished LAST (${ordinal(t.rank)} of ${totalTeams})`
          : `finished ${ordinal(t.rank)} of ${totalTeams}`;
        if (!g) return `${t.username}: ${finishLabel} — no pre-tournament grade on record`;
        const projRank = projectedRankMap[t.userId];
        const rankDiff = projRank - t.rank;
        const perf = rankDiff > 1 ? 'OUTPERFORMED expectations'
          : rankDiff < -1 ? 'UNDERPERFORMED expectations'
          : 'met expectations';
        return `${t.username}: AI predicted ${ordinal(projRank)} (grade ${g.grade}, ${g.winPct}% win chance) → ACTUALLY ${finishLabel} → ${perf}. AI said: "${g.summary}"`;
      });
      gradesBlock = gradeLines.join('\n');
    }

    let prompt: string;
    let jsonShape: string;

    const winner = teams[0]; // rank 1 = champion (lowest team score)
    const last   = teams[teams.length - 1];

    if (isFinalRound) {
      // Build a plain-English standings summary so the AI never interprets scoring math.
      const standingsSentences = teams.map(t => {
        const sorted = [...t.players].sort((a, b) => a.points - b.points);
        const top3 = sorted.slice(0, SCORING_PLAYERS);
        const top3Names = top3
          .filter(p => p.points < 9000)
          .map(p => {
            const bonus = p.points < 0 ? ` (top-10 bonus)` : p.status === 'cut' ? ` (missed cut)` : '';
            const r4 = p.r4Score ? `, R4: ${p.r4Score}` : '';
            return `${p.name} at ${p.position || '—'}${bonus}${r4}`;
          }).join(', ');
        const finishLabel = t.rank === 1 ? '🏆 1st place WINNER'
          : t.rank === 2 ? '2nd place'
          : t.rank === totalTeams ? `last place (${ordinal(t.rank)})`
          : `${ordinal(t.rank)} place`;
        return `${finishLabel}: ${t.username} — Best 3 golfers: ${top3Names || 'none scored yet'}`;
      }).join('\n');

      // R4-only round scores block — used to pick today's hero/zero independently
      // of the overall tournament standings.  Base it on ALL players (bench too).
      const r4Block = teams.map(t => {
        const withR4 = t.players
          .filter(p => p.r4Score && p.r4Score !== '—' && p.r4Score !== '-')
          .map(p => `  ${p.name} (${t.username}): R4 ${p.r4Score}, final pos ${p.position}`);
        return withR4.join('\n');
      }).filter(Boolean).join('\n');

      prompt = `You are writing the CHAMPIONSHIP FINAL RECAP for ${activeTournament.name} for a private fantasy golf draft league of close friends.

YOUR ONLY JOB: Take the pre-written factual summary below and make it funny, punchy, and worth reading. Add banter, roasting, drama, and personality. DO NOT invent any names, results, or rankings — every fact is already written for you. Your creative input is TONE ONLY.

════════════════════════════════════════
LOCKED FACTS — DO NOT CHANGE ANY OF THIS
════════════════════════════════════════

THE TOURNAMENT WINNER IS: ${winner.username}
THE RUNNER-UP IS: ${teams[1]?.username ?? 'N/A'}
LAST PLACE IS: ${last.username}

${scoringRules}

FINAL STANDINGS (copy these names and places exactly):
${standingsSentences}

${r4Block ? `ROUND 4 SCORES FOR ALL GOLFERS (use this ONLY for the R4 hero/zero, do NOT use final position for this):
${r4Block}
` : ''}${progressionBlock ? `HOW THE LEAD CHANGED OVER THE WEEK (1st = leading at that moment):
${progressionBlock}
` : ''}${gradesBlock ? `PRE-TOURNAMENT PREDICTIONS VS ACTUAL RESULTS:
${gradesBlock}
` : ''}
════════════════════════════════════════
YOUR CREATIVE TASK
════════════════════════════════════════

Write seven sections using ONLY the facts above. Add humor, roasting, drama, and personality — but never change a name, a finish position, or a ranking:

1. **FINAL STANDINGS BREAKDOWN** (~4-5 sentences): Crown ${winner.username} as champion. Roast the lower finishers. Be dramatic — this is the finale. Reference specific golfer names from the standings.

2. **ROUND 4 HERO & ZERO** (2-3 sentences each): Who played the BEST round today (lowest R4 score from the R4 SCORES block above)? Who played the WORST round today (highest R4 score)? Base this ONLY on today's R4 score — not the overall tournament finish. Name the golfer AND their team owner.

3. **TOURNAMENT HERO & ZERO** (2-3 sentences each): Who was the best performer for their team across the ENTIRE tournament (4 rounds)? Who was the biggest bust or disappointment across all 4 rounds? This is separate from today — judge the full week. Name the golfer AND their team owner.

4. **TOURNAMENT CHAMPION VERDICT** (~3 sentences): Declare ${winner.username} the winner. Explain why they won based on their golfers' finishes. Cheeky send-off to everyone else.

5. **TOURNAMENT JOURNEY** (~3-4 sentences): Using the progression data, describe who led early and how it changed. Reference the team names from the standings-over-time data above.

6. **SCORE CHART ANALYSIS** (~3 sentences): What was the most dramatic shift in the standings? Who was on a streak, who collapsed?

7. **DRAFT REPORT CARD** (~4-5 sentences): For each team, compare the pre-tournament prediction to the actual result. Call out the biggest hit (correctly predicted winner?) and miss (predicted to win, finished last?).

Respond ONLY with valid JSON — no markdown, no backticks, no extra text:
{
  "dayLabel": "Final Round",
  "standingsBreakdown": "...",
  "r4HeroName": "...",
  "r4HeroTeam": "...",
  "r4HeroSummary": "...",
  "r4ZeroName": "...",
  "r4ZeroTeam": "...",
  "r4ZeroSummary": "...",
  "heroName": "...",
  "heroTeam": "...",
  "heroSummary": "...",
  "zeroName": "...",
  "zeroTeam": "...",
  "zeroSummary": "...",
  "outlook": "...",
  "tournamentJourney": "...",
  "chartAnalysis": "...",
  "draftReportCard": "..."
}`;

      jsonShape = `{
  "dayLabel", "standingsBreakdown",
  "r4HeroName", "r4HeroTeam", "r4HeroSummary", "r4ZeroName", "r4ZeroTeam", "r4ZeroSummary",
  "heroName", "heroTeam", "heroSummary", "zeroName", "zeroTeam", "zeroSummary",
  "outlook", "tournamentJourney", "chartAnalysis", "draftReportCard"
}`;
      void jsonShape;
    } else {
      prompt = `You are a hilariously snarky but genuinely insightful fantasy golf analyst recapping ${dayLabel} of ${activeTournament.name} for a private fantasy draft league of friends. Be funny, use sports banter, roast the losers, hype the leaders. Keep it punchy and fun.

${scoringRules}

CURRENT STANDINGS after ${dayLabel} (1st place = winning = lowest points):
${teamsBlock}

Write a daily summary with THREE sections. Use ONLY names and rankings from the data above — do not invent results.

1. **STANDINGS BREAKDOWN** (~3-4 sentences): Who's leading and why? Roast the cellar dwellers, hype the leaders. Reference the specific golfers and their positions.

2. **HERO & ZERO OF THE DAY** (2 sentences each): Hero = best individual R${currentRound} round score today (lowest R${currentRound} score shown after position — NOT overall position). Zero = worst R${currentRound} round score. Name the golfer AND the team owner. If R${currentRound} scores are not shown, fall back to best/worst overall position.

3. **TOURNAMENT OUTLOOK** (~2-3 sentences): Who realistically wins from here? Who should start planning their concession speech?

Use the actual player names and usernames from the standings. Add humor but keep the names and positions accurate.

Respond ONLY with valid JSON — no markdown, no backticks, no extra text:
{
  "dayLabel": "${dayLabel}",
  "standingsBreakdown": "...",
  "heroName": "...",
  "heroTeam": "...",
  "heroSummary": "...",
  "zeroName": "...",
  "zeroTeam": "...",
  "zeroSummary": "...",
  "outlook": "..."
}`;
    }

    // Guard: if no player has a real score, the AI can't pick a hero/zero — bail early.
    const hasRealScores = teams.some(t => t.players.some(p => p.points < UNSTARTED_POINTS));
    if (!hasRealScores) {
      const msg = `No live scores found. playerSource=${playerSource}, espnEventId=${espnEventId ?? 'NOT SET'}, teams=${teams.length}`;
      console.error('[daily-summary]', msg);
      return NextResponse.json({ error: msg }, { status: 404 });
    }

    // R4: much lower temperature — the facts are pre-written, AI only adds tone
    const text = await callAI(prompt, isFinalRound ? 2500 : 1500, isFinalRound ? 0.5 : 0.9);
    if (!text) {
      return NextResponse.json({ error: 'AI generation failed — check OPENAI_API_KEY env variable' }, { status: 500 });
    }

    let summaryContent: Record<string, string>;
    try {
      const clean = text.replace(/```json|```/g, '').trim();
      summaryContent = JSON.parse(clean);
    } catch {
      console.error('[daily-summary] JSON parse failed:', text);
      return NextResponse.json({ error: 'AI returned invalid JSON' }, { status: 500 });
    }

    // Validate required fields are present and non-empty
    const requiredFields = ['standingsBreakdown', 'heroName', 'heroTeam', 'heroSummary',
      'zeroName', 'zeroTeam', 'zeroSummary', 'outlook'];
    const missing = requiredFields.filter(f => !summaryContent[f]);
    if (missing.length > 0) {
      console.error('[daily-summary] AI response missing required fields:', missing, text);
      return NextResponse.json({ error: `AI response missing fields: ${missing.join(', ')}` }, { status: 500 });
    }
    if (isFinalRound) {
      const r4Fields = ['r4HeroName', 'r4HeroTeam', 'r4HeroSummary', 'r4ZeroName', 'r4ZeroTeam', 'r4ZeroSummary'];
      const missingR4 = r4Fields.filter(f => !summaryContent[f]);
      if (missingR4.length > 0) {
        console.warn('[daily-summary] R4 recap missing round-4 hero/zero fields:', missingR4);
        // Non-fatal: still save the summary; UI handles missing r4 fields gracefully
      }
    }

    const summary = {
      ...summaryContent,
      tournamentId,
      tournamentName: activeTournament.name,
      date: today,
      isFinalRound,
      generatedAt: Date.now(),
      seen: {},  // tracks which users have dismissed it
    };

    // Write via Admin SDK — bypasses the ".write: false" client rule on dailySummaries
    await adminDb.ref(`dailySummaries/${tournamentId}/${today}`).set(summary);

    // Push notification to all users
    try {
      const summaryDayLabel = (summary as { dayLabel?: string }).dayLabel ?? 'Today\'s';
      const url = `${process.env.NEXT_PUBLIC_APP_URL ?? ''}/recaps`;
      const notifTitle = isFinalRound
        ? `🏆 Championship Recap — ${activeTournament.name}`
        : `📋 ${summaryDayLabel} Recap — ${activeTournament.name}`;
      const notifBody = isFinalRound
        ? 'The full tournament recap, score progression, and draft report card are ready.'
        : 'The round summary and standings breakdown are ready. Check Recaps.';
      await pushToAllUsers(messaging, adminDb, notifTitle, notifBody, url);
    } catch (e) {
      console.warn('[daily-summary] push notification failed:', e);
    }

    return NextResponse.json({ ok: true, date: today, summary });
  } catch (err) {
    console.error('[daily-summary]', err);
    return NextResponse.json({ error: 'Internal error' }, { status: 500 });
  }
}
