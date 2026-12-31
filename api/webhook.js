/**
 * POST /api/webhook — Stripe webhook.
 *
 * Keeps profiles.is_premium in sync with the Stripe subscription.
 * Returns 500 when the database update fails so Stripe retries the event.
 */
const { getSupabaseAdmin, getStripe, isValidUUID } = require('./_auth');

/** Subscription statuses that grant Premium. "past_due" keeps access while Stripe retries the card. */
const ACTIVE_STATUSES = new Set(['active', 'trialing', 'past_due']);
const ENDED_STATUSES = new Set(['canceled', 'unpaid', 'incomplete_expired', 'paused']);

/** Reads the exact bytes Stripe sent; the signature is computed over them. */
async function getRawBody(req) {
  if (Buffer.isBuffer(req.rawBody)) return req.rawBody;
  if (Buffer.isBuffer(req.body)) return req.body;
  if (typeof req.body === 'string') return Buffer.from(req.body);
  const chunks = [];
  for await (const chunk of req) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  return Buffer.concat(chunks);
}

async function setPremiumBySubscription(sb, subscription, isPremium) {
  const patch = isPremium ? { is_premium: true } : { is_premium: false, premium_plan: null };
  // Prefer the subscription id; fall back to the customer for rows written before it was stored.
  let { data, error } = await sb.from('profiles').update(patch)
    .eq('stripe_subscription_id', subscription.id).select('id');
  if (error) throw error;
  if (!data || data.length === 0) {
    ({ data, error } = await sb.from('profiles').update(patch)
      .eq('stripe_customer_id', subscription.customer).select('id'));
    if (error) throw error;
  }
  if (!data || data.length === 0) {
    const userId = subscription.metadata?.userId;
    if (isValidUUID(userId)) {
      ({ data, error } = await sb.from('profiles').update({
        ...patch,
        stripe_customer_id: subscription.customer,
        stripe_subscription_id: subscription.id,
      }).eq('id', userId).select('id'));
      if (error) throw error;
    }
  }
  console.log(`Premium ${isPremium ? 'actif' : 'révoqué'} — abonnement ${subscription.id} (${data?.length || 0} profil)`);
}

async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).end();

  const stripe = getStripe();
  if (!stripe || !process.env.STRIPE_WEBHOOK_SECRET) {
    console.error('Webhook: STRIPE_SECRET_KEY ou STRIPE_WEBHOOK_SECRET manquante.');
    return res.status(500).json({ error: 'Webhook non configuré.' });
  }

  let rawBody;
  try {
    rawBody = await getRawBody(req);
  } catch (err) {
    return res.status(400).json({ error: 'Impossible de lire le body.' });
  }

  let event;
  try {
    event = stripe.webhooks.constructEvent(rawBody, req.headers['stripe-signature'], process.env.STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    console.error('Webhook signature invalide:', err.message);
    return res.status(400).json({ error: `Webhook Error: ${err.message}` });
  }

  try {
    const sb = getSupabaseAdmin();
    switch (event.type) {
      case 'checkout.session.completed': {
        const session = event.data.object;
        // "no_payment_required" happens with trials or 100% coupons.
        if (!['paid', 'no_payment_required'].includes(session.payment_status)) {
          console.warn('Session non payée, ignorée:', session.id);
          break;
        }
        const userId = session.metadata?.userId || session.client_reference_id;
        if (!isValidUUID(userId)) { console.warn('userId invalide dans la session:', session.id); break; }
        const plan = ['entrepreneur', 'investisseur'].includes(session.metadata?.plan) ? session.metadata.plan : null;
        const { error } = await sb.from('profiles').update({
          is_premium: true,
          premium_plan: plan,
          stripe_customer_id: session.customer,
          stripe_subscription_id: session.subscription,
          premium_since: new Date().toISOString(),
        }).eq('id', userId);
        if (error) throw error;
        console.log('Premium activé pour:', userId);
        break;
      }

      case 'customer.subscription.updated': {
        const sub = event.data.object;
        if (ACTIVE_STATUSES.has(sub.status)) await setPremiumBySubscription(sb, sub, true);
        else if (ENDED_STATUSES.has(sub.status)) await setPremiumBySubscription(sb, sub, false);
        break;
      }

      case 'customer.subscription.deleted':
        await setPremiumBySubscription(sb, event.data.object, false);
        break;

      case 'invoice.payment_failed':
        // Stripe retries failed payments. Access is removed when the
        // subscription itself ends (customer.subscription.updated / deleted).
        console.warn('Paiement échoué, nouvelle tentative prévue par Stripe — client:', event.data.object.customer);
        break;

      case 'invoice.payment_succeeded':
        console.log('Renouvellement OK pour:', event.data.object.customer);
        break;

      default:
        console.log('Event ignoré:', event.type);
    }
  } catch (err) {
    console.error('Webhook handler error:', err.message || err);
    return res.status(500).json({ error: 'Internal server error' });
  }

  return res.status(200).json({ received: true });
}

module.exports = handler;
// Must be attached AFTER module.exports is assigned. It used to be set before,
// so the reassignment erased it: Vercel parsed the body, the raw bytes were
// lost and every Stripe signature check failed.
module.exports.config = { api: { bodyParser: false } };
module.exports.getRawBody = getRawBody;
