import { NextRequest, NextResponse } from 'next/server';
import { getAdminServices, pushToUser } from '@/lib/fcm-admin';
import { requireAuth } from '@/lib/adminAuth';

// Notifies the admin when a user submits a WD replacement request.
export async function POST(req: NextRequest) {
  const auth = await requireAuth(req);
  if (auth instanceof NextResponse) return auth;

  try {
    const { tournamentId, username: bodyUsername, droppedPlayerName, replacementPlayerName } = await req.json();

    const { messaging, db } = getAdminServices();

    // Don't trust the caller-supplied username for the push text — use the
    // name on the caller's own user record (falls back to the body value).
    const callerSnap = await db.ref(`users/${auth.uid}/username`).get();
    const username = callerSnap.val() ?? bodyUsername ?? 'A player';

    // Find the admin user
    const usersSnap = await db.ref('users').get();
    if (!usersSnap.exists()) return NextResponse.json({ ok: false });

    const users = Object.values(usersSnap.val() as Record<string, { uid: string; role: string }>);
    const admin = users.find((u) => u.role === 'admin');
    if (!admin) return NextResponse.json({ ok: false });

    const appUrl = process.env.NEXT_PUBLIC_APP_URL ?? '';
    await pushToUser(
      messaging, db, admin.uid,
      `🔄 WD Request from ${username}`,
      `${droppedPlayerName} → ${replacementPlayerName}. Needs your approval.`,
      `${appUrl}/admin/rosters/${tournamentId}`,
    );

    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error('[notify-wd]', err);
    return NextResponse.json({ ok: false });
  }
}
