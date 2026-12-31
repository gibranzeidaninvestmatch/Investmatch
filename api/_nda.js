/**
 * Contract (NDA / NCNDA) generation shared by send-nda.js and download-nda.js.
 *
 * Both endpoints used to carry their own copy of this code. One copy means the
 * PDF downloaded later is built from exactly the same text as the one that was
 * hashed and emailed at signature time.
 */
const crypto = require('crypto');
const PDFDocument = require('pdfkit');

const CONTRACT_TIMEZONE = 'Europe/Paris';

function escapeHtml(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;')
    .replace(/'/g, '&#x27;');
}

/**
 * Older versions of the app stored HTML-escaped names ("O&#x27;Brien").
 * Decode the entities escapeHtml produced so contracts show the real name.
 */
function decodeEntities(value) {
  if (typeof value !== 'string') return value;
  return value
    .replace(/&#x27;|&#39;/g, "'").replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/**
 * Parses an amount written by a person into euros.
 * Accepts "250000", "250 000 €", "250k", "1,5M€", "1.5 million", "2 Md€",
 * "1.500.000", "1,500,000.50". Returns null when no amount can be read.
 */
function parseAmountEUR(input) {
  if (typeof input === 'number') return Number.isFinite(input) && input > 0 ? input : null;
  if (typeof input !== 'string') return null;
  const s = input.toLowerCase().replace(/[\u00a0\u202f]/g, ' ').trim();
  const m = s.match(/(\d[\d .,']*)\s*(milliards?|mds?|md|millions?|mio|m|milliers?|mille|k)?/);
  if (!m) return null;

  let num = m[1].replace(/[\s']/g, '').replace(/[.,]+$/, '');
  const lastDot = num.lastIndexOf('.');
  const lastComma = num.lastIndexOf(',');
  if (lastDot !== -1 && lastComma !== -1) {
    // Both separators: the last one is the decimal separator.
    const dec = lastDot > lastComma ? '.' : ',';
    const thou = dec === '.' ? ',' : '.';
    num = num.split(thou).join('').replace(dec, '.');
  } else if (lastDot !== -1 || lastComma !== -1) {
    const sep = lastDot !== -1 ? '.' : ',';
    const parts = num.split(sep);
    const groupedThousands = parts.length > 1 && parts.slice(1).every(p => p.length === 3) && parts[0].length <= 3;
    num = groupedThousands ? parts.join('') : parts.join('.');
    // "1.2.3" style garbage keeps only the first decimal point
    const firstDot = num.indexOf('.');
    if (firstDot !== -1) num = num.slice(0, firstDot + 1) + num.slice(firstDot + 1).replace(/\./g, '');
  }

  let value = parseFloat(num);
  if (!Number.isFinite(value) || value <= 0) return null;
  const unit = m[2] || '';
  if (/^(milliards?|mds?|md)$/.test(unit)) value *= 1e9;
  else if (/^(millions?|mio|m)$/.test(unit)) value *= 1e6;
  else if (/^(milliers?|mille|k)$/.test(unit)) value *= 1e3;
  return Math.round(value * 100) / 100;
}

/** Commission rate from the contract scale (applies to the whole amount). */
function commissionRate(amount) {
  return amount <= 500000 ? 0.03 : amount <= 2000000 ? 0.02 : 0.01;
}

/** Commission in euros, or null when the amount can't be read. */
function computeCommission(amountInput) {
  const amount = parseAmountEUR(amountInput);
  if (amount === null) return null;
  return Math.round(amount * commissionRate(amount) * 100) / 100;
}

function formatEUR(n) {
  return n.toLocaleString('fr-FR', { style: 'currency', currency: 'EUR' });
}

/** Commission as printed in the contract. */
function formatCommission(amountInput) {
  const amount = parseAmountEUR(amountInput);
  if (amount === null) return 'À calculer selon le montant final';
  const rate = commissionRate(amount);
  return `${formatEUR(Math.round(amount * rate * 100) / 100)} (${rate * 100}%)`;
}

function formatContractDate(date) {
  return date.toLocaleDateString('fr-FR', {
    day: '2-digit', month: 'long', year: 'numeric', timeZone: CONTRACT_TIMEZONE,
  });
}

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

/** Profile fields as they appear in the contract, with legacy escaping removed. */
function contractParty(profile, email) {
  const out = { ...profile, email };
  for (const key of ['name', 'sector', 'amount', 'stage', 'ticket_min', 'ticket_max']) {
    if (typeof out[key] === 'string') out[key] = decodeEntities(out[key]);
  }
  return out;
}

// ─────────────────────────────────────────────
// Texte du contrat (unchanged wording)
// ─────────────────────────────────────────────
function buildNDAText({ entrepreneur, investor, dateStr, agreementId, type, terms }) {
  const commission = formatCommission(terms.amount);
  const isFullNCNDA = type === 'ncnda';

  return `
ACCORD DE CONFIDENTIALITÉ ET DE NON-CONTOURNEMENT
${isFullNCNDA ? 'ACCORD DE PARTENARIAT — NCNDA COMPLET' : 'NDA AUTOMATIQUE — MISE EN RELATION INVESTMATCH'}

Référence : ${agreementId}
Date : ${dateStr}

ENTRE LES SOUSSIGNÉS :

Partie A (Entrepreneur) :
  Nom : ${entrepreneur.name}
  Email : ${entrepreneur.email}
  Secteur : ${entrepreneur.sector || 'Non précisé'}
  Montant recherché : ${entrepreneur.amount || 'Non précisé'}
  Stade : ${entrepreneur.stage || 'Non précisé'}

Partie B (Investisseur) :
  Nom : ${investor.name}
  Email : ${investor.email}
  Ticket d'investissement : ${investor.ticket_min || '—'} – ${investor.ticket_max || '—'}

Plateforme d'intermédiation :
  InvestMatch (ci-après "la Plateforme")
  Représentée par Gibran ZEIDAN

IL A ÉTÉ CONVENU CE QUI SUIT :

───────────────────────────────────────────────
ARTICLE 1 — OBJET
───────────────────────────────────────────────
Le présent accord régit les conditions de confidentialité et de non-contournement entre les Parties A et B, mises en relation par la Plateforme InvestMatch à la date indiquée ci-dessus.

───────────────────────────────────────────────
ARTICLE 2 — CONFIDENTIALITÉ
───────────────────────────────────────────────
Chaque partie s'engage à maintenir strictement confidentielle toute information reçue de l'autre partie dans le cadre de cette mise en relation, incluant mais sans s'y limiter : informations financières, stratégiques, commerciales, techniques ou personnelles.

Cette obligation de confidentialité s'étend à toute information échangée via la messagerie InvestMatch ou tout autre canal de communication consécutif à cette mise en relation.

Durée : 5 (cinq) ans à compter de la date de signature du présent accord.

───────────────────────────────────────────────
ARTICLE 3 — NON-CONTOURNEMENT (PROTECTION INVESTMATCH)
───────────────────────────────────────────────
3.1 Les Parties A et B reconnaissent expressément qu'InvestMatch est l'unique et exclusive source de leur mise en relation.

3.2 Les parties s'engagent à ne pas contourner, éviter ou tenter d'éviter la Plateforme InvestMatch dans le cadre de toute transaction, accord, investissement ou collaboration découlant directement ou indirectement de cette mise en relation.

3.3 Est considéré comme un acte de contournement :
  - L'échange de coordonnées personnelles suivi d'une transaction sans déclaration à InvestMatch
  - Toute transaction réalisée via un tiers interposé visant à exclure InvestMatch
  - Tout accord verbal ou écrit conclu hors plateforme sans notification à InvestMatch
  - Toute tentative de finaliser une transaction en contournant la commission due

3.4 Cette clause de non-contournement s'applique pendant une durée de 5 (cinq) ans à compter de la date du match initial.

───────────────────────────────────────────────
ARTICLE 4 — COMMISSION INVESTMATCH
───────────────────────────────────────────────
4.1 En contrepartie de la mise en relation effectuée par InvestMatch, les parties reconnaissent qu'une commission est due à la Plateforme sur tout montant investi dans le cadre ou à la suite de cette mise en relation.

4.2 Barème de commission :
  - De 0 à 500 000 € investis : 3% du montant total
  - De 500 001 € à 2 000 000 € investis : 2% du montant total
  - Au-delà de 2 000 001 € investis : 1% du montant total
${isFullNCNDA && terms.amount ? `\n4.3 Montant convenu dans le présent accord : ${terms.amount}\n  Commission estimée applicable : ${commission}` : ''}

4.4 La commission est due dans les 30 (trente) jours suivant la conclusion de tout accord de financement.

───────────────────────────────────────────────
ARTICLE 5 — CLAUSE PÉNALE
───────────────────────────────────────────────
5.1 En cas de violation du présent accord, notamment en cas de contournement de la Plateforme ou de non-paiement de la commission, la partie défaillante s'engage à payer à InvestMatch :
  - Le montant intégral de la commission due, calculé sur le montant total de la transaction
  - Une pénalité forfaitaire de 15 000 € (quinze mille euros) à titre de dommages et intérêts
  - Le remboursement de tous les frais de procédure engagés par InvestMatch pour faire valoir ses droits

5.2 Ces montants sont cumulatifs et ne constituent pas un plafond aux droits d'InvestMatch.

───────────────────────────────────────────────
ARTICLE 6 — DROIT APPLICABLE ET JURIDICTION
───────────────────────────────────────────────
Le présent accord est soumis au droit français. Tout litige sera porté devant les Tribunaux compétents de Paris, auxquels les parties attribuent compétence exclusive.
${isFullNCNDA && terms.conditions ? `\n───────────────────────────────────────────────\nARTICLE 7 — TERMES DE L'ACCORD DE PARTENARIAT\n───────────────────────────────────────────────\nMontant convenu : ${terms.amount || 'À préciser'}\nConditions particulières : ${terms.conditions}` : ''}

───────────────────────────────────────────────
SIGNATURES ÉLECTRONIQUES
───────────────────────────────────────────────
En accédant à la messagerie InvestMatch suite à ce match, les deux parties reconnaissent avoir pris connaissance du présent accord et l'accepter dans son intégralité.

Partie A (${entrepreneur.name}) — Accepté électroniquement le ${dateStr}
Partie B (${investor.name}) — Accepté électroniquement le ${dateStr}
InvestMatch — Gibran ZEIDAN — ${dateStr}

───────────────────────────────────────────────
EMPREINTE CRYPTOGRAPHIQUE
───────────────────────────────────────────────
Ce document est certifié par une empreinte SHA-256 unique garantissant son intégrité.
Toute modification ultérieure de ce document invalide cette certification.
  `.trim();
}

// ─────────────────────────────────────────────
// PDF
// ─────────────────────────────────────────────
function generatePDF({ ndaText, agreementId, hash, dateStr, type, integrityNote }) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: 60, size: 'A4' });
    const chunks = [];
    doc.on('data', c => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    // En-tête
    doc.fillColor('#0B1628').rect(0, 0, doc.page.width, 80).fill();
    doc.fillColor('#C9A84C').fontSize(22).font('Helvetica-Bold').text('InvestMatch', 60, 25);
    doc.fillColor('#FFFFFF').fontSize(10).font('Helvetica')
      .text(type === 'ncnda' ? 'Accord de Partenariat — NCNDA Complet' : 'Accord de Confidentialité & Non-Contournement', 60, 52);

    doc.moveDown(3);
    doc.fillColor('#8A9BB5').fontSize(9).font('Helvetica').text(`Référence : ${agreementId}`, { align: 'right' });
    doc.fillColor('#8A9BB5').fontSize(9).text(`Date : ${dateStr}`, { align: 'right' });

    doc.moveDown(1);
    doc.moveTo(60, doc.y).lineTo(535, doc.y).strokeColor('#C9A84C').lineWidth(1).stroke();
    doc.moveDown(1);

    // Corps du contrat
    ndaText.split('\n').forEach(line => {
      const t = line.trim();
      if (t.startsWith('ARTICLE') || t.startsWith('ENTRE') || t.startsWith('SIGNATURES') || t.startsWith('EMPREINTE')) {
        doc.moveDown(0.5);
        doc.fillColor('#0B1628').fontSize(10).font('Helvetica-Bold').text(t);
        doc.moveDown(0.3);
      } else if (t.startsWith('──')) {
        doc.moveDown(0.2);
        doc.moveTo(60, doc.y).lineTo(535, doc.y).strokeColor('#E0E0E0').lineWidth(0.5).stroke();
        doc.moveDown(0.2);
      } else if (t === '') {
        doc.moveDown(0.3);
      } else {
        doc.fillColor('#333333').fontSize(9).font('Helvetica').text(t, { lineGap: 2 });
      }
    });

    // Pied de page avec hash
    doc.moveDown(2);
    doc.moveTo(60, doc.y).lineTo(535, doc.y).strokeColor('#C9A84C').lineWidth(1).stroke();
    doc.moveDown(0.5);
    doc.fillColor('#8A9BB5').fontSize(7).font('Helvetica').text(`Empreinte SHA-256 : ${hash}`, { align: 'center' });
    if (integrityNote) {
      doc.fillColor('#B45309').fontSize(7).text(integrityNote, { align: 'center' });
      doc.fillColor('#8A9BB5');
    }
    doc.fontSize(7).text('Document généré par InvestMatch — investmatch.app — Valeur juridique : droit français', { align: 'center' });

    doc.end();
  });
}

// ─────────────────────────────────────────────
// Email HTML (every user-supplied value is escaped)
// ─────────────────────────────────────────────
function buildEmailHTML({ recipient, other, agreementId, hash, dateStr, type }) {
  const otherName = escapeHtml(other.name);
  const recipientName = escapeHtml(recipient.name);
  const title = type === 'ncnda' ? 'Accord de partenariat scellé' : 'Accord de confidentialité activé';
  const intro = type === 'ncnda'
    ? `Votre accord de partenariat avec <strong>${otherName}</strong> a été scellé sur InvestMatch.`
    : `Suite à votre match avec <strong>${otherName}</strong>, un accord de confidentialité et de non-contournement est entré en vigueur après signature des deux parties.`;

  return `
<!DOCTYPE html>
<html>
<head><meta charset="UTF-8"/></head>
<body style="margin:0;padding:0;background:#f4f4f4;font-family:'DM Sans',Arial,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0">
    <tr><td align="center" style="padding:40px 20px;">
      <table width="600" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:12px;overflow:hidden;box-shadow:0 4px 24px rgba(0,0,0,0.08);">
        <tr><td style="background:#0B1628;padding:32px 40px;">
          <span style="font-size:24px;font-weight:700;color:#ffffff;">Invest<span style="color:#C9A84C">Match</span></span>
        </td></tr>
        <tr><td style="padding:40px;">
          <h2 style="color:#0B1628;margin:0 0 16px;">✦ ${title}</h2>
          <p style="color:#555;line-height:1.6;">${intro}</p>

          <div style="background:#f8f9fc;border-left:4px solid #C9A84C;padding:16px 20px;border-radius:4px;margin:24px 0;">
            <p style="margin:0;color:#0B1628;font-weight:600;">Détails de l'accord</p>
            <p style="margin:8px 0 0;color:#666;font-size:14px;">
              Référence : <code style="background:#eee;padding:2px 6px;border-radius:3px;">${escapeHtml(agreementId)}</code><br/>
              Date : ${escapeHtml(dateStr)}<br/>
              Parties : ${recipientName} &amp; ${otherName}
            </p>
          </div>

          <p style="color:#555;line-height:1.6;font-size:14px;">
            <strong>Ce que vous devez savoir :</strong><br/>
            • Toutes les informations échangées sont confidentielles pendant <strong>5 ans</strong><br/>
            • Toute transaction conclue avec ${otherName}, même hors plateforme, est soumise à la commission InvestMatch<br/>
            • En cas de contournement, une pénalité de <strong>15 000 €</strong> + commission est applicable<br/>
            • Le document PDF complet est joint à cet email
          </p>

          <div style="background:#fff8e7;border:1px solid #C9A84C;padding:12px 16px;border-radius:6px;margin:24px 0;">
            <p style="margin:0;font-size:12px;color:#888;">
              Empreinte SHA-256 :<br/>
              <code style="font-size:10px;word-break:break-all;">${escapeHtml(hash)}</code>
            </p>
          </div>

          <p style="color:#888;font-size:12px;margin-top:32px;">
            InvestMatch — Plateforme de mise en relation entrepreneurs/investisseurs<br/>
            Droit applicable : droit français — Juridiction : Tribunaux de Paris
          </p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`.trim();
}

// ─────────────────────────────────────────────
// Shared server steps (parties lookup + emails)
// ─────────────────────────────────────────────
class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

/** Loads both parties of an agreement (profile + auth email). */
async function loadParties(sb, agreement, { requireEmails = true } = {}) {
  const { data: profiles, error } = await sb.from('profiles')
    .select('id, name, user_type, sector, amount, ticket_min, ticket_max, stage')
    .in('id', [agreement.entrepreneur_id, agreement.investor_id]);
  if (error) throw new Error('profiles: ' + error.message);
  const eProfile = profiles?.find(p => p.id === agreement.entrepreneur_id);
  const iProfile = profiles?.find(p => p.id === agreement.investor_id);
  if (!eProfile || !iProfile) throw new HttpError(404, 'Profils introuvables.');

  const [eRes, iRes] = await Promise.all([
    sb.auth.admin.getUserById(agreement.entrepreneur_id),
    sb.auth.admin.getUserById(agreement.investor_id),
  ]);
  if (eRes.error || iRes.error) console.error('getUserById error:', (eRes.error || iRes.error).message);
  const eEmail = eRes.data?.user?.email;
  const iEmail = iRes.data?.user?.email;
  if (requireEmails && (!eEmail || !iEmail)) throw new HttpError(400, 'Emails des utilisateurs introuvables.');
  return {
    entrepreneur: contractParty(eProfile, eEmail || 'confidentiel'),
    investor: contractParty(iProfile, iEmail || 'confidentiel'),
  };
}

/** Loads the match + agreement and checks the caller is part of it. */
async function loadMatchAgreement(sb, matchId, userId) {
  const { data: match, error: matchErr } = await sb.from('matches')
    .select('id, user1_id, user2_id').eq('id', matchId).maybeSingle();
  if (matchErr) throw new Error('matches: ' + matchErr.message);
  if (!match) throw new HttpError(404, 'Match introuvable.');
  const participants = [match.user1_id, match.user2_id];
  if (!participants.includes(userId)) throw new HttpError(403, 'Accès refusé.');

  const { data: agreements, error: agrErr } = await sb.from('agreements')
    .select('*').eq('match_id', matchId).limit(1);
  if (agrErr) throw new Error('agreements: ' + agrErr.message);
  const agreement = agreements?.[0];
  if (!agreement) throw new HttpError(404, 'Aucun accord pour ce match.');

  const parties = [agreement.entrepreneur_id, agreement.investor_id];
  if (parties[0] === parties[1] || !parties.every(id => participants.includes(id))) {
    throw new HttpError(409, 'Accord incohérent avec le match.');
  }
  return { match, agreement };
}

/**
 * Emails the signed contract (PDF attached) to both parties.
 * Returns the list of parties the email could not be sent to.
 */
async function emailContract({ resend, entrepreneur, investor, agreementId, hash, dateStr, type, pdfBuffer }) {
  const attachment = { filename: pdfFilename(agreementId), content: pdfBuffer.toString('base64') };
  const FROM = process.env.RESEND_FROM || 'InvestMatch <onboarding@resend.dev>';
  const subject = other => type === 'ncnda'
    ? `Accord de partenariat scellé — ${other.name}`
    : `Accord de confidentialité — Match avec ${other.name}`;
  const send = (recipient, other) => resend.emails.send({
    from: FROM, to: recipient.email, subject: subject(other),
    html: buildEmailHTML({ recipient, other, agreementId, hash, dateStr, type }),
    attachments: [attachment],
  });
  const results = await Promise.allSettled([send(entrepreneur, investor), send(investor, entrepreneur)]);
  const failures = [];
  results.forEach((r, i) => {
    const who = i === 0 ? 'entrepreneur' : 'investisseur';
    const message = r.status === 'rejected' ? r.reason?.message : r.value?.error?.message || (r.value?.error ? 'erreur' : null);
    if (message) { console.error(`Resend error (${who}):`, message); failures.push(who); }
  });
  return failures;
}

function pdfFilename(agreementId) {
  return `NCNDA_InvestMatch_${String(agreementId).slice(0, 8)}.pdf`;
}

module.exports = {
  escapeHtml,
  decodeEntities,
  parseAmountEUR,
  commissionRate,
  computeCommission,
  formatCommission,
  formatContractDate,
  sha256,
  contractParty,
  buildNDAText,
  generatePDF,
  buildEmailHTML,
  pdfFilename,
  HttpError,
  loadParties,
  emailContract,
  loadMatchAgreement,
};
