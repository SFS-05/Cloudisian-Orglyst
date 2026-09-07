# Contextual AI Explain

Contextual AI Explain adds an optional explanation layer to Flow Intelligence, Permission Analysis, and Likely Unused Metadata. Salesforce and the extension's deterministic analysis remain the source of truth.

## Architecture

The feature uses the existing authenticated Salesforce path:

`Feature evidence -> shared context builder -> Salesforce-native provider -> PromptTemplate -> sfConn.rest -> Salesforce Agentforce/Einstein`

There is no AI backend, proxy, remote database, separate Salesforce client, or separate authentication flow. AI conversations are not persisted. The extension sends a bounded context only after the user selects **Explain**.

## Salesforce setup

Contextual Explain is optional. Without the required Salesforce AI configuration, every deterministic feature continues to work and the drawer reports that Salesforce AI is not configured.

Prerequisites:

1. Enable Prompt Builder/Agentforce for the org.
2. Give the authenticated user the Salesforce **Prompt Template User** permission and access to the selected model.
3. Deploy `force-app/main/default/genAiPromptTemplates/ContextualExplain.genAiPromptTemplate-meta.xml`, or create and publish an equivalent Flex Prompt Template.
4. The template must expose three required free-text inputs named exactly `Instructions`, `EvidenceContext`, and `UserQuestion`.
5. If the template developer name differs, open Inspector **Options -> Contextual AI** and enter its developer name.

The default developer name is `ContextualExplain`.

## How to use

### Flow Intelligence

Select a Flow version with implementation metadata, then click **Explain Flow**. On the Dependencies or Impact tab, the same button focuses the context on that view. Inventory-only managed or protected Flows cannot be explained because Salesforce has not exposed their implementation metadata.

### Permission Analysis

Run an analysis, select a permission result to open its evidence trace, then click **Explain Access**. Only that selected access result, its assignment/source evidence, and its limitations are included.

### Likely Unused Metadata

Select a candidate, review or deepen its deterministic analysis, then click **Explain Finding**. The context preserves the classification language, detected references, missing evidence, and external/runtime limitations.

The question can be edited. After a response, another question uses the same verified context; unrelated Salesforce data is not retrieved automatically.

## Response contract

The drawer separates:

- **Confirmed** statements, which must cite exact supplied evidence IDs.
- **Inferred** interpretations, which are never presented as Salesforce facts.
- **Unknown** facts and limitations.
- **Unsupported provider claims**, which failed local evidence validation.

Provider output is parsed as JSON and rendered as inert React text. HTML and provider-supplied links are never rendered.

## Data and security

- Salesforce text is explicitly marked as untrusted data to reduce prompt-injection risk.
- Context keys associated with sessions, tokens, authorization, cookies, passwords, secrets, and API keys are removed.
- Raw application state, IndexedDB contents, complete org metadata, and credentials are never sent.
- Flow metadata is represented by a bounded parsed model; raw Flow source is not sent.
- Apex and debug-log context builders cap source sizes, but no new Apex/log UI entry point is added by this phase.
- The request goes only to the authenticated Salesforce org's Prompt Template Generations endpoint.
- Provider responses and explanation context are not cached or written to local storage.

## Failure behavior

Configuration errors, authentication failures, rate limits, timeouts, network errors, cancellation, oversized context, and malformed responses are shown inside the drawer. No synthetic fallback answer is generated, and the underlying deterministic analysis remains usable.

## Known limitations

- Salesforce AI licensing, model access, Prompt Builder enablement, the deployed prompt template, and authenticated-user permissions are org-specific.
- Static metadata cannot establish runtime frequency or external integrations unless those facts are supplied as verified evidence.
- Prompt-injection defenses reduce risk but do not turn model output into a source of truth; users should follow the displayed evidence.
- Direct contextual UI is currently exposed only where the intelligence pages already have sufficient verified data. Shared bounded builders support dependency, impact, Apex, and debug-log evidence for future or existing host integrations.
