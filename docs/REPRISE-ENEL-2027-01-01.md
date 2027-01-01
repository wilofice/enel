# ENEL — Document de reprise du travail

Date : 1 janvier 2027. État de référence du code : `789db2c` sur `fix/enel-reactivation`, avant ajout de ce document.

## 1. Lire en premier : décisions et priorité actuelles

L'utilisateur a demandé de suspendre les envois et la validation des contacts. **La priorité absolue est le stockage durable et la reprise après interruption**, avant de poursuivre la campagne de vœux.

Il a interrompu une préparation de PostgreSQL pour demander si SQLite serait suffisant. **Le choix PostgreSQL / SQLite reste ouvert. Aucune migration SQLite n'a été décidée ni commencée.** Il souhaite déléguer la suite à un autre agent pendant la réinitialisation du quota.

Le travail autorisé pour cette passation se limite à la documentation. Ne pas lancer un envoi, une écoute WhatsApp, une installation ou un import en lisant ce document.

Objectifs à conserver :

- Réutiliser le projet existant ; aucune refonte, aucune migration vers une API WhatsApp payante.
- Aucune IA interne, aucun RAG, aucune transcription automatique ni réponse automatique.
- Pour les vœux, commencer par les **77 contacts avec nom disponible**, et les présenter en lots de 10 pour une validation individuelle. Aucun contact n'a encore été approuvé ou exclu.
- L'utilisateur souhaite ensuite observer les réponses des contacts sélectionnés et se faire aider à rédiger des réponses personnalisées, sans envoi automatique de ces réponses.
- L'ancienne base pourra être retrouvée et récupérée plus tard. Préserver la possibilité de cet import.
- Ne pas réintroduire « Tape ENVOYER pour continuer » : l'utilisateur a expressément demandé sa suppression du terminal.

## 2. Dépôt, environnement et sources

- Dossier : `C:\Users\gener\sources\enel`.
- Dépôt : https://github.com/wilofice/enel
- Branche de travail : `fix/enel-reactivation`.
- PR #36, toujours en brouillon : https://github.com/wilofice/enel/pull/36
- Asana : https://app.asana.com/1/1217742757302807/project/1221667122381263
- Journal partagé : https://docs.google.com/document/d/1VB3ww7s0q66-GS8ArrkkdaSFxlCzk45070AuNabCJfQ/edit
- Passation initiale : https://docs.google.com/document/d/1TrlxJSsJcgBSJZQCmZ-HfSezC0xywEal-II3U-mA7fU/edit

Le dépôt était propre et aligné sur l'origine au contrôle précédant ce document. Relire `AGENTS.md` et `git status --short --branch` avant toute modification. Ne pas écraser, stasher automatiquement, réinitialiser ou forcer le push. Ne pas fusionner main avant recette.

Environnement constaté : Windows, PowerShell, Node 26.15.0, npm 11.21.3, Git 2.56.1. Node utilise CommonJS. Edge est installé à `C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`.

Les processus lancés par l'agent peuvent être en **session Windows 0**, alors que le bureau de l'utilisateur est en **session 1**. `Start-Process` ou `explorer.exe` depuis la session 0 ne prouvent pas qu'une fenêtre est visible sur son écran. Les tests interactifs doivent être lancés par l'utilisateur depuis son bureau.

## 3. Données privées à préserver immédiatement

**Les contacts ne sont pas encore dans une base de données.** Leur sauvegarde actuelle est un ensemble de fichiers JSON locaux, exclus de Git par `data/` :

| Fichier relatif au dépôt | Contenu et état vérifiés |
|---|---|
| `data/recipient-discovery/recipients-2026-1798799975905.json` | 101 destinataires distincts, 77 noms disponibles, 101 numéros résolus, `exhaustive: false` |
| `data/recipient-discovery/recipient-review.json` | 101 décisions `pending`, lots de 10 prévus, `sendAuthorized: false` |
| `data/recipient-discovery/new-year-2027-draft.json` | Texte de vœux proposé et liste candidate ; brouillon, `sendAuthorized: false` |

Attention : les deux fichiers de travail contiennent encore les **101** candidats. Le choix de commencer par les **77 nommés** a été exprimé ensuite, mais aucun changement de sélection n'a été effectué, conformément à la pause demandée. Ne pas considérer les 24 autres comme définitivement rejetés.

La session WhatsApp courante se trouve dans `.wwebjs_auth/`. Elle a permis les tests réussis : **ne plus l'effacer ou la réinitialiser par défaut**. Un `.wwebjs_cache/` peut être recréé par la bibliothèque.

Archives de profils/cache hors dépôt, présentes lors du contrôle :

