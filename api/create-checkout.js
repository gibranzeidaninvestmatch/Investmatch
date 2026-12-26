/**
 * POST /api/create-checkout
 * Header: Authorization: Bearer <supabase access token>
 * Body:   { plan: 'entrepreneur' | 'investisseur' }
 *
 * Creates a Stripe Checkout session for the signed-in user. The user id and
 * email come from the verified session, never from the request body.
 */
const { isRateLimited } = require('./_rateLimit');
const { applyCors, getSupabaseAdmin, getStripe, requireUser } = require('./_auth');

function plans() {
  return {
    entrepreneur: process.env.PRICE_ENTREPRENEUR,
    investisseur: process.env.PRICE_INVESTISSEUR,
  };
}

function appUrl() {
  const url = process.env.APP_URL || (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : null);
  return url ? url.replace(/\/+$/, '') : null;
}

module.exports = async (req, res) => {
  if (applyCors(req, res, 'POST')) return;
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const stripe = getStripe();
  if (!stripe) return res.status(500).json({ error: 'STRIPE_SECRET_KEY manquante.' });
  const baseUrl = appUrl();
  if (!baseUrl) return res.status(500).json({ error: 'APP_URL manquante. Configurez-la dans les variables Vercel.' });

  let sb;
  try { sb = getSupabaseAdmin(); } catch (e) { return res.status(500).json({ error: e.message }); }

  const user = await requireUser(req, res, sb);
  if (!user) return;
  if (isRateLimited(res, `checkout:${user.id}`, 10, 600_000)) return;

  const plan = req.body?.plan;
  const priceId = plans()[plan];
  if (!priceId) return res.status(400).json({ error: 'Plan invalide. Utilisez entrepreneur ou investisseur.' });

  try {
    const { data: profile, error: profErr } = await sb.from('profiles')
      .select('id, is_premium, stripe_customer_id').eq('id', user.id).maybeSingle();
    if (profErr) throw new Error('profiles: ' + profErr.message);
    if (!profile) return res.status(400).json({ error: 'Complétez votre profil avant de souscrire.' });
    if (profile.is_premium) return res.status(409).json({ error: 'Votre compte est déjà Premium.' });

    const session = await stripe.checkout.sessions.create({
      mode: 'subscription',
      payment_method_types: ['card'],
      // Reuse the Stripe customer of a previous subscription when there is one.
      ...(profile.stripe_customer_id
        ? { customer: profile.stripe_customer_id }
        : { customer_email: user.email }),
      client_reference_id: user.id,
      line_items: [{ price: priceId, quantity: 1 }],
      metadata: { userId: user.id, plan },
      subscription_data: { metadata: { userId: user.id, plan } },
      success_url: `${baseUrl}/app.html?payment=success&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${baseUrl}/app.html?payment=cancelled`,
      locale: 'fr',
    });

    return res.status(200).json({ url: session.url });
  } catch (err) {
    console.error('create-checkout error:', err.message);
    return res.status(500).json({ error: 'Impossible de créer la session de paiement. Réessayez.' });
  }
};
