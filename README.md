# Ménestrel — lecteur MP3 pour Google Drive

Appli web installable sur l'iPhone (PWA) qui lit tes MP3 **directement depuis un dossier Google Drive**, sans abonnement et sans copier ta musique sur le téléphone.

- Bibliothèque par **albums, artistes, morceaux, dossiers** et **listes** (favoris, ajoutés récemment, les plus écoutés, téléchargés, listes perso)
- Lecteur plein écran : pochette, barre de position, aléatoire, répétition, file d'attente, minuterie de sommeil, glisser sur la pochette pour changer de morceau
- Commandes sur l'écran verrouillé et le centre de contrôle
- Tags MP3 lus (ID3 v1, v2.2, v2.3, v2.4), pochettes intégrées ou `cover.jpg` / `folder.jpg` du dossier
- Hors ligne : les morceaux écoutés sont gardés (limite réglable) et tu peux télécharger un album, un dossier ou une liste
- Thème clair, sombre ou celui du système
- Mode démo pour essayer sans compte Google

Rien ne passe par un serveur : l'iPhone parle directement à Google Drive, en lecture seule. La bibliothèque est stockée sur l'iPhone.

---

## Installation (une seule fois, environ 15 minutes)

### 1. Mettre l'appli en ligne avec GitHub Pages

1. Crée un dépôt `menestrel` sur GitHub (public, ou privé si ton offre GitHub permet Pages en privé).
2. Dépose **tout le contenu** de ce dossier dans le dépôt (`index.html` doit être à la racine).
3. Dans le dépôt : **Settings → Pages → Build and deployment → Deploy from a branch → `main` / `(root)` → Save**.
4. Ton adresse sera `https://TON-PSEUDO.github.io/menestrel/` (quelques minutes après).

### 2. Créer l'ID client Google (gratuit)

1. Va sur <https://console.cloud.google.com/> et crée un projet, par exemple « Ménestrel ».
2. **API et services → Bibliothèque** : cherche **Google Drive API** et clique sur **Activer**.
3. **Google Auth Platform** (anciennement « Écran de consentement OAuth ») → **Commencer** : nom de l'appli « Ménestrel », ton adresse e-mail, audience **Externe**.
4. **Audience → Utilisateurs test** : ajoute ton adresse Gmail.
5. **Clients → Créer un client** → type **Application Web** :
   - **Origines JavaScript autorisées** : `https://TON-PSEUDO.github.io`
   - **URI de redirection autorisés** : `https://TON-PSEUDO.github.io/menestrel/` (avec la barre finale)
6. Copie l'**ID client** (il se termine par `.apps.googleusercontent.com`).

Cet ID n'est pas un secret : tu peux le coller dans `js/config.js` (constante `GOOGLE_CLIENT_ID`) ou le saisir dans l'appli au premier lancement. L'écran d'accueil de l'appli rappelle les deux adresses exactes à déclarer.

### 3. Sur l'iPhone

1. Ouvre `https://TON-PSEUDO.github.io/menestrel/` dans **Safari** → bouton **Partager** → **Sur l'écran d'accueil**.
2. Lance Ménestrel depuis son icône, puis **Se connecter à Google Drive**.
   Google affiche « Google n'a pas validé cette appli » : c'est normal pour une appli personnelle → **Paramètres avancés → Accéder à Ménestrel**.
3. Choisis ton dossier de musique. La première analyse lit quelques dizaines de Ko par fichier (pas les fichiers entiers) : fais-la plutôt en Wi-Fi si ta bibliothèque est grande.

---

## Bon à savoir

- **Session Google d'une heure.** C'est la règle de Google pour une appli sans serveur. Ménestrel la renouvelle tout seul à l'ouverture. Pendant l'écoute, avant l'expiration, il télécharge d'avance la suite de la file (environ 1 h 30 de musique), donc la lecture continue. Si une reconnexion est nécessaire, un bandeau « Reconnecter » apparaît.
- **Écran verrouillé.** Le morceau suivant est toujours préchargé pour que l'enchaînement se fasse sans réseau. Safari a connu des bugs sur ce point selon les versions d'iOS : c'est la première chose à vérifier chez toi (lance un album, verrouille, attends la fin d'un morceau).
- **Égaliseur 10 bandes** (lecteur → Égaliseur, ou Réglages → Son) : préréglages, réglage manuel, ou choix automatique selon le genre inscrit dans le MP3 (modifiable genre par genre). Sur iPhone, un égaliseur « en direct » couperait la lecture écran verrouillé : Ménestrel égalise donc chaque morceau juste avant de le jouer, ce qui ajoute une à deux secondes au démarrage. Les morceaux de plus de 20 minutes sont joués sans égalisation.
- **Pas d'icône dans CarPlay.** Apple réserve CarPlay aux applis natives.
- **Formats.** Tous les formats lus par l'iPhone fonctionnent (MP3, M4A, AAC, FLAC, WAV). Les tags sont lus pour les MP3. Pour les autres, titre, artiste et album sont déduits du nom du fichier et des dossiers (`Artiste/Album/01 - Titre.mp3`).
- **Mise à jour de l'appli.** Après une modification des fichiers, change `VERSION` en haut de `sw.js` pour que l'iPhone récupère la nouvelle version (au deuxième lancement).
- **Tout effacer.** Réglages → Se déconnecter : efface la bibliothèque et la musique gardée sur l'iPhone (ton Drive n'est pas touché).

## Fichiers

| Fichier | Rôle |
|---|---|
| `index.html`, `css/app.css` | Page et styles |
| `js/main.js` | Interface, navigation, orchestration |
| `js/player.js` | Moteur de lecture (file, préchargement, écran verrouillé) |
| `js/library.js` | Analyse du dossier Drive (incrémentale) |
| `js/id3.js` | Lecture des tags ID3 et de la durée MP3 |
| `js/drive.js`, `js/auth.js` | API Google Drive et connexion Google |
| `js/db.js`, `js/audiocache.js`, `js/store.js` | Stockage local (bibliothèque, musique hors ligne, réglages) |
| `js/eq.js` | Égaliseur (préréglages, genres, rendu du morceau égalisé) |
| `js/demo.js` | Mode démo (artistes inventés, mélodies synthétisées) |
| `js/config.js` | ID client Google et version |
| `sw.js`, `manifest.webmanifest`, `icons/` | Installation sur l'écran d'accueil |
