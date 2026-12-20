import os
import sys
import json
import subprocess
import urllib.request
import urllib.parse

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PKG_PATH = os.path.join(ROOT_DIR, "package.json")

with open(PKG_PATH, "r", encoding="utf-8") as f:
    pkg = json.load(f)

VERSION = pkg.get("version", "1.0.0")
TAG = f"v{VERSION}"
REPO = "ZIOTI/FreePad"

# Get GitHub Token securely from Environment or Windows Git Credential Helper
TOKEN = os.environ.get("GITHUB_TOKEN") or os.environ.get("GH_TOKEN")
if not TOKEN:
    try:
        proc = subprocess.Popen(
            ["git", "credential", "fill"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True
        )
        out, _ = proc.communicate(input=f"protocol=https\nhost=github.com\npath={REPO}.git\n")
        for line in out.splitlines():
            if line.startswith("password="):
                TOKEN = line.split("=", 1)[1].strip()
                break
    except Exception as e:
        print("Notice: Git credential fill check:", e)

if not TOKEN:
    print("ERROR: GitHub token not found. Please set GITHUB_TOKEN or authenticate git.")
    sys.exit(1)

RELEASE_NAME = f"FreePad {TAG} — Mise à jour obligatoire instantanée & Turbo Performances"
BODY = f"""# ⚡ FreePad {TAG} — Mise à jour obligatoire instantanée & Turbo Performances

**Fait par zioti** — Le soundboard moderne, libre et open-source pour Windows avec injection micro native (100% sans câble virtuel).

---

### 🚀 Quoi de neuf dans la v{VERSION} ?

#### 🔒 1. Détection instantanée & mise à jour obligatoire
* ⚡ **Zéro délai au lancement :** Vérification directe de `latest.yml` dès la première milliseconde du démarrage (en parallèle du boot Chromium, fini l'attente de 5 secondes !).
* 🛑 **Mise à jour obligatoire :** Si une nouvelle version existe, l'application se verrouille immédiatement (raccourcis et audio coupés), affiche les nouveautés et lance automatiquement le téléchargement puis le redémarrage.
* 🔄 **Re-vérification intelligente :** Contrôle automatique au retour sur la fenêtre (cooldown 5 min) et gestion propre du mode hors-ligne (l'app reste utilisable sans Internet).
* 🛡️ **Installation fiable :** Verrou mono-instance, rendu sécurisé des notes de version, bouton de téléchargement direct de secours en cas de souci réseau.

#### 🚀 2. Optimisation maximale (lancement & fluidité interne)
* 🏎️ **Démarrage ultra-rapide (~1 seconde gagnée rien qu'au boot) :** Chargement paresseux de `electron-updater`, `msedge-tts` et `qrcode` uniquement à la demande, création immédiate de la fenêtre et initialisation asynchrone des binaires (fini la lecture synchrone de 18 Mo et le `taskkill` à chaque lancement !).
* 📦 **Bundle & installeur allégés :** Suppression des binaires dupliqués (`driver/` & `installer/`) et des dépendances frontend déjà bundlées (`lucide-react`, `react`, `react-dom`), `app.asar` drastiquement réduit.
* ⚡ **Audio & IPC zéro-copie :** Transfert binaire `Uint8Array` (fini `Array.from()` sur des mégaoctets d'audio !), chemin rapide PCM 48 kHz sans `OfflineAudioContext`, caches LRU bornés pour l'audio/PCM et `broadcastCtx` paresseux.
* 🧈 **Interface ultra-fluide :** Zéro re-render de `App` à 60 FPS pendant la lecture (barre de progression pilotée par `ref` dans `VolumeControls`), lazy-loading de tous les onglets et modales secondaires, `React.memo`/`useMemo`, persistance disque asynchrone avec debounce, polices non bloquantes et backfill Voicemod différé/groupé.
* 🐛 **Correctif :** Icône FreePad corrigée (`./icon.png`) dans les builds packagés.

---

### 📥 Téléchargement & Installation
* **Mise à jour automatique :** FreePad détecte instantanément la v{VERSION} au lancement et l'installe automatiquement.
* **Nouvelle installation :** Téléchargez **FreePad-Setup-{VERSION}.exe** ci-dessous et lancez l'installation.
"""

print(f"Publishing release {TAG} for {REPO}...")

# 1. Create or get existing release
create_url = f"https://api.github.com/repos/{REPO}/releases"
payload = json.dumps({
    "tag_name": TAG,
    "target_commitish": "main",
    "name": RELEASE_NAME,
    "body": BODY,
    "draft": False,
    "prerelease": False
}).encode('utf-8')

req = urllib.request.Request(create_url, data=payload, method="POST")
req.add_header("Authorization", f"Bearer {TOKEN}")
req.add_header("Accept", "application/vnd.github+json")
req.add_header("User-Agent", "FreePad-Release-Script")
req.add_header("Content-Type", "application/json")

release_id = None
try:
    with urllib.request.urlopen(req) as resp:
        release_data = json.loads(resp.read().decode('utf-8'))
        print(f"Release created: {release_data['html_url']}")
        release_id = release_data['id']
except urllib.error.HTTPError as e:
    print(f"HTTP notice ({e.code}): Checking existing release for tag {TAG}...")
    get_url = f"https://api.github.com/repos/{REPO}/releases/tags/{TAG}"
    g_req = urllib.request.Request(get_url)
    g_req.add_header("Authorization", f"Bearer {TOKEN}")
    g_req.add_header("Accept", "application/vnd.github+json")
    g_req.add_header("User-Agent", "FreePad-Release-Script")
    with urllib.request.urlopen(g_req) as g_resp:
        release_data = json.loads(g_resp.read().decode('utf-8'))
        release_id = release_data['id']
        print(f"Found existing release ID: {release_id} at {release_data['html_url']}")

    # Update existing release name and body
    patch_url = f"https://api.github.com/repos/{REPO}/releases/{release_id}"
    p_req = urllib.request.Request(patch_url, data=payload, method="PATCH")
    p_req.add_header("Authorization", f"Bearer {TOKEN}")
    p_req.add_header("Accept", "application/vnd.github+json")
    p_req.add_header("User-Agent", "FreePad-Release-Script")
    p_req.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(p_req) as p_resp:
            print("Updated release details successfully.")
    except Exception as pe:
        print("Notice: could not patch release info:", pe)

# 2. Get existing assets to avoid conflicts
assets_url = f"https://api.github.com/repos/{REPO}/releases/{release_id}/assets"
a_req = urllib.request.Request(assets_url)
a_req.add_header("Authorization", f"Bearer {TOKEN}")
a_req.add_header("Accept", "application/vnd.github+json")
a_req.add_header("User-Agent", "FreePad-Release-Script")

existing_assets = {}
try:
    with urllib.request.urlopen(a_req) as a_resp:
        for a in json.loads(a_resp.read().decode('utf-8')):
            existing_assets[a['name']] = a['id']
except Exception as e:
    print("Could not fetch existing assets:", e)

# 3. Upload Assets
upload_base = f"https://uploads.github.com/repos/{REPO}/releases/{release_id}/assets"

setup_src = os.path.join(ROOT_DIR, "release", f"FreePad Setup {VERSION}.exe")
blockmap_src = os.path.join(ROOT_DIR, "release", f"FreePad Setup {VERSION}.exe.blockmap")
latest_yml = os.path.join(ROOT_DIR, "release", "latest.yml")

assets_to_upload = [
    (setup_src, f"FreePad-Setup-{VERSION}.exe"),
    (blockmap_src, f"FreePad-Setup-{VERSION}.exe.blockmap"),
    (latest_yml, "latest.yml")
]

for file_path, asset_name in assets_to_upload:
    if not os.path.exists(file_path):
        print(f"WARNING: File not found: {file_path}")
        continue

    if asset_name in existing_assets:
        del_url = f"https://api.github.com/repos/{REPO}/releases/assets/{existing_assets[asset_name]}"
        d_req = urllib.request.Request(del_url, method="DELETE")
        d_req.add_header("Authorization", f"Bearer {TOKEN}")
        d_req.add_header("User-Agent", "FreePad-Release-Script")
        try:
            with urllib.request.urlopen(d_req):
                print(f"Deleted old asset {asset_name}")
        except Exception as de:
            print(f"Could not delete old asset {asset_name}:", de)

    file_size = os.path.getsize(file_path)
    print(f"Uploading {asset_name} ({file_size / (1024*1024):.1f} MB)...")
    url = f"{upload_base}?name={urllib.parse.quote(asset_name)}"
    
    with open(file_path, "rb") as f:
        file_bytes = f.read()
    
    u_req = urllib.request.Request(url, data=file_bytes, method="POST")
    u_req.add_header("Authorization", f"Bearer {TOKEN}")
    u_req.add_header("Content-Type", "application/octet-stream")
    u_req.add_header("Content-Length", str(file_size))
    u_req.add_header("User-Agent", "FreePad-Release-Script")
    
    try:
        with urllib.request.urlopen(u_req) as u_resp:
            res = json.loads(u_resp.read().decode('utf-8'))
            print(f"Uploaded: {asset_name} -> {res.get('browser_download_url')}")
    except urllib.error.HTTPError as ue:
        print(f"Error uploading {asset_name}: {ue.code} {ue.read().decode('utf-8')}")

print(f"\nSUCCESS! Release {TAG} published on GitHub: https://github.com/{REPO}/releases/tag/{TAG}")
