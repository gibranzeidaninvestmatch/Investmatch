/**
 * Montants et commission InvestMatch : UNE seule implémentation, utilisée par
 * les fonctions /api (require) et par app.html (<script src="/amounts.js">).
 * L'aperçu affiché avant de déclarer un montant est donc toujours identique à
 * ce que le serveur enregistre. Le serveur recalcule tout : ce que le
 * navigateur affiche ne fait jamais foi.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.IMAmounts = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const MAX_DECLARED_EUR = 10e9;
  const UNIT = '(?:milliards?|mds?|millions?|mio|m|milliers?|mille|k)';
  // L'unité doit être un mot entier : « 150 000 maximum » n'est pas 150 000 M.
  const LOOSE_RE = new RegExp(`(\\d[\\d .,']*)\\s*(${UNIT}(?![a-zà-ÿ]))?`);
  const STRICT_RE = new RegExp(`^(?:€\\s*)?(\\d[\\d .,']*?)\\s*(${UNIT})?\\s*(?:d')?\\s*(?:€|eur|euros?)?$`);
  // 250000 · 1,5 · 1 500 000 · 1.500.000 · 1 000 000,75
  const STRICT_NUMBER_RE = /^(?:\d+(?:[.,]\d+)?|\d{1,3}(?:([ .,'])\d{3})(?:\1\d{3})*(?:[.,]\d{1,2})?)$/;

  function normalize(input) {
    return input.toLowerCase().replace(/[\u00a0\u2009\u202f]/g, ' ').replace(/’/g, "'").replace(/ +/g, ' ').trim();
  }

  function toEuros(rawNumber, unit) {
    let num = rawNumber.replace(/[\s']/g, '').replace(/[.,]+$/, '');
    const lastDot = num.lastIndexOf('.');
    const lastComma = num.lastIndexOf(',');
    if (lastDot !== -1 && lastComma !== -1) {
      // Les deux séparateurs : le dernier est le séparateur décimal.
      const dec = lastDot > lastComma ? '.' : ',';
      const thou = dec === '.' ? ',' : '.';
      num = num.split(thou).join('').replace(dec, '.');
    } else if (lastDot !== -1 || lastComma !== -1) {
      const parts = num.split(lastDot !== -1 ? '.' : ',');
      // « 1.500 » = 1500, mais « 1,500 M€ » = 1,5 million et « 0,500 » = 0,5
      const grouped = parts.slice(1).every(p => p.length === 3) && parts[0].length <= 3
        && parts[0] !== '0' && !(unit && parts.length === 2);
      num = grouped ? parts.join('') : parts[0] + '.' + parts.slice(1).join('');
    }
    let value = parseFloat(num);
    if (!Number.isFinite(value) || value <= 0) return null;
    if (/^(milliards?|mds?)$/.test(unit)) value *= 1e9;
    else if (/^(millions?|mio|m)$/.test(unit)) value *= 1e6;
    else if (/^(milliers?|mille|k)$/.test(unit)) value *= 1e3;
    return Math.round(value * 100) / 100;
  }

  /** Lecture tolérante (anciens accords, champs de profil) : premier montant trouvé, ou null. */
  function parseAmountEUR(input) {
    if (typeof input === 'number') return Number.isFinite(input) && input > 0 ? input : null;
    if (typeof input !== 'string') return null;
    const m = normalize(input).match(LOOSE_RE);
    return m ? toEuros(m[1], m[2] || '') : null;
  }

  /**
   * Lecture stricte d'un montant DÉCLARÉ, dont dépend la commission : le texte
   * entier doit être un montant en euros. « 10 % pour 200 000 € », « 150k – 200k »
   * ou « 200 000 $ » sont refusés au lieu d'être devinés.
   */
  function parseDeclaredAmount(input) {
    if (typeof input !== 'string') return null;
    const m = normalize(input).match(STRICT_RE);
    if (!m || !STRICT_NUMBER_RE.test(m[1])) return null;
    const value = toEuros(m[1], m[2] || '');
    return value !== null && value >= 1 && value <= MAX_DECLARED_EUR ? value : null;
  }

  /** Taux du barème contractuel (article 4.2), appliqué au montant total. */
  function commissionRate(amount) {
    return amount <= 500000 ? 0.03 : amount <= 2000000 ? 0.02 : 0.01;
  }

  function commissionFor(amountEUR) {
    return Math.round(amountEUR * commissionRate(amountEUR) * 100) / 100;
  }

  /** Commission en euros, ou null si le montant est illisible. */
  function computeCommission(input) {
    const amount = parseAmountEUR(input);
    return amount === null ? null : commissionFor(amount);
  }

  function formatEUR(n) {
    return n.toLocaleString('fr-FR', { style: 'currency', currency: 'EUR' });
  }

  /** Montant déclaré → champs enregistrés avec l'accord, ou null si refusé. */
  function quoteDeclaredAmount(input) {
    const amount = parseDeclaredAmount(input);
    if (amount === null) return null;
    return { amount_eur: amount, commission_rate: commissionRate(amount), commission_eur: commissionFor(amount) };
  }

  /** Montant et commission d'un accord ou d'une proposition (les anciens n'ont que le texte). */
  function termsQuote(terms) {
    if (!terms || !terms.amount) return null;
    if (typeof terms.amount_eur === 'number' && typeof terms.commission_eur === 'number') {
      return { amount_eur: terms.amount_eur, commission_rate: terms.commission_rate, commission_eur: terms.commission_eur };
    }
    const amount = parseAmountEUR(terms.amount);
    if (amount === null) return null;
    return { amount_eur: amount, commission_rate: commissionRate(amount), commission_eur: commissionFor(amount) };
  }

  return {
    parseAmountEUR, parseDeclaredAmount, commissionRate, computeCommission,
    formatEUR, quoteDeclaredAmount, termsQuote,
  };
});
