/**
 * Features the store build can switch off. The addon/ folder (developer builds) keeps them on;
 * scripts/release-build.js rewrites the flags below in the release package and checks it did.
 */

// The Orglyst Agent needs its own backend, which store users do not have yet: the store build
// hides the Agent section and every link to it. Everything else works without it.
export const AGENT_ENABLED = true;