```text
C:\Users\gener\enel-session-archives\session-20270101-104733
C:\Users\gener\enel-session-archives\diagnostic-20270101-110248
C:\Users\gener\enel-session-archives\apres-test-20270101-110701
C:\Users\gener\enel-session-archives\terminal-20270101-111441
```

Journaux locaux exclus de Git :

- `logs/send-test-diagnostic.jsonl` : étapes de connexion de l'interface web, erreurs filtrées, indicateurs techniques de page.
- `logs/send-terminal.jsonl` : étapes du terminal, tentative, retour de la bibliothèque et accusé serveur. Le dernier essai réussi contient `server_acknowledged`.

Ces journaux ne contiennent ni QR, jeton, numéro, ni texte de conversation. **Les JSON de contacts et la session sont privés** : ne pas les copier dans GitHub, Asana ou un journal partagé. Réaliser une sauvegarde privée vérifiée avant tout import, changement de schéma ou manipulation de profil.

## 4. Ce qui a réellement été validé

1. Authentification WhatsApp Business par QR dans le terminal.
2. Envoi réel depuis l'interface web, confirmé par l'utilisateur.
3. Envoi réel depuis le terminal après correction de la fermeture prématurée, confirmé par l'utilisateur et par un accusé serveur journalisé.
4. Extraction ponctuelle des destinataires de 2026 : 147 conversations individuelles examinées, 101 candidats, tous les numéros résolus, aucune erreur.
5. Dernière suite automatisée : **32 tests réussis**, suite exécutée après l'ajout de l'extraction. Les tests ne constituent pas une recette de base de données réelle.
6. Le pont MCP local a été testé précédemment par découverte de ses sept outils.

L'extraction n'est **pas exhaustive** : elle lit l'historique synchronisé dans WhatsApp Web, au maximum 100 messages sortants par conversation et avec un budget de 45 secondes après connexion. Elle retient des preuves de messages sortants pendant l'année civile 2026 en Europe/Paris. Groupes, statuts et newsletters sont exclus. L'absence d'un contact dans le résultat ne prouve pas l'absence de correspondance. Aucun texte de message ni média n'a été conservé dans cet export.

## 5. Diagnostic WhatsApp résolu et limites techniques

La version stable `whatsapp-web.js` 1.34.8 pouvait afficher un QR dans la page interne sans émettre l'événement `qr` : le module `WAWebSocketModel` était absent sur la nouvelle page de connexion. Ce comportement est signalé en amont : https://github.com/wwebjs/whatsapp-web.js/issues/201988

Le projet utilise maintenant **`whatsapp-web.js` 1.34.9-alpha.1, version exacte**, qui contient une adaptation à cette nouvelle page. Il s'agit d'une version préliminaire : préserver le lockfile et la tester avant toute autre mise à jour. Des essais isolés ont généré le QR ; les tests réels utilisateur ont ensuite réussi.

Le terminal fermait initialement son navigateur après un retour local de `sendMessage`, avant la fin effective de l'envoi. La correction :

- `waitUntilMsgSent: true` sur l'appel partagé d'envoi ;
- attente d'un accusé serveur pour le message précis, au maximum 20 secondes ;
- lecture de ce seul message envoyé pour couvrir une course entre événements ;
- aucune nouvelle tentative automatique si le résultat reste incertain ;
- fermeture du navigateur après cette attente.

Un accusé serveur confirme la prise en charge par WhatsApp, pas la réception ni la lecture par le destinataire. Une nouvelle exécution peut envoyer un nouveau message : **les outils de test n'ont pas encore d'idempotence durable entre processus**.

`createPreservingAuth()` dans `src/sendUi.js` empêche la suppression automatique du profil lors d'un logout, qui avait provoqué un `EBUSY` sur Windows. Cela préserve les fichiers mais ne restaure pas une authentification révoquée. La raison initiale des déconnexions n'a pas été établie.

## 6. Fichiers et commandes importants — ne pas les exécuter automatiquement

| Élément | Rôle |
|---|---|
| `src/sendOnce.js` | Envoi ponctuel en terminal, QR dans le terminal, accusé serveur et journal filtré |
| `src/sendUi.js`, `public/send-test/` | Interface web locale, QR privé et un seul essai par session |
| `src/discoverRecipients.js` | Lecture ponctuelle de l'historique pour la liste de 2026, sans écoute permanente ni envoi |
| `src/waClient.js` | Collecteur historique, gestion des événements et reconnexion |
| `src/messageLogger.js` | Persistance PostgreSQL des contacts/messages/médias |
| `src/setupDb.js`, `src/db.js` | Schéma existant et accès `pg` |
| `src/api.js`, `src/agentBridge.js` | API de consultation et MCP stdio en lecture seule |
| `src/index.js` | Démarrage global avec schéma, collecteur et dashboard |
| `scripts/Test-WhatsApp-Terminal.cmd` | Lanceur terminal ; copie sur le bureau |
| `scripts/Lancer-test-WhatsApp.cmd` | Ancien lanceur de l'interface web ; copie sur le bureau |
| `scripts/install-service.ps1` | Préparation de tâche Windows ; installation et recette non réalisées |

