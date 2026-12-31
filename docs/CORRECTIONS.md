# Correction des bugs — InvestMatch

Ce document liste chaque bug trouvé, sa correction et les **3 actions à faire** pour mettre la correction en production.

---

## ⚠️ À faire pour activer les corrections

### 1. Exécuter le script SQL dans Supabase (obligatoire)

Ouvrez Supabase, puis **SQL Editor**. Collez **tout** le fichier [`supabase-rls.sql`](../supabase-rls.sql) et cliquez sur **Run**.

- Vous pouvez relancer le script autant de fois que vous voulez : il remplace les anciennes règles sans rien casser.
- Il supprime d'abord les doublons déjà présents (swipes, matchs, accords). Les messages des matchs en double sont rattachés au match conservé.
- Sans ce script, **les matchs ne se créent pas** quand la base refuse la création côté navigateur, et **les failles de sécurité restent ouvertes**. En effet, le navigateur peut écrire directement dans la base avec la clé publique.

### 2. Vérifier les variables d'environnement Vercel

| Variable | Rôle |
|---|---|
| `SUPABASE_URL`, `SUPABASE_SERVICE_KEY` | Accès serveur à la base |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` | Paiement et webhook |
| `PRICE_ENTREPRENEUR`, `PRICE_INVESTISSEUR` | Identifiants des prix Stripe |
| `APP_URL` | URL publique, par ex. `https://investmatch-five.vercel.app` (retour Stripe, CORS) |
| `ADMIN_EMAIL` | Email du compte admin. **C'est désormais la seule source** : l'email n'est plus écrit dans la page |
| `RESEND_API_KEY`, `RESEND_FROM` | Envoi des contrats par email (`RESEND_FROM` doit être un domaine vérifié chez Resend) |

### 3. Événements du webhook Stripe

Dans Stripe, ouvrez **Developers → Webhooks**, puis l'endpoint `https://<votre-domaine>/api/webhook`. Cochez les événements suivants :

- `checkout.session.completed`
- `customer.subscription.updated`
- `customer.subscription.deleted`
- `invoice.payment_failed`
- `invoice.payment_succeeded`

---

## Bugs corrigés

Légende : 🔴 critique (argent, sécurité, fonctionnalité cassée) · 🟠 important · 🟡 mineur

### Paiement et Premium

