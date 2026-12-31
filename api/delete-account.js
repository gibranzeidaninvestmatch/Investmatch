/**
 * DELETE /api/delete-account
 * Header: Authorization: Bearer <supabase access token>
 *
 * Deletes the signed-in user's data and account (GDPR right to erasure).
 * Cancels the Stripe subscription first so a deleted account is never billed
 * again. Stops at the first error instead of reporting a partial deletion as
 * a success.
 */
const { isRateLimited } = require('./_rateLimit');
const { applyCors, getSupabaseAdmin, getStripe, requireUser } = require('./_auth');

async function run(label, promise) {
  const { error } = await promise;
  if (error) throw new Error(`${label} : ${error.message}`);
}

module.exports = async (req, res) => {
  if (applyCors(req, res, 'DELETE')) return;
  if (req.method !== 'DELETE') return res.status(405).json({ error: 'Method not allowed' });

  let sb;
  try { sb = getSupabaseAdmin(); } catch (e) { return res.status(500).json({ error: e.message }); }

  const user = await requireUser(req, res, sb);
  if (!user) return;
  if (isRateLimited(res, `delete-account:${user.id}`, 5, 3_600_000)) return;
  const userId = user.id;

  try {
    // 0. Stop billing
    const { data: profile, error: profErr } = await sb.from('profiles')
      .select('stripe_subscription_id').eq('id', userId).maybeSingle();
    if (profErr) throw new Error('Lecture du profil : ' + profErr.message);
    if (profile?.stripe_subscription_id) {
      const stripe = getStripe();
      if (!stripe) throw new Error('Impossible d\'annuler l\'abonnement : Stripe non configuré.');
      try {
        await stripe.subscriptions.cancel(profile.stripe_subscription_id);
      } catch (e) {
        // Already canceled or deleted on Stripe's side: nothing left to stop.
        if (e?.code !== 'resource_missing' && e?.statusCode !== 404) {
          throw new Error('Annulation de l\'abonnement : ' + e.message);
        }
      }
    }

    // 1. Messages and agreements of the user's matches
    const { data: userMatches, error: mErr } = await sb.from('matches')
      .select('id').or(`user1_id.eq.${userId},user2_id.eq.${userId}`);
    if (mErr) throw new Error('Lecture des matchs : ' + mErr.message);
    const matchIds = (userMatches || []).map(m => m.id);
    if (matchIds.length) {
      await run('Suppression des messages', sb.from('messages').delete().in('match_id', matchIds));
      await run('Suppression des accords', sb.from('agreements').delete().in('match_id', matchIds));
    }
    // Agreements that name the user but whose match no longer exists
    await run('Suppression des accords', sb.from('agreements').delete()
      .or(`entrepreneur_id.eq.${userId},investor_id.eq.${userId}`));
    // Messages the user sent (in case of orphaned rows)
    await run('Suppression des messages', sb.from('messages').delete().eq('sender_id', userId));

    // 2. Swipes, matches, profile
    await run('Suppression des swipes', sb.from('swipes').delete().or(`swiper_id.eq.${userId},swiped_id.eq.${userId}`));
    await run('Suppression des matchs', sb.from('matches').delete().or(`user1_id.eq.${userId},user2_id.eq.${userId}`));
    await run('Suppression du profil', sb.from('profiles').delete().eq('id', userId));

    // 3. Auth account
    const { error: deleteError } = await sb.auth.admin.deleteUser(userId);
    if (deleteError) throw new Error('Suppression du compte : ' + deleteError.message);

    return res.status(200).json({ success: true });
  } catch (err) {
    console.error('delete-account error:', err.message);
    return res.status(500).json({ error: err.message });
  }
};
