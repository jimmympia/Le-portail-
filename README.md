# Portail Parents — serveur central (CST Manjo)

Un seul service qui fait deux choses : il **héberge l'application** (dossier `public/`) et il **fournit l'API** `/api/...` pour que parents, enseignants, surveillant et administration échangent messages et bulletins entre leurs téléphones.

- Aucune dépendance obligatoire (Node 18+). Le module `pg` n'est utilisé que si `DATABASE_URL` est défini.
- Les parents ne reçoivent que **leurs** données ; les enseignants que celles de **leurs** classes. Aucun hachage de mot de passe n'est jamais envoyé à un téléphone non administrateur.
- Mots de passe stockés avec scrypt côté serveur. Sessions de 12 h. Blocage après 8 essais ratés (10 min).

---

## Déploiement gratuit depuis un téléphone (Render + Neon)

### 1. Mettre les fichiers sur GitHub
1. Créez un dépôt, par exemple `portail-parents-serveur`.
2. Envoyez **tous** les fichiers à la **racine** du dépôt, sans créer de dossier : `server.js`, `store.js`, `package.json`, `render.yaml`, `README.md`, `index.html`, `manifest.json`, `sw.js`, `icon-192.png`, `icon-512.png` (*Add file → Upload files*). Le serveur ne rend publics que les 5 derniers ; ses propres fichiers restent inaccessibles. Si vous préférez, ces 5 fichiers peuvent aussi être placés dans un dossier `public/` : le serveur le détecte.

### 2. Base de données gratuite (les données survivent aux redémarrages)
1. Compte sur **neon.tech** → *Create project*.
2. Copiez la *Connection string* (elle commence par `postgresql://`).

> Sans base de données, le serveur écrit dans un fichier : sur l'offre gratuite de Render ce fichier est **effacé à chaque redémarrage**. Pour un essai seulement.

### 3. Créer le service sur Render
1. **render.com** → *New + → Web Service* → choisissez votre dépôt.
2. Runtime **Node**, *Build command* `npm install --omit=dev`, *Start command* `node server.js`, plan **Free**.
3. *Environment* → ajoutez :
   - `ADMIN_PASSWORD` = le mot de passe de l'administrateur (long, personnel)
   - `DATABASE_URL` = la chaîne copiée depuis Neon
4. *Create Web Service*. Au bout de quelques minutes vous obtenez une adresse `https://xxxx.onrender.com`.

### 4. Premier démarrage
1. Ouvrez l'adresse sur le téléphone de l'administrateur → connexion `admin` + `ADMIN_PASSWORD`.
   L'application se connecte **automatiquement** au serveur (rien à saisir dans « Serveur central »).
2. Créez/importez comme d'habitude enseignants, parents, classes, professeurs principaux. À chaque synchronisation le serveur **crée et met à jour les comptes tout seul** (le bouton de création de comptes devient facultatif).
3. Les enseignants se connectent avec leur nom (ou e-mail) et leur mot de passe, les parents avec leur numéro de téléphone (mot de passe = le numéro, comme avant).

