# ENEL — Socle de stockage durable (SQLite natif + compatibilité PostgreSQL)

Date : 1 janvier 2027 — Branche `fix/enel-reactivation`.

## 1. Arbitrage SQLite vs PostgreSQL

L'audit complet du dépôt (`src/*.js`) et de l'environnement local a établi :

- **Environnement constaté** : Windows mono-utilisateur, Node.js `26.15.0` avec le module natif **`node:sqlite`** intégré (SQLite `3.54.1`, `DatabaseSync` + `backup()`), sans service PostgreSQL ni Docker installés. L'installateur `C:\Users\gener\enel-private\postgresql-17.12-4-windows-x64.exe` n'a pas été exécuté.
- **Aucun besoin exclusif à PostgreSQL** : ENEL fonctionne localement en mono-utilisateur, sans réplication multi-hôtes ni extension PostgreSQL (ChromaDB reste désactivé).
- **Décision technique appliquée** :
  - **SQLite natif (`node:sqlite`) par défaut** dans `data/enel.sqlite` (exclu de Git via `data/`), avec `PRAGMA journal_mode = WAL`, `PRAGMA synchronous = FULL`, `PRAGMA foreign_keys = ON`, `PRAGMA busy_timeout = 5000`.
  - **Zéro nouvelle dépendance npm**, zéro serveur Windows à administrer, zéro modification du lockfile (`whatsapp-web.js` `1.34.9-alpha.1` préservé).
  - **Compatibilité PostgreSQL préservée** : si `DATABASE_URL` commence par `postgres://` ou `postgresql://` (ou `ENEL_DB_DRIVER=postgres`), `src/db.js` bascule sur `pg.Pool`. La récupération et l'import ultérieur d'une ancienne base PostgreSQL restent donc possibles.

## 2. Architecture du schéma (migrations versionnées et transactionnelles)

`src/migrations.js` exécute chaque migration dans une transaction `BEGIN IMMEDIATE ... COMMIT` et enregistre version, nom, horodatage et empreinte SHA-256 dans `SchemaMigrations` :

- **Migration `001_baseline_enel_schema`** :
  - Réutilise les 11 tables historiques (`Contacts`, `Messages`, `Attachments`, `Transcripts`, `AiReplies`, `Outbox`, `JobStatus`, `FollowUps`, `VectorMeta`, `FetchMeta`, `AppMeta`) avec ajout de `Messages.quotedMessageId`.
  - Normalise `Contacts.contactNumber` et dédoublonne les collisions **avant** la création de l'index unique partiel `contacts_contactnumber_key`.
