/**
 * Shared helpers for the serverless functions: CORS, authentication,
 * input validation and service clients.
 *
 * Files in /api whose name starts with "_" are not exposed as endpoints by
 * Vercel, so this module is only reachable through require().
 *
 * Service clients are created through getters so tests can replace them
 * (see tests/helpers.js).
 */
const { createClient } = require('@supabase/supabase-js');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PRODUCTION_ORIGIN = 'https://investmatch-five.vercel.app';

function isValidUUID(value) {
  return typeof value === 'string' && UUID_RE.test(value);
}

/** Origins allowed to call the API from a browser. */
function allowedOrigins() {
  return [
    process.env.APP_URL,
    process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : null,
    PRODUCTION_ORIGIN,
  ].filter(Boolean).map(o => o.replace(/\/+$/, ''));
}

/**
 * Sets CORS headers. The app and its API share an origin, so same-origin
 * calls need nothing; cross-origin calls are only allowed from known origins.
 * Returns true when the request was a preflight and has been answered.
 */
function applyCors(req, res, methods) {
  const origin = req.headers.origin;
  if (origin && allowedOrigins().includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', `${methods}, OPTIONS`);
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return true;
  }
  return false;
}

function getClientIp(req) {
  return req.headers['x-forwarded-for']?.split(',')[0]?.trim()
    || req.socket?.remoteAddress
    || 'unknown';
}

function getBearerToken(req) {
  const header = req.headers.authorization || '';
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : '';
}

let _supabaseFactory = () => {
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_KEY) {
    throw new Error('SUPABASE_URL ou SUPABASE_SERVICE_KEY manquante.');
  }
  return createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
};
let _stripeFactory = () => {
  if (!process.env.STRIPE_SECRET_KEY) return null;
  return require('stripe')(process.env.STRIPE_SECRET_KEY);
};
let _resendFactory = () => {
  const { Resend } = require('resend');
  return new Resend(process.env.RESEND_API_KEY);
};

function getSupabaseAdmin() { return _supabaseFactory(); }
function getStripe() { return _stripeFactory(); }
function getResend() { return _resendFactory(); }

/** Test hook: replace one or more client factories. */
function __setFactories({ supabase, stripe, resend } = {}) {
  if (supabase) _supabaseFactory = supabase;
  if (stripe) _stripeFactory = stripe;
  if (resend) _resendFactory = resend;
}

/**
 * Verifies the Supabase access token sent as "Authorization: Bearer <token>".
 * On failure it answers the request and returns null.
 */
async function requireUser(req, res, sb) {
  const token = getBearerToken(req);
  if (!token) {
    res.status(401).json({ error: 'Non authentifié. Reconnectez-vous.' });
    return null;
  }
  const { data, error } = await sb.auth.getUser(token);
  const user = data?.user;
  if (error || !user) {
    res.status(401).json({ error: 'Session invalide ou expirée. Reconnectez-vous.' });
    return null;
  }
  return user;
}

const normalizeEmail = e => String(e || '').trim().toLowerCase();

/** True when the user is the administrator set in ADMIN_EMAIL. */
function isAdminUser(user) {
  const adminEmail = normalizeEmail(process.env.ADMIN_EMAIL);
  return !!adminEmail && normalizeEmail(user?.email) === adminEmail;
}

/** Like requireUser, but also refuses anyone who is not the administrator. */
async function requireAdmin(req, res, sb) {
  const user = await requireUser(req, res, sb);
  if (!user) return null;
  if (!normalizeEmail(process.env.ADMIN_EMAIL)) {
    res.status(503).json({ error: 'ADMIN_EMAIL non configuré.' });
    return null;
  }
  if (!isAdminUser(user)) {
    res.status(403).json({ error: 'Accès refusé.' });
    return null;
  }
  return user;
}

module.exports = {
  isValidUUID,
  allowedOrigins,
  applyCors,
  getClientIp,
  getBearerToken,
  getSupabaseAdmin,
  getStripe,
  getResend,
  requireUser,
  requireAdmin,
  isAdminUser,
  __setFactories,
};
