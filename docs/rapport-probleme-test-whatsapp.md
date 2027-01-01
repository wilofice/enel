# Rapport de diagnostic — test d'envoi WhatsApp ENEL

## État le plus récent — envoi web réussi, correction du terminal

L'utilisateur confirme qu'un message envoyé depuis l'interface web est effectivement parti. Le journal terminal montre au contraire un retour de l'appel d'envoi en moins d'une seconde, suivi de la fermeture immédiate du navigateur. La bibliothèque utilise `waitUntilMsgSent=false` par défaut : elle peut retourner après la création locale du message, avant la fin de l'opération d'envoi. La fermeture prématurée est une explication plausible de la différence observée, sans preuve rétroactive de l'état des messages précédents.

Le chemin partagé d'envoi active désormais `waitUntilMsgSent=true`. Le terminal attend ensuite un accusé serveur pour le message précis envoyé (ou relit uniquement ce message pour couvrir une course entre événements), au maximum 20 secondes. Le journal enregistre `server_acknowledged` sans identifiant de message, numéro ou contenu. Un délai dépassé est annoncé comme incertain et ne provoque aucune nouvelle tentative. Les 29 tests automatisés passent. Aucun envoi réel supplémentaire n'a été exécuté pendant cette correction ; le nouvel essai terminal reste à effectuer par l'utilisateur. Conserver la session actuelle et fermer le lanceur web avant d'ouvrir le lanceur terminal pour éviter deux instances.

## Mise à jour après diagnostic de l'orchestrateur

L'orchestrateur rapporte un essai en lecture seule sur ce Dell, avec un profil LocalAuth temporaire vierge : réponse HTTP 200 de WhatsApp Web et événement QR après 14,8 secondes. Ce résultat suggère un problème lié au profil précédent ou à une latence ponctuelle ; il ne permet pas de trancher entre ces causes. Le profil de travail incomplet a été déplacé vers `C:\Users\gener\enel-session-archives\session-20270101-104733`, hors du dépôt, après vérification qu'aucun navigateur ne l'utilisait. Il est conservé pour inspection.

Le lancement interactif se fait depuis un terminal Windows ouvert par l'utilisateur dans sa session de bureau : `cd C:\Users\gener\sources\enel; npm run send-test:ui`. Une adresse locale privée est affichée dans ce terminal ; ne pas la partager. L'ouverture automatique est tentée uniquement avec un terminal interactif. Le délai d'authentification est de 60 secondes et les erreurs sont journalisées par catégorie et message strictement filtrés. Les tests automatisés passent (21 sur 21). La connexion réelle et l'envoi demeurent à valider par l'utilisateur.

## Objectif et état

Préparer un test d'envoi unique depuis WhatsApp Business, sans import d'historique ni collecte de messages entrants. L'utilisateur accepte une installation fraîche et souhaite récupérer l'ancienne base ultérieurement. Aucun message n'a été envoyé, aucun QR n'a été scanné, et la connexion WhatsApp réelle n'a pas été validée. La collecte ENEL reste arrêtée.

Le dépôt se trouve dans `C:\Users\gener\sources\enel`, branche `fix/enel-reactivation`, tête `0c982af` au moment de ce rapport. La PR #36 est en brouillon. `src/sendOnce.js` fournit l'essai en terminal ; `src/sendUi.js` et `public/send-test/` fournissent une interface web locale. Les changements sont poussés. Les derniers tests automatisés ont réussi : 20 tests sur 20. Ils utilisent des doubles pour WhatsApp et ne prouvent pas la connexion réelle.

## Symptôme 1 — interface invisible