### 4 bis. Connexion des parents, enseignants et surveillant (nom + code à 4 chiffres)
- Ils saisissent **leur nom**. À la **première connexion**, l'application leur demande de **choisir un code de 4 chiffres** (les codes trop simples comme 1234 ou 0000 sont refusés).
- Pour éviter qu'une autre personne choisisse le code à leur place, l'application demande d'abord le **numéro de téléphone enregistré à l'école** (il faut donc l'avoir renseigné dans la fiche). Pour désactiver cette vérification : variable `FIRST_LOGIN_PHONE=false`.
- **Code oublié** : l'administrateur ouvre la fiche (Parents, Enseignants ou Surveillant) et appuie sur **Réinitialiser l'accès** ; la personne choisit alors un nouveau code à sa prochaine connexion.
- **Deux personnes de même nom** : l'application demande le numéro de téléphone pour les distinguer.
- Pour obliger **tout le monde** à rechoisir un code : variable `RESET_ALL_ACCESS=true` pendant un redéploiement, puis la retirer.
- L'administrateur garde un mot de passe d'au moins 6 caractères.

### 5. Distribuer aux téléphones
- **Lien** : envoyez `https://xxxx.onrender.com` ; sur Android, menu du navigateur → *Installer l'application*.
- **APK** : PWABuilder avec cette même adresse (le manifest et le service worker sont inclus).

---

## Notifications et sauvegardes automatiques

### Notifications push (le téléphone sonne, application fermée)
- Elles s'activent depuis l'application : à la connexion, le téléphone demande l'autorisation, ou bien **Profil → Notifications → Activer**. L'administrateur voit le nombre d'appareils abonnés dans **Maintenance**.
- Qui est prévenu : le destinataire d'un **message**, tous les parents et enseignants pour une **annonce**, le parent d'un élève pour une **absence**. Le texte reste discret (« De Parent A ») : ni le contenu des messages ni le nom de l'enfant n'apparaissent sur l'écran verrouillé.
- **Android / APK** : fonctionne directement. **iPhone** : il faut d'abord ajouter l'application à l'écran d'accueil (Partager → Sur l'écran d'accueil), iOS 16.4 ou plus récent.
- Un téléphone qui se déconnecte est désabonné ; un abonnement expiré est supprimé automatiquement.
- Chaque compte conserve au maximum **5 appareils**. Un même endpoint de navigateur ne peut être associé qu'à un seul compte : à la connexion d'un autre compte sur ce téléphone, l'abonnement est transféré.
- Les endpoints refusés définitivement par le service push (HTTP **404/410**) sont retirés automatiquement. La suppression d'un compte provisionné efface aussi ses abonnements.
- Les endpoints push ne sont acceptés qu'en HTTPS pour les fournisseurs reconnus (Google, Mozilla, Microsoft ou Apple) ; l'option permissive est réservée aux tests.
- Les clés d'envoi (VAPID) sont créées au premier démarrage et **conservées dans la base** : gardez `DATABASE_URL` (Neon), sinon elles changent à chaque redémarrage de Render et les téléphones doivent se réabonner (l'application le fait seule à la connexion suivante).
- Variables : `PUSH_ENABLED=false` pour tout désactiver, `VAPID_SUBJECT` (adresse de contact, par défaut `mailto:admin@cst-manjo.cm`).

### Sauvegardes automatiques du serveur
- Le serveur sauvegarde **toutes les 24 h** (dès qu'il est utilisé, même s'il dormait) et garde les **30 dernières**. Variables : `BACKUP_EVERY_HOURS`, `BACKUP_KEEP`.
- **Maintenance → Sauvegardes automatiques du serveur** : liste, **Sauvegarder maintenant**, **Télécharger** (fichier JSON lisible) et **Restaurer** (double confirmation ; une sauvegarde « avant restauration » est créée juste avant).
- Une sauvegarde contient les comptes, messages, notes, absences, parents, enseignants, annonces. Les **codes** des utilisateurs sont conservés tels quels lors d'une restauration. Les **PDF de bulletins** sont stockés à part (table `pp_files`) et ne sont pas inclus ; ils restent disponibles tant qu'une sauvegarde les référence (14 jours minimum après remplacement).
- Pensez aussi à télécharger une sauvegarde de temps en temps sur votre téléphone : la base Neon gratuite est la seule copie côté serveur.

### Suivi administratif des conversations

- L'administration peut classer chaque conversation individuelle comme **À traiter**, **En cours** ou **Clôturée**, et lui attribuer une priorité normale ou urgente.
- La boîte de réception permet de filtrer les dossiers selon leur état ; l'historique des messages et les accusés de lecture restent conservés.
- Les états de suivi sont stockés dans la partie administrative synchronisée du serveur et ne sont pas transmis aux comptes parents, enseignants ou surveillants.

### Sécurité des messages parent–administration

- Un parent authentifié peut initier une conversation uniquement avec « Administration » ; l'identité et le rattachement au compte parent sont imposés et vérifiés côté serveur.
- Les messages parentaux ne peuvent pas cibler un autre parent, un enseignant ou un groupe en falsifiant les champs du message.
- Le serveur limite l'envoi à **5 nouveaux messages par parent sur 10 minutes**. Les objets sont limités à 120 caractères et le corps à 5 000 caractères.
- Les réponses de l'administration restent dans la conversation existante et les notifications push n'exposent pas le contenu du message sur l'écran verrouillé.

## Direction, comptabilité, demandes de profil et pièces jointes

