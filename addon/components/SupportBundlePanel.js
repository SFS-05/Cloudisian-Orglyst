/* global React */
/* eslint-disable react/prop-types -- React 15 is vendored without the PropTypes package. */
import {servicesFor} from "./popup-services.js";
import {SUPPORT_BUNDLE_TRAIL_KEY, SUPPORT_BUNDLE_TRACKING_KEY, SUPPORT_BUNDLE_VERSION,
  finalSafetyScan, formatSupportBundleMarkdown, isSalesforcePageUrl, maskSalesforceId, saveSupportBundleSettings,
  supportBundleSettings, supportPageContext} from "../shared/support-bundle.js";
import {orgEnvironment} from "../shared/org-environment.js";
import {buildSupportPdf, filterSupportBundleSections, supportBundleCsv, supportBundleJson,
  supportBundleRedactionState} from "../shared/support-bundle-export.js";
import {Icon} from "./PopupIcons.js";

const h = React.createElement;
const LABELS = {page: "Page", org: "Org", user: "User", environment: "Environment", notes: "Reproduction notes", activity: "Recent activity"};
const DEFAULT_INCLUDES = {page: true, org: true, user: true, environment: true, notes: true, activity: true};

function unavailable(reason) { return `Not available${reason ? `: ${reason}` : ""}`; }
function part(loader) { return Promise.resolve().then(loader).then(value => ({value, error: null}), error => ({value: null, error: error?.message || "Request failed"})); }
function section(data, error = null) { return error ? {error: unavailable(error)} : {data}; }
function storageSession() {
  const api = typeof browser !== "undefined" ? browser : (typeof chrome !== "undefined" ? chrome : null);
  return api?.storage?.session || null;
}

async function readTrail() {
  const store = storageSession();
  if (!store) return {events: [], reason: "This browser does not provide session storage for extensions."};
  try { const value = await store.get(SUPPORT_BUNDLE_TRAIL_KEY); return {events: value[SUPPORT_BUNDLE_TRAIL_KEY] || [], reason: null}; } catch (error) { return {events: [], reason: error?.message || "Session storage unavailable"}; }
}