Commandes de travail :

```powershell
cd C:\Users\gener\sources\enel
npm test -- --runInBand
node scripts/check-mcp.mjs
```

Commandes ayant des effets à ne lancer qu'à bon escient :

```powershell
# Peut envoyer un message après la saisie du numéro :
node src/sendOnce.js --auto-prompt
# Peut envoyer un message dès que le compte est prêt :
node src/sendOnce.js --auto <numero-international>
# Interface permettant un envoi manuel :
npm run send-test:ui
# Lecture ponctuelle WhatsApp et création d'un nouvel export privé :
node src/discoverRecipients.js
```

Ne pas lancer `npm start` pour « vérifier seulement » : il active le collecteur dès que ses prérequis sont satisfaits. Les outils de test et le collecteur utilisent la même session et le verrou `app.lock` ; éviter deux instances. Retirer un verrou uniquement après vérification que son PID n'est plus actif.

`npm ci` peut échouer sur le cache incomplet du navigateur Puppeteer. Les installations précédentes ont utilisé `PUPPETEER_SKIP_DOWNLOAD=true`, avec Edge installé comme exécutable. Cela ne règle pas les vulnérabilités des dépendances.

## 7. Stockage : audit de l'existant et choix à décider

### Situation réelle

Aucun `.env` n'est présent. Aucun service PostgreSQL ou ENEL n'a été trouvé au dernier contrôle. Aucun schéma de base n'a été appliqué avec succès. Les tests de `node src/setupDb.js` réalisés auparavant échouaient faute de connexion PostgreSQL. **Ne pas déclarer la persistance en base opérationnelle.**

Une préparation d'installation a été interrompue par l'utilisateur. Le fichier suivant existe (416 766 016 octets) :

```text
C:\Users\gener\enel-private\postgresql-17.12-4-windows-x64.exe
```

L'installateur n'a pas été exécuté. Le résultat final de la vérification d'intégrité interrompue n'a pas été confirmé. Ne pas l'exécuter automatiquement. Aucun mot de passe de base n'a été généré ou communiqué pendant cette préparation. Le dossier privé a fait l'objet d'une tentative de restriction d'ACL ; vérifier les droits avant d'y conserver des secrets.

### Schéma présent dans `src/setupDb.js`

Tables : `Contacts`, `Messages`, `Attachments`, `Transcripts`, `AiReplies`, `Outbox`, `JobStatus`, `FollowUps`, `VectorMeta`, `FetchMeta`, `AppMeta`.

Le schéma comporte des clés primaires et étrangères, des colonnes de direction/date/type/expéditeur et des index sur les conversations et dates. **Aucun trigger PostgreSQL n'est défini dans ce fichier.** Cela ne prouve pas qu'aucun trigger n'existait dans une ancienne base externe.

L'intérêt immédiat de PostgreSQL est la compatibilité avec le code `pg` et les requêtes existantes. Pour une application locale mono-utilisateur, SQLite paraît suffisant, mais le portage doit adapter les types, les migrations et le SQL (`SERIAL`, `TIMESTAMPTZ`, `ILIKE`, expressions régulières, fonctions de chaînes, etc.) ainsi que les usages de `pool.query`, paramètres et résultats. SQLite prend aussi en charge les triggers. Aucun besoin exclusif à PostgreSQL n'a été établi pendant cet audit.

### Lacunes à combler avant de reprendre les envois

- Pas de migrations versionnées ni de transaction englobant l'installation du schéma.
- Pas de schéma dédié aux campagnes, lots, candidatures, validations individuelles et exclusions motivées.
- Pas de preuve durable d'import des exports : origine, date, empreinte, compteurs, limites de couverture.
- La file `Outbox` existe, mais les tests actuels la contournent. Elle ne suffit pas à garantir l'absence de doublons après un crash.
- Pas de registre durable de tentatives avec états préparé, en cours, confirmé serveur, reçu, échec et résultat incertain.
- Pas d'association d'un message entrant à une campagne. Distinguer une citation explicite d'un simple message reçu après l'envoi.
- Les journaux de diagnostic sont des fichiers séparés, sans transaction avec la base, et les premiers essais n'ont pas de preuve rétroactive complète.
- `Contacts.contactNumber` est unique alors que des identifiants LID et téléphone peuvent correspondre à la même personne. Prévoir une stratégie de contact canonique et d'alias, sans numéro inventé et sans perte de références historiques.
- La normalisation SQL des numéros est exécutée après création d'un index unique ; une ancienne base contenant des collisions peut nécessiter un traitement préalable.
- Aucun mécanisme complet de sauvegarde/restauration/reprise n'a encore été testé sur une base réelle.

