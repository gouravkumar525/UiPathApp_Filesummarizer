# File Summarize

A React web app that lets you upload any file to a UiPath Orchestrator Storage Bucket, trigger an RPA summarization process, and display the AI-generated summary — all from your browser.

## How it works

1. Sign in with your UiPath account (OAuth 2.0 PKCE)
2. Drag and drop (or browse) any file onto the upload area
3. Click **Upload & Summarize**
4. The app uploads the file to your Orchestrator Storage Bucket, starts the configured RPA process, and polls for completion
5. The summary is displayed with highlighted key terms and organized paragraphs

---

## Prerequisites

- [Node.js](https://nodejs.org/) v20 or higher
- A [UiPath Automation Cloud](https://cloud.uipath.com) account
- An Orchestrator **Storage Bucket** with a file summarization **Process** deployed

---

## Setup

### 1. Clone the repository

```bash
git clone <your-repo-url>
cd filesummarize
```

### 2. Install dependencies

```bash
npm install
```

### 3. Configure environment variables

Copy the example env file and fill in your values:

```bash
cp .env.example .env
```

Open `.env` and set each variable:

| Variable | Description |
|---|---|
| `VITE_UIPATH_CLIENT_ID` | OAuth app Client ID — from UiPath Cloud Portal → Admin → External Apps |
| `VITE_UIPATH_ORG_NAME` | Your UiPath organization name (appears in the cloud URL) |
| `VITE_UIPATH_TENANT_NAME` | Your tenant name |
| `VITE_UIPATH_REDIRECT_URI` | Must match the redirect URI registered in your External App (default: `http://localhost:5175`) |
| `VITE_UIPATH_SCOPE` | OAuth scopes — keep the default unless you need to restrict access |
| `VITE_UIPATH_FOLDER_ID` | Orchestrator folder (Organization Unit) ID that contains the bucket and process |
| `VITE_UIPATH_BUCKET_ID` | Numeric ID of the Storage Bucket to upload files to |
| `VITE_UIPATH_BUCKET_IDENTIFIER` | GUID identifier of the Storage Bucket (used as the file reference ID sent to the process) |
| `VITE_UIPATH_PROCESS_KEY` | Release Key (GUID) of the summarization process to invoke |

#### How to find these values

**Client ID** — UiPath Cloud Portal → **Admin** → **External Apps** → your app → copy the App ID.

**Org name & Tenant name** — visible in your UiPath Cloud URL:
```
https://cloud.uipath.com/{org-name}/{tenant-name}/
```

**Folder ID** — Orchestrator → **Folders** → click your folder → the ID is in the URL:
```
/odata/Folders(1054381)  ← the number is your Folder ID
```

**Bucket ID & Bucket Identifier** — Orchestrator → **Storage Buckets** → click your bucket → the numeric ID is in the URL; the GUID Identifier is shown in the bucket detail panel.

**Process Key** — Orchestrator → **Automations** → **Processes** → click your process → copy the **Release Key** (GUID) from the details panel.

### 4. Register an External App in UiPath Cloud

1. Go to **Admin** → **External Apps** → **Add Application**
2. Choose **Non-Confidential Application**
3. Set the redirect URI to `http://localhost:5175`
4. Add the following scopes under Orchestrator API:
   - `OR.Execution`, `OR.Buckets`, `OR.Jobs`, `OR.Folders`, `OR.Administration`
5. Save and copy the **App ID** → paste it as `VITE_UIPATH_CLIENT_ID` in your `.env`

### 5. Configure your RPA process

The process must accept an input argument named `file` (type: `IStorageFile` or equivalent object) with the following shape, plus a string argument `incomingFile`:

```json
{
  "file": {
    "ID": "<bucket-identifier-guid>",
    "FullName": "<filename>",
    "MimeType": "<mime-type>",
    "Metadata": { "size": "<bytes>" }
  },
  "incomingFile": "<filename>"
}
```

The process must return an output argument named `outputSummary` containing the summary as a string.

---

## Running the app

```bash
npm run dev
```

Open [http://localhost:5175](http://localhost:5175) in your browser.

> The Vite dev server proxies all API calls to UiPath Cloud server-to-server, avoiding CORS issues in the browser.

---

## Building for production

```bash
npm run build
```

Output is in the `dist/` folder. For production deployment, configure a reverse proxy on your server to forward requests matching `/{org}/{tenant}/orchestrator_/*` to `https://cloud.uipath.com`, since the Vite dev-server proxy is only available during development.

---

## Project structure

```
src/
├── components/
│   ├── FileSummary.tsx   # Main upload + summarize UI
│   ├── Header.tsx        # App header
│   ├── LoginScreen.tsx   # OAuth sign-in screen
│   └── Navigation.tsx    # Tab navigation
├── hooks/
│   └── useAuth.tsx       # Auth context (UiPath SDK OAuth)
├── App.tsx
└── main.tsx
vite.config.ts            # Dev proxy + blob-upload middleware
.env.example              # Environment variable template
```

---

## Tech stack

| Layer | Technology |
|---|---|
| UI | React 19 + TypeScript |
| Styling | Tailwind CSS |
| Build tool | Vite 7 |
| Auth & SDK | `@uipath/uipath-typescript` |
| CORS proxy | Vite dev-server middleware |