- Une première tentative a démarré PowerShell avec `Start-Process`; l'utilisateur n'a vu aucune fenêtre. Le processus PowerShell existait, mais son processus Node était ensuite absent. Sa sortie interactive n'a pas été capturée : la cause de son arrêt n'est pas établie.
- Une interface web a ensuite été démarrée en arrière-plan avec `node src/sendUi.js`. Le serveur a effectivement écouté sur `127.0.0.1` avec un port éphémère. Le journal indiquait que la demande d'ouverture avait été faite, mais l'utilisateur n'a vu aucun onglet.
- Le processus Node du serveur était dans la session Windows **0** ; des processus de bureau/navigateur étaient dans la session **1**. Cette différence est une explication plausible de l'absence de fenêtre visible. La demande `spawn('explorer.exe', [url])` n'a pas été vérifiée dans la session interactive : elle ne démontre pas qu'un onglet a été ouvert sur le bureau de l'utilisateur.
- Le serveur de cet essai a été arrêté après diagnostic. Son port et son jeton étaient éphémères ; aucune URL d'accès n'est donc actuellement utilisable. Ne pas publier de jeton ou de QR dans un journal partagé.

## Symptôme 2 — initialisation WhatsApp

- Le journal du serveur web indiquait « Démarrage WhatsApp impossible ». Le code masque actuellement l'exception de `client.initialize()`, ce qui ne permet pas de trouver sa cause.
- Un lancement isolé de Puppeteer avec Edge installé (`C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`, `headless: true`, `--no-sandbox`) a réussi et le navigateur a été fermé.
- Un essai séparé du client `whatsapp-web.js` avec `LocalAuth` et ce même Edge a échoué avant l'événement `qr` avec `TimeoutError: Waiting failed: 30000ms exceeded`. Ce résultat localise l'échec dans l'initialisation/attente du client, sans identifier précisément la page, le sélecteur, la réponse réseau ou la cause. Il ne prouve pas une incompatibilité de version ou un blocage du compte.
- Le script provisoire de diagnostic a été supprimé ; le dépôt est propre. La session `LocalAuth` peut avoir créé des fichiers de profil incomplets dans `.wwebjs_auth` : les préserver et les inspecter avant toute suppression ou réinitialisation.

## Points à examiner

1. Utiliser un mécanisme d'ouverture dans la session interactive de l'utilisateur, ou fournir à l'utilisateur un lancement local explicite. Vérifier visuellement la page et ne pas supposer que `Start-Process` ou `explorer.exe` en session 0 crée une fenêtre en session 1. L'outil Computer Use prévu dans l'environnement dépend de `node_repl`, qui n'était pas exposé dans cette conversation.
2. Diagnostiquer `client.initialize()` avec des informations d'erreur assainies et une observation locale de la page / des réponses réseau. Éviter de consigner QR, cookies, identifiants, contenu des conversations ou jetons. Vérifier l'accès à WhatsApp Web, la version de `whatsapp-web.js` et celle du navigateur, puis déterminer l'étape exacte du délai dépassé avant de modifier les délais ou les versions.
3. Vérifier l'ouverture de l'interface et l'état QR, puis demander à l'utilisateur de scanner. Tester un seul numéro et un texte expressément fournis ; faire confirmer l'envoi dans l'interface et vérifier la réception. Un échec après une tentative peut être ambigu : vérifier WhatsApp avant de réessayer pour éviter les doublons.
4. Conserver le mode test isolé de la collecte : ne pas lancer `src/index.js` ou `src/waClient.js` pour ce test, car ce dernier installe des gestionnaires de messages et lance une réconciliation récente. Ne pas réactiver les plugins ni la génération de réponses.

## Autres limites

La base PostgreSQL, l'ancien `.env`, les médias et l'ancienne session n'ont pas été retrouvés dans le dépôt initial. L'utilisateur ne souhaite pas les récupérer maintenant ; éviter toute opération qui empêcherait une récupération ultérieure. L'audit npm précédent signalait encore 12 vulnérabilités (10 élevées, 2 modérées) ; leur exploitabilité n'a pas été établie. La PR reste à valider avec le compte réel avant toute mise en service.
