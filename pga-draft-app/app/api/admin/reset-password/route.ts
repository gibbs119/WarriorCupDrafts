import { NextRequest, NextResponse } from 'next/server';
import { getAdminSdk, requireAdmin } from '@/lib/adminAuth';

// Admin-only password reset. Previously guarded by the shared ADMIN_API_SECRET;
// now the caller's own Firebase ID token + admin role are verified instead,
// so there is no shared secret to leak. ADMIN_API_SECRET is no longer used
// anywhere and can be removed from Vercel.
export async function POST(req: NextRequest) {
  const admin = await requireAdmin(req);
  if (admin instanceof NextResponse) return admin;

  const { uid, newPassword } = await req.json();

  if (!uid || !newPassword || newPassword.length < 6) {
    return NextResponse.json({ error: 'uid and newPassword (min 6 chars) required' }, { status: 400 });
  }

  try {
    const { auth } = getAdminSdk();
    await auth.updateUser(uid, { password: newPassword });
    return NextResponse.json({ success: true, uid });
  } catch (e: unknown) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 });
  }
}
