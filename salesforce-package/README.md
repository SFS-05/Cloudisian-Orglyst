# Let users of any Salesforce org log in

Salesforce Inspector AI logs users in through an **External Client App**, created in org
00DgL00000Q6QqTUAV. For now it is a *local* app, so Salesforce refuses users of every other org:

> OAUTH_AUTHORIZATION_BLOCKED: Cross-org OAuth flows are not supported for this external client app

Salesforce's fix is to **package** the app (a second-generation managed package) and install that
package in each other org. Products that work with many orgs, such as Sweep, do the same: each
customer org installs their package first. Hosted MCP Servers accept only External Client Apps, so
switching to a classic Connected App is not an option.

The installed copies share the app's consumer key. The backend keeps its current
`AGENT_SALESFORCE_CLIENT_ID` and secret.

## Part 1: one-time setup (you)

Allow about an hour. Steps 2 to 5 happen in Salesforce Setup.

1. **Install the Salesforce CLI**

   ```sh
   npm install --global @salesforce/cli
   sf --version
   ```

2. **Turn on Dev Hub in your org** (00DgL00000Q6QqTUAV, logged in as
   adamunited2004.8f20fc8a065c@agentforce.com). Go to Setup, type *Dev Hub* in Quick Find, then:
   - turn on **Enable Dev Hub**;
   - turn on **Enable Unlocked Packages and Second-Generation Managed Packages**.

   Dev Hub cannot be turned off again. That is harmless for a Developer Edition org.

3. **Register a namespace** in a *second*, new Developer Edition org. Salesforce requires the
   namespace org to be a different org from the Dev Hub.
   - Sign up at <https://developer.salesforce.com/signup>.
   - In the new org, go to Setup → *Package Manager* → **Namespace Settings** → Edit.
   - Choose a unique prefix, for example `inspectorai`: at most 15 characters, starting with a letter.

4. **Link the namespace to your Dev Hub.** In org 00DgL00000Q6QqTUAV, go to App Launcher →
   **Namespace Registries** → **Link Namespace**. Log in to the namespace org and allow access.

5. **Set the app to Packaged.** In org 00DgL00000Q6QqTUAV, go to Setup →
   **External Client App Manager** → open this project's app → edit its settings → set
   **Distribution State** to **Packaged** → Save.
   - Salesforce: "The only difference in configuration between a local and a packaged external
     client app is the Distribution State setting."
   - Logins to your own org keep working.
   - **Never delete this app afterwards.** Every org that installs the package depends on it.

6. **Log the CLI in to the Dev Hub**, as adamunited2004.8f20fc8a065c@agentforce.com:

   ```sh
   sf org login web --alias inspector-devhub --set-default-dev-hub
   ```

7. **Build the package.** Run these from this folder (`salesforce-package/`):

   ```sh
   node scripts/package-app.mjs check   --dev-hub inspector-devhub
   node scripts/package-app.mjs prepare --dev-hub inspector-devhub --namespace inspectorai
   node scripts/package-app.mjs build   --dev-hub inspector-devhub --release
   ```

   - `check` confirms that the CLI is installed and that the org is a Dev Hub.
   - `prepare` retrieves the app and runs the safety checks, then marks it for packaging. It
     stops without changing anything if the app's `oauthLink` is missing or belongs to another
     org. Salesforce generates that link; an app packaged without it breaks in every org that
     installs it.
     - If the org has several External Client Apps, add `--app <ApiName>`.
   - `build` creates the package and a version, which usually takes a few minutes.
     - `--release` promotes the version. **A released version is permanent.**
     - Without `--release` you get a beta, which Salesforce installs only in test orgs
       (sandboxes and scratch orgs).

   The script uses your CLI login. It never deploys to or deletes anything in any org, and it
   never retrieves the consumer secret: `.forceignore` excludes it.

8. **Tell the backend where the package is.** `build` prints the install link. Add it to
   `agent-backend/.env`, then restart the backend:

   ```
   AGENT_SALESFORCE_PACKAGE_INSTALL_URL=https://login.salesforce.com/packaging/installPackage.apexp?p0=04t...
   ```

   After that, a user from an org without the package is told to ask their admin to install it
   from this link.

## Part 2: each other org (its Salesforce admin)

The org must be Enterprise Edition or above, or a Developer Edition org.

1. Open the install link, log in as an admin of that org, and install the package.
2. Go to Setup → **External Client App Manager** → the installed app → **Policies** → Edit.
   Under OAuth policies, set **Permitted Users** so your users may log in. Choose either:
   - every user can authorize the app themselves;
   - admin-approved users only, then assign the app to them through a permission set.
3. Go to Setup → Quick Find *MCP Servers* (under API Catalog). Turn on **sobject-all** and
   **headless-360**, and **metadata-experts** and **salesforce-api-context** if you use them.
   Salesforce says a server can take up to 2 minutes to become active.
4. Users can now choose **Connect Salesforce** in Inspector AI and log in with their own account.

## Limits

- **Sandboxes:** not supported by the current backend settings, which use the production MCP
  endpoints and `login.salesforce.com`.
- **One Salesforce connection per app user at a time:** logging in with another account
  replaces the previous connection.
- **Not yet tested end to end.** This follows Salesforce's documented packaging flow and a
  managed package that has built successfully, but the first real run happens in your orgs. If
  a Salesforce step fails, keep its exact message. The script stops at the first error and
  leaves the orgs unchanged.

## Development

```sh
node --test scripts/eca.test.mjs
```