| | Bug | Correction |
|---|---|---|
| 🔴 | **Le Premium n'était jamais activé après paiement.** Dans `api/webhook.js`, la config `bodyParser: false` était déclarée *avant* `module.exports = …`, qui l'écrasait. Vercel décodait donc le body, la signature Stripe échouait toujours (erreur 400) et le profil n'était jamais mis à jour. | La config est exportée après le handler. En secours, le body brut est aussi lu s'il a déjà été mis en mémoire tampon. |
| 🔴 | **N'importe qui pouvait se mettre Premium** depuis la console du navigateur avec `update({ is_premium: true })`, car la policy `profiles_update_own` autorisait toutes les colonnes. | Un trigger SQL (`im_profiles_guard`) empêche le navigateur de modifier `is_premium`, `premium_plan`, `stripe_*` et `user_type`. Seul le webhook peut le faire. |
| 🔴 | **Boucle infinie au retour de Stripe** (`?payment=success`) : `handleStripeReturn` appelait `loadProfile`, qui appelait `launchApp`, qui rappelait `handleStripeReturn`… Chaque tour ajoutait aussi des canaux temps réel. | Les paramètres sont retirés de l'URL d'abord. Ensuite, seul `is_premium` est relu (jusqu'à 20 s le temps que le webhook arrive), sans relancer l'app. |
| 🔴 | `create-checkout` faisait confiance au `userId` et à l'email envoyés par le navigateur, donc on pouvait payer pour le compte de quelqu'un d'autre. | L'identité vient du jeton de session, vérifié côté serveur. Le client Stripe existant est réutilisé et un compte déjà Premium est refusé. |
| 🟠 | Un seul paiement échoué retirait le Premium, alors que Stripe réessaie automatiquement. | Le Premium suit le statut de l'abonnement (`active` / `trialing` / `past_due` le gardent ; `unpaid` / `canceled` le retirent). |
| 🟠 | Une erreur d'écriture en base dans le webhook répondait quand même 200, donc Stripe ne réessayait jamais. | La réponse est 500, et Stripe réessaie. |
| 🟠 | Le plan venait des métadonnées sans contrôle. | Seuls `entrepreneur` et `investisseur` sont acceptés. |
| 🟡 | Le toast « Mode Premium activé » s'affichait à chaque ouverture de l'app. | Il ne s'affiche qu'au moment de l'activation. |

### Matchs, swipes et likes

| | Bug | Correction |
|---|---|---|
| 🔴 | **Les matchs mutuels n'étaient jamais détectés.** Le navigateur lisait le swipe de l'autre personne, ce que le RLS interdit. | Un trigger SQL crée le match dès que les deux likes existent, puis un accord NDA vierge. Côté app, une création de secours n'est acceptée par la base **que** si les deux likes existent. |
| 🔴 | **Deux likes envoyés au même instant ne créaient aucun match** : chaque transaction ignorait le like de l'autre, pas encore validé. | Le trigger verrouille la paire et traite les deux likes l'un après l'autre. |
| 🟠 | Les personnes qui s'étaient **déjà likées** avant la correction seraient restées sans match, car le trigger ne réagit qu'aux nouveaux likes. | Le script crée une fois les matchs manquants, avec leur accord vierge. |
| 🔴 | Le navigateur créait les matchs lui-même (bloqué par le RLS, ou possible avec n'importe qui si une policy d'insertion avait été ajoutée). | Policy `matches_insert_mutual` : impossible de « matcher » quelqu'un qui ne vous a pas liké. |
| 🔴 | **La limite de 10 likes par jour** n'existait que dans le navigateur. | Le trigger `im_swipes_guard` l'applique en base (heure de Paris). L'app réaffiche la carte et propose le Premium quand la limite est atteinte. |
| 🟠 | Les **likes reçus** n'apparaissaient jamais : le RLS les cachait, et les super likes étaient ignorés. | Policy `swipes_select_received` (likes et super likes uniquement, jamais les « pass »). Les super likes sont maintenant affichés. |
| 🟠 | « Liker en retour » ne marchait pas si on avait d'abord passé la personne. | `upsert` remplace l'ancien « pass ». |
| 🟠 | Un **double-clic** sur Like swipait deux profils. | Un verrou empêche le second swipe. |
| 🟠 | `upsert` sans contrainte unique créait des doublons de swipes. | Index unique `(swiper_id, swiped_id)` (les doublons existants sont supprimés). |
| 🟠 | Swiper depuis la fiche détaillée d'un profil qui n'était pas en tête faisait sauter la carte du dessus. Les profils déjà swipés réapparaissaient après un filtre. | Le profil swipé est retiré des listes (au lieu de `discoverIdx++`). |
| 🟠 | Le compteur de likes restants comptait aussi les « pass ». | Seuls les likes et super likes sont comptés, comme dans la règle en base. |
| 🟡 | Le super like (glisser vers le haut) n'existait qu'à la souris. | Ajouté au tactile. |
| 🟡 | Les listeners de drag s'accumulaient sur `window` à chaque carte, et les anciennes cartes réagissaient encore. | Chaque carte retire ceux de la précédente (`AbortController`). |
| 🟡 | La liste d'exclusion dans l'URL de la requête grossissait à chaque swipe et finissait par dépasser la longueur maximale d'une URL. | Au-delà de 150 profils déjà swipés, le filtrage se fait dans le navigateur. |
| 🟡 | La popup « C'est un match » ouvrait la dernière conversation de la liste, pas celle du match. Elle pouvait aussi s'afficher deux fois. | Elle ouvre le bon match et ne s'affiche qu'une fois par match. |

### Contrats (NDA / NCNDA)

| | Bug | Correction |
|---|---|---|
| 🔴 | **`/api/send-nda` sans authentification** : n'importe qui pouvait marquer n'importe quel accord comme signé par les deux parties, changer le montant (et donc la commission) et envoyer des emails aux deux personnes. | Il faut être connecté et faire partie du match. Le serveur relit les signatures **en base** et ignore le body. La finalisation est atomique : les emails partent une seule fois, même si les deux parties signent en même temps. |
| 🔴 | **`/api/download-nda` sans authentification** : le PDF, avec les emails des deux parties, était téléchargeable par n'importe qui connaissant l'identifiant du match. | Authentification obligatoire, et réservé aux deux parties du match. |
| 🔴 | Depuis le navigateur, une partie pouvait signer à la place de l'autre (`investor_signed = true`), modifier `terms`, le hash ou la date. | Le trigger `im_agreements_guard` n'autorise que **sa propre** signature, de `false` à `true`, et une signature ne peut pas être retirée. Le reste est réservé au serveur. |
| 🟠 | Une partie pouvait remettre sa signature à `NULL`. Or deux signatures `NULL` avec une date signifient « ancien accord signé des deux côtés » : selon les données existantes, l'accord pouvait passer pour signé. | `im_agreements_guard` n'accepte que le passage à `true`. |
| 🟠 | Les fonctions SQL `im_match_unlocked` et `im_mutual_like` répondaient à n'importe qui, même sans compte : un tiers pouvait savoir si un accord était signé ou qui avait liké qui. | Elles ne répondent « vrai » qu'aux personnes concernées et sont interdites au rôle `anon`. |
| 🔴 | **On pouvait écrire dans le chat sans avoir signé** : le verrou n'existait que dans l'interface. | Policy `messages_insert_signed` : il faut un accord signé des deux côtés, et un message de 1 à 2000 caractères. |
| 🟠 | Si les deux parties signaient presque en même temps, le contrat n'était jamais finalisé ni envoyé. | L'état est relu après sa propre signature. Un accord signé mais non finalisé est finalisé automatiquement à l'ouverture du chat. |
| 🟠 | **Sceller un NCNDA avec montant** : une seule partie fixait le montant et le serveur marquait les deux comme signataires. Ce bouton n'était de toute façon branché nulle part. | Nouveau flux `/api/seal-agreement` : une partie **propose** (montant et conditions), l'autre **accepte** ou refuse. À l'acceptation, le NCNDA est haché, daté et envoyé en PDF. Le bouton « 💰 Déclarer le montant investi » est ajouté dans le chat et sur la carte du match. |
| 🟠 | Le montant accepté n'était affiché nulle part aux deux parties, et le modifier effaçait l'ancien. | Montant et commission affichés sur la carte du match et dans la conversation. Les montants remplacés sont gardés dans `terms.history`. Voir « Déclaration du montant investi ». |
| 🟠 | Montants devinés : « 150 000 maximum » valait 150 milliards, « 10 % pour 200 000 € » valait 10 €. | Un montant déclaré doit être un seul montant en euros, sinon il est refusé. Aperçu du montant compris et de la commission pendant la saisie. |
| 🟠 | Commission mal calculée : « 500k » valait 500 €, et « 1,5 M€ » cassait le calcul (tableau admin et contrat). | Nouvelle lecture des montants (`k`, `M`, `Md`, espaces, virgules, points). Testée sur 15 formats. |
| 🟠 | Les noms n'étaient pas échappés dans les emails (injection HTML possible). | Tous les champs utilisateur sont échappés. |
| 🟡 | `buildNDAText` et `generatePDF` étaient copiés dans deux fichiers, donc le PDF téléchargé pouvait différer de celui envoyé. | Un seul module partagé, `api/_nda.js`. Le PDF indique si les informations ont changé depuis la signature. |
| 🟡 | Les emails des parties apparaissaient dans les logs Vercel. | Plus aucune donnée personnelle dans les logs. |
| 🟡 | Le bouton « Télécharger le contrat » devenait « Télécharger le NCNDA » après un clic. | Le libellé d'origine est restauré. |
| 🟡 | Les dates de contrat dépendaient du fuseau du serveur (UTC). | Les dates sont calculées à l'heure de Paris. |

### Messagerie

| | Bug | Correction |
|---|---|---|
| 🟠 | Une conversation affichait les **100 plus anciens** messages : au-delà, les nouveaux n'apparaissaient plus. | Les 100 plus récents s'affichent, dans l'ordre. |
| 🟠 | Un message de plus de 2000 caractères était ignoré sans explication. | Un message d'erreur s'affiche et le champ est limité à 2000 caractères. |
| 🟡 | En cas d'échec d'envoi, le texte tapé était perdu. | La bulle est retirée et le texte remis dans le champ. |
| 🟡 | Changer vite de conversation pouvait afficher le contenu de la précédente. | Chaque chargement vérifie que la conversation est toujours celle ouverte. |
| 🟡 | Temps réel : le canal ouvrait de force le chat à chaque mise à jour d'un accord, et les canaux étaient dupliqués à chaque relance. | Le chat se rafraîchit uniquement s'il est ouvert et que l'état a changé. Les canaux sont créés une seule fois et fermés à la déconnexion. |

### Profil, interface et données

| | Bug | Correction |
|---|---|---|
| 🟠 | Les noms étaient **enregistrés déjà échappés** (`O&#x27;Brien`), ce qui donnait un double échappement à l'écran et des entités brutes dans les PDF, les emails et l'admin. | Le texte brut est enregistré et échappé seulement à l'affichage. Les anciens noms sont décodés à la lecture. |
| 🟠 | Score de compatibilité **aléatoire** (±5 à chaque chargement), avec un plancher artificiel de 45 % et +20 pour le stade quel qu'il soit. | Le score est déterministe : secteur 30, ticket 30 (fourchettes comparées en euros), localisation 20, stade 20 (selon le type d'investisseur). |
| 🟠 | Le filtre « ticket » utilisait des valeurs arbitraires (« 250k € » valait 375). | Les fourchettes sont comparées en euros. |
| 🟠 | Un compte sans type voyait le formulaire entrepreneur mais était enregistré comme investisseur. | La même valeur par défaut est utilisée partout. |
| 🟠 | **L'email admin était écrit en clair dans la page**, visible dans le code source. | Le serveur répond à `/api/admin-data?check=1`, et la comparaison ignore les majuscules et les espaces. |
| 🟡 | Admin : seuls les 1000 premiers comptes étaient chargés. | Les comptes sont chargés page par page. |
| 🟡 | Le bloc pitch/bio était dupliqué à chaque enregistrement du profil. | Il est remplacé au lieu d'être ajouté. |
| 🟡 | Plantage si le nom était vide (`name.split`). | Une valeur par défaut évite le plantage. |
| 🟡 | « undefined – undefined » s'affichait sur les profils incomplets. | Les champs manquants affichent une valeur par défaut. |
| 🟡 | Après déconnexion, des données du compte précédent restaient en mémoire. | L'état est entièrement réinitialisé. |