### Personnel de direction et comptabilité
- **Menu « Direction »** (administrateur) : créez les comptes de **Vice-principal**, **Préfet des études** et **Comptable** (nom, fonction, téléphone). Comme les autres, chaque personne se connecte avec son **nom** et choisit son code à 4 chiffres à la première connexion ; **Réinitialiser l'accès** en cas d'oubli.
- Droits : **Vice-principal / Préfet des études** → contacts et appels des parents, messages, annonces, distribution des bulletins de classe aux professeurs principaux, lecture des absences et des notes. **Comptable** → contacts et appels des parents, messages, annonces. Aucun n'accède aux comptes, aux sauvegardes ni aux réglages. Le **surveillant général** garde ses droits (saisie des absences).
- Les messages et annonces sont **signés par la fonction** (« Vice-principal », « Comptable »…), imposée par le serveur : personne ne peut se faire passer pour un autre. Un membre du personnel ne voit que ses propres conversations. L'administrateur peut supprimer une annonce.

### Demandes de modification de profil (parents)
- Le parent ne modifie plus directement son nom ou son téléphone : **Profil → Mes informations → Demander une modification**. L'administrateur est prévenu (notification et bandeau « Action requise »), compare l'avant/après dans **Parents** et **accepte** ou **refuse** (avec motif). Le parent est prévenu de la décision.
- Un seul dossier en attente à la fois ; un numéro déjà utilisé par une autre personne est refusé. Après acceptation d'un nouveau nom, le parent se connecte avec ce nouveau nom.

### Pièces jointes et justificatifs sur le serveur
- En mode connecté, les pièces jointes des **messages** et des **justificatifs d'absence** sont téléversées dans le stockage privé du serveur (table `pp_files`), puis les messages ne conservent que l'identifiant du fichier. L'interface limite actuellement les envois à **2 Mo** ; le serveur accepte jusqu'à 6 Mo (`MAX_ATTACH_MB`).
- Hors connexion, les fichiers restent intégrés au message et sont limités à **200 Ko** pour éviter de gonfler les synchronisations locales.
- Formats acceptés : PDF, JPG, PNG, WEBP, DOCX. Le type est contrôlé d'après le **contenu**. Chaque fichier est lisible par son auteur, l'administrateur et les personnes qui voient le message ou l'absence concernés. Les fichiers jamais rattachés sont supprimés après 14 jours.
- Le téléchargement et l'aperçu des pièces jointes serveur passent par une route authentifiée ; un autre parent ne peut pas récupérer le fichier en devinant son identifiant.

### Limitation des messages des parents
- Un parent peut envoyer au maximum **5 nouveaux messages en 10 minutes**.
- Avec PostgreSQL, les tentatives sont enregistrées dans `pp_rate_limits` et contrôlées atomiquement sous verrou transactionnel : la limite est partagée entre les instances du serveur.
- La connexion PostgreSQL vérifie les certificats TLS par défaut ; `PGSSL=disable` ne doit être utilisé que pour une base locale de développement.
- En mode fichier local, les tentatives sont enregistrées dans le fichier de données et survivent aux redémarrages ; ce mode reste prévu pour une instance unique et ne fournit pas une limitation distribuée entre plusieurs processus.

## À savoir

