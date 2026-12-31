/**
 * GET /api/download-nda?matchId=<uuid>
 * Header: Authorization: Bearer <supabase access token>
 *
 * Returns the PDF of a match's signed agreement. Only the two people in the
 * match can download it. The PDF is rebuilt from the same template used at
 * signature time; if the parties' data changed since, the stored hash no
 * longer matches the rebuilt text and the PDF says so.
 */
const { isRateLimited } = require('./_rateLimit');
const { applyCors, isValidUUID, getSupabaseAdmin, requireUser } = require('./_auth');
const {
  buildNDAText, generatePDF, formatContractDate, sha256, pdfFilename,
  loadParties, loadMatchAgreement, HttpError,
} = require('./_nda');

module.exports = async (req, res) => {
  if (applyCors(req, res, 'GET')) return;
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

  let sb;
  try { sb = getSupabaseAdmin(); } catch (e) { return res.status(500).json({ error: e.message }); }

  const user = await requireUser(req, res, sb);
  if (!user) return;
  if (isRateLimited(res, `download-nda:${user.id}`, 20, 3_600_000)) return;

  const matchId = req.query?.matchId;
  if (!isValidUUID(matchId)) return res.status(400).json({ error: 'matchId invalide.' });

  try {
    const { agreement } = await loadMatchAgreement(sb, matchId, user.id);

    const legacySigned = !!agreement.signed_at
      && agreement.entrepreneur_signed == null && agreement.investor_signed == null;
    const bothSigned = legacySigned || (agreement.entrepreneur_signed === true && agreement.investor_signed === true);
    if (!bothSigned) return res.status(409).json({ error: 'L\'accord n\'est pas encore signé par les deux parties.' });

    const { entrepreneur, investor } = await loadParties(sb, agreement, { requireEmails: false });

    const signedAt = agreement.signed_at ? new Date(agreement.signed_at) : new Date();
    const dateStr = formatContractDate(signedAt);
    const type = agreement.type === 'ncnda' ? 'ncnda' : 'nda';
    const terms = (agreement.terms && typeof agreement.terms === 'object') ? agreement.terms : {};

    const ndaText = buildNDAText({ entrepreneur, investor, dateStr, agreementId: agreement.id, type, terms });
    const rebuiltHash = sha256(ndaText);
    const hash = agreement.agreement_hash || rebuiltHash;
    let integrityNote = null;
    if (!agreement.agreement_hash) {
      integrityNote = 'Copie générée à la demande : aucune empreinte n\'avait été enregistrée à la signature.';
    } else if (agreement.agreement_hash !== rebuiltHash) {
      integrityNote = 'Copie régénérée : les informations des parties ont changé depuis la signature. '
        + 'L\'empreinte ci-dessus est celle du document original envoyé par email.';
    }

    const pdfBuffer = await generatePDF({ ndaText, agreementId: agreement.id, hash, dateStr, type, integrityNote });

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${pdfFilename(agreement.id)}"`);
    res.setHeader('Content-Length', pdfBuffer.length);
    res.setHeader('Cache-Control', 'private, no-store');
    return res.status(200).send(pdfBuffer);
  } catch (err) {
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
    console.error('download-nda error:', err.message);
    return res.status(500).json({ error: 'Erreur lors de la génération du PDF.' });
  }
};