### Suppression de compte (RGPD)

| | Bug | Correction |
|---|---|---|
| 🔴 | **L'abonnement Stripe n'était pas résilié** : un compte supprimé continuait d'être facturé. | L'abonnement est résilié d'abord. Si Stripe échoue, la suppression s'arrête. |
| 🟠 | Aucune erreur n'était vérifiée : une suppression partielle s'affichait comme réussie. | La suppression s'arrête à la première erreur, et le compte reste en place pour pouvoir réessayer. |

### Page d'accueil et service worker

| | Bug | Correction |
|---|---|---|
| 🟠 | Le formulaire d'inscription affichait « Vous êtes inscrit » **sans rien enregistrer**. | Il ouvre la vraie création de compte avec l'email et le profil déjà remplis. |
| 🟡 | `function scrollTo` remplaçait la fonction `window.scrollTo` du navigateur. | Elle est renommée `scrollToSection`. |
| 🟡 | Le service worker essayait de mettre en cache les requêtes POST, les erreurs 404/500 et les réponses opaques. | Seules les requêtes GET réussies sont mises en cache. Hors ligne, l'app s'affiche quand même. |
| 🟡 | `index.html.html` : une ancienne copie de l'app, accessible publiquement. | Elle est supprimée (récupérable dans l'historique git). |

