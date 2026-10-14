/**
 * @file Which kind of Salesforce org a host is: production, sandbox, developer,
 * trial or scratch.
 *
 * Built only from facts the extension already has: the Organization fields the
 * inspector caches (IsSandbox, TrialExpirationDate, OrganizationType) and the
 * My Domain naming Salesforce uses for non-production orgs. When neither says
 * anything, the answer is null and the caller shows nothing, rather than a
 * guess. Import-pure: the storages are passed in.
 */

export const ORG_ENVIRONMENTS = Object.freeze({
  production: {key: "production", label: "Production", description: "Production org: changes affect real users and data"},
  sandbox: {key: "sandbox", label: "Sandbox", description: "Sandbox org"},
  developer: {key: "developer", label: "Developer", description: "Developer Edition org"},
  trial: {key: "trial", label: "Trial", description: "Trial org"},
  scratch: {key: "scratch", label: "Scratch", description: "Scratch org"}
});

function read(storage, key) {
  try {
    return storage ? storage.getItem(key) : null;
  } catch {
    return null;
  }
}

/** What the My Domain name alone says, or null. */
export function environmentFromHost(sfHost) {
  const host = String(sfHost || "").toLowerCase();
  if (!host) return null;
  const firstLabel = host.split(".")[0];
  if (/\.scratch\.(my\.salesforce|lightning\.force)\.com$/.test(host)) return ORG_ENVIRONMENTS.scratch;
  if (/\.sandbox\.(my\.salesforce|lightning\.force)\.com$/.test(host) || firstLabel.includes("--")) return ORG_ENVIRONMENTS.sandbox;
  if (/\.(develop|trailblaze)\.(my\.salesforce|lightning\.force)\.com$/.test(host) || firstLabel.endsWith("-dev-ed")) return ORG_ENVIRONMENTS.developer;
  return null;
}

/**
 * @param {string} sfHost
 * @param {{local?: Storage, session?: Storage}} [stores]
 * @returns {{key: string, label: string, description: string} | null}
 */
export function orgEnvironment(sfHost, {local = null, session = null} = {}) {
  if (!sfHost) return null;
  const isSandbox = read(local, sfHost + "_isSandbox");
  const trialExpiration = read(local, sfHost + "_trialExpirationDate");
  let organizationType = null;
  try {
    organizationType = JSON.parse(read(session, sfHost + "_orgInfo") || "null")?.OrganizationType || null;
  } catch {
    organizationType = null;
  }

  if (isSandbox === "true") return environmentFromHost(sfHost) === ORG_ENVIRONMENTS.scratch ? ORG_ENVIRONMENTS.scratch : ORG_ENVIRONMENTS.sandbox;
  const fromHost = environmentFromHost(sfHost);
  if (organizationType === "Developer Edition" || fromHost === ORG_ENVIRONMENTS.developer) return ORG_ENVIRONMENTS.developer;
  if (fromHost) return fromHost;
  if (trialExpiration && trialExpiration !== "null") return ORG_ENVIRONMENTS.trial;
  // Production only on the Organization record's word: not a sandbox and no trial end date.
  if (isSandbox === "false" && trialExpiration === "null") return ORG_ENVIRONMENTS.production;
  return null;
}
