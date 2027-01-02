# Retrouver les destinataires de 2026

`node src/discoverRecipients.js` réutilise la session WhatsApp locale pour une lecture ponctuelle, sans écoute des nouveaux messages ni envoi. Il enregistre sous `data/recipient-discovery/` un fichier privé exclu de Git, contenant uniquement identifiant de conversation, nom disponible, téléphone résolu et date du dernier message sortant trouvé dans la période.

La période correspond à l'année civile 2026 en Europe/Paris. Seules les conversations individuelles sont retenues ; groupes, statuts et newsletters sont exclus. Un identifiant LID n'est jamais interprété comme un numéro : seules les correspondances fournies par WhatsApp sont utilisées. Les numéros résolus sont dédupliqués.

La lecture utilise l'historique synchronisé, au maximum 100 messages sortants par conversation et un budget de 45 secondes après connexion. Le fichier indique toujours `exhaustive: false` : une absence dans le résultat ne prouve pas l'absence de correspondance passée. L'ancienne base pourra compléter ce résultat si elle contient des messages indisponibles sur WhatsApp Web. La commande peut échouer si une autre instance utilise la session ou si une nouvelle authentification est nécessaire.

Premier essai réel : 147 conversations individuelles examinées, 101 destinataires prouvés pour 2026, 101 numéros résolus, aucune erreur. Aucun texte de message ou média conservé, aucun envoi effectué. Ces candidats doivent être examinés avant tout envoi en lot ; l'extraction ne constitue pas un déclenchement de campagne.
