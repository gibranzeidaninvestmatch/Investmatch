/**
 * GET /api/admin-data          → dashboard data (admin only)
 * GET /api/admin-data?check=1  → { admin: true|false }, used by the app to
 *                                show the admin tab without shipping the
 *                                admin email in the public page.
 * Header: Authorization: Bearer <supabase access token>
 */
const { isRateLimited } = require('./_rateLimit');
const { applyCors, getClientIp, getSupabaseAdmin, requireUser, requireAdmin, isAdminUser } = require('./_auth');
const { termsQuote, formatEUR } = require('../amounts');

async function listAllUsers(sb) {
  const users = [];
  const perPage = 1000;
  for (let page = 1; page <= 50; page++) {
    const { data, error } = await sb.auth.admin.listUsers({ page, perPage });
    if (error) throw new Error('auth.users: ' + error.message);
    const batch = data?.users || [];
    users.push(...batch);
    if (batch.length < perPage) break;
  }
  return users;
}

/** Commission of the amount accepted by both parties (a pending proposal doesn't count). */
function agreementCommission(agreement) {
  return termsQuote(agreement.terms)?.commission_eur ?? null;
}

module.exports = async (req, res) => {
  if (applyCors(req, res, 'GET')) return;
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

  if (isRateLimited(res, `admin:${getClientIp(req)}`, 30, 60_000)) return;

  const checkOnly = req.query?.check === '1';

  let sb;
  try { sb = getSupabaseAdmin(); } catch (e) { return res.status(500).json({ error: e.message }); }
  if (checkOnly) {
    const user = await requireUser(req, res, sb);
    if (user) res.status(200).json({ admin: isAdminUser(user) });
    return;
  }
  if (!await requireAdmin(req, res, sb)) return;

  try {
    const [profilesRes, matchesRes, agreementsRes, investorsRes, authUsers] = await Promise.all([
      sb.from('profiles').select('id, name, emoji, user_type, location, is_premium, created_at')
        .order('created_at', { ascending: false }),
      sb.from('matches').select('id, user1_id, user2_id, created_at')
        .order('created_at', { ascending: false }),
      sb.from('agreements')
        .select('id, match_id, entrepreneur_id, investor_id, type, terms, signed_at, entrepreneur_signed, investor_signed')
        .order('signed_at', { ascending: false, nullsFirst: false }),
      // Separate query: the users table below stops at 50 rows, but every
      // investor must stay reachable. Pending ones first, oldest first.
      sb.from('profiles')
        .select('id, name, emoji, investor_type, ticket_min, ticket_max, location, bio, verification_status, verified_at, created_at')
        .eq('user_type', 'investisseur')
        .order('verification_status', { ascending: true })
        .order('created_at', { ascending: true }),
      listAllUsers(sb),
    ]);
    if (profilesRes.error) throw new Error('profiles: ' + profilesRes.error.message);
    if (matchesRes.error) throw new Error('matches: ' + matchesRes.error.message);
    if (agreementsRes.error) throw new Error('agreements: ' + agreementsRes.error.message);
    if (investorsRes.error) throw new Error('investors: ' + investorsRes.error.message);
    const investors = investorsRes.data || [];
    const profiles = profilesRes.data || [];
    const matches = matchesRes.data || [];
    const agreements = agreementsRes.data || [];

    const emailMap = new Map(authUsers.map(u => [u.id, u.email]));
    const profileMap = new Map(profiles.map(p => [p.id, p]));
    const agreementByMatch = new Map();
    agreements.forEach(a => { if (!agreementByMatch.has(a.match_id)) agreementByMatch.set(a.match_id, a); });
    const isSigned = a => !!(a.entrepreneur_signed && a.investor_signed)
      || (!!a.signed_at && a.entrepreneur_signed == null && a.investor_signed == null);

    const enrichedProfiles = profiles.map(p => ({ ...p, email: emailMap.get(p.id) || '—' }));

    const enrichedMatches = matches.map(m => {
      const agr = agreementByMatch.get(m.id);
      return {
        ...m,
        name1: profileMap.get(m.user1_id)?.name || '—',
        type1: profileMap.get(m.user1_id)?.user_type || '—',
        name2: profileMap.get(m.user2_id)?.name || '—',
        type2: profileMap.get(m.user2_id)?.user_type || '—',
        agreementStatus: !agr ? 'none' : isSigned(agr) ? 'signed' : 'pending',
      };
    });

    const signed = agreements.filter(isSigned);
    const pending = agreements.filter(a => !isSigned(a));
    const enrichedAgreements = signed.map(a => {
      const commission = agreementCommission(a);
      return {
        ...a,
        entrepreneurName: profileMap.get(a.entrepreneur_id)?.name || '—',
        investorName: profileMap.get(a.investor_id)?.name || '—',
        commissionAmount: commission,
        commissionStr: commission === null ? null : formatEUR(commission),
      };
    });
    const totalCommission = signed.reduce((acc, a) => acc + (agreementCommission(a) || 0), 0);

    return res.status(200).json({
      stats: {
        totalUsers: profiles.length,
        entrepreneurs: profiles.filter(p => p.user_type === 'entrepreneur').length,
        investors: profiles.filter(p => p.user_type === 'investisseur').length,
        verifiedInvestors: investors.filter(p => p.verification_status === 'verified').length,
        premium: profiles.filter(p => p.is_premium).length,
        totalMatches: matches.length,
        signedAgreements: signed.length,
        pendingAgreements: pending.length,
        totalCommission: Math.round(totalCommission * 100) / 100,
      },
      profiles: enrichedProfiles.slice(0, 50),
      investors: investors.map(p => ({ ...p, email: emailMap.get(p.id) || '—' })),
      matches: enrichedMatches.slice(0, 50),
      agreements: enrichedAgreements,
      generatedAt: new Date().toISOString(),
    });
  } catch (err) {
    console.error('admin-data error:', err.message);
    return res.status(500).json({ error: err.message });
  }
};
