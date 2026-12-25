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

RELEASE_NAME = f"FreePad {TAG} — Fix détection Discord (WASAPI double-canal) & réponses ultra-rapides"
BODY = f"""# ⚡ FreePad {TAG} — Fix détection Discord & réponses quasi instantanées

**Fait par zioti** — Le soundboard moderne et gratuit pour Windows avec injection micro native (100% sans câble virtuel).

---

### 📝 Quoi de neuf dans la v{VERSION} ?

#### 🎧 Détection fiable des amis sur Discord (WASAPI natif double-canal)
* **Nouveau flux WASAPI loopback natif (`STREAM_LOOPBACK`) dans `FreePadApoBridge.exe` :** Remplace `getDisplayMedia` (qui pouvait rester silencieux sur certains casques Windows/Discord) par une capture directe à 16 kHz mono basse latence.
* **Support `eConsole` + `eCommunications` (Discord Chat) :** Si votre casque possède un canal **Jeu/PC** et un canal **Chat/Communications** séparés (Logitech G PRO X, SteelSeries Sonar, Razer, HyperX, Bluetooth...), FreePad capte **les deux en même temps** automatiquement !
* **Formats étendus :** Supporte les sorties mono, stéréo, 5.1, 7.1 (float 32-bit et PCM 16-bit).
* **VAD plus sensible & gain auto avant transcription :** Seuil par défaut abaissé (`0.010`, réglable dès `0.002`), auto-gain doux (+15 dB max) pour que même les potes qui parlent bas sur Discord soient parfaitement entendus et transcrits, et vumètre beaucoup plus lisible.

#### ⚡ Réponses quasi instantanées
* **Voix Microsoft Neural HD en streaming RAM + WebSocket pré-chauffé :** Fini la reconnexion WebSocket et l'écriture disque à chaque phrase (~650 ms économisés sur chaque réponse !).
* **Délais réduits par défaut :** Fin de phrase abaissée à **`0.48s`** (au lieu de `0.85s`), détection d'attaque à **`40 ms`**, cooldown par défaut à **`0s`**, `maxTokens` à **`50`** (1 phrase orale punchy), buffer audio réduit à `2048` et **Gemini 2.5 Flash-Lite** / **Groq `openai/gpt-oss-20b`** mis par défaut.
* **Migration automatique :** Les réglages existants v1.7.0 passent automatiquement aux nouveaux seuils rapides et sensibles.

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
