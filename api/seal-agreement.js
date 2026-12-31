/**
 * POST /api/seal-agreement
 * Header: Authorization: Bearer <supabase access token>
 *
 * Upgrades a match's signed NDA to a full NCNDA with the deal terms (amount
 * invested, conditions). The amount is what the InvestMatch commission is
 * computed from, so both parties must agree to it explicitly:
 *
 *   { matchId, action: 'propose', amount, conditions }  → one party proposes
 *   { matchId, action: 'accept',  proposalId }          → the OTHER party accepts:
 *        the NCNDA is hashed, dated and emailed (PDF) to both
 *   { matchId, action: 'decline', proposalId }          → either party withdraws /
 *        refuses the pending proposal
 *
 * The pending proposal lives in agreements.terms.proposal. The chat stays
 * open the whole time (the NDA remains signed).
 *
 * The amount in euros and the commission are computed here and stored next to
 * the text typed by the user (amount_eur, commission_rate, commission_eur).
 * When sealed terms are amended, the replaced ones are kept in terms.history:
 * a lower amount never silently erases the one both parties had signed.
 * No payment is ever triggered from here.
 */
const crypto = require('crypto');
const { isRateLimited } = require('./_rateLimit');
const { applyCors, isValidUUID, getSupabaseAdmin, getResend, requireUser } = require('./_auth');
const {
  buildNDAText, generatePDF, formatContractDate, sha256, loadParties, emailContract,
  loadMatchAgreement, HttpError,
} = require('./_nda');
const { quoteDeclaredAmount, termsQuote } = require('../amounts');

const MAX_AMOUNT_LENGTH = 100;
const MAX_CONDITIONS_LENGTH = 2000;

/** Sealed terms about to be replaced → history entries (oldest first). */
function sealedHistory(agreement) {
  const { history, ...current } = baseTerms(agreement.terms);
  const past = Array.isArray(history) ? history : [];
  if (!current.amount) return past;
  return [...past, {
    ...current, agreement_hash: agreement.agreement_hash || null, signed_at: agreement.signed_at || null,
  }];
}

function isUnlocked(agreement) {
  return (agreement.entrepreneur_signed === true && agreement.investor_signed === true)
    || (!!agreement.signed_at && agreement.entrepreneur_signed == null && agreement.investor_signed == null);
}

/** Current terms without the pending proposal. */
function baseTerms(terms) {
  const t = (terms && typeof terms === 'object' && !Array.isArray(terms)) ? { ...terms } : {};
  delete t.proposal;
  return t;
}

/** Writes new terms only if the pending proposal is still the expected one. */
async function updateIfProposal(sb, agreement, expectedProposalId, patch) {
  let q = sb.from('agreements').update(patch).eq('id', agreement.id);
  q = expectedProposalId
    ? q.eq('terms->proposal->>id', expectedProposalId)
    : q.is('terms->proposal', null);
  const { data, error } = await q.select('id');
  if (error) throw new Error('agreements update: ' + error.message);
  if (!data || data.length === 0) {
    throw new HttpError(409, 'La proposition a changé entre-temps. Actualisez la conversation.');
  }
}

