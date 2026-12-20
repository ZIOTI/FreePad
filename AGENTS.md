# Règles du projet FreePad

> [!IMPORTANT]
> **RÈGLE OBLIGATOIRE : UNE RELEASE À CHAQUE MODIFICATION**
> FreePad dispose d'un système de **mise à jour automatique instantanée et obligatoire** au lancement : dès qu'une nouvelle version est publiée sur GitHub Releases, tous les utilisateurs la détectent immédiatement au démarrage et doivent l'installer pour utiliser l'application.
>
> Par conséquent, **à chaque modification fonctionnelle, optimisation ou correction terminée**, il est **obligatoire** de publier une nouvelle GitHub Release (voir la checklist complète dans [`RELEASES.md`](./RELEASES.md)).

## Checklist obligatoire après chaque modification

1. **Incrémenter `"version"` dans `package.json`** :
   - Patch (`1.6.0` → `1.6.1`) pour un correctif ou une petite amélioration.
   - Mineure (`1.6.0` → `1.7.0`) pour une nouvelle fonctionnalité ou optimisation majeure.
2. **Mettre à jour les notes de release** (`RELEASE_NAME` et `BODY`) dans `scripts/publish_release.py`.
3. **Compiler et vérifier** :
   - `npm run build`
   - `npx electron-builder --win --x64 --publish never`
   - Vérifier que `release/FreePad Setup X.X.X.exe`, `release/FreePad Setup X.X.X.exe.blockmap` et `release/latest.yml` existent et affichent la bonne version.
4. **Commit & push sur `main`** :
   - `git add <fichiers>`
   - `git commit -m "type: résumé clair (vX.X.X) - Fait par zioti"`
   - `git push origin main`
5. **Publier la release sur GitHub** (attache automatiquement `.exe`, `.blockmap` et `latest.yml`) :
   - `python scripts/publish_release.py` (ou l'exécutable Python installé dans `%LOCALAPPDATA%\Programs\Python\Python313\python.exe`).
   - Ne **jamais** oublier `latest.yml` ni le `.blockmap` : c'est `latest.yml` qui déclenche la détection instantanée et obligatoire chez tous les utilisateurs.

## Points d'attention techniques

- Ne jamais bloquer le démarrage de `electron/main.cjs` avec des `require()` lourds (`electron-updater`, `msedge-tts`, `qrcode`) ou des lectures/opérations synchrones (`readFileSync` de gros binaires, `execSync('taskkill ...')`).
- Toujours utiliser des buffers binaires (`Uint8Array` / `Buffer`) pour les IPC audio — jamais `Array.from(bytes)`.
- Ne jamais ajouter de bouton « Plus tard » ou « Fermer » sur l'écran de mise à jour obligatoire (`src/components/UpdateModal.jsx`).
- Garder `latest.yml` compatible avec `electron-updater` et le parseur rapide `parseLatestYml()` dans `electron/main.cjs`.
