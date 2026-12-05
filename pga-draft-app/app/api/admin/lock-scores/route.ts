import { NextRequest, NextResponse } from 'next/server';
import { getAdminSdk, requireAdmin } from '@/lib/adminAuth';
import { fetchLeaderboardRaw, parseLeaderboard } from '@/lib/espn';
import { calculateLeaderboard } from '@/lib/scoring';
import type { DraftPick, AppUser } from '@/lib/types';

export async function POST(req: NextRequest) {
  const admin = await requireAdmin(req);
  if (admin instanceof NextResponse) return admin;

  try {
    const { tournamentId, lockedBy } = await req.json();
    if (!tournamentId) return NextResponse.json({ error: 'Missing tournamentId' }, { status: 400 });

    const { db } = getAdminSdk();

    const tSnap = await db.ref(`tournaments/${tournamentId}`).get();
    if (!tSnap.exists()) return NextResponse.json({ error: 'Tournament not found' }, { status: 404 });
    const t = tSnap.val();

    if (!t.espnEventId) return NextResponse.json({ error: 'No ESPN Event ID set for this tournament' }, { status: 400 });

    // Fetch from ESPN
    const raw = await fetchLeaderboardRaw(t.espnEventId);
    if (!raw) return NextResponse.json({ error: 'ESPN data unavailable — try again in a few minutes' }, { status: 503 });

    const { players: playersMap, cutLine } = parseLeaderboard(
      raw.data as Parameters<typeof parseLeaderboard>[0]
    );

    if (Object.keys(playersMap).length === 0) {
      return NextResponse.json({ error: 'ESPN returned empty player data' }, { status: 503 });
    }

    const draftSnap = await db.ref(`drafts/${tournamentId}/picks`).get();
    const picks: DraftPick[] = draftSnap.exists() ? draftSnap.val() : [];

    const userSnap = await db.ref('users').get();
    const users: AppUser[] = userSnap.exists() ? Object.values(userSnap.val()) : [];

    const userPicksMap: Record<string, { username: string; picks: DraftPick[] }> = {};
    for (const user of users) {
      const up = picks.filter((p) => p.userId === user.uid);
      if (up.length > 0) userPicksMap[user.uid] = { username: user.username, picks: up };
    }

    const teamScores = calculateLeaderboard(userPicksMap, playersMap, cutLine ?? t.cutLine ?? 65);
    const rankedUids = teamScores.map((s) => s.userId);
    const lockedAt = new Date().toISOString();
    const year = new Date(lockedAt).getFullYear();

    await db.ref(`lockedScores/${tournamentId}`).set({
      tournamentId, tournamentName: t.name, year, lockedAt,
      lockedBy: lockedBy ?? 'admin-manual',
      teamScores, playerSnapshot: playersMap,
    });

    await db.ref(`results/${tournamentId}`).update({ rankedOrder: rankedUids, teamScores, lockedAt });

    await db.ref(`tournaments/${tournamentId}`).update({
      scoreLocked: true, scoreLockedAt: lockedAt, status: 'completed',
    });

    // Find and update the next tournament's draft order dynamically
    {
      const tYear = new Date(lockedAt).getFullYear();
      const allTSnap = await db.ref('tournaments').get();
      if (allTSnap.exists()) {
        type TRow = { id: string; year?: number; sequence?: number; status?: string };
        const allT = Object.values(allTSnap.val() as Record<string, TRow>)
          .filter(tt => (!tt.year || tt.year === tYear) && tt.status !== 'completed')
          .sort((a, b) => (a.sequence ?? 99) - (b.sequence ?? 99));
        if (allT.length > 0) {
          await db.ref(`tournaments/${allT[0].id}`).update({ draftOrder: rankedUids });
        }
      }
    }

    return NextResponse.json({ success: true, lockedAt, teamScores, playerCount: Object.keys(playersMap).length });
  } catch (err) {
    console.error('[ManualLock]', err);
    return NextResponse.json({ error: String(err) }, { status: 500 });
  }
}
