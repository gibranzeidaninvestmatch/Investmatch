# InvestMatch

Plateforme de mise en relation entrepreneurs / investisseurs : swipe, match, signature d'un accord de confidentialité (NDA / NCNDA), messagerie, abonnement Premium.

## Architecture

| Élément | Rôle |
|---|---|
| `app.html` | Application (HTML + JS, supabase-js) |
| `index.html` | Page d'accueil |
| `api/*.js` | Fonctions serverless Vercel (Stripe, contrats PDF, admin, suppression de compte) |
| `api/_*.js` | Modules partagés (non exposés comme endpoints) |
| `amounts.js` | Lecture des montants et calcul de la commission, partagés entre `app.html` et `/api` |
| `supabase-rls.sql` | Sécurité de la base : RLS, contraintes, triggers. **À exécuter dans Supabase** |
| `sw.js`, `manifest.json` | PWA |

## Vérification des investisseurs

Le badge « vérifié » est donné à la main par l'admin : voir **[docs/VERIFICATION.md](docs/VERIFICATION.md)**.

## Corrections et mise en production

Voir **[docs/CORRECTIONS.md](docs/CORRECTIONS.md)** : la liste des bugs corrigés, le script SQL à exécuter, les variables d'environnement et les événements du webhook Stripe.

## Tests

```bash
npm install
npm test            # fonctions /api
npm run test:sql    # règles de sécurité SQL (nécessite PostgreSQL : PGHOST, PGPORT, PGUSER)
npm run test:e2e    # parcours complet dans Chromium (nécessite Playwright)
```
