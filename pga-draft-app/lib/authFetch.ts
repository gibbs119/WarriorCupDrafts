// ─── Client helper: Authorization header for guarded API routes ───────────────
// Guarded routes (admin / AI / notify) verify the signed-in user's Firebase ID
// token. Returns {} when signed out — the server will answer 401.

import { auth } from './firebase';

export async function authHeaders(): Promise<Record<string, string>> {
  try {
    const token = await auth.currentUser?.getIdToken();
    return token ? { Authorization: `Bearer ${token}` } : {};
  } catch {
    return {};
  }
}
