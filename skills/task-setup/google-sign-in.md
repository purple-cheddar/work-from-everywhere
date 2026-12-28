# Google sign-in for gws

The plugin reaches Google Drive and Sheets through the `gws` CLI, which needs two things on each machine:

1. **An OAuth client**: a `client_secret.json` file from a Google Cloud project. It identifies the app that asks for access, and one client can serve a whole team.
2. **A sign-in**: `gws auth login` opens a browser, the user approves access, and `gws` stores the credentials encrypted on this machine.

`gws auth status` shows both: `client_config_exists` for the client, and `token_valid` and `user` for the sign-in.

Walk the user through one step at a time and wait for them to confirm each one. The user does these steps themselves, because they use their browser and their Google account.

## Step 1: get an OAuth client (once per machine)

The file goes here, and the `.config` folder may need creating:

- Windows: `C:\Users\<you>\.config\gws\client_secret.json`
- macOS and Linux: `~/.config/gws/client_secret.json`

Ask which situation fits, then follow that option.

### A. The team already has one (best for teams)

Someone on the team shares `client_secret.json` privately, for example in a direct message. Save it at the path above. Never commit it to the plugin's repository; the repository's `.gitignore` blocks it.

### B. Create one with the Google Cloud CLI

1. Install the Google Cloud CLI: https://cloud.google.com/sdk/docs/install
2. Run `gcloud auth login`.
3. Run `gws auth setup`. It creates a Cloud project, enables the APIs, creates the OAuth client and signs in, which also covers step 2.

### C. Create one by hand in the Cloud Console

1. Create a project, or pick one: https://console.cloud.google.com/projectcreate
2. Enable the **Google Drive API** and the **Google Sheets API** under **APIs & Services → Library**.
3. Set up the **OAuth consent screen**:
   - **Internal** if the Google account belongs to a company (Google Workspace). Everyone in the company can then sign in, with no test-user list and no "unverified app" warning.
   - Otherwise **External** in testing mode. Add each person's email under **Test users**.
4. Go to **Credentials → Create credentials → OAuth client ID**, choose **Desktop app**, and download the JSON. Save it at the path above as `client_secret.json`.

A team only needs to do option B or C once. After that, share the file as in option A.

## Step 2: sign in (again whenever it expires)

Claude does this, and it works from a phone, so the user doesn't need a terminal. Follow the **Google sign-in** section of the work-from-everywhere skill:

1. `node "${CLAUDE_PLUGIN_ROOT}/scripts/signin.mjs" start --data "${CLAUDE_PLUGIN_DATA}"` starts `gws auth login` in the background and prints a sign-in link.
2. The user opens the link, picks the Google account and approves the access.
   - On this computer, the sign-in finishes by itself.
   - On a phone, Google sends the browser back to `http://localhost:<port>`, which is this computer, so the page fails to load. The user copies that page's address and pastes it to Claude.
3. `node "${CLAUDE_PLUGIN_ROOT}/scripts/signin.mjs" finish --data "${CLAUDE_PLUGIN_DATA}" --url '<pasted address>'` hands the code to the waiting `gws`, which saves the sign-in. Leave out `--url` when the user approved on this computer or signed in from a terminal.

Notes:

- If Google says "Google hasn't verified this app", tap **Advanced**, then **Go to (app name)**. This is expected for a team's own OAuth client.
- The first sign-in asks for Drive and Sheets only, and later ones ask for whatever the last one allowed. To use the plugin's other gws skills too, add `--services 'drive,sheets,gmail,calendar'` (with every service needed) to `start` once. Avoid asking for every scope with an unverified app, because Google blocks apps that ask for too many.
- **Many company accounts must sign in again every 16 hours.** Claude starts a new sign-in whenever the plugin reports that it expired.
- The user can still sign in from a terminal on this computer: `gws auth login -s drive,sheets`. `finish` notices it, even while a sign-in link is waiting.
- gws keeps using the access it had before a new sign-in for up to an hour ([issue 984](https://github.com/googleworkspace/cli/issues/984)). `finish` clears that by deleting `token_cache.json` from gws's folder; gws makes a new one by itself.

## Troubleshooting

| What you see | Fix |
|---|---|
| "Access blocked" or error 403 during sign-in | The OAuth app is External and the account isn't a test user. Add it under **OAuth consent screen → Test users**, or switch the app to Internal |
| `redirect_uri_mismatch` | The OAuth client isn't a **Desktop app**. Create a new one of that type and replace `client_secret.json` |
| "API has not been used in project … or it is disabled" | Enable the Google Drive API and Google Sheets API in the project from `gws auth status` (`project_id`). Wait a minute, then try again |
| "Could not decrypt" in `gws auth status` | The credentials came from another machine or the keyring changed. Run `gws auth login -s drive,sheets` again |
| Signed in, but Drive or Sheets isn't allowed (`"code": "access"`) | A box was left unticked on Google's page. Sign in again and tick them all |
| "Couldn't reach Google" (`"code": "offline"`) | There's no internet, or a proxy or firewall blocks Google. Signing in again doesn't help |
| Too many scopes, or the consent screen fails | Sign in with `-s drive,sheets` instead of `--full` |