async function collectBundle(props, settings, notes) {
  const {sfHost, sfConn, apiVersion} = props;
  const href = props.contextUrl || window.location.href;
  const pageAvailable = isSalesforcePageUrl(href);
  const page = pageAvailable ? supportPageContext(href) : null;
  const services = await servicesFor(sfHost, sfConn, apiVersion);
  const [meResult, profileResult, orgResult] = await Promise.all([
    part(() => services.page.whoAmI()),
    part(() => services.page.myProfile()),
    part(async () => (await services.capabilities.query("SELECT Id, IsSandbox, InstanceName, TrialExpirationDate, OrganizationType FROM Organization"))?.records?.[0])
  ]);
  const me = meResult.value;
  const identity = profileResult.value?.identity;
  let environment = orgEnvironment(sfHost, {local: localStorage, session: sessionStorage})?.label || null;
  const orgRecord = orgResult.value;
  if (!environment && orgRecord) {
    if (orgRecord.IsSandbox === true) environment = /\.scratch\./i.test(sfHost) ? "Scratch" : "Sandbox";
    else if (orgRecord.TrialExpirationDate) environment = "Trial";
    else if (orgRecord.OrganizationType === "Developer Edition") environment = "Developer Edition";
    else if (orgRecord.IsSandbox === false) environment = "Production";
  }
  const settingsNow = settings;
  const orgId = me?.orgId || orgRecord?.Id;
  const userName = identity?.username || me?.username;
  const maskId = value => value ? (settingsNow.maskRecordIds ? maskSalesforceId(value) : value) : null;
  const maskUser = value => value ? (settingsNow.maskUsername ? "[MASKED USERNAME]" : value) : null;
  const maskOrg = value => value ? (settingsNow.maskOrgId ? maskSalesforceId(value) : value) : null;
  const readTrailResult = settings.tracking ? await readTrail() : null;
  const activityEvents = settings.tracking ? readTrailResult.events
    .filter(event => event.type === "page navigation" && event.pageType !== "Other")
    .map(({at, type, pageType, objectApiName, recordId}) => ({at,
      type,
      pageType,
      ...(objectApiName ? {objectApiName} : {}),
      ...(recordId ? {recordId: maskId(recordId)} : {})})) : null;
  const extensionApi = typeof chrome !== "undefined" ? chrome : (typeof browser !== "undefined" ? browser : null);
  const generatedAt = new Date().toISOString();
  const redaction = supportBundleRedactionState(settings);
  const sections = {
    ...(pageAvailable ? {page: {label: LABELS.page,
      ...section({url: settings.maskRecordIds
        ? page.url.replace(/\/([A-Za-z0-9]{15}(?:[A-Za-z0-9]{3})?)(?=\/|$)/g, (_, id) => `/${maskSalesforceId(id)}`) : page.url,
      type: page.pageType})}} : {}),
    org: {label: LABELS.org,
      ...section({instance: sfConn.instanceHostname || sfHost,
        orgId: maskOrg(orgId) || unavailable(meResult.error || orgResult.error || "Org ID was not returned"),
        environment: environment || unavailable(orgResult.error || "Org type was not returned"),
        apiVersion: apiVersion || "Not available"})},
    user: {label: LABELS.user,
      ...section({username: maskUser(userName) || unavailable(profileResult.error || meResult.error || "Username was not returned"),
        profile: identity?.profileName || unavailable(profileResult.error || "Profile name was not returned"),
        role: identity?.roleName || unavailable(profileResult.error || "No role name was returned")})},
    environment: {label: LABELS.environment,
      ...section({timestamp: generatedAt,
        timezone: new Intl.DateTimeFormat().resolvedOptions().timeZone || "Not available",
        extensionVersion: extensionApi?.runtime?.getManifest?.().version || "Not available",
        browser: navigator.userAgentData?.brands?.map(item => `${item.brand} ${item.version}`).join(", ") || navigator.userAgent,
        platform: navigator.userAgentData?.platform || navigator.platform || "Not available"})},
    notes: {label: LABELS.notes,
      ...section({steps: notes.steps,
        expected: notes.expected,
        actual: notes.actual,
        attribution: "Written by the user"})},
    activity: {label: LABELS.activity,
      ...(settings.tracking
        ? section(activityEvents.length ? activityEvents : "No Salesforce page navigation recorded yet.", readTrailResult.reason)
        : section("Breadcrumb tracking was disabled."))}
  };
  return {schemaVersion: SUPPORT_BUNDLE_VERSION,
    generatedAt,
    ...redaction,
    sections};
}

