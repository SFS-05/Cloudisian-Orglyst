import {test, expect} from "./fixtures";
import {TEST_CONSTANTS, injectSessionData, fulfillSuccess, fulfillSoapSuccess} from "./test-helpers";
import {routeMock} from "./test-mock";

test.describe("Flow Intelligence", () => {
  const {mockHost, mockToken, apiVersion, flowDefId, flowId} = TEST_CONSTANTS;
  let toolingQueries;
  let continuationRequests;
  let discoveryRuns;
  let metadataListCalls;
  let metadataReadCalls;
  let userInfoCalls;
  let flowDefinitionViewQueries;
  let aiRequests;
  let mode;
  let definitions;
  let versions;
  let releaseDiscovery;
  let discoveryGate;

  function generatedId(prefix, index) {
    return `${prefix}${String(index + 1).padStart(12, "0")}AAA`;
  }

  function makeFixtures() {
    const named = [
      ["Test Flow", "Test_Flow", "unmanaged", "Active", "AutoLaunchedFlow"],
      ["Add or Modify Service Appointment Attendees", "AddAttnd", "installed", "Active", "Appointments"],
      ["Voice Calls Routed to Basic Queue with Case Creation", "Voice_Calls_Routed_to_Basic_Queue_with_Case_Creation", "installed", "Active", "RoutingFlow"],
      ["Cancel Order", "Cancel_Order", "installed", "Active", "AutoLaunchedFlow"],
      ["Basic Approval Request", "Basic_Approval_Request", "installed", "Active", "Orchestrator"],
      ["Close Case", "Close_Case", "unmanaged", "Active", "AutoLaunchedFlow"],
      ["Change Case Owner to Incident Owner", "Change_Case_Owner_to_Incident_Owner", "unmanaged", "Draft", "AutoLaunchedFlow"],
      ["Chats Routed to Agents and Queues", "Chats_Routed_to_Agents_and_Queues", "installed", "Active", "RoutingFlow"],
      ["Chats Routed to Agents with the Right Skills", "Chats_Routed_to_Agents_with_the_Right_Skills", "installed", "Active", "RoutingFlow"],
      ["Check Flow API Name", "Check_Flow_API_Name", "unmanaged", "Draft", "AutoLaunchedFlow"],
      ["Approvals Workflow: Evaluate Approval Requests", "Approvals_Workflow_Evaluate_Approval_Requests", "installed", "Active", "Orchestrator"],
      ["The default Report Export Policy Flow.", "sfdc_default_ReportExport_Protection_Flow", "unmanaged", "Draft", "TransactionSecurityFlow"],
      ["Punctuation: Flow!", "Punctuation_Flow", "unmanaged", "Obsolete", "Flow"],
      ["Shared Display Label", "Shared_Label_One", "unmanaged", "Active", "Flow"],
      ["Shared Display Label", "Shared_Label_Two", "installedEditable", "Draft", "AutoLaunchedFlow"],
      ["Optional Values Missing", "Optional_Values_Missing", null, "Draft", null]
    ];
    while (named.length < 62) {
      const number = named.length + 1;
      named.push([`Generated Flow ${number}`, `Generated_Flow_${number}`,
        number % 2 ? "installed" : "unmanaged",
        number % 3 === 0 ? "Draft" : (number % 3 === 1 ? "Active" : "Obsolete"),
        number % 2 ? "AutoLaunchedFlow" : "Flow"]);
    }
    named.push(["Late Page Punctuation: Flow!", "Late_Page_Punctuation_Flow", "installed", "Active", "AutoLaunchedFlow"]);

    const fixtureDefinitions = named.map(([label, developerName, manageableState], index) => {
      const definitionId = index === 0 ? flowDefId : generatedId("300", index);
      const versionId = index === 0 ? flowId : generatedId("301", index);
      return {
        Id: definitionId,
        DeveloperName: developerName,
        MasterLabel: label,
        ManageableState: manageableState,
        ActiveVersionId: named[index][3] === "Active" ? versionId : null,
        LatestVersionId: versionId
      };
    });
    const fixtureVersions = named.map(([label, developerName, manageableState, status, processType], index) => ({
      Id: fixtureDefinitions[index].LatestVersionId,
      DefinitionId: fixtureDefinitions[index].Id,
      Definition: {DeveloperName: developerName},
      MasterLabel: label,
      ManageableState: manageableState,
      VersionNumber: (index % 5) + 1,
      Status: status,
      ProcessType: processType
    }));
    return {fixtureDefinitions, fixtureVersions};
  }

  function metadataFor(version) {
    return {
      ...version,
      Metadata: {
        fullName: version.Definition.DeveloperName,
        label: version.MasterLabel,
        processType: version.ProcessType,
        start: {triggerType: "RecordAfterSave", object: "Account", filterFormula: "{!$Record.Name} != null"},
        recordLookups: [{name: "Get_Account",
          label: "Get Account",
          object: "Account",
          connector: {targetReference: "Route_Account"}}],
        decisions: [{name: "Route_Account",
          label: "Route Account",
          rules: [{name: "Matched", label: "Matched", connector: {targetReference: "Update_Account"}}]}],
        recordUpdates: [{name: "Update_Account", object: "Account"}],
        actionCalls: [{name: "Call_Apex", actionType: "apex", actionName: "TestActions.run"}],
        subflows: [{name: "Notify", flowName: "Notify_Flow"}]
      }
    };
  }

  async function fulfillPage(route, records, page, prefix) {
    const pageSize = 24;
    const start = page * pageSize;
    const pageRecords = records.slice(start, start + pageSize);
    const hasMore = start + pageSize < records.length;
    await fulfillSuccess(route, {
      records: pageRecords,
      totalSize: records.length,
      done: !hasMore,
      nextRecordsUrl: hasMore
        ? `/services/data/v${apiVersion}/tooling/query/${prefix}-page-${page + 2}`
        : undefined
    });
  }

  function xmlEscape(value) {
    return String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  }

  async function fulfillMetadataList(route, records) {
    const results = records.map(definition => `
      <met:result>
        <met:id>${definition.Id}</met:id>
        <met:fullName>${xmlEscape(definition.DeveloperName)}</met:fullName>
        ${definition.ManageableState === "installed" ? "<met:namespacePrefix>pkg</met:namespacePrefix>" : ""}
        <met:type>Flow</met:type>
      </met:result>`).join("");
    await fulfillSoapSuccess(route, `
      <soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:met="http://soap.sforce.com/2006/04/metadata">
        <soapenv:Body><met:listMetadataResponse>${results}</met:listMetadataResponse></soapenv:Body>
      </soapenv:Envelope>`);
  }

  async function fulfillMetadataRead(route, definition, version) {
    await fulfillSoapSuccess(route, `
      <soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:met="http://soap.sforce.com/2006/04/metadata">
        <soapenv:Body><met:readMetadataResponse><met:result><met:records>
          <met:fullName>${xmlEscape(definition.DeveloperName)}</met:fullName>
          <met:label>${xmlEscape(definition.MasterLabel)}</met:label>
          <met:processType>${xmlEscape(version.ProcessType)}</met:processType>
          <met:status>${xmlEscape(version.Status)}</met:status>
          <met:start><met:triggerType>RecordAfterSave</met:triggerType><met:object>Account</met:object></met:start>
        </met:records></met:result></met:readMetadataResponse></soapenv:Body>
      </soapenv:Envelope>`);
  }

  async function fulfillUnavailableMetadataRead(route) {
    await fulfillSoapSuccess(route, `
      <soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:met="http://soap.sforce.com/2006/04/metadata">
        <soapenv:Body><met:readMetadataResponse><met:result></met:result></met:readMetadataResponse></soapenv:Body>
      </soapenv:Envelope>`);
  }

  test.beforeEach(async ({context}, testInfo) => {
    toolingQueries = [];
    continuationRequests = [];
    discoveryRuns = 0;
    metadataListCalls = 0;
    metadataReadCalls = 0;
    userInfoCalls = 0;
    flowDefinitionViewQueries = [];
    aiRequests = 0;
    mode = testInfo.title.includes("protected Setup Flow") ? "protected-flow"
      : (testInfo.title.includes("Setup inventory") ? "flow-definition-view"
      : (testInfo.title.includes("user information failure") ? "user-error"
      : (testInfo.title.includes("API failure") ? "retry"
      : (testInfo.title.includes("zero-flow state") ? "empty"
      : (testInfo.title.includes("version-only compatibility") ? "definition-unavailable"
      : (testInfo.title.includes("while loading") ? "loading"
      : (testInfo.title.includes("no searchable records") ? "unsearchable"
      : (testInfo.title.includes("Metadata API expands") ? "metadata" : "primary"))))))));
    ({fixtureDefinitions: definitions, fixtureVersions: versions} = makeFixtures());
    if (mode === "unsearchable") {
      definitions = [{Id: flowDefId,
        DeveloperName: null,
        MasterLabel: null,
        ManageableState: null,
        ActiveVersionId: flowId,
        LatestVersionId: flowId}];
      versions = [{Id: flowId,
        DefinitionId: flowDefId,
        Definition: {},
        MasterLabel: null,
        VersionNumber: 1,
        Status: "Active",
        ProcessType: null}];
    }
    if (mode === "loading") {
      discoveryGate = new Promise(resolve => { releaseDiscovery = resolve; });
    }
    await injectSessionData(context, {host: mockHost, token: mockToken, version: apiVersion});
    await context.route("**/*", async route => {
      const request = route.request();
      const url = request.url();
      if (TEST_CONSTANTS.mockEnabled && url.includes(mockHost)
        && url.includes("/einstein/prompt-templates/ContextualExplain/generations")) {
        aiRequests += 1;
        const body = request.postDataJSON();
        const sentContext = JSON.parse(body.inputParams.valueMap["Input:EvidenceContext"].value);
        const evidenceId = sentContext.verifiedStructuredEvidence.evidence[0].id;
        await fulfillSuccess(route, {
          requestId: "ai-request-1",
          generations: [{text: `<contextualExplain>${JSON.stringify({
            answer: "The selected Flow reads and updates Account using its parsed metadata.",
            confirmed: [{statement: "The Flow references Account.", evidenceIds: [evidenceId]}],
            inferred: [{statement: "The update likely supports the configured routing branch.", basisEvidenceIds: [evidenceId]}],
            unknown: ["Runtime execution frequency is unknown."]
          })}</contextualExplain>`}]
        });
        return;
      }
      if (TEST_CONSTANTS.mockEnabled && url.includes(mockHost) && url.includes("/services/Soap/")) {
        const body = await route.request().postData() || "";
        if (body.includes("getUserInfo")) {
          userInfoCalls += 1;
          if (mode === "user-error") {
            await route.fulfill({
              status: 500,
              contentType: "text/xml",
              body: "<Envelope><Body><Fault><faultcode>SERVER_ERROR</faultcode><faultstring>User profile unavailable</faultstring></Fault></Body></Envelope>"
            });
            return;
          }
        }
      }
      if (TEST_CONSTANTS.mockEnabled && url.includes(mockHost) && url.includes("/query/")
        && !url.includes("/tooling/")) {
        const query = decodeURIComponent((url.split("q=")[1] || "").split("&")[0]);
        if (/FROM FlowDefinitionView\b/i.test(query)) {
          flowDefinitionViewQueries.push(query);
          if (mode === "flow-definition-view" || mode === "protected-flow") {
            const viewRecords = definitions.map(definition => {
              const version = versions.find(item => item.DefinitionId === definition.Id);
              return {
                DurableId: definition.Id,
                ApiName: definition.DeveloperName,
                Label: definition.MasterLabel,
                ProcessType: version?.ProcessType,
                TriggerType: null,
                TriggerObjectOrEventLabel: null,
                NamespacePrefix: definition.ManageableState === "installed" ? "pkg" : null,
                ActiveVersionId: definition.ActiveVersionId,
                LatestVersionId: definition.LatestVersionId,
                VersionNumber: version?.VersionNumber,
                IsActive: Boolean(definition.ActiveVersionId),
                IsTemplate: ["AddAttnd", "Voice_Calls_Routed_to_Basic_Queue_with_Case_Creation"]
                  .includes(definition.DeveloperName),
                ManageableState: definition.ManageableState
              };
            });
            await fulfillSuccess(route, {records: viewRecords, totalSize: viewRecords.length, done: true});
            return;
          }
          await route.fulfill({status: 400,
            contentType: "application/json",
            body: JSON.stringify([{
              errorCode: "INVALID_TYPE", message: "FlowDefinitionView fallback scenario"
            }])});
          return;
        }
      }
      if (TEST_CONSTANTS.mockEnabled && url.includes(mockHost) && url.includes("/services/Soap/m/")) {
        const body = await route.request().postData() || "";
        if (body.includes("listMetadata")) {
          metadataListCalls += 1;
          await fulfillMetadataList(route, mode === "metadata" ? definitions : []);
          return;
        }
        if (body.includes("readMetadata")) {
          metadataReadCalls += 1;
          const definition = definitions.find(item => body.includes(`<fullNames>${item.DeveloperName}</fullNames>`)
            || body.includes(`<fullNames>pkg__${item.DeveloperName}</fullNames>`));
          const version = definition && versions.find(item => item.DefinitionId === definition.Id);
          if (mode === "protected-flow" && definition?.DeveloperName === "AddAttnd") {
            await fulfillUnavailableMetadataRead(route);
          } else if (definition && version) {
            await fulfillMetadataRead(route, definition, version);
          } else {
            await fulfillMetadataList(route, []);
          }
          return;
        }
      }
      if (TEST_CONSTANTS.mockEnabled && url.includes(mockHost) && url.includes("/tooling/query")) {
        const definitionContinuation = url.match(/flow-definitions-page-(\d+)/);
        if (definitionContinuation) {
          continuationRequests.push(url);
          await fulfillPage(route, mode === "empty" ? [] : definitions, Number(definitionContinuation[1]) - 1, "flow-definitions");
          return;
        }
        const versionContinuation = url.match(/flow-versions-page-(\d+)/);
        if (versionContinuation) {
          continuationRequests.push(url);
          await fulfillPage(route, mode === "empty" ? [] : versions, Number(versionContinuation[1]) - 1, "flow-versions");
          return;
        }

        const query = decodeURIComponent((url.split("q=")[1] || "").split("&")[0]);
        const lower = query.toLowerCase();
        toolingQueries.push(query);

        if (lower.includes("from metadatacomponentdependency")) {
          const selectedTestFlow = lower.includes(flowId.toLowerCase());
          const reverse = lower.includes("where refmetadatacomponentid");
          const records = !selectedTestFlow ? [] : (reverse ? [{
            MetadataComponentId: "01p000000000001AAA",
            MetadataComponentName: "FlowCaller",
            MetadataComponentType: "ApexClass",
            RefMetadataComponentId: flowId,
            RefMetadataComponentName: "Test_Flow",
            RefMetadataComponentType: "Flow",
            RefMetadataComponentNamespace: null
          }] : [{
            MetadataComponentId: flowId,
            MetadataComponentName: "Test_Flow",
            MetadataComponentType: "Flow",
            RefMetadataComponentId: "01I000000000001AAA",
            RefMetadataComponentName: "Account",
            RefMetadataComponentType: "CustomObject",
            RefMetadataComponentNamespace: null
          }]);
          await fulfillSuccess(route, {records, totalSize: records.length, done: true});
          return;
        }

        if (lower.includes("from flowdefinitionview")) {
          await route.fulfill({status: 400,
            contentType: "application/json",
            body: JSON.stringify([{
              errorCode: "INVALID_TYPE", message: "FlowDefinitionView is not supported through Tooling API"
            }])});
          return;
        }
        if (/from flowdefinition\b/.test(lower)) {
          discoveryRuns += 1;
          if (mode === "loading") await discoveryGate;
          if (mode === "retry" && discoveryRuns === 1) {
            await route.fulfill({status: 503,
              contentType: "application/json",
              body: JSON.stringify([{
                errorCode: "SERVER_UNAVAILABLE", message: "Temporary Salesforce failure"
              }])});
            return;
          }
          if (mode === "definition-unavailable") {
            await route.fulfill({status: 400,
              contentType: "application/json",
              body: JSON.stringify([{
                errorCode: "INVALID_TYPE", message: "FlowDefinition is unavailable in this compatibility scenario"
              }])});
            return;
          }
          const definitionRecords = mode === "empty" ? [] : (mode === "metadata" ? definitions.slice(0, 1) : definitions);
          await fulfillPage(route, definitionRecords, 0, "flow-definitions");
          return;
        }
        if (/from flow\b/.test(lower) && lower.includes("where id in")) {
          const selected = versions.filter(version => lower.includes(version.Id.toLowerCase()));
          await fulfillSuccess(route, {records: selected, totalSize: selected.length, done: true});
          return;
        }
        if (/from flow\b/.test(lower) && lower.includes("where id =")) {
          const selected = versions.find(version => lower.includes(version.Id.toLowerCase()));
          const protectedSelection = mode === "protected-flow"
            && selected?.Definition?.DeveloperName === "AddAttnd";
          await fulfillSuccess(route, {
            records: selected && !protectedSelection ? [metadataFor(selected)] : [],
            totalSize: selected && !protectedSelection ? 1 : 0,
            done: true
          });
          return;
        }
        if (/from flow\b/.test(lower)) {
          const versionRecords = mode === "empty" ? [] : (mode === "metadata" ? versions.slice(0, 1) : versions);
          await fulfillPage(route, versionRecords, 0, "flow-versions");
          return;
        }
      }
      if (await routeMock(route, mockHost)) return;
      await route.continue();
    });
  });

  async function openPage(page, extensionId, extraParams = "") {
    const pageErrors = [];
    page.on("pageerror", error => pageErrors.push(error.message));
    await page.goto(`chrome-extension://${extensionId}/flow-intelligence.html?host=${mockHost}${extraParams}`);
    await expect(page.getByText("Flow Intelligence", {exact: true})).toBeVisible();
    return pageErrors;
  }

  async function searchAndSelect(page, term, expectedLabel) {
    const search = page.getByPlaceholder("Search flows...");
    await expect(search).toBeEnabled();
    await search.fill(term);
    const option = page.getByRole("option").filter({hasText: expectedLabel}).first();
    await expect(option).toBeVisible();
    await option.click();
    await expect(page.locator("#selected-flow-title")).toHaveText(expectedLabel);
    await expect(page.getByRole("tab", {name: "Overview"})).toHaveAttribute("aria-selected", "true");
    await expect(page.locator("#flow-panel-overview")).toContainText("Data Source");
  }

  async function expectAuthenticatedUserHeader(page) {
    const header = page.locator(".slds-builder-header");
    await expect(header.locator(".slds-badge")).toContainText("MOCK-HOST");
    await expect(header.locator(".slds-avatar__initials")).toHaveText("TU");
    const userControl = header.locator(".sfir-display-popover-trigger");
    await userControl.hover();
    const popover = userControl.locator(".sfir-display-popover-target");
    await expect(popover).toBeVisible();
    await expect(popover).toContainText("Test User");
    await expect(popover).toContainText("test@example.com");
    return {
      initials: await header.locator(".slds-avatar__initials").textContent(),
      identity: await popover.textContent()
    };
  }

  test("matches the REST Explorer authenticated user header without duplicate user queries", async ({page, context, extensionId}) => {
    const pageErrors = await openPage(page, extensionId);
    const flowIdentity = await expectAuthenticatedUserHeader(page);
    expect(userInfoCalls).toBe(1);

    const restPage = await context.newPage();
    const restPageErrors = [];
    restPage.on("pageerror", error => restPageErrors.push(error.message));
    await restPage.goto(`chrome-extension://${extensionId}/rest-explore.html?host=${mockHost}`);
    await expect(restPage.getByText("REST Explorer", {exact: true})).toBeVisible();
    const restIdentity = await expectAuthenticatedUserHeader(restPage);

    expect(restIdentity).toEqual(flowIdentity);
    expect(userInfoCalls).toBe(2);
    expect(pageErrors).toEqual([]);
    expect(restPageErrors).toEqual([]);
    await restPage.close();
  });

  test("keeps Flow Intelligence usable after a user information failure", async ({page, extensionId}) => {
    const pageErrors = await openPage(page, extensionId);
    await expect(page.getByPlaceholder("Search flows...")).toBeEnabled();
    await expect(page.locator(".slds-builder-header .slds-avatar__initials[title='User Error']")).toBeVisible();

    const userControl = page.locator(".slds-builder-header .sfir-display-popover-trigger");
    await userControl.hover();
    const popover = userControl.locator(".sfir-display-popover-target");
    await expect(popover).toBeVisible();
    await expect(popover).toContainText("User information unavailable");
    await expect(popover).not.toContainText("User profile unavailable");
    expect(userInfoCalls).toBe(1);
    expect(pageErrors).toEqual([]);
  });

  test("uses the Setup inventory to find installed and template flows missing from Tooling", async ({page, extensionId}) => {
    const pageErrors = await openPage(page, extensionId, "&debug=1");
    await expect(page.getByText(/63 Flows retrieved/)).toBeVisible();
    const diagnostics = page.locator(".flow-intelligence__diagnostics");
    await expect(diagnostics).toContainText("Selected source: FlowDefinitionView (Salesforce Setup inventory)");
    await expect(diagnostics).toContainText("FlowDefinitionView count63");
    await expect(diagnostics).toContainText("Salesforce-reported FlowDefinitionView total63");
    await expect(diagnostics).toContainText("Setup-visible templates2");
    await expect(diagnostics).toContainText("/services/data/v66.0/query");
    await expect(diagnostics).toContainText("FROM FlowDefinitionView");
    await expect(diagnostics).toContainText("1 FlowDefinitionView pages");

    const search = page.getByPlaceholder("Search flows...");
    await page.getByRole("tab", {name: /Templates/}).click();
    await search.fill("voice calls routed to basic queue with case creation");
    const option = page.getByRole("option").filter({hasText: "Voice Calls Routed to Basic Queue with Case Creation"});
    await expect(option).toBeVisible();
    await expect(option).toContainText("Managed-Installed");
    await expect(option).toContainText("Template");
    await option.click();
    await expect(page.locator("#selected-flow-title")).toHaveText("Voice Calls Routed to Basic Queue with Case Creation");
    await expect(page.locator("#flow-panel-overview")).toContainText("Data Source");

    expect(flowDefinitionViewQueries).toHaveLength(1);
    expect(toolingQueries.some(query => /FROM FlowDefinition\b/.test(query))).toBe(false);
    expect(toolingQueries.some(query => /FROM Flow\b/.test(query) && !/\bWHERE\b/.test(query))).toBe(false);
    expect(metadataListCalls).toBe(0);
    expect(pageErrors).toEqual([]);
  });

  test("keeps a protected Setup Flow usable and avoids a broken Salesforce deep link", async ({page, extensionId}) => {
    const pageErrors = await openPage(page, extensionId);
    const search = page.getByPlaceholder("Search flows...");
    await page.getByRole("tab", {name: /Templates/}).click();
    await search.fill("Add or Modify Service Appointment Attendees");
    const option = page.getByRole("option").filter({hasText: "Add or Modify Service Appointment Attendees"});
    await expect(option).toBeVisible();
    await option.click();
    await expect(page.locator("#selected-flow-title")).toHaveText("Add or Modify Service Appointment Attendees");
    await expect.poll(() => page.locator("body").innerText()).toContain("Inventory-only Flow information.");

    await expect(page.getByText("Inventory-only Flow information.", {exact: false})).toBeVisible();
    await expect(page.locator("#flow-panel-overview")).toContainText("Live Salesforce FlowDefinitionView inventory");
    await expect(page.locator("#flow-panel-overview")).toContainText("Appointments");
    await expect(page.getByRole("heading", {name: "Unable to load Flow definition"})).toHaveCount(0);

    await page.getByRole("tab", {name: "Diagram"}).click();
    await expect(page.locator("#flow-panel-diagram")).toContainText("Flow diagram is unavailable.");
    await page.getByRole("tab", {name: "Tree"}).click();
    await expect(page.locator("#flow-panel-tree")).toContainText("Flow tree is unavailable.");
    await page.getByRole("tab", {name: "Dependencies"}).click();
    await expect(page.locator("#flow-panel-dependencies")).toContainText("did not expose its implementation metadata");
    await page.getByRole("tab", {name: "Risks"}).click();
    await expect(page.locator("#flow-panel-risks")).toContainText("Deterministic findings are unavailable.");
    await expect(page.getByRole("tab", {name: "Source"})).toHaveCount(0);
    await expect(page.getByRole("button", {name: "Explain Flow"})).toBeDisabled();

    const openSetup = page.getByRole("link", {name: "Open Flows Setup"});
    await expect(openSetup).toHaveAttribute("href", `https://${mockHost}/lightning/setup/Flows/home`);
    expect(metadataReadCalls).toBe(1);
    expect(pageErrors).toEqual([]);
  });

  test("loads the production query path, searches, and renders evidence-backed analysis", async ({page, extensionId}) => {
    const pageErrors = await openPage(page, extensionId);
    // The discovery report is a troubleshooting view: only with ?debug=1, never on the normal page.
    await expect(page.locator(".flow-intelligence__freshness")).toBeVisible();
    await expect(page.locator(".flow-intelligence__diagnostics")).toHaveCount(0);
    await searchAndSelect(page, "Test_Flow", "Test Flow");
    await expect(page.getByRole("link", {name: "Open in Salesforce"})).toHaveAttribute("href",
      `https://${mockHost}/lightning/setup/Flows/page?address=%2F${flowDefId}`);
    await expect(page.getByRole("button", {name: "Explain Flow"})).toBeEnabled();
    await page.getByRole("button", {name: "Explain Flow"}).click();
    await expect(page.getByText("Contextual AI Explain", {exact: true})).toBeVisible();
    await expect(page.getByText("Salesforce and deterministic analysis remain the source of truth.", {exact: false})).toBeVisible();
    await page.getByRole("button", {name: "Explain", exact: true}).click();
    await expect(page.getByText("The selected Flow reads and updates Account using its parsed metadata.", {exact: true})).toBeVisible();
    await expect(page.getByRole("heading", {name: "Confirmed"})).toBeVisible();
    await expect(page.getByText("Runtime execution frequency is unknown.", {exact: true})).toBeVisible();
    await expect(page.getByText(/Credentials, cookies, and Salesforce session values are excluded/)).toBeVisible();
    expect(aiRequests).toBe(1);
    await page.getByRole("button", {name: "Close", exact: true}).last().click();
    await expect(page.getByRole("button", {name: "Copy"})).toBeEnabled();
    await expect(page.getByRole("link", {name: "Create Flow in Salesforce"})).toHaveAttribute("href",
      `https://${mockHost}/lightning/setup/Flows/home`);

    await expect(page.getByText("Account", {exact: true}).first()).toBeVisible();
    await page.getByRole("tab", {name: "Diagram"}).click();
    await expect(page.locator(".flow-intelligence__diagram-canvas")).toBeVisible();
    await expect(page.getByText("Fit to view", {exact: true})).toBeVisible();
    await page.locator(".flow-intelligence__diagram-node").filter({hasText: "Get Account"}).click();
    await expect(page.locator(".flow-intelligence__node-inspector")).toContainText("Get Account");
    await page.getByRole("tab", {name: "Tree"}).click();
    await expect(page.locator("#flow-panel-tree")).toContainText("Route Account");
    await page.getByRole("tab", {name: "Dependencies"}).click();
    await expect(page.locator("#flow-panel-dependencies")).toContainText("Selected Flow depends on");
    await expect(page.locator("#flow-panel-dependencies")).toContainText("Salesforce native");
    await expect(page.locator("#flow-panel-dependencies")).toContainText("Account");
    await expect(page.locator("#flow-panel-dependencies")).toContainText("Custom Object");
    await page.locator("#flow-panel-dependencies summary").filter({hasText: "Account"}).first().click();
    await expect(page.locator("#flow-panel-dependencies")).toContainText(
      "The selected Flow Test_Flow references Custom Object Account.");
    await page.getByRole("tab", {name: "Impact"}).click();
    await expect(page.locator("#flow-panel-impact")).toContainText("FlowCaller");
    await page.getByRole("tab", {name: "Risks"}).click();
    await expect(page.getByText("Apex action present", {exact: true})).toBeVisible();
    await page.getByRole("tab", {name: "Report"}).click();
    await expect(page.locator(".flow-intelligence__report-output")).toContainText("FLOW REPORT");
    await expect(page.locator(".flow-intelligence__report-output")).toContainText("FlowCaller");
    await expect(page.getByRole("tab", {name: "Source"})).toHaveCount(0);

    expect(toolingQueries.some(query => /FROM FlowDefinition\b/.test(query) && /MasterLabel/.test(query))).toBe(true);
    expect(toolingQueries.some(query => /FROM Flow\b/.test(query) && !/\bMetadata\b/.test(query))).toBe(true);
    expect(toolingQueries.some(query => /FROM Flow\b/.test(query) && /\bMetadata\b/.test(query))).toBe(true);
    const definitionListQuery = toolingQueries.find(query => /FROM FlowDefinition\b/.test(query) && !/\bWHERE\b/.test(query));
    const versionListQuery = toolingQueries.find(query => /FROM Flow\b/.test(query) && !/\bWHERE\b/.test(query));
    expect(definitionListQuery).not.toMatch(/\b(?:LIMIT|OFFSET)\b/i);
    expect(versionListQuery).not.toMatch(/\b(?:LIMIT|OFFSET)\b/i);
    expect(definitionListQuery).not.toMatch(/ManageableState\s*=|Status\s*=|ProcessType\s*=/i);
    expect(versionListQuery).not.toMatch(/ManageableState\s*=|Status\s*=|ProcessType\s*=/i);
    expect(toolingQueries.some(query => /FlowDefinitionView/i.test(query))).toBe(false);
    expect(pageErrors).toEqual([]);
  });

  test("Access & automation: who can run the flow (profiles, permission sets) and the other automation on its object", async ({page, extensionId}) => {
    // Salesforce's answers for this tab; every other request goes on to the routes above.
    const answers = [
      [/FROM SetupEntityAccess WHERE SetupEntityId = /i, [{ParentId: "0PS000000000001AAA"}, {ParentId: "0PS000000000002AAA"}]],
      [/FROM PermissionSet WHERE Id IN/i, [
        {Id: "0PS000000000001AAA", IsOwnedByProfile: true, ProfileId: "00e000000000001AAA", Profile: {Name: "System Administrator"}, Label: "X00ex"},
        {Id: "0PS000000000002AAA", IsOwnedByProfile: false, Label: "Flow Runners", Name: "Flow_Runners"}]],
      [/FROM FlowDefinitionView WHERE TriggerObjectOrEventLabel = 'Account'/i, [
        {DurableId: flowDefId, ApiName: "Test_Flow", Label: "Test Flow", TriggerType: "RecordAfterSave", IsActive: true},
        {DurableId: "300000000000009AAA", ApiName: "Account_Defaults", Label: "Account Defaults", TriggerType: "RecordBeforeSave", IsActive: false}]],
      [/FROM EntityDefinition WHERE QualifiedApiName = 'Account'/i, [{DurableId: "Account"}]],
      [/FROM ApexTrigger WHERE TableEnumOrId = 'Account'/i, [{Id: "01q000000000001AAA", Name: "AccountTrigger", Status: "Active"}]],
      [/FROM WorkflowRule WHERE TableEnumOrId = 'Account'/i, [{Id: "01Q000000000001AAA", Name: "Account Owner Alert"}]],
      [/FROM ValidationRule WHERE EntityDefinition.QualifiedApiName = 'Account'/i, [{Id: "03d000000000001AAA", ValidationName: "Name_Required", Active: true}]]
    ];
    await page.route(url => url.href.includes(mockHost), async route => {
      const url = route.request().url();
      if (/\/sobjects\/Account\/describe/.test(url)) {
        await fulfillSuccess(route, {name: "Account", label: "Account", fields: []});
        return;
      }
      const query = new URL(url).searchParams.get("q") || "";
      const answer = answers.find(([pattern]) => pattern.test(query));
      if (answer) await fulfillSuccess(route, {records: answer[1], totalSize: answer[1].length, done: true});
      else await route.fallback();
    });
    const pageErrors = await openPage(page, extensionId);
    await searchAndSelect(page, "Test_Flow", "Test Flow");
    await page.getByRole("tab", {name: "Access & automation"}).click();
    const panel = page.locator("#flow-panel-access");
    await expect(panel).toContainText("Who can run this flow");
    await expect(panel).toContainText("It starts by itself (Record After Save)");
    const sources = panel.locator(".flow-intelligence__access-list li");
    await expect(sources).toHaveText([/Permission set\s*Flow Runners/, /Profile\s*System Administrator/]);
    await expect(sources.filter({hasText: "System Administrator"}).getByRole("link", {name: "Open in Setup"}))
      .toHaveAttribute("href", `https://${mockHost}/lightning/setup/EnhancedProfiles/page?address=%2F00e000000000001AAA`);
    await expect(panel).toContainText("Other automation on Account");
    await expect(panel.getByRole("link", {name: "Account Defaults"})).toHaveAttribute("href", `flow-intelligence.html?host=${mockHost}&flowDefId=300000000000009AAA`);
    await expect(panel).toContainText("this flow");
    for (const name of ["AccountTrigger", "Account Owner Alert", "Name_Required"]) await expect(panel).toContainText(name);
    expect(pageErrors).toEqual([]);
  });

  test("shows an honest unavailable state when Salesforce exposes no templates", async ({page, extensionId}) => {
    const pageErrors = await openPage(page, extensionId);
    await page.getByRole("tab", {name: "Templates (0)"}).click();
    await expect(page.getByText("Salesforce did not expose any Flow templates to this authenticated user.")).toBeVisible();
    expect(pageErrors).toEqual([]);
  });

  test("collects three pages and finds a Flow that exists only on the final page", async ({page, extensionId}) => {
    const pageErrors = await openPage(page, extensionId);
    await expect(page.getByText(/63 Flows retrieved/)).toBeVisible();
    await searchAndSelect(page, "late   page punctuation", "Late Page Punctuation: Flow!");

    expect(continuationRequests.filter(url => url.includes("flow-definitions-page")).length).toBe(2);
    expect(continuationRequests.filter(url => url.includes("flow-versions-page")).length).toBe(2);
    expect(pageErrors).toEqual([]);
  });

  test("normalizes case and whitespace and searches both labels and API names", async ({page, extensionId}) => {
    const pageErrors = await openPage(page, extensionId);
    const search = page.getByPlaceholder("Search flows...");
    for (const term of ["Cancel Order", "cancel", "CANCEL", "Order", "   cAnCeL    oRdEr   "]) {
      await search.fill(term);
      await expect(page.getByRole("option").filter({hasText: "Cancel Order"})).toBeVisible();
    }
    await searchAndSelect(page, "Cancel Order", "Cancel Order");
    await searchAndSelect(page, "CHAT", "Chats Routed to Agents and Queues");
    await searchAndSelect(page, "sfdc_default_reportexport_protection_flow", "The default Report Export Policy Flow.");
    expect(pageErrors).toEqual([]);
  });

  test("finds and loads all seven required discovery examples", async ({page, extensionId}) => {
    const pageErrors = await openPage(page, extensionId);
    for (const label of [
      "Cancel Order",
      "Basic Approval Request",
      "Close Case",
      "Change Case Owner to Incident Owner",
      "Chats Routed to Agents and Queues",
      "Chats Routed to Agents with the Right Skills",
      "Check Flow API Name"
    ]) {
      await searchAndSelect(page, label, label);
    }
    expect(pageErrors).toEqual([]);
  });

  test("Metadata API expands one-Flow Tooling discovery and selected metadata loads on demand", async ({page, extensionId}) => {
    const pageErrors = await openPage(page, extensionId, "&debug=1");
    const diagnostics = page.locator(".flow-intelligence__diagnostics");
    await expect(page.getByText(/63 Flows retrieved/)).toBeVisible();
    await expect(diagnostics).toContainText("Selected source: Metadata API");
    await expect(diagnostics).toContainText("FlowDefinition count1");
    await expect(diagnostics).toContainText("Raw Flow version count1");
    await expect(diagnostics).toContainText("Metadata API Flow components63");
    await expect(diagnostics).toContainText("Normalized count63");
    await expect(diagnostics).toContainText("Metadata SOAP status200");
    await expect(diagnostics).toContainText("listMetadata(Flow)");
    expect(metadataListCalls).toBe(1);
    expect(metadataReadCalls).toBe(0);

    const search = page.getByPlaceholder("Search flows...");
    for (const term of ["Cancel Order", "cancel order", "CANCEL", "Order", "Cancel_Order"]) {
      await search.fill(term);
      await expect(page.getByRole("option").filter({hasText: "Cancel Order"})).toBeVisible();
    }
    for (const label of [
      "Cancel Order",
      "Basic Approval Request",
      "Close Case",
      "Change Case Owner to Incident Owner",
      "Chats Routed to Agents and Queues",
      "Chats Routed to Agents with the Right Skills",
      "Check Flow API Name"
    ]) {
      await searchAndSelect(page, label, label);
    }
    expect(metadataReadCalls).toBe(7);
    expect(pageErrors).toEqual([]);
  });

  test("shows managed, unmanaged, draft, inactive, duplicate-label, and unavailable metadata", async ({page, extensionId}) => {
    const pageErrors = await openPage(page, extensionId);
    const search = page.getByPlaceholder("Search flows...");

    await search.fill("Cancel Order");
    await expect(page.getByRole("option").filter({hasText: "Cancel Order"})).toContainText("Package: Managed-Installed");
    await search.fill("Close Case");
    await expect(page.getByRole("option").filter({hasText: "Close Case"})).toContainText("Package: Unmanaged");
    await search.fill("Change Case Owner");
    await expect(page.getByRole("option").filter({hasText: "Change Case Owner"})).toContainText("Draft");
    await search.fill("Punctuation: Flow!");
    await expect(page.getByRole("option").filter({hasText: /^Punctuation: Flow!/})).toContainText("Obsolete");
    await search.fill("Shared Display Label");
    await expect(page.getByRole("option").filter({hasText: "Shared Display Label"})).toHaveCount(2);
    await expect(page.getByRole("option").filter({hasText: "Shared_Label_One"})).toBeVisible();
    await expect(page.getByRole("option").filter({hasText: "Shared_Label_Two"})).toBeVisible();
    await search.fill("Optional Values Missing");
    await expect(page.getByRole("option").filter({hasText: "Optional Values Missing"})).toContainText("Unavailable");
    expect(pageErrors).toEqual([]);
  });

  test("shows a search-specific no-match state", async ({page, extensionId}) => {
    const pageErrors = await openPage(page, extensionId, "&debug=1");
    await page.getByPlaceholder("Search flows...").fill("  Does   Not Exist  ");
    await expect(page.getByText('No Flows match "Does Not Exist".')).toBeVisible();
    const diagnostics = page.locator(".flow-intelligence__diagnostics");
    await expect(diagnostics).toContainText("Normalized querydoes not exist");
    await expect(diagnostics).toContainText("Total matches0");
    await expect(diagnostics).toContainText("Query in Salesforce raw identifiersNO");
    await expect(diagnostics).toContainText("Query normalizedNO");
    await expect(diagnostics).toContainText("Query searchableNO");
    expect(pageErrors).toEqual([]);
  });

  test("keeps discovery diagnostics visible while loading", async ({page, extensionId}) => {
    const pageErrors = await openPage(page, extensionId, "&debug=1");
    try {
      await expect(page.getByText("Loading Flows from Salesforce...", {exact: true}).first()).toBeVisible();
      await expect(page.locator(".flow-intelligence__diagnostics")).toContainText("LOADING");
    } finally {
      releaseDiscovery();
    }
    await expect(page.getByPlaceholder("Search flows...")).toBeEnabled();
    await expect(page.locator(".flow-intelligence__diagnostics")).toContainText("SUCCESS");
    expect(pageErrors).toEqual([]);
  });

  test("reports discovery with no searchable records instead of a search miss", async ({page, extensionId}) => {
    const pageErrors = await openPage(page, extensionId, "&debug=1");
    await page.getByPlaceholder("Search flows...").fill("Cancel Order");
    await expect(page.getByText("Flow discovery returned no searchable records.", {exact: true})).toBeVisible();
    const diagnostics = page.locator(".flow-intelligence__diagnostics");
    await expect(diagnostics).toContainText("Normalized count1");
    await expect(diagnostics).toContainText("Searchable flows0");
    await expect(page.getByText(/No Flows match/)).toHaveCount(0);
    expect(pageErrors).toEqual([]);
  });

  test("shows cache freshness and Refresh Flows performs a new Salesforce discovery", async ({page, extensionId}) => {
    const pageErrors = await openPage(page, extensionId, "&debug=1");
    await expect(page.getByText("Live Salesforce", {exact: true})).toBeVisible();
    await expect(page.getByText(/63 Flows retrieved less than a minute ago/)).toBeVisible();
    const diagnostics = page.locator(".flow-intelligence__diagnostics");
    await expect(diagnostics).toContainText("SUCCESS");
    await expect(diagnostics).toContainText("63 Flows discovered");
    await expect(diagnostics).toContainText("FlowDefinition count63");
    await expect(diagnostics).toContainText("Salesforce-reported FlowDefinition total63");
    await expect(diagnostics).toContainText("Raw Flow version count63");
    await expect(diagnostics).toContainText("Salesforce-reported Flow total63");
    await expect(diagnostics).toContainText("Normalized count63");
    await expect(diagnostics).toContainText("Cached count63");
    await expect(diagnostics).toContainText("Searchable flows63");
    await expect(diagnostics).toContainText("3 definition / 3 version pages");
    await expect(diagnostics).toContainText("HTTP status200");
    await expect(diagnostics).toContainText("Error stateNone");
    await expect(diagnostics.locator(".flow-intelligence__diagnostic-grid span")
      .filter({hasText: "Last refresh timestamp"}).locator("strong")).not.toHaveText("Unavailable");
    await expect(diagnostics).toContainText("Discovery duration");
    await expect(diagnostics).toContainText("FROM FlowDefinition");
    await expect(diagnostics).toContainText("FROM Flow");
    await expect(diagnostics).toContainText("sfConn.rest GET; API mode=normal");
    await expect(diagnostics).toContainText("list limit=none");
    await expect(diagnostics).toContainText("page 1: 24 records, Salesforce total=63, done=NO, next=YES, HTTP 200");
    await expect(diagnostics).toContainText("page 3: 15 records, Salesforce total=63, done=YES, next=NO, HTTP 200");
    await page.getByPlaceholder("Search flows...").fill("Cancel Order");
    await expect(diagnostics).toContainText("Normalized querycancel order");
    await expect(diagnostics).toContainText("Label matches1");
    await expect(diagnostics).toContainText("API-name matches1");
    await expect(diagnostics).toContainText("Total matches1");
    await expect(diagnostics).toContainText("Query in Salesforce raw identifiersYES");
    await expect(diagnostics).toContainText("Query normalizedYES");
    await expect(diagnostics).toContainText("Query searchableYES");
    await expect(diagnostics).toContainText("Label: Cancel Order");
    await expect(diagnostics).toContainText("API: Cancel_Order");
    expect(discoveryRuns).toBe(1);
    await page.getByRole("button", {name: "Refresh Flows"}).click();
    await expect.poll(() => discoveryRuns).toBe(2);
    await expect(page.getByText("Live Salesforce", {exact: true})).toBeVisible();
    expect(pageErrors).toEqual([]);
  });

  test("shows an API failure state and retries the complete Flow discovery", async ({page, extensionId}) => {
    const pageErrors = await openPage(page, extensionId, "&debug=1");
    await expect(page.getByRole("heading", {name: "Unable to load Flows from Salesforce."})).toBeVisible();
    const diagnostics = page.locator(".flow-intelligence__diagnostics");
    await expect(diagnostics).toContainText("ERROR");
    await expect(diagnostics).toContainText("Salesforce Flow discovery failed");
    await expect(diagnostics).toContainText("HTTP status503");
    await expect(diagnostics).toContainText(/Salesforce request duration\d+ ms/);
    await expect(diagnostics).toContainText("serverError");
    await page.getByRole("button", {name: "Retry"}).click();
    await expect(page.getByPlaceholder("Search flows...")).toBeEnabled();
    expect(discoveryRuns).toBe(2);
    expect(pageErrors).toEqual([]);
  });

  test("renders the distinct zero-flow state", async ({page, extensionId}) => {
    const pageErrors = await openPage(page, extensionId, "&debug=1");
    await expect(page.getByText("No Flows are available to this user.", {exact: true}).first()).toBeVisible();
    await expect(page.getByPlaceholder("Search flows...")).toBeEnabled();
    const diagnostics = page.locator(".flow-intelligence__diagnostics");
    await expect(diagnostics).toContainText("EMPTY");
    await expect(diagnostics).toContainText("Salesforce returned 0 accessible Flows");
    await expect(diagnostics).toContainText("FlowDefinition count0");
    await expect(diagnostics).toContainText("Normalized count0");
    await page.getByPlaceholder("Search flows...").fill("Cancel Order");
    await expect(page.getByText(/No Flows match/)).toHaveCount(0);
    expect(pageErrors).toEqual([]);
  });

  test("keeps a version-only compatibility fallback without FlowDefinitionView", async ({page, extensionId}) => {
    const pageErrors = await openPage(page, extensionId);
    await searchAndSelect(page, "Cancel Order", "Cancel Order");
    expect(toolingQueries.some(query => /FROM FlowDefinition\b/.test(query))).toBe(true);
    expect(toolingQueries.some(query => /FROM Flow\b/.test(query))).toBe(true);
    expect(toolingQueries.some(query => /FlowDefinitionView/i.test(query))).toBe(false);
    expect(pageErrors).toEqual([]);
  });

  test("auto-loads the active version requested by a direct URL", async ({page, extensionId}) => {
    const pageErrors = await openPage(page, extensionId,
      `&flowDefId=${encodeURIComponent(flowDefId)}&flowId=${encodeURIComponent(flowId)}`);
    await expect(page.locator("#selected-flow-title")).toHaveText("Test Flow");
    await expect(page.locator("#flow-panel-overview")).toContainText("Data Source");
    expect(toolingQueries.some(query => /FROM Flow\b/.test(query) && /\bMetadata\b/.test(query) && query.includes(flowId))).toBe(true);
    expect(pageErrors).toEqual([]);
  });
});