## 8. Plan conseillé au prochain agent

1. Relire ce document et vérifier Git. Sauvegarder et vérifier les trois JSON, les journaux et la session ; préserver les archives existantes.
2. Finaliser l'audit SQLite / PostgreSQL et faire expliciter le choix si nécessaire. Ne pas installer PostgreSQL au seul motif qu'un installateur a été téléchargé.
3. Réutiliser les entités historiques et compléter les schémas manquants de campagne, validation, tentative, audit et import. Prévoir les règles de transaction et d'idempotence avant les envois.
4. Créer la base choisie et importer les **101 contacts** avec leur origine et leurs limites. Préserver les 24 contacts sans nom, même si seuls les 77 nommés sont proposés en premier.
5. Importer le brouillon de vœux et l'état de revue. Toutes les décisions doivent rester en attente ; aucun envoi de lot n'a été autorisé. Numéroter les 77 nommés dans un ordre stable, en lots de 10.
6. Vérifier : import rejouable sans doublon ; arrêt/redémarrage ; reprise au bon contact ; décision utilisateur durable ; résultat d'envoi incertain non relancé automatiquement ; sauvegarde restaurée ; journal exploitable sans secrets.
7. Expliquer à l'utilisateur ce qui a réellement été stocké et testé. **Ne reprendre la validation et les envois qu'après validation du socle de persistance.**
8. Ensuite seulement, réutiliser l'écoute de `waClient.js` pour les contacts sélectionnés. Les réponses automatiques restent désactivées. Définir comment l'agent consultera les réponses et comment l'orchestrateur notifiera l'utilisateur si ce suivi est demandé.

Ne pas utiliser les nouvelles demandes de stockage pour lancer silencieusement le collecteur historique : son démarrage réconcilie les 20 derniers messages de conversations, et sa configuration Web comporte encore un ancien numéro de version/cache distant. Les paramètres du collecteur n'ont pas été réconciliés avec le mode de test désormais fonctionnel. La réception réelle, les médias, l'API sur base réelle, le service Windows et la consultation depuis le téléphone restent à valider.

## 9. Suivi, tests et limites restantes

Asana et le journal ont été mis à jour au fil des travaux. Les P0 ne sont pas globalement terminés : les envois ponctuels et l'extraction ont des preuves réelles, mais pas la chaîne de stockage et de collecte complète. La PR est toujours en brouillon.

L'audit initial signalait 31 vulnérabilités. Après mises à jour, puis passage à la version préliminaire WhatsApp, le dernier résultat d'installation affichait **9 signalements : 7 élevés, 2 modérés, aucune critique**. Ce n'est pas un audit réexécuté pour la présente passation, et leur exploitabilité n'a pas été établie. Ne pas annoncer zéro vulnérabilité.

Repères Git :

| Commit | Changement |
|---|---|
| `90cd413` | Première mise à jour de dépendances vulnérables |
| `47a3905` | Lancement interactif et délai d'authentification 60 s |
| `0247848` | Journaux privés de diagnostic de connexion |
| `9b6d88f` | Version WhatsApp préliminaire et envoi terminal unique |
| `53efb47` | Lanceur terminal et journal d'événements |
| `5bef6ce` | Attente du résultat d'envoi et de l'accusé serveur |
| `9a9c145` | Suppression de la saisie ENVOYER |
| `789db2c` | Extraction ponctuelle des destinataires de 2026 |

Autres documents utiles : `docs/enel-reactivation-report.md`, `docs/rapport-probleme-test-whatsapp.md`, `docs/recipient-discovery.md`. Ils contiennent des états historiques ; en cas de divergence, tenir compte des vérifications et décisions plus récentes décrites ici.

## 10. Consignes de communication et Polia

L'utilisateur préfère l'autonomie pour les opérations techniques et des retours de test simples : « 1. C'est bloqué », « 2. Ça a marché ». Demander uniquement les décisions, accès ou validations réellement nécessaires. Ne jamais lui demander de recopier un QR ou un jeton ; les journaux filtrés doivent permettre le diagnostic autonome.

Il exige qu'avant chaque fin de tour, la réponse complète soit écrite dans un fichier UTF-8, puis transmise via :

```powershell
pwsh -NoProfile -File C:\Users\gener\polia_reply.ps1 reply -CommandId <identifiant-du-nouveau-message> -Status completed -File <fichier-UTF8>
```

Utiliser l'identifiant du message courant, jamais un identifiant historique. N'insérer aucun secret dans la réponse ou les outils partagés.
