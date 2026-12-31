/**
 * POST /api/verify-investor  (admin only)
 * Header: Authorization: Bearer <supabase access token>
 * Body: { profileId, verified: true|false,
 *         reviewed: { name, investor_type, ticket_min, ticket_max } }
 *
 * The only way to grant or withdraw the "verified" badge: the browser cannot
 * write verification_status (see im_profiles_guard in supabase-rls.sql).
 * `reviewed` is what the admin saw on screen. A grant is refused when the
 * investor changed any of it in the meantime.
 */
const { isRateLimited } = require('./_rateLimit');
const { applyCors, getClientIp, getSupabaseAdmin, isValidUUID, requireAdmin } = require('./_auth');

const REVIEWED_FIELDS = ['name', 'investor_type', 'ticket_min', 'ticket_max'];

module.exports = async (req, res) => {
  if (applyCors(req, res, 'POST')) return;
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  if (isRateLimited(res, `verify-investor:${getClientIp(req)}`, 60, 60_000)) return;

  let sb;
  try { sb = getSupabaseAdmin(); } catch (e) { return res.status(500).json({ error: e.message }); }
  if (!await requireAdmin(req, res, sb)) return;

  const { profileId, verified, reviewed } = req.body || {};
  if (!isValidUUID(profileId)) return res.status(400).json({ error: 'profileId invalide.' });
  if (typeof verified !== 'boolean') return res.status(400).json({ error: 'verified doit être true ou false.' });
  if (verified && (!reviewed || typeof reviewed !== 'object')) {
    return res.status(400).json({ error: 'reviewed manquant.' });
  }

  try {
    const { data: profile, error: readErr } = await sb.from('profiles')
      .select('user_type, name, investor_type, ticket_min, ticket_max').eq('id', profileId).maybeSingle();
    if (readErr) throw new Error(readErr.message);
    if (!profile) return res.status(404).json({ error: 'Profil introuvable.' });
    if (profile.user_type !== 'investisseur') {
      return res.status(400).json({ error: 'Seul un investisseur peut être vérifié.' });
    }

    let update = sb.from('profiles').update({
      verification_status: verified ? 'verified' : 'pending',
      verified_at: verified ? new Date().toISOString() : null,
    }).eq('id', profileId).eq('user_type', 'investisseur');
    if (verified) {
      // Compared in the UPDATE itself, so a simultaneous edit cannot slip through.
      for (const f of REVIEWED_FIELDS) {
        const seen = reviewed[f] ?? null;
        update = seen === null ? update.is(f, null) : update.eq(f, seen);
      }
    }
    const { data: updated, error } = await update.select('id, verification_status, verified_at');
    if (error) throw new Error(error.message);
    if (!updated.length) {
      return res.status(409).json({ error: 'Le profil a changé depuis l\'affichage. Contrôlez-le à nouveau.' });
    }
    return res.status(200).json(updated[0]);
  } catch (err) {
    console.error('verify-investor error:', err.message);
    return res.status(500).json({ error: err.message });
  }
};
