# 🚀 Protocole Obligatoire des Releases FreePad

> [!IMPORTANT]
> **RÈGLE ABSOLUE DU PROJET FREEPAD :**
> **À chaque modification terminée** (nouvelle fonctionnalité, optimisation, correctif de bug), **une nouvelle version DOIT être incrémentée, compilée et publiée sur GitHub Releases**.
>
> Depuis la **v1.6.0**, FreePad vérifie **instantanément et sans délai** `latest.yml` dès le lancement et **oblige les utilisateurs à installer la nouvelle version** avant de pouvoir utiliser l'application.
> Cette règle est également résumée dans [`AGENTS.md`](./AGENTS.md).

---

### 📋 Checklist obligatoire à chaque modification :

#### 1️⃣ Incrémenter le numéro de version
Dans `package.json`, mettre à jour `"version"` :
* `1.6.0` ➔ `1.6.1` (correction de bug, ajustement, patch mineur)
* `1.6.0` ➔ `1.7.0` (nouvelle fonctionnalité ou refonte / optimisation majeure)

#### 2️⃣ Mettre à jour les notes de release
Mettre à jour `RELEASE_NAME` et `BODY` dans `scripts/publish_release.py` pour décrire clairement les nouveautés affichées dans l'écran de mise à jour obligatoire.

#### 3️⃣ Compiler et vérifier l'installeur Windows
Exécuter dans le dossier du projet :
```powershell
npm run dist
```
Vérifier la présence dans `release/` des **3 fichiers obligatoires** :
* `FreePad Setup X.X.X.exe` (installeur officiel Windows x64)
* `FreePad Setup X.X.X.exe.blockmap` (mises à jour différentielles ultra-rapides)
* `latest.yml` (métadonnées version + sha512 lues instantanément au lancement)

#### 4️⃣ Sauvegarder et pousser le code sur GitHub
```powershell
git add .
git commit -m "feat: description des nouveautés (vX.X.X) - Fait par zioti"
git push origin main
```

#### 5️⃣ Publier automatiquement la Release sur GitHub
```powershell
python scripts/publish_release.py
```
*(Ou manuellement sur **https://github.com/ZIOTI/FreePad/releases** avec le tag `vX.X.X` et les 3 pièces jointes : `FreePad-Setup-X.X.X.exe`, `FreePad-Setup-X.X.X.exe.blockmap` et `latest.yml`.)*

---

### 🤖 Comportement obligatoire de l'Assistant IA
À **chaque** modification demandée par l'utilisateur :
1. Respecter [`AGENTS.md`](./AGENTS.md) et ce fichier `RELEASES.md`.
2. Incrémenter la version dans `package.json` et mettre à jour `scripts/publish_release.py`.
3. Compiler et vérifier le build (`npm run build` + `electron-builder --win --x64 --publish never`).
4. Committer, pousser sur `main` et publier la GitHub Release avec `latest.yml`, `.exe` et `.blockmap`.
