/**
 * @file Shared Intelligence Core — public surface.
 *
 * Feature services import from this barrel. Everything here is import-pure
 * (no browser globals at module scope), so the same modules run inside the
 * extension and in Node unit tests.
 */

// Error normalization
export * from "./errors.js";

// Canonical component / relationship / evidence models
export * from "./component-model.js";
export * from "./relationship-model.js";
export * from "./evidence-model.js";

// Cache semantics
export * from "./cache.js";

// Storage + IndexedDB foundation
export * from "./storage.js";
export * from "./idb.js";

// Request/query planner
export * from "./request-planner.js";

// Salesforce capability layer (routes through the existing sfConn)
export * from "./capability-layer.js";

// Flow Intelligence local parser/service (Phase 2)
export * from "./flow-intelligence-service.js";
export * from "./flow-context.js";

// Evidence-first Likely Unused Metadata service
export * from "./unused-metadata-service.js";

// Evidence-first Permission Analysis service
export * from "./permission-analysis-service.js";

// User Access Intelligence (User Access 360) on the same permission engine
export * from "./user-access-service.js";

// "This Page": intelligence about the Salesforce page that is open
export * from "./page-context-service.js";

// Popup navigation: Command (catalog + search) and Monitor
export * from "./command-catalog.js";
export * from "./command-search-service.js";
export * from "./monitor-service.js";
export * from "./support-bundle.js";
export * from "./change-tracking.js";
export * from "./record-preview-service.js";
export * from "./risk-overview-service.js";
export * from "./agent-client.js";
export * from "./browser-relay.js";
export * from "./utility-catalog.js";
export * from "./org-explorer-service.js";
export * from "./investigation-service.js";
export * from "./record-360-service.js";
export * from "./object-analysis-service.js";

// Cross-feature component profile orchestration
export * from "./metadata-360-service.js";

// Impact Analysis: dependency graph walk, coverage and deployment scope
export * from "./impact-analysis-service.js";
export * from "./impact-graph-layout.js";

// Optional, evidence-first Contextual AI Explain foundation
export * from "./ai-context.js";
export * from "./ai-provider.js";
