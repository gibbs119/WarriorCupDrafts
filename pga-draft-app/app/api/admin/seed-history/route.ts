import { NextRequest, NextResponse } from 'next/server';
import { getAdminSdk, requireAdmin } from '@/lib/adminAuth';
import HISTORICAL_DATA from '@/historical_clean.json';

interface HistoricalRecord {
  id: string;
  tournamentId: string;
  name: string;
  year: number;
  users: string[];
  picks: Record<string, string[]>;
  picksPerUser: number;
  playerScores?: Record<string, Record<string, number>>; // username → golfer → position
  hasScores: boolean;
}

// One-shot historical import, triggered manually from the admin UI.
// Previously guarded by the CRON_SECRET sent from the browser via
// NEXT_PUBLIC_CRON_SECRET (baked into the public client bundle — not a
// secret). Now the caller's own ID token + admin role are verified instead.
export async function POST(req: NextRequest) {
  const admin = await requireAdmin(req);
  if (admin instanceof NextResponse) return admin;

  const { db } = getAdminSdk();
  const { overwrite = false } = await req.json().catch(() => ({}));
  const imported: string[] = [];
  const skipped: string[] = [];
  const errors: string[] = [];

  for (const record of HISTORICAL_DATA as unknown as HistoricalRecord[]) {
    const key = record.id;
    try {
      if (!overwrite) {
        const existing = await db.ref(`historicalDrafts/${key}`).get();
        if (existing.exists()) { skipped.push(key); continue; }
      }

      // Convert picks into a display-friendly structure
      const picksByUser: Record<string, { username: string; picks: { playerName: string; pickNumber: number }[] }> = {};
      let globalPick = 0;
      for (const [username, golfers] of Object.entries(record.picks)) {
        picksByUser[username] = {
          username,
          picks: (golfers as string[]).map((name) => ({
            playerName: name,
            pickNumber: ++globalPick,
          })),
        };
      }

      await db.ref(`historicalDrafts/${key}`).set({
        id: key,
        tournamentId: record.tournamentId,
        tournamentName: record.name,
        year: record.year,
        users: record.users,
        picksPerUser: record.picksPerUser,
        picksByUser,
        playerScores: record.playerScores ?? null,
        hasScores: record.hasScores,
        locked: true,
        isHistorical: true,
        importedAt: new Date().toISOString(),
      });

      imported.push(key);
    } catch (err) {
      errors.push(`${key}: ${err}`);
    }
  }

  return NextResponse.json({
    success: true,
    total: HISTORICAL_DATA.length,
    imported: imported.length,
    skipped: skipped.length,
    errors,
  });
}
