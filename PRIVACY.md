# Politique de Confidentialité / Privacy Policy — FreePad

**FreePad** est un logiciel de bureau gratuit (licence propriétaire, tous droits réservés) conçu et maintenu par **zioti** (*Fait par zioti*).

---

## Français

### 1. Aucune télémétrie ni revente de données
FreePad n'intègre **aucune télémétrie**, aucun traceur publicitaire et ne collecte ni ne vend aucune donnée personnelle sur des serveurs propres à l'auteur. Votre bibliothèque de sons, profils, raccourcis et clés API sont stockés **localement** sur votre ordinateur (`%APPDATA%/FreePad`).

### 2. Traitement audio local & services externes utilisés
Le mixage soundboard, la lecture locale et l'injection microphone (APO) s'effectuent **localement** sur votre PC. Cependant, certaines fonctionnalités optionnelles contactent des **services tiers** uniquement lorsque vous les utilisez :

| Fonctionnalité | Service externe contacté | Données envoyées |
|---|---|---|
| **Mises à jour automatiques** | GitHub Releases (`github.com/ZIOTI/FreePad`, `api.github.com`) | Aucune donnée personnelle (requête HTTP publique pour vérifier `latest.yml` et télécharger la nouvelle version). |
| **IA en appel (optionnel)** | Fournisseurs IA configurés par l'utilisateur (ex. API cloud, ElevenLabs) | Audio/transcription et prompts nécessaires à la réponse, envoyés directement avec **votre propre clé API**. |
| **Studio Voix IA / Traduction** | Microsoft Edge Neural TTS (`msedge-tts`), Google Translate / TTS, ElevenLabs (si clé renseignée) | Le texte saisi pour générer la synthèse vocale ou la traduction. |
| **Onglet MyInstants** | `myinstants.com` | Termes de recherche et téléchargement des sons demandés. |
| **Onglet Sons Voicemod** | `tuna-api.voicemod.net` | Termes de recherche, téléchargement des sons et logos demandés. |
| **Import URL (YouTube, TikTok, etc.)** | Site source via `yt-dlp` | L'URL saisie par l'utilisateur. |
| **Stream Deck Mobile (local)** | Serveur HTTP sur votre réseau Wi-Fi local (port `4899`) | Accessible uniquement sur votre réseau local pour contrôler FreePad depuis votre téléphone. |

### 3. Enregistrement & consentement
Les fonctions **Instant Replay (F8)** et **écoute IA en appel** capturent l'audio système / Discord en local. Avant d'enregistrer ou de transcrire une conversation, vous devez **informer les participants et obtenir leur consentement** (ex. art. 226-1 du Code pénal en France).

### 4. Mises à jour obligatoires
Au lancement, FreePad vérifie immédiatement si une nouvelle version officielle est disponible sur GitHub Releases. Si une mise à jour est requise pour continuer, vous pouvez soit l'installer, soit **quitter ou désinstaller** l'application à tout moment.

### 5. Contact
Pour toute question relative à la confidentialité : https://github.com/ZIOTI/FreePad

---

## English

FreePad is a free proprietary desktop application maintained by **zioti** (*Fait par zioti*).
- **No telemetry**: FreePad sends no analytics, ads, or personal data to author-operated servers. Your library and API keys stay local (`%APPDATA%/FreePad`).
- **External services (only when used)**: GitHub Releases (auto-update check), user-configured AI call providers & ElevenLabs (using your own API key), Microsoft Edge Neural TTS, Google Translate/TTS, MyInstants, Voicemod Tuna API, and user-provided URLs via `yt-dlp`.
- **Local Remote Server**: Stream Deck Mobile runs locally on your LAN (`port 4899`).
- **Recording consent**: Always inform and obtain consent from call participants before recording or transcribing audio.
- **Updates**: FreePad checks public GitHub Releases on launch; users may always choose to quit or uninstall instead of updating.

*Fait par zioti*