async function handler(req, res) {
  if (applyCors(req, res, 'POST')) return;
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  let sb;
  try { sb = getSupabaseAdmin(); } catch (e) { return res.status(500).json({ error: e.message }); }

  const user = await requireUser(req, res, sb);
  if (!user) return;
  if (isRateLimited(res, `seal:${user.id}`, 20, 3_600_000)) return;

  const body = (req.body && typeof req.body === 'object') ? req.body : {};
  const { matchId, action } = body;
  if (!isValidUUID(matchId)) return res.status(400).json({ error: 'matchId invalide.' });
  if (!['propose', 'accept', 'decline'].includes(action)) return res.status(400).json({ error: 'action invalide.' });

  try {
    const { agreement } = await loadMatchAgreement(sb, matchId, user.id);
    if (!isUnlocked(agreement)) {
      return res.status(409).json({ error: 'L\'accord de confidentialité doit d\'abord être signé par les deux parties.' });
    }
    const pending = agreement.terms?.proposal || null;

    // ── Propose ──
    if (action === 'propose') {
      const amount = typeof body.amount === 'string' ? body.amount.trim() : '';
      const conditions = typeof body.conditions === 'string' ? body.conditions.trim() : '';
      if (!amount) return res.status(400).json({ error: 'Le montant est obligatoire.' });
      if (amount.length > MAX_AMOUNT_LENGTH) return res.status(400).json({ error: 'Montant trop long.' });
      if (conditions.length > MAX_CONDITIONS_LENGTH) return res.status(400).json({ error: 'Conditions trop longues (2000 caractères max).' });
      const quote = quoteDeclaredAmount(amount);
      if (!quote) {
        return res.status(400).json({ error: 'Montant illisible. Indiquez un seul montant en euros, par exemple « 150 000 € » ou « 1,5 M€ ».' });
      }
      if (pending && pending.proposed_by !== user.id) {
        return res.status(409).json({ error: 'L\'autre partie a déjà une proposition en attente : acceptez-la ou refusez-la d\'abord.' });
      }
      const proposal = {
        id: crypto.randomUUID(), amount, ...quote, conditions,
        proposed_by: user.id, proposed_at: new Date().toISOString(),
      };
      await updateIfProposal(sb, agreement, pending?.id || null, {
        terms: { ...baseTerms(agreement.terms), proposal },
      });
      return res.status(200).json({ proposal });
    }

    // accept / decline need the proposal the user is looking at
    const proposalId = body.proposalId;
    if (!pending) return res.status(409).json({ error: 'Aucune proposition en attente.' });
    if (proposalId !== pending.id) {
      return res.status(409).json({ error: 'La proposition a changé entre-temps. Actualisez la conversation.' });
    }

    // ── Decline / withdraw ──
    if (action === 'decline') {
      await updateIfProposal(sb, agreement, pending.id, { terms: baseTerms(agreement.terms) });
      return res.status(200).json({ declined: true });
    }

    // ── Accept ──
    if (pending.proposed_by === user.id) {
      return res.status(403).json({ error: 'L\'autre partie doit accepter votre proposition.' });
    }
    const { entrepreneur, investor } = await loadParties(sb, agreement);
    const now = new Date();
    const dateStr = formatContractDate(now);
    const terms = {
      amount: pending.amount,
      ...termsQuote(pending),
      conditions: pending.conditions,
      proposed_by: pending.proposed_by,
      proposed_at: pending.proposed_at,
      accepted_by: user.id,
      accepted_at: now.toISOString(),
    };
    const history = sealedHistory(agreement);
    if (history.length) terms.history = history;
    const ndaText = buildNDAText({ entrepreneur, investor, dateStr, agreementId: agreement.id, type: 'ncnda', terms });
    const hash = sha256(ndaText);

    await updateIfProposal(sb, agreement, pending.id, {
      type: 'ncnda', terms, agreement_hash: hash, signed_at: now.toISOString(),
      entrepreneur_signed: true, investor_signed: true,
    });

    const pdfBuffer = await generatePDF({ ndaText, agreementId: agreement.id, hash, dateStr, type: 'ncnda' });
    const failures = await emailContract({
      resend: getResend(), entrepreneur, investor, agreementId: agreement.id, hash, dateStr, type: 'ncnda', pdfBuffer,
    });
    if (failures.length) {
      return res.status(502).json({
        sealed: true, hash,
        error: `NCNDA scellé, mais l'email n'a pas pu être envoyé (${failures.join(', ')}). Le PDF reste téléchargeable depuis la conversation.`,
      });
    }
    return res.status(200).json({ sealed: true, hash });
  } catch (err) {
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
    console.error('seal-agreement error:', err.message);
    return res.status(500).json({ error: 'Erreur serveur lors du scellement de l\'accord.' });
  }
}

module.exports = handler;
