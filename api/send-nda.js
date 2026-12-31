/**
 * POST /api/send-nda
 * Header: Authorization: Bearer <supabase access token>
 * Body:   { matchId }
 *
 * Finalizes the agreement of a match once BOTH parties have signed it in the
 * app: stamps the signature date and SHA-256 hash, then emails the PDF to both.
 * Safe to call several times (and by both parties at once): only the first
 * call finalizes and sends the emails.
 *
 * Security: the caller must be signed in and be one of the two people in the
 * match. Signatures, parties, type and terms are read from the database,
 * never taken from the request.
 */
const { isRateLimited } = require('./_rateLimit');
const { applyCors, isValidUUID, getSupabaseAdmin, getResend, requireUser } = require('./_auth');
const {
  buildNDAText, generatePDF, formatContractDate, sha256, loadParties, emailContract,
  loadMatchAgreement, HttpError,
} = require('./_nda');

async function handler(req, res) {
  if (applyCors(req, res, 'POST')) return;
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  let sb;
  try { sb = getSupabaseAdmin(); } catch (e) { return res.status(500).json({ error: e.message }); }

  const user = await requireUser(req, res, sb);
  if (!user) return;
  if (isRateLimited(res, `send-nda:${user.id}`, 10, 3_600_000)) return;

  const matchId = req.body?.matchId;
  if (!isValidUUID(matchId)) return res.status(400).json({ error: 'matchId invalide.' });

  try {
    const { agreement } = await loadMatchAgreement(sb, matchId, user.id);

    if (agreement.entrepreneur_signed !== true || agreement.investor_signed !== true) {
      return res.status(409).json({ error: 'Les deux parties doivent signer avant la finalisation.' });
    }
    if (agreement.agreement_hash) {
      return res.status(200).json({ agreementId: agreement.id, hash: agreement.agreement_hash, alreadyFinalized: true });
    }

    const { entrepreneur, investor } = await loadParties(sb, agreement);
    const now = new Date();
    const dateStr = formatContractDate(now);
    const type = agreement.type === 'ncnda' ? 'ncnda' : 'nda';
    const terms = (agreement.terms && typeof agreement.terms === 'object') ? agreement.terms : {};
    const ndaText = buildNDAText({ entrepreneur, investor, dateStr, agreementId: agreement.id, type, terms });
    const hash = sha256(ndaText);

    // Atomic claim: only one concurrent call wins and sends the emails.
    const { data: claimed, error: claimErr } = await sb.from('agreements')
      .update({ agreement_hash: hash, signed_at: now.toISOString() })
      .eq('id', agreement.id)
      .is('agreement_hash', null)
      .eq('entrepreneur_signed', true)
      .eq('investor_signed', true)
      .select('id');
    if (claimErr) throw new Error('agreements update: ' + claimErr.message);
    if (!claimed || claimed.length === 0) {
      const { data: fresh } = await sb.from('agreements').select('agreement_hash').eq('id', agreement.id).maybeSingle();
      return res.status(200).json({ agreementId: agreement.id, hash: fresh?.agreement_hash || null, alreadyFinalized: true });
    }

    const pdfBuffer = await generatePDF({ ndaText, agreementId: agreement.id, hash, dateStr, type });
    const failures = await emailContract({
      resend: getResend(), entrepreneur, investor, agreementId: agreement.id, hash, dateStr, type, pdfBuffer,
    });
    if (failures.length) {
      return res.status(502).json({
        agreementId: agreement.id, hash, finalized: true,
        error: `Accord finalisé, mais l'email n'a pas pu être envoyé (${failures.join(', ')}). Le PDF reste téléchargeable depuis la conversation.`,
      });
    }
    return res.status(200).json({ agreementId: agreement.id, hash, finalized: true });
  } catch (err) {
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
    console.error('send-nda error:', err.message);
    return res.status(500).json({ error: 'Erreur serveur lors de la finalisation de l\'accord.' });
  }
}

module.exports = handler;
