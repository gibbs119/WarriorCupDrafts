// ─── Server-side auth guards for API routes ───────────────────────────────────
// All admin / AI / notify routes go through here. Callers send the signed-in
// user's Firebase ID token as `Authorization: Bearer <token>`; the Admin SDK
// verifies it and (for admin routes) the user's role in RTDB.
//
// No shared secrets are used for user-triggered calls. The only secret-based
// routes left are the Vercel cron endpoints, which check CRON_SECRET.
// (Previously the admin UI sent NEXT_PUBLIC_ADMIN_SEED_SECRET /
// NEXT_PUBLIC_CRON_SECRET from the browser — both were baked into the public
// client bundle, so they were not secrets at all. They are no longer referenced
// anywhere; remove them from Vercel.)

import { NextRequest, NextResponse } from 'next/server';
import { initializeApp, getApps, cert } from 'firebase-admin/app';
import { getAuth, type Auth } from 'firebase-admin/auth';
import { getDatabase, type Database } from 'firebase-admin/database';

export function getAdminSdk(): { auth: Auth; db: Database } {
  if (!getApps().length) {
    initializeApp({
      credential: cert({
        projectId: process.env.FIREBASE_ADMIN_PROJECT_ID,
        clientEmail: process.env.FIREBASE_ADMIN_CLIENT_EMAIL,
        privateKey: process.env.FIREBASE_ADMIN_PRIVATE_KEY?.replace(/\\n/g, '\n'),
      }),
      databaseURL: process.env.NEXT_PUBLIC_FIREBASE_DATABASE_URL,
    });
  }
  return { auth: getAuth(), db: getDatabase() };
}

// Guards return either the caller's uid or a ready-to-return error response
// (call sites: `const admin = await requireAdmin(req); if (admin instanceof
// NextResponse) return admin;`).
export type AuthResult = { uid: string } | NextResponse;

function unauthorized(message = 'Unauthorized'): NextResponse {
  return NextResponse.json({ error: message }, { status: 401 });
}

async function verifyCaller(
  req: NextRequest
): Promise<{ uid: string; isAnonymous: boolean } | null> {
  const header = req.headers.get('authorization') ?? '';
  const token = header.replace(/^Bearer\s+/i, '').trim();
  if (!token) return null;
  try {
    const decoded = await getAdminSdk().auth.verifyIdToken(token);
    const provider = (
      decoded as unknown as { firebase?: { sign_in_provider?: string } }
    ).firebase?.sign_in_provider;
    return { uid: decoded.uid, isAnonymous: provider === 'anonymous' };
  } catch {
    return null;
  }
}

/**
 * Any signed-in league user (email/Google). Anonymous "view mode" users are
 * rejected — they are read-only by design and must never trigger writes,
 * AI spend, or push notifications.
 */
export async function requireAuth(req: NextRequest): Promise<AuthResult> {
  const caller = await verifyCaller(req);
  if (!caller || caller.isAnonymous) return unauthorized();
  return { uid: caller.uid };
}

/** Signed-in user whose RTDB record has role === 'admin'. */
export async function requireAdmin(req: NextRequest): Promise<AuthResult> {
  const auth = await requireAuth(req);
  if (auth instanceof NextResponse) return auth;
  const { db } = getAdminSdk();
  const snap = await db.ref(`users/${auth.uid}/role`).get();
  if (snap.val() !== 'admin') {
    return NextResponse.json({ error: 'Forbidden: admin only' }, { status: 403 });
  }
  return { uid: auth.uid };
}
