
let sfHost;

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  // Perform cookie operations in the background page, because not all foreground pages have access to the cookie API.
  // Firefox does not support incognito split mode, so we use sender.tab.cookieStoreId to select the right cookie store.
  // Chrome does not support sender.tab.cookieStoreId, which means it is undefined, and we end up using the default cookie store according to incognito split mode.
  if (request.message == "getSfHost") {
    const currentDomain = new URL(request.url).hostname;
    // When on a *.visual.force.com page, the session in the cookie does not have API access,
    // so we read the corresponding session from *.salesforce.com page.
    // The first part of the session cookie is the OrgID,
    // which we use as key to support being logged in to multiple orgs at once.
    // http://salesforce.stackexchange.com/questions/23277/different-session-ids-in-different-contexts
    // There is no straight forward way to unambiguously understand if the user authenticated against salesforce.com or cloudforce.com
    // (and thereby the domain of the relevant cookie) cookie domains are therefore tried in sequence.
    chrome.cookies.get({url: request.url, name: "sid", storeId: sender.tab.cookieStoreId}, cookie => {
      if (!cookie || currentDomain.endsWith(".mcas.ms")) { //Domain used by Microsoft Defender for Cloud Apps, where sid exists but cannot be read
        sendResponse(currentDomain);
        return;
      }
      const [orgId] = cookie.value.split("!");
      const orderedDomains = ["salesforce.com", "cloudforce.com", "salesforce.mil", "cloudforce.mil", "sfcrmproducts.cn", "force.com"];

      orderedDomains.forEach(currentDomain => {
        chrome.cookies.getAll({name: "sid", domain: currentDomain, secure: true, storeId: sender.tab.cookieStoreId}, cookies => {

          let sessionCookie = cookies.find(c => c.value.startsWith(orgId + "!") && c.domain != "help.salesforce.com");
          if (sessionCookie) {
            sendResponse(sessionCookie.domain);
          }
        });
      });
    });
    return true; // Tell Chrome that we want to call sendResponse asynchronously.
  }
  if (request.message == "supportBundleNavigation") {
    void recordSupportNavigation(request.url);
    return false;
  }
  if (request.message == "getSession") {
    sfHost = request.sfHost;
    chrome.cookies.get({url: "https://" + request.sfHost, name: "sid", storeId: sender.tab.cookieStoreId}, sessionCookie => {
      if (!sessionCookie) {
        sendResponse(null);
        return;
      }
      let session = {key: sessionCookie.value, hostname: sessionCookie.domain};
      sendResponse(session);
    });
    return true; // Tell Chrome that we want to call sendResponse asynchronously.
  } else if (request.message == "topFrameHasButton") {
    // Asked by a Salesforce page shown inside another one (Lightning shows classic Setup and
    // Visualforce pages in frames): does the page around it already show the Orglyst button?
    if (sender.tab?.id == null || !sender.frameId) {
      sendResponse(false);
      return false;
    }
    chrome.tabs.sendMessage(sender.tab.id, {message: "hasOrglystButton"}, {frameId: 0}, hasButton => {
      void chrome.runtime.lastError; // No Orglyst in the top frame (not a Salesforce page): no answer.
      sendResponse(hasButton === true);
    });
    return true;
  } else if (request.message == "createWindow") {
    const brow = typeof browser === "undefined" ? chrome : browser;
    brow.windows.create({
      url: request.url,
      incognito: request.incognito ?? false
    });
  } else if (request.message == "reloadPage") {
    chrome.tabs.query({active: true, currentWindow: true}, (tabs) => {
      chrome.tabs.reload(tabs[0].id);
    });
  } else if (request.message == "agentSignIn") {
    // The Orglyst Agent's sign-in, in a minimized window. It starts on the org's My Domain, where this
    // browser is already logged in, so Salesforce usually finishes it without a click. Only a Salesforce
    // OAuth authorize page is opened here, never another URL.
    const url = agentAuthorizeUrl(request.url);
    if (!url) {
      sendResponse(null);
      return false;
    }
    const brow = typeof browser === "undefined" ? chrome : browser;
    brow.windows.create({url, type: "popup", state: "minimized", focused: false}, created => {
      if (created?.id != null) agentSignInWindows.add(created.id);
      sendResponse(created?.id ?? null);
    });
    return true;
  } else if (request.message == "agentSignInShow" || request.message == "agentSignInClose") {
    // Only the sign-in windows opened above can be shown (Salesforce needs the user) or closed (done).
    if (!agentSignInWindows.has(request.windowId)) {
      sendResponse(false);
      return false;
    }
    const brow = typeof browser === "undefined" ? chrome : browser;
    const done = () => {
      void chrome.runtime.lastError;
      sendResponse(true);
    };
    if (request.message == "agentSignInShow") {
      brow.windows.update(request.windowId, {state: "normal", focused: true, width: 520, height: 720}, done);
    } else {
      agentSignInWindows.delete(request.windowId);
      brow.windows.remove(request.windowId, done);
    }
    return true;
  }
  return false;
});