export default class SupportBundlePanel extends React.PureComponent {
  constructor(props) {
    super(props);
    this.state = {settings: supportBundleSettings(),
      bundle: null,
      notes: {steps: "", expected: "", actual: ""},
      includes: {...DEFAULT_INCLUDES},
      loading: false,
      message: null,
      trailCount: 0,
      notesOpen: false,
      previewOpen: false,
      downloadOpen: false};
  }
  componentDidMount() {
    this.refreshTrail();
    this.trackOpen();
  }
  async refreshTrail() { const result = await readTrail(); this.setState({trailCount: result.events.length, trailError: result.reason}); }
  async trackOpen() {
    const api = typeof browser !== "undefined" ? browser : chrome;
    try { await api.storage.local.set({[SUPPORT_BUNDLE_TRACKING_KEY]: this.state.settings.tracking}); } catch {
      // Tracking settings remain usable even if this browser cannot persist the preference.
    }
    await this.refreshTrail();
  }
  updateSettings(patch) {
    const settings = saveSupportBundleSettings({...this.state.settings, ...patch});
    this.setState({settings, bundle: this.state.bundle ? {...this.state.bundle} : null}, () => {
      const api = typeof browser !== "undefined" ? browser : chrome;
      api.storage.local.set({[SUPPORT_BUNDLE_TRACKING_KEY]: settings.tracking}).catch(() => {});
      if (patch.tracking === true) {
        this.trackOpen().then(() => { if (this.state.bundle) this.generate(); });
      } else if (patch.tracking === false) {
        const store = storageSession();
        store?.remove(SUPPORT_BUNDLE_TRAIL_KEY).then(() => {
          this.refreshTrail();
          if (this.state.bundle) this.generate();
        }).catch(() => {});
      } else if (this.state.bundle) this.generate();
    });
  }
  async generate() {
    this.setState({loading: true, message: null});
    try {
      const bundle = await collectBundle(this.props, this.state.settings, this.state.notes);
      this.setState({bundle, loading: false});
    } catch (error) {
      const settings = this.state.settings;
      this.setState({bundle: {schemaVersion: SUPPORT_BUNDLE_VERSION,
        generatedAt: new Date().toISOString(),
        ...supportBundleRedactionState(settings),
        sections: Object.fromEntries(Object.keys(LABELS).map(key => [key, {label: LABELS[key], included: true, error: unavailable(error?.message)}]))},
      loading: false});
    }
  }
  currentBundle() {
    if (!this.state.bundle) return null;
    const sections = Object.fromEntries(Object.entries(this.state.bundle.sections).map(([key, value]) =>
      [key, {...value, included: this.state.includes[key] !== false}]));
    if (sections.notes?.data) {
      sections.notes.data = Object.fromEntries(Object.entries(this.state.notes).map(([key, value]) => [key,
        this.state.settings.redact ? finalSafetyScan(value) : value]));
      sections.notes.data.attribution = "Written by the user";
    }
    return {...this.state.bundle, sections};
  }
  exportBundle() {
    return filterSupportBundleSections(this.currentBundle(), this.state.includes);
  }
  reportMarkdown() {
    return formatSupportBundleMarkdown(this.exportBundle());
  }
  async copyMarkdown() {
    const text = this.reportMarkdown();
    try { await navigator.clipboard.writeText(text); this.setState({message: "Report copied."}); } catch { this.setState({message: "Clipboard access failed. Open Preview to select and copy the report."}); }
  }
  downloadFile(content, type, extension) {
    const url = URL.createObjectURL(new Blob([content], {type}));
    const link = document.createElement("a");
    link.href = url;
    link.download = `orglyst-support-${new Date().toISOString().replace(/[:.]/g, "-")}.${extension}`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    this.setState({message: `${extension.toUpperCase()} downloaded.`, downloadOpen: false});
  }
  downloadJson() {
    const bundle = this.exportBundle();
    this.downloadFile(supportBundleJson(bundle, finalSafetyScan), "application/json;charset=utf-8", "json");
  }
  downloadCsv() {
    const bundle = this.exportBundle();
    this.downloadFile(supportBundleCsv(bundle,
      bundle.redactionOptions?.sensitiveTextMasked ? finalSafetyScan : value => value), "text/csv;charset=utf-8", "csv");
  }
  downloadPdf() {
    const markdown = this.reportMarkdown();
    this.downloadFile(buildSupportPdf(markdown), "application/pdf", "pdf");
  }
  clearTrail() {
    const store = storageSession();
    store?.remove(SUPPORT_BUNDLE_TRAIL_KEY).then(() => this.refreshTrail()).catch(() => this.setState({message: "Could not clear the activity trail."}));
  }
  render() {
    const {settings, notes, includes, loading, message, notesOpen, previewOpen} = this.state;
    const preview = this.currentBundle();
    const checkbox = (label, checked, onChange) => h("label", {className: "sfi-support-check"}, h("input", {type: "checkbox", checked, onChange}), label);
    const pageAvailable = isSalesforcePageUrl(this.props.contextUrl || window.location.href);
    const includeOptions = Object.entries(LABELS).filter(([key]) => key !== "page" || pageAvailable);
    return h("div", {className: "sfi-support__body"},
      h("div", {className: "sfi-support__notes-launch"}, h("strong", null, "Reproduction notes"),
        h("button", {type: "button", className: "sfi-open", onClick: () => this.setState({notesOpen: true})}, "Open notepad"),
        h("p", {className: "sfi-muted"}, notes.steps || notes.expected || notes.actual ? "Notes added. Open notepad to review or edit." : "Add steps, expected result, and actual result.")),
      notesOpen ? h("div", {className: "sfi-notepad-backdrop"},
        h("section", {className: "sfi-notepad", role: "dialog", "aria-modal": "true", "aria-labelledby": "sfi-notepad-title"},
          h("div", {className: "sfi-notepad__head"}, h("h3", {id: "sfi-notepad-title"}, "Reproduction notes"),
            h("button", {type: "button", className: "sfi-open", onClick: () => this.setState({notesOpen: false})}, "Done")),
          h("p", {className: "sfi-muted"}, "These notes are written by you and stay in this browser until you copy or download the bundle."),
          [["steps", "Steps to reproduce"], ["expected", "Expected result"], ["actual", "Actual result"]].map(([key, label]) => h("label", {key}, label,
            h("textarea", {autoFocus: key === "steps",
              value: notes[key],
              rows: 5,
              onChange: event => this.setState({notes: {...notes, [key]: event.target.value}})}))))) : null,
      h("div", {className: "sfi-support__settings"},
        h("h4", {className: "sfi-support__settings-title"}, "Privacy and activity"),
        checkbox("Redact emails, phone numbers, and secret-like strings", settings.redact, () => this.updateSettings({redact: !settings.redact})),
        checkbox("Mask record IDs", settings.maskRecordIds, () => this.updateSettings({maskRecordIds: !settings.maskRecordIds})),
        checkbox("Mask org ID", settings.maskOrgId, () => this.updateSettings({maskOrgId: !settings.maskOrgId})),
        checkbox("Mask username", settings.maskUsername, () => this.updateSettings({maskUsername: !settings.maskUsername})),
        checkbox(`Enable local activity trail (${this.state.trailCount}/20)`, settings.tracking, () => this.updateSettings({tracking: !settings.tracking})),
        settings.tracking ? h("button", {type: "button", className: "sfi-open", onClick: () => this.clearTrail()}, "Clear trail") : null,
        this.state.trailError ? h("p", {className: "sfi-unavailable"}, this.state.trailError) : null,
        h("h4", {className: "sfi-support__settings-title"}, "Include in report"),
        includeOptions.map(([key, label]) => checkbox(`Include ${label}`, includes[key] !== false,
          () => this.setState({includes: {...includes, [key]: includes[key] === false}})))),
      h("div", {className: "sfi-support__actions"},
        preview ? h("div", {className: "sfi-support__report-actions"},
          h("button", {type: "button",
            className: "sfi-icon-button",
            onClick: () => this.generate(),
            disabled: loading,
            "aria-label": "Refresh report",
            title: "Refresh report"}, h(Icon, {name: "refresh", size: 14})),
          h("button", {type: "button", className: "sfi-open", onClick: () => this.copyMarkdown(), disabled: loading}, "Copy"),
          h("button", {type: "button", className: "sfi-open", onClick: () => this.setState({previewOpen: true}), disabled: loading}, "Preview"),
          h("div", {className: "sfi-support__download-menu"},
            h("button", {type: "button",
              className: "sfi-open",
              onClick: () => this.setState({downloadOpen: !this.state.downloadOpen}),
              disabled: loading,
              "aria-haspopup": "menu",
              "aria-expanded": this.state.downloadOpen}, "Download"),
            this.state.downloadOpen ? h("div", {className: "sfi-support__download-options", role: "menu", "aria-label": "Download report as"},
              h("button", {type: "button", role: "menuitem", onClick: () => this.downloadCsv()}, "CSV"),
              h("button", {type: "button", role: "menuitem", onClick: () => this.downloadPdf()}, "PDF"),
              h("button", {type: "button", role: "menuitem", onClick: () => this.downloadJson()}, "JSON")) : null))
        : h("button", {type: "button", className: "sfi-open sfi-support__primary", onClick: () => this.generate(), disabled: loading},
          loading ? "Creating report…" : "Create report")),
      previewOpen && preview ? h("div", {className: "sfi-notepad-backdrop", onClick: () => this.setState({previewOpen: false})},
        h("section", {className: "sfi-notepad sfi-report-preview",
          role: "dialog",
          "aria-modal": "true",
          "aria-labelledby": "sfi-report-preview-title",
          onClick: event => event.stopPropagation()},
        h("div", {className: "sfi-notepad__head"}, h("h3", {id: "sfi-report-preview-title"}, "Report preview"),
          h("button", {type: "button", className: "sfi-open", onClick: () => this.setState({previewOpen: false})}, "Close")),
        h("pre", null, this.reportMarkdown()))) : null,
      message ? h("p", {role: "status", className: "sfi-muted"}, message) : null);
  }
}
