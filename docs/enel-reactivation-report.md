# ENEL : réactivation du collecteur

## État au 1 janvier 2027

Branche `fix/enel-reactivation`, PR #36. Le dépôt local initial était vide ; la branche distante a été clonée sans divergence. Node 26.15.0, npm 11.21.3 et Git 2.56.1 sont présents. Aucun fichier `.env`, aucune session `.wwebjs_auth`, aucune donnée `data`, aucun service PostgreSQL ni tâche ENEL n'ont été trouvés sur cette machine. `node src/setupDb.js` échoue faute de connexion PostgreSQL. Aucune migration n'a donc été appliquée et aucun service ENEL n'a été activé.

Après mise à jour des dépendances, `npm audit` signale 12 vulnérabilités : 10 élevées et 2 modérées, aucune critique. Les éléments restants concernent notamment Puppeteer et ses dépendances, ainsi que l'extracteur d'archives `extract-zip`, pour lequel aucune version corrigée n'est publiée dans l'arbre actuel. Leur exploitabilité dans ENEL n'a pas été établie. Le fonctionnement réel de WhatsApp après mise à jour reste à valider avec la session existante. Garder le service local ou sur un réseau privé authentifié et poursuivre la mise à jour des dépendances avant toute exposition plus large.

## Comportement livré dans la branche

Le mode collecte est actif par défaut. Il prime sur `config.json` pour désactiver réponses automatiques, plugins, vectorisation, transcription et import historique bloquant. Les appels programmatiques d'envoi et les routes d'écriture du dashboard sont refusés. Les messages entrants, sortants, courts et de groupe sont enregistrés avec leur identifiant WhatsApp unique ; les statuts et newsletters sont exclus. Un échec de stockage est retenté deux fois en mémoire et les 20 derniers messages de chaque conversation sont réconciliés à chaque connexion. Cette fenêtre ne garantit pas la récupération d'une panne longue dans une conversation très active.

Les médias originaux sont enregistrés sous `data/` avec des noms hachés, taille, MIME et statut `pending`, `saved` ou `failed`. La prochaine réconciliation retente les médias en échec présents dans sa fenêtre. Aucune transcription n'est lancée. Le client expose `STARTING`, `WAITING_QR`, `AUTHENTICATED`, `READY`, `DISCONNECTED`, `ERROR` et tente au plus cinq reconnexions avec délai borné. Le QR n'est affiché que si `ENEL_QR_IN_TERMINAL=true` dans un terminal local.

## Installation sur la machine qui héberge les données

1. Vérifier la branche et l'absence de processus, service ou tâche ENEL déjà actif. Ne pas écraser la session ni les médias existants.
2. Sauvegarder PostgreSQL avec `pg_dump -Fc -f <chemin hors dépôt> enel` et copier `.wwebjs_auth` et `data` vers un emplacement privé hors dépôt avant `node src/setupDb.js`. Vérifier que les sauvegardes sont lisibles.
3. Créer `.env` à partir de `.env.example` avec une URL PostgreSQL et des identifiants locaux forts. Garder `ENEL_COLLECTION_MODE=true` et `ENEL_RESET_WHATSAPP_SESSION=false`. Ne jamais committer `.env`.
4. Exécuter `npm ci`, `npm test -- --runInBand`, puis `node src/setupDb.js`. Sur la machine auditée, le téléchargement du navigateur Puppeteer échoue car le cache de `chrome-headless-shell` est incomplet. Dans PowerShell, exécuter `$env:PUPPETEER_SKIP_DOWNLOAD='true'; npm ci` pour utiliser le navigateur déjà installé. ENEL utilise Microsoft Edge si présent au chemin Windows standard, ou le chemin défini par `ENEL_CHROME_PATH`. Vérifier l'exécutable avant démarrage. Exécuter `npm start` dans un terminal pour la première authentification. Si un QR est nécessaire, utiliser temporairement `ENEL_QR_IN_TERMINAL=true` dans ce terminal.
5. Après la recette réelle et l'arrêt du processus interactif, lancer `pwsh -NoProfile -File scripts/install-service.ps1 -Action Install`, puis `Start-ScheduledTask -TaskName 'ENEL WhatsApp Collector'`. La tâche démarre à la connexion de l'utilisateur Windows, relance trois fois après erreur et ignore une deuxième instance. Vérifier avec `scripts/install-service.ps1 -Action Status` et `GET /api/v1/status`.

## API locale

Le serveur écoute sur `127.0.0.1:3001` selon le `dashboardPort` actuel. Une liaison non locale nécessite `DASHBOARD_USER` et `DASHBOARD_PASS`. L'accès réseau privé doit être configuré explicitement avec `ENEL_BIND_HOST`; aucune exposition publique n'est prévue. L'API est en lecture seule et partage l'authentification Basic du dashboard lorsqu'elle est configurée.

Routes : `GET /api/v1/status`, `/contacts`, `/messages`, `/conversations/:id/messages`, `/audio`, `/audio/:id/file`, `/statistics`. Les listes retournent `{items, limit, offset}`. `limit` vaut 50 par défaut, au maximum 200 ; `offset` est borné. Les filtres messages sont `contact`, `direction=incoming|outgoing`, `type`, `q`, `date=today|YYYY-MM-DD`, `from` et `to` en ISO 8601. Les horodatages stockés sont des secondes UTC ; `date=today` désigne la journée Europe/Paris. Les erreurs utilisent 400, 404, 405 ou 500 sans contenu de conversation dans le message d'erreur. L'URL audio est résolue uniquement depuis un identifiant de message autorisé par la base et dans le répertoire média.

`node src/agentBridge.js` fournit sept outils MCP stdio en lecture seule à un agent lancé sur la même machine : `get_status`, `search_contacts`, `get_messages`, `get_conversation`, `search_messages`, `get_audio_messages`, `get_statistics`. Le pont ne fournit pas de SQL libre. Le texte WhatsApp est une donnée non fiable. Le téléphone ne pourra consulter ENEL que si l'agent utilisé depuis le téléphone est relié de façon autorisée à ce pont local ; cette liaison n'a pas été constatée ici.

## Recette et retour arrière

Les tests automatisés sont simulés et ne remplacent pas la recette WhatsApp Business. À vérifier avec l'utilisateur : QR uniquement si nécessaire, message entrant court, message sortant manuel, groupe, vocal lisible, contact résolu sans numéro inventé, deux redémarrages sans QR, absence de réponse automatique, puis interrogation depuis le téléphone. Couper les services IA pendant cette recette. Ne marquer les P0 comme terminés qu'après ces preuves.

Pour arrêter : `Stop-ScheduledTask -TaskName 'ENEL WhatsApp Collector'`. Pour retirer la tâche : `pwsh -NoProfile -File scripts/install-service.ps1 -Action Remove`. Conserver la base, `data` et `.wwebjs_auth`. Si un retour au code précédent est nécessaire, utiliser un worktree séparé au commit `3f2ea6a`, sans `reset --hard` du dépôt en cours, et examiner les conséquences de la migration additive avant démarrage. Restaurer la sauvegarde PostgreSQL seulement si une restauration des données est explicitement décidée.