- **Migration `002_durable_campaigns_attempts_aliases_audit`** :
  - `ContactAliases` : stratégie de contact canonique et d'alias (`@lid`, `@c.us`, E.164, ancien ID) sans jamais inventer de numéro à partir d'un LID et sans perdre les références historiques.
  - `ImportRuns` : preuve durable de chaque import (type de source, chemin, empreinte SHA-256, `exhaustive`, limites de couverture JSON, compteurs, clé d'idempotence).
  - `Campaigns` et `CampaignBatches` : gestion des campagnes, des cohortes (`named_first` et `unnamed_deferred`), des lots de 10 et des verrous `sendAuthorized` (à `0` par défaut).
  - `CampaignRecipients` : candidatures ordonnées de manière déterministe (`queueOrder` stable + `sourceOrder` d'origine), décisions individuelles (`pending`, `approved`, `excluded`, `deferred`), motif d'exclusion (`reviewReason`) et état d'envoi (`sendState`).
  - `SendAttempts` : registre idempotent des tentatives (`prepared`, `in_progress`, `server_acknowledged`, `delivered`, `failed`, `uncertain`, `cancelled`) protégé par un index unique partiel `send_attempts_one_blocking_per_recipient` empêchant tout doublon d'envoi en base.
  - `CampaignReplyLinks` : association des réponses entrantes à une campagne en distinguant strictement `explicit_quote` (citation du message envoyé) et `post_send_window` (message reçu après l'envoi), avec brouillon manuel uniquement (aucun envoi automatique).
  - `AuditEvents` : journal d'audit transactionnel interne, strictement purgé de tout secret, numéro, JID, nom ou texte de message.

## 3. Règles d'idempotence et de reprise après interruption

1. **Verrous d'autorisation** : `prepareSendAttempt()` échoue si `Campaigns.sendAuthorized != 1`, si `CampaignBatches.sendAuthorized != 1`, ou si `CampaignRecipients.reviewStatus != 'approved'`.
2. **Crash avant émission (`prepared`)** : `recoverInterruptedAttempts()` annule la tentative (`INTERRUPTED_BEFORE_DISPATCH`) et replace le contact en `not_started` pour reprendre exactement au bon contact.
3. **Crash pendant l'émission (`in_progress`)** : `recoverInterruptedAttempts()` bascule la tentative en `uncertain` (`requiresManualVerification = 1`, `PROCESS_INTERRUPTED_IN_FLIGHT`). **Aucune relance automatique n'est possible.**
4. **Résolution manuelle** : seule `resolveUncertainAttempt()` après vérification dans WhatsApp permet soit de confirmer déjà envoyé (`confirmed_sent_in_whatsapp` -> verrou permanent), soit d'autoriser une nouvelle tentative (`confirmed_not_sent_retry_allowed`), soit d'abandonner (`abandoned`).

## 4. Import initial réalisé (données locales privées)

Sauvegarde privée vérifiée avant migration : `C:\Users\gener\enel-session-archives\pre-storage-20270101-121027` (3 JSON + 2 journaux vérifiés SHA-256 + 1 089 fichiers de `.wwebjs_auth`).

Base locale créée (`data/enel.sqlite`) :

- **101 contacts** importés (`101` numéros résolus, **202 alias** préservant les `101` `@lid` d'origine et les `101` `@c.us`).
- **3 preuves d'import** (`ImportRuns`, toutes marquées `exhaustive = 0`).
- **Campagne `new-year-2027`** en statut `draft`, **`sendAuthorized = false`**.
- **77 contacts nommés** (`named_first`) numérotés de `1` à `77` dans un ordre stable (`lastOutgoing2026At DESC, sourceOrder ASC, sourceChatId ASC`), découpés en **8 lots de 10** (lots 1 à 7 : 10 contacts ; lot 8 : 7 contacts).
- **24 contacts sans nom** (`unnamed_deferred`) préservés en attente (`pending`, non rejetés), découpés en **3 lots** (10, 10, 4).
- **101 décisions `pending`**, **0 envoi**, **0 tentative**.

## 5. Commandes locales (sans déclenchement WhatsApp)

```powershell
cd C:\Users\gener\sources\enel
npm run storage:setup
npm run storage:import
npm run storage:status
npm run storage:recover
npm run storage:backup
npm run review:ui
npm test -- --runInBand
node scripts/check-mcp.mjs
```

Aucun envoi WhatsApp ni collecte n'est lancé par ces commandes. Ne pas lancer `npm start` avant validation explicite de l'opérateur.

## 6. Interface web autonome de revue des contacts (`src/reviewUi.js`)

- Totalement indépendante de WhatsApp (n'importe pas `whatsapp-web.js`, ne lit pas `.wwebjs_auth/`, ne prend pas `app.lock`, aucune route d'envoi).
- Accessible sur le PC (`http://127.0.0.1:3010`) et depuis un téléphone sur le même Wi-Fi privé maison (`http://<ip-locale>:3010`, port configurable via `ENEL_REVIEW_PORT`) ; lanceur bureau disponible via `scripts/Revue-Contacts-ENEL.cmd`.
- **Sécurité réseau local** : n'accepte que les IP de bouclage ou privées (RFC1918 / Tailscale), règle pare-feu Windows limitée au profil `Private` et `LocalSubnet`. Sur le Wi-Fi local, l'accès mobile est protégé par appairage QR ou code privé stocké dans `data/review-access.json` (exclu de Git), généré et affichable uniquement depuis l'écran local du PC (`Téléphone (QR)`), puis conservé 7 jours via cookie `HttpOnly; SameSite=Strict`.
- Présente les **77 contacts nommés** lot par lot (Lots 1 à 8 de 10 contacts) avec passage guidé au lot suivant dès que le lot courant est terminé, raccourcis clavier (`↑`/`↓`, `A`, `E`, `D`, `R`, `N`), ergonomie mobile responsive, synchronisation automatique au retour sur l'onglet (`visibilitychange`), motifs d'exclusion rapides, personnalisation optionnelle du message par contact, onglet séparé pour les **24 contacts sans nom préservés**, et bouton de sauvegarde vérifiée en 1 clic.
- Chaque clic ou touche écrit immédiatement en transaction dans `data/enel.sqlite` et dans `AuditEvents` (sans secrets).

