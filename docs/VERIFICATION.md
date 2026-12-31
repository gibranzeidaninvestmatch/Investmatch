# Vérification des investisseurs

Le badge « Investisseur vérifié ✓ » n'apparaît qu'après une validation manuelle par l'administrateur (`ADMIN_EMAIL`).

## Mise en production

1. Exécuter **tout** `supabase-rls.sql` dans Supabase **avant** de déployer. Sans les nouvelles colonnes, le tableau de bord admin renvoie une erreur (l'app, elle, n'affiche simplement aucun badge).
2. Déployer.
3. Tous les investisseurs existants repassent **sans badge** : valider ceux qui le méritent dans **Admin → Vérification des investisseurs**.

## Fonctionnement

| Élément | Rôle |
|---|---|
| `profiles.verification_status` | `pending` (par défaut) ou `verified`. La base refuse `verified` pour un entrepreneur |
| `profiles.verified_at` | Date de la validation |
| Trigger `im_profiles_guard` | Ignore toute tentative de l'utilisateur d'écrire ces deux colonnes |
| `POST /api/verify-investor` | Seul moyen de donner ou retirer le badge, réservé à l'admin |

- Si un investisseur vérifié change son **nom**, son **type** ou son **ticket**, il repasse en attente. Sa bio, sa localisation et ses secteurs restent libres.
- Si le profil a changé entre l'affichage du tableau et le clic sur « Valider », la validation est refusée (409).
- Payer le Premium ne donne pas le badge.

## Critères (hypothèse de la première version)

Avant de valider, l'admin confirme avoir contrôlé :

1. l'identité de la personne (pièce d'identité) ;
2. sa capacité financière, cohérente avec le ticket annoncé (justificatif).

Les documents sont échangés hors de l'application, qui n'en stocke aucun. Pour changer la liste affichée à la validation, modifier `VERIFICATION_CRITERIA` dans `app.html`.
