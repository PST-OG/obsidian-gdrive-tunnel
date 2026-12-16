# Google Drive Tunnel for Obsidian

Stream, browse, read, and edit your Obsidian vault directly from **Google Drive** on **Desktop & Mobile (iOS / Android)** without downloading your entire vault to local storage.

## Key Features
- **Zero-Bloat On-Demand Streaming**: Fetches lightweight folder/file metadata from Google Drive and streams file contents only when opened.
- **Dual Integration Modes**:
  - **Virtual Vault Mode**: Mounts your Google Drive folder as Obsidian's virtual filesystem (`app.vault.adapter`) so Obsidian's native File Explorer, Quick Switcher, Search, Graph View, Backlinks, and Live Preview work directly with Drive—while `.obsidian/` remains local.
  - **Tunnel Sidebar Mode**: Keeps your local vault untouched and lets you browse and edit your Drive vault in a dedicated sidebar and note tabs (with inline file size and modified date).
- **Bounded Two-Tier Cache (RAM + IndexedDB LRU)**: Choose your exact local caching limit (`0 MB` for RAM-only up to `4 GB` or any custom MB cap). Oldest unpinned files auto-evict when the cap is reached.
- **Pin Offline**: Right-click any note in Virtual Vault Mode to pin it in the local cache so it is exempt from LRU eviction.
- **In-Memory Media Streaming**: Embedded images, PDFs, audio, and video are served via `blob:` URLs without writing loose attachment files to disk.
- **Safe Conflict Protection & Offline Queue**: Checks Drive's `modifiedTime` before overwriting and creates a timestamped `(conflict ...)` copy if another device edited the file first. Offline edits are queued in IndexedDB and flushed automatically when connectivity returns.
- **Desktop & Mobile Support**: Supports automatic loopback OAuth on Desktop, browser-redirect OAuth on Mobile, and a one-paste **Cross-Device Auth Bundle**.

---

## Installation

### Manual Installation
1. Download `manifest.json`, `main.js`, and `styles.css` from the latest GitHub Release.
2. Create `<YourVault>/.obsidian/plugins/gdrive-tunnel/` and place the three files inside.
3. In Obsidian, go to **Settings → Community plugins**, reload plugins, and enable **Google Drive Tunnel**.

### Build from Source
```bash
npm install
npm run build
```

---

## Google Cloud OAuth Setup (One-Time)
1. Open [Google Cloud Console](https://console.cloud.google.com/) and create or select a project.
2. Enable the **Google Drive API** under **APIs & Services → Library**.
3. Configure **APIs & Services → OAuth consent screen**:
   - Choose **External** (or Internal), fill in the required app name/email, and add your Google account under **Test users** while in Testing mode.
4. Go to **APIs & Services → Credentials → Create Credentials → OAuth client ID**.
5. Select **Desktop app** as the Application type.
6. Copy your **Client ID** and **Client Secret** into **Obsidian → Settings → Google Drive Tunnel**.
7. Click **Sign In with Google**, then click **Browse Drive Folders** to select your existing Obsidian vault folder (in **My Drive** or **Shared with me**).

> **Privacy Tip**: You can share *only* your Obsidian vault folder with a dedicated secondary Google account and authorize that account in Obsidian so the rest of your personal Google Drive stays completely isolated.

---

## Network & Privacy Disclosure
- **Direct device-to-Google communication**: This plugin communicates exclusively with official Google OAuth (`accounts.google.com`, `oauth2.googleapis.com`) and Google Drive v3 API (`www.googleapis.com`) endpoints.
- **No third-party servers or telemetry**: No analytics, tracking, or intermediate relay servers are used.
- **Local storage**: OAuth tokens and settings are stored locally in Obsidian's plugin data (`data.json`), and cached file contents/metadata are stored locally in your browser/app IndexedDB up to your configured MB limit.