const agentSignInWindows = new Set();
const SUPPORT_TRAIL_KEY = "orglyst.supportBundle.trail";
const SUPPORT_TRACKING_KEY = "orglyst.supportBundle.tracking";

async function recordSupportNavigation(value) {
  try {
    const api = typeof browser !== "undefined" ? browser : chrome;
    const tracking = await api.storage.local.get(SUPPORT_TRACKING_KEY);
    if (tracking[SUPPORT_TRACKING_KEY] !== true || !api.storage.session) return;
    const url = new URL(value);
    if (url.protocol !== "https:" || !/(?:^|\.)(?:salesforce\.com|salesforce-setup\.com|salesforce\.mil|force\.com|force\.mil|cloudforce\.com|cloudforce\.mil|visualforce\.com|visualforce\.mil|crmforce\.mil|sfcrmapps\.cn|sfcrmproducts\.cn|salesforce-experience\.com|force\.com\.mcas\.ms)$/.test(url.hostname)) return;
    const path = url.pathname;
    const record = path.match(/^\/lightning\/r\/([A-Za-z][A-Za-z0-9_]*)\/[A-Za-z0-9]{15}(?:[A-Za-z0-9]{3})?(?:\/|$)/);
    const objectApiName = record?.[1] || path.match(/^\/lightning\/o\/([A-Za-z][A-Za-z0-9_]*)\//)?.[1] || null;
    const pageType = /\/lightning\//.test(path) ? (/\/setup\//.test(path) ? "Setup" : "Lightning")
      : (/\/setup\//.test(path) ? "Setup" : "Classic");
    const stored = await api.storage.session.get(SUPPORT_TRAIL_KEY);
    const trail = stored[SUPPORT_TRAIL_KEY] || [];
    const next = [...trail, {at: new Date().toISOString(), type: "page navigation", pageType, objectApiName}].slice(-20);
    await api.storage.session.set({[SUPPORT_TRAIL_KEY]: next});
  } catch {
    // A diagnostic breadcrumb must not interfere with the Salesforce page.
  }
}

const AGENT_LOGIN_HOST = /^(?:login|test)\.salesforce\.(?:com|mil)$|^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9-]+)*\.my\.salesforce\.(?:com|mil)$/;

/** A Salesforce OAuth authorize URL, normalized, or null for anything else. */
function agentAuthorizeUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && url.port === ""
      && AGENT_LOGIN_HOST.test(url.hostname) && url.pathname === "/services/oauth2/authorize" ? url.href : null;
  } catch {
    return null;
  }
}
chrome.action.onClicked.addListener(tab => {
  // Orglyst only reads Salesforce tabs (host permissions), so a tab without a URL is some other
  // site: show how to get started instead of doing nothing.
  if (!tab?.url) {
    chrome.tabs.create({url: chrome.runtime.getURL("welcome.html")});
    return;
  }
  chrome.runtime.sendMessage({
    msg: "shortcut_pressed", sfHost, command: "open-popup"
  });
});
chrome.commands?.onCommand.addListener((command) => {
  if (command.startsWith("link-")){
    let link;
    switch (command){
      case "link-setup":
        link = "/lightning/setup/SetupOneHome/home";
        break;
      case "link-home":
        link = "/";
        break;
      case "link-dev":
        link = "/_ui/common/apex/debug/ApexCSIPage";
        break;
    }
    chrome.tabs.create({
      url: `https://${sfHost}${link}`
    });

  } else if (command.startsWith("open-")){
    chrome.runtime.sendMessage({
      msg: "shortcut_pressed", command, sfHost
    });
  } else {
    chrome.tabs.create({
      url: `chrome-extension://${chrome.i18n.getMessage("@@extension_id")}/${command}.html?host=${sfHost}`
    });
  }
});

chrome.runtime.onInstalled.addListener(async (details) => {
  if (details.reason === "install") {
    chrome.tabs.create({url: chrome.runtime.getURL("welcome.html")});
  } else if (details.reason === "update" && details.previousVersion?.startsWith("2.0")) {
    //TODO delete clearSobjectsListCache after 2.0.1 release, only for upgrade from 2.0.0 to 2.0.1
    await clearSobjectsListCache();
  }
});

async function clearSobjectsListCache() {
  try {
    const storage = (typeof chrome !== "undefined" && chrome.storage) ? chrome.storage : browser.storage;
    if (!storage?.local) return;
    const allData = await storage.local.get(null);
    const keysToRemove = Object.keys(allData || {}).filter(key =>
      key === "cache_sobjectsList"
    );
    if (keysToRemove.length > 0) {
      await storage.local.remove(keysToRemove);
    }
  } catch (e) {
    console.error("Error clearing sobjectsList cache on update:", e);
  }
}

