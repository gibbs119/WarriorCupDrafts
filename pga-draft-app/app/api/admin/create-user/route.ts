import { NextRequest, NextResponse } from 'next/server';
import { getAdminSdk, requireAdmin } from '@/lib/adminAuth';
import type { AppUser } from '@/lib/types';

export async function POST(req: NextRequest) {
  const admin = await requireAdmin(req);
  if (admin instanceof NextResponse) return admin;

  try {
    const { email, password, username, role } = await req.json();
    if (!email || !password || !username) {
      return NextResponse.json({ error: 'Missing required fields' }, { status: 400 });
    }
    if (role !== undefined && role !== 'admin' && role !== 'user') {
      return NextResponse.json({ error: "role must be 'admin' or 'user'" }, { status: 400 });
    }

    const { auth, db } = getAdminSdk();

    let uid: string;

    try {
      // Try to create new Auth user
      const userRecord = await auth.createUser({ email, password, displayName: username });
      uid = userRecord.uid;
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      if (msg.includes('email-already-exists') || msg.includes('EMAIL_EXISTS')) {
        // Auth account already exists — just look up the UID and rebuild the DB record
        const existing = await auth.getUserByEmail(email);
        uid = existing.uid;
      } else {
        throw e;
      }
    }

    const appUser: AppUser = { uid, username, email, role: role ?? 'user' };
    await db.ref(`users/${uid}`).set(appUser);

    return NextResponse.json({ success: true, uid, username });
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
