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

// Evidence-first Likely Unused Metadata service
export * from "./unused-metadata-service.js";

// Evidence-first Permission Analysis service
export * from "./permission-analysis-service.js";

// Cross-feature component profile orchestration
export * from "./metadata-360-service.js";

// Optional, evidence-first Contextual AI Explain foundation
export * from "./ai-context.js";
export * from "./ai-provider.js";