---

## Déclaration du montant investi

1. L'accord de confidentialité est signé par les deux parties : le bouton **« 💰 Déclarer le montant investi »** apparaît sur la carte du match et dans la conversation.
2. Une partie saisit le montant. L'autre voit « à valider » sur la carte, puis accepte ou refuse.
3. À l'acceptation, le montant est enregistré, le NCNDA est signé et envoyé en PDF. **Aucun paiement n'est déclenché** : la commission est une estimation.

Données dans `agreements.terms`, écrites uniquement par `/api/seal-agreement` :

| Champ | Contenu |
|---|---|
| `amount` | Texte saisi, repris dans le contrat |
| `amount_eur`, `commission_rate`, `commission_eur` | Calculés par le serveur (barème de l'article 4.2) |
| `proposed_by`, `accepted_by`, `accepted_at` | Qui a déclaré, qui a accepté, quand |
| `proposal` | Proposition en attente : ne compte pas dans la commission |
| `history` | Montants précédents, avec l'empreinte du contrat remplacé |

Le calcul est dans `amounts.js`, partagé par le navigateur et le serveur. Aucune migration : les anciens accords, sans `amount_eur`, restent lus à partir de leur texte.

---

## Tests

```bash
npm install
npm test            # 80 tests des fonctions /api (Supabase, Stripe et Resend simulés)
npm run test:sql    # 83 tests de sécurité SQL sur un vrai PostgreSQL (variables PGHOST/PGUSER)
npm run test:e2e    # 14 scénarios dans Chromium (Playwright) avec un Supabase simulé
```

- **SQL** : le script part de l'ancien schéma avec des doublons, applique l'ancien `supabase-rls.sql`, puis le nouveau **deux fois** pour vérifier qu'on peut le relancer. Il vérifie ensuite chaque règle avec un utilisateur `authenticated`.
- **Navigateur** : le parcours complet est testé : chargement, like en retour, match, signature, signature de l'autre partie en temps réel, chat, téléchargement, proposition de NCNDA, retour de Stripe, édition du profil, limite quotidienne, onglet admin et formulaire de la page d'accueil. Les mêmes tests lancés sur l'ancienne version de `app.html` échouent à 7 sur 8.

## Vérifier la base après le script

Dans le SQL Editor :

```sql
-- Les triggers doivent apparaître
select tgname, tgrelid::regclass from pg_trigger where tgname like 'im_%';
-- Les policies actives
select tablename, policyname, cmd from pg_policies where schemaname = 'public' order by 1, 2;
```

## Limites connues

- Les accords finalisés **avant** cette correction ont pu être marqués « signés par les deux parties » par l'ancien `/api/send-nda` sans que ce soit vrai, et rien en base ne permet de distinguer ces cas. Le script ne les modifie pas : en cas de doute sur un accord important, faites-le signer à nouveau.
- Les comptes gratuits ne voient que 3 likes reçus, mais c'est une limite **d'affichage** : la base autorise techniquement la lecture de tous. Pour la rendre stricte, il faudrait passer par une fonction serveur.
- Le limiteur de débit des fonctions `/api` est en mémoire, donc propre à chaque instance Vercel. Pour une limite stricte, il faudrait un stockage partagé (Upstash/Redis).
- `vercel.json` redirige `/` vers l'app, donc la page d'accueil `index.html` n'est accessible que via `/index.html`. C'est un choix produit, que je n'ai pas modifié.
- Les liens CGU, Confidentialité et Contact du pied de page de la page d'accueil pointent vers `#`. Les pages légales sont à rédiger.
