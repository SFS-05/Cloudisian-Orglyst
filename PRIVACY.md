# Orglyst Privacy Policy

Effective 13 October 2026. Applies to the Orglyst browser extension by Cloudisian, version 2.1 and later.

Orglyst is a tool for people who work in Salesforce. It shows data, metadata, access and changes from the Salesforce org you are logged in to, inside the Salesforce pages you already use.

## What Orglyst reads

- **Your Salesforce session.** Orglyst reads the Salesforce session cookie (`sid`) of the org open in your browser, using the browser's `cookies` permission, only on Salesforce domains. It uses that session to call your org's Salesforce APIs as you. It can see only what your Salesforce user can see.
- **Salesforce data and metadata you ask for.** Records, fields, flows, permissions, setup changes, limits and logs are read from your org when you open a feature that shows them.
- **The address of the Salesforce page you are on**, so Orglyst can aim at the record, object, field, flow or user on screen.

## Where your data goes

- **To your Salesforce org only.** Orglyst sends requests directly from your browser to your org's Salesforce APIs.
- **Salesforce Trust status.** To show whether your Salesforce instance is healthy, Orglyst may send your instance's name (for example `NA123`) to Salesforce's public status service at `api.status.salesforce.com`.
- **AI features run in your org.** The optional AI features (for example the SOQL builder, flow review and Contextual AI Explain) use Prompt Templates in your own Salesforce org (Einstein or Agentforce). They run only when you use them and your org has them set up.
- **Nothing goes to Cloudisian or anyone else.** Orglyst has no servers of its own in this version. It does not send your Salesforce data, your session, your browsing activity or any analytics to Cloudisian or to third parties. It does not sell or share data, and it does not use data for advertising or for credit decisions.

## What Orglyst stores on your computer

Orglyst keeps these in your browser's local storage, IndexedDB and extension storage, on your computer only:

- your Orglyst settings;
- caches that make it faster, such as the list of objects in your org and recent metadata lookups;
- your recent searches, saved investigations and scan results;
- if you use **Generate Access Token** (for orgs with API Access Control), the access token Salesforce issues to your org's own connected app.

You can clear the caches in Orglyst Settings > Cache, delete a generated token in Settings > API, or remove everything by uninstalling the extension or clearing the browser's site data.

## Changes to Salesforce

Orglyst changes data in Salesforce only when you ask it to, with your Salesforce permissions. Quick edits from the popup ask you to confirm first.

## Permissions the extension asks for

- **cookies**: to read the Salesforce session cookie described above, on Salesforce domains only.
- **storage**: to keep the settings and caches described above.
- **Salesforce sites** (`*.salesforce.com`, `*.force.com` and the other Salesforce domains): to show the Orglyst button on Salesforce pages and call that org's APIs.

## Future features

The Orglyst Agent, an AI assistant that runs on a Cloudisian server, is not part of this version. If a future version adds it or any other feature that sends data outside your browser and Salesforce, this policy will be updated before that version is released, and will say what is sent, where and why.

## Open source

Orglyst is built on Salesforce Inspector Reloaded (MIT license). Orglyst is not affiliated with or endorsed by Salesforce, Inc.

## Contact

Questions about this policy: **[add Cloudisian's support email before publishing]**