| Sujet | Détail |
|---|---|
| Veille | Render gratuit s'endort après 15 min sans visite : la première ouverture peut prendre ~30–60 s. Un ping gratuit (UptimeRobot) sur `/api/health` toutes les 10 min l'évite. |
| Sauvegarde | Les données sont dans Neon. Gardez aussi la sauvegarde JSON de l'application (Profil → Sauvegarde). |
| Mot de passe admin perdu | Sur Render : `RESET_ADMIN=true` + nouveau `ADMIN_PASSWORD`, redéployez, puis retirez `RESET_ADMIN`. |
| Un seul administrateur actif | Si un 2ᵉ appareil administrateur est resté hors ligne pendant que le premier modifiait des données, il récupère la version du serveur (un message l'indique). |
| Serveur remis à zéro | Si la base est vide mais qu'un appareil administrateur a déjà des données, ses données **repeuplent** le serveur à sa prochaine synchronisation. |
| Session expirée | Après 12 h, l'application affiche « Session expirée » : se déconnecter puis se reconnecter. |
| Bulletins PDF | Stockés sur le serveur (table `pp_files` de la base, dossier `data/files` en mode fichier), pas dans la mémoire des téléphones. 10 Mo maximum par PDF (`MAX_FILE_MB`). Un parent ne télécharge que son bulletin ; un professeur principal que ceux de sa classe. |
| Taille | Corps de requête limité à 30 Mo (`MAX_BODY_MB`). |

## Variables d'environnement

`ADMIN_PASSWORD` · `DATABASE_URL` · `FIRST_LOGIN_PHONE` · `RESET_ALL_ACCESS` · `MAX_FILE_MB` · `PUSH_ENABLED` · `VAPID_SUBJECT` · `MAX_ATTACH_MB` · `BACKUP_EVERY_HOURS` · `BACKUP_KEEP` · `ADMIN_USERNAME` (défaut `admin`) · `RESET_ADMIN` · `ALLOWED_ORIGINS` (défaut `*`) · `MAX_BODY_MB` · `DATA_DIR` (mode fichier) · `PGSSL=disable` (base locale sans SSL) · `PORT`

## Essai en local

```
ADMIN_PASSWORD=MonMotDePasse node server.js     # http://localhost:3000
node --check server.js
node scripts/check-inline-scripts.cjs           # contrôle syntaxique des scripts intégrés
```

## Routes

`GET /api/health` · `POST /api/auth/login` · `POST /api/auth/status` · `POST /api/auth/setup` · `POST /api/auth/logout` · `POST /api/auth/password` · `POST /api/sync` · `POST /api/messages` · `POST /api/messages/:id/read` · `POST /api/notifications/sync` · `POST /api/admin/users/provision` · `POST /api/admin/users/reset` · `POST /api/files` · `GET /api/files/:id` · `POST /api/attachments` · `GET /api/attachments/:id` · `GET /api/push/key` · `POST /api/push/subscribe` · `POST /api/push/unsubscribe` · `POST /api/push/test` · `GET /api/admin/push` · `GET/POST /api/admin/backups` · `GET /api/admin/backups/:id` · `POST /api/admin/backups/:id/restore`


## Connexion privée à GESCO

Le serveur du Portail peut interroger la recherche d'élèves GESCO depuis une route réservée aux administrateurs :

- `GET /api/integrations/gesco/students/search?q=...`
- Variables serveur à configurer hors du dépôt :
  - `GESCO_API_URL` : adresse privée de l'API GESCO (par exemple `http://127.0.0.1:8080` si les deux services partagent la machine).
  - `PORTAL_GESCO_SHARED_SECRET` : même secret aléatoire d'au moins 32 octets que `PORTAL_GESCO_SHARED_SECRET` dans GESCO.
- La clé n'est transmise qu'entre les deux serveurs. Elle ne doit jamais être incluse dans le code navigateur.
- Cette route ne modifie aucun dossier parent ni enfant ; elle renvoie uniquement les résultats de recherche nécessaires à la sélection.


### Consultation des bulletins séquentiels publiés dans GESCO

- Le parent authentifié utilise `GET /api/integrations/gesco/children/:studentId/report-cards/sequences/:sequenceNumber`.
- Le serveur du Portail vérifie que l'identifiant GESCO et l'année scolaire correspondent à un enfant effectivement associé au compte parent. Un ancien identifiant manuel non confirmé n'autorise pas la consultation.
- Le Portail signe une assertion HS256 de courte durée (90 secondes), puis appelle GESCO côté serveur. Le secret partagé n'est jamais exposé au navigateur.
- GESCO ne retourne que les bulletins séquentiels publiés (séquences 1 à 6) et journalise la consultation. Les bulletins trimestriels et annuels ne sont pas ouverts par cette route.
- L'interface parent affiche les séquences GESCO et prépare une version imprimable ; le parent peut choisir « Imprimer / Enregistrer en PDF ». Le circuit PDF déjà présent dans le Portail reste disponible et n'est pas remplacé.


### Consultation du compte financier GESCO

Le parent authentifié peut consulter le compte financier de chacun de ses enfants déjà associé à un identifiant GESCO confirmé :

- `GET /api/integrations/gesco/children/:studentId/financial-account`
- Le serveur vérifie le rôle parent, l'association parent-enfant et l'année GESCO enregistrée sur cette association.
- Une assertion HS256 à usage court porte le périmètre `finance:student-account:read`. GESCO renvoie les frais, les paiements enregistrés et le solde de l'année scolaire.
- La consultation est journalisée dans GESCO. Le Portail ne reçoit aucun droit de modifier les frais ou les paiements.

### Consultation de l'emploi du temps

- `GET /api/integrations/gesco/children/:studentId/timetable`
- L'accès est soumis à la même vérification parent-enfant et à une assertion distincte `timetable:student:read`.
- GESCO détermine lui-même la classe à partir de l'inscription active de l'élève pour l'année demandée ; le navigateur ne peut pas choisir une autre classe.
- L'emploi du temps est lu depuis GESCO et la consultation est auditée. Les modifications restent réservées aux utilisateurs autorisés dans GESCO.


### Coordonnées des enseignants de l'enfant

- `GET /api/integrations/gesco/children/:studentId/teacher-contacts`
- Réservé au parent authentifié et aux enfants associés dans son dossier Portail avec un identifiant GESCO confirmé.
- Le serveur du Portail signe une assertion courte avec le périmètre `teacher-contacts:class:read`. GESCO détermine la classe depuis l'inscription officielle et retourne uniquement les enseignants actifs affectés à cette classe pour l'année scolaire concernée.
- Seuls le nom, la matière/fonction, le téléphone et le courriel professionnels sont affichés. Les données RH privées et les contacts d'urgence ne sont pas transmis.
- La consultation est inscrite au journal d'audit GESCO.


### Conservation et traçabilité des conversations

- Un message déjà enregistré n'est jamais supprimé du serveur parce qu'il manque dans la synchronisation d'un téléphone ou d'un ancien appareil administrateur. La corbeille reste une opération locale de masquage/restauration.
- Après l'envoi, le corps, l'objet, l'expéditeur et le destinataire d'un message sont immuables dans la synchronisation ; les mises à jour autorisées concernent les accusés de réception, la lecture et l'état de distribution.
- Le serveur conserve un journal append-only des créations, lectures/accusés de réception et changements du suivi administratif. Il ne recopie pas le contenu des messages dans ce journal.
- Le journal est accessible uniquement à l'administration dans le détail d'une conversation et est plafonné aux 50 000 événements les plus récents.
- Cette protection ne remplace pas les sauvegardes régulières de la base : elles restent nécessaires pour la reprise après incident.

---

## Connexion sécurisée à GESCO

Le Portail conserve exclusivement les comptes parents et les rattachements parent–enfant. GESCO reste la source officielle des élèves, inscriptions, classes, années scolaires et bulletins publiés.

Configurer les variables suivantes dans l'environnement **du serveur** Le Portail (Render ou hébergeur équivalent) :

- `GESCO_API_URL` : URL de base HTTPS du serveur GESCO, sans chemin d'API.
- `PORTAL_GESCO_SHARED_SECRET` : secret aléatoire d'au moins 32 caractères, identique à `PORTAL_GESCO_SHARED_SECRET` dans l'environnement serveur GESCO.

Le secret est utilisé uniquement entre serveurs pour la recherche privée et la signature des autorisations temporaires. Il ne doit jamais être placé dans le navigateur, l'application mobile, le dépôt Git ou les journaux. Il doit être distinct du secret réservé à Examens Diocésains.

En production, GESCO doit être appelé en HTTPS. Le serveur refuse les redirections afin de ne pas transmettre de clé ou d'autorisation à une autre destination. Les appels protégés sont limités à l'élève, à l'année scolaire et à la ressource autorisés ; les bulletins séquentiels ne sont accessibles qu'après vérification du rattachement parent–élève.

Avant l'ouverture aux parents :
1. Configurer les deux variables dans les environnements serveurs correspondants, sans publier leurs valeurs.
2. Vérifier que les deux côtés utilisent le même secret et que celui-ci contient au moins 32 caractères.
3. Tester la recherche et la vérification d'un rattachement avec un compte de test.
4. Publier un bulletin séquentiel de test dans GESCO puis vérifier sa consultation depuis un compte parent autorisé.
5. Vérifier qu'un autre enfant non rattaché ou non vérifié est refusé.

En cas d'absence de configuration, l'intégration doit rester indisponible ; ne pas désactiver les vérifications pour contourner l'erreur.
