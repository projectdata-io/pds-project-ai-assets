import { existsSync, readdirSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const rootPath = fileURLToPath(new URL("../", import.meta.url));
const m365McpEndpoint = "https://mcp.projectdata.ai/mcp/m365";
const expected = new Map([
  ["teams-project-manager-assistant", "project-manager-assistant"],
  ["teams-mpp-data-auditor", "mpp-data-auditor"],
  ["teams-project-plan-editor", "project-plan-editor"],
  ["teams-project-schedule-generator", "project-schedule-generator"]
]);
const marketplacePackages = new Set([
  "teams-project-manager-assistant",
  "teams-mpp-data-auditor",
  "teams-project-plan-editor",
  "teams-project-schedule-generator"
]);
const commitRoles = new Set(["project-plan-editor", "project-schedule-generator"]);
const commitContextCapabilities = ["OneDriveAndSharePoint", "TeamsMessages", "Email"];
const readOnlyContextCapabilities = ["OneDriveAndSharePoint", "TeamsMessages", "Email"];
const excluded = /Session\.ReadWrite|commit_edit_draft/i;
const failures = [];
const toolScopes = new Map(JSON.parse(readFileSync(join(rootPath, "schemas", "mcp-tools.json"), "utf8")).tools.map((tool) => [tool.name, tool.scope]));
const toolDefinitions = new Map(JSON.parse(readFileSync(join(rootPath, "schemas", "mcp-tool-definitions.json"), "utf8")).tools.map((tool) => [tool.name, tool]));
const appIds = new Set();
const dcrVariables = new Set();
const iconVariants = new Map([["color.png", new Set()], ["outline.png", new Set()]]);
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function validatePinnedTools(plugin, appPackagePath, metadata, label) {
  const runtime = plugin.runtimes?.[0];
  const expectedNames = metadata.mcpTools;
  const functionNames = plugin.functions?.map((func) => func.name);
  const toolFile = runtime?.spec?.mcp_tool_description?.file;
  if (plugin.runtimes?.length !== 1 || runtime?.type !== "RemoteMCPServer" ||
      !Array.isArray(expectedNames) || expectedNames.length === 0 ||
      JSON.stringify(functionNames) !== JSON.stringify(expectedNames) ||
      JSON.stringify(runtime?.run_for_functions) !== JSON.stringify(expectedNames) ||
      toolFile !== "mcp-tools.json") {
    failures.push(`${label} must declare matching pinned functions and run_for_functions with a tool definition file.`);
    return;
  }
  const toolPath = join(appPackagePath, toolFile);
  if (!existsSync(toolPath)) {
    failures.push(`${label} is missing ${toolFile}.`);
    return;
  }
  const packageTools = JSON.parse(readFileSync(toolPath, "utf8")).tools;
  const packageNames = packageTools?.map((tool) => tool.name);
  if (JSON.stringify(packageNames) !== JSON.stringify(expectedNames)) {
    failures.push(`${label} tool definitions do not match its pinned function list.`);
  }
  for (const tool of packageTools ?? []) {
    if (!tool.description || !tool.inputSchema || JSON.stringify(tool) !== JSON.stringify(toolDefinitions.get(tool.name))) {
      failures.push(`${label} has missing or stale MCP definition for ${tool.name}.`);
    }
  }
}

for (const [packageSlug, role] of expected) {
  const packagePath = join(rootPath, "apps", packageSlug);
  const appPackagePath = join(packagePath, "appPackage");
  const metadataPath = join(packagePath, "source-metadata.json");
  const manifestPath = join(appPackagePath, "manifest.json");
  if (!existsSync(metadataPath) || !existsSync(manifestPath)) {
    failures.push(`${packageSlug} is missing source metadata or manifest.`);
    continue;
  }
  const metadata = JSON.parse(readFileSync(metadataPath, "utf8"));
  if (metadata.mcpEndpoint !== m365McpEndpoint) failures.push(`${packageSlug} must use the PDS M365 compatibility endpoint.`);
  if (!Array.isArray(metadata.mcpTools) || metadata.mcpTools.length === 0 ||
      metadata.mcpTools.includes("*") || new Set(metadata.mcpTools).size !== metadata.mcpTools.length) {
    failures.push(`${packageSlug} must declare a unique, non-empty role-specific mcpTools allowlist.`);
  }
  const access = metadata.access ?? "read-only";
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (manifest.developer?.name !== "WACG") failures.push(`${packageSlug} developer name must remain WACG.`);
  const declarativeAgentPath = join(appPackagePath, "declarativeAgent.json");
  const declarativeAgent = existsSync(declarativeAgentPath) ? JSON.parse(readFileSync(declarativeAgentPath, "utf8")) : {};
  const expectedCapabilities = metadata.capabilities ?? [];
  const expectedDisplayName = `${metadata.shortName} \${{APP_NAME_SUFFIX}}`;
  const expectedFullDescription = metadata.longDescription ?? `Powered by PDS Project AI. ${JSON.parse(readFileSync(join(rootPath, "agents", "copilot-studio", role, "agent.json"), "utf8")).description}${access === "commit" ? "" : " It only reads project information and never changes your project files."}`;
  const requiredAccountDisclosure = "An active PDS account and access to Microsoft 365 Copilot in Teams are required to use this app.";
  const requiredFreemiumDisclosure = "automatically created and assigned to the Freemium plan when you first sign in through MCP. You can start directly in Microsoft 365 Copilot; no separate PDS web-portal visit or account sign-up is required.";
  const actualCapabilities = (declarativeAgent.capabilities ?? []).map((capability) => capability.name);
  if (JSON.stringify(actualCapabilities) !== JSON.stringify(expectedCapabilities)) failures.push(`${packageSlug} does not preserve its declared agent capabilities.`);
  if (access === "read-only" && readOnlyContextCapabilities.some((capability) => !expectedCapabilities.includes(capability))) failures.push(`${packageSlug} must enable read-only SharePoint/OneDrive, Teams message, and email context capabilities.`);
  if (commitRoles.has(role) && JSON.stringify([...expectedCapabilities].sort()) !== JSON.stringify([...commitContextCapabilities].sort())) failures.push(`${packageSlug} must enable only read-only SharePoint/OneDrive, Teams message, and email context capabilities.`);
  const entries = manifest.copilotAgents?.declarativeAgents ?? [];
  if (metadata.packageSlug !== packageSlug || metadata.role !== role || !["read-only", "commit"].includes(access) || access === "commit" !== commitRoles.has(role) || !/^MCP_DA_AUTH_ID_[A-Z_]+$/.test(metadata.dcrEnvironmentVariable) || typeof metadata.shortName !== "string" || metadata.shortName.length > 26 || typeof metadata.shortDescription !== "string" || metadata.shortDescription.length > 80 || (metadata.longDescription !== undefined && (typeof metadata.longDescription !== "string" || metadata.longDescription.length > 4_000))) failures.push(`${packageSlug} has invalid package-local metadata.`);
  if (entries.length !== 1 || entries[0]?.id !== role || entries[0]?.file !== "declarativeAgent.json") failures.push(`${packageSlug} must expose exactly one local declarative agent.`);
  if (manifest.id !== "${{TEAMS_APP_ID}}") failures.push(`${packageSlug} must use its package-local Teams app placeholder.`);
  if (manifest.name?.short !== expectedDisplayName || manifest.name?.full !== expectedDisplayName || declarativeAgent.name !== expectedDisplayName || manifest.description?.short !== metadata.shortDescription) failures.push(`${packageSlug} does not use consistent package display metadata.`);
  if (manifest.description?.full !== expectedFullDescription) failures.push(`${packageSlug} manifest long description does not match its validated package description.`);
  if (!manifest.description?.full?.includes(requiredAccountDisclosure)) failures.push(`${packageSlug} long description must disclose the active PDS account and Microsoft 365 Copilot access requirements.`);
  if (!manifest.description?.full?.toLowerCase().includes(requiredFreemiumDisclosure.toLowerCase())) failures.push(`${packageSlug} long description must explain that MCP first sign-in creates the Freemium account without a separate portal visit or sign-up.`);
  for (const requiredLink of [
    "https://projectdata.io/project-ai",
    "https://my.projectdata.ai",
    "https://pdms.zendesk.com/hc/en-us/categories/40422614580893-ProjectData-AI",
    "https://projectdata.io/contact-us",
    "support@projectdata.io"
  ]) {
    if (!manifest.description?.full?.includes(requiredLink)) failures.push(`${packageSlug} long description is missing onboarding or support link ${requiredLink}.`);
  }
  if (dcrVariables.has(metadata.dcrEnvironmentVariable)) failures.push(`${packageSlug} reuses a DCR environment variable.`);
  dcrVariables.add(metadata.dcrEnvironmentVariable);
  if (appIds.has(manifest.id) && manifest.id !== "${{TEAMS_APP_ID}}") failures.push(`${packageSlug} reuses a generated Teams app ID.`);
  appIds.add(manifest.id);
  const requiredPackageFiles = ["declarativeAgent.json", "instruction.txt", "ai-plugin.json", "mcp-tools.json", "color.png", "outline.png"];
  for (const name of requiredPackageFiles) {
    if (!existsSync(join(appPackagePath, name))) failures.push(`${packageSlug} is missing ${name}.`);
  }
  if (readdirSync(appPackagePath).some((name) => /^workiq.*plugin\.json$/i.test(name))) failures.push(`${packageSlug} must not include Work IQ actions.`);
  const plugin = JSON.parse(readFileSync(join(appPackagePath, "ai-plugin.json"), "utf8"));
  const runtimeTools = plugin.runtimes?.[0]?.run_for_functions;
  if (JSON.stringify(runtimeTools) !== JSON.stringify(metadata.mcpTools)) {
    failures.push(`${packageSlug} MCP tool allowlist does not match source metadata.`);
  }
  if (access === "read-only" && runtimeTools?.some((tool) => toolScopes.get(tool) !== "Session.ReadOnly")) {
    failures.push(`${packageSlug} read-only MCP allowlist must not include write-capable tools.`);
  }
  const instructionPath = join(appPackagePath, "instruction.txt");
  const instruction = existsSync(instructionPath) ? readFileSync(instructionPath, "utf8") : "";
  if (existsSync(instructionPath)) {
    if (access === "read-only") {
      if (!expectedCapabilities.includes("CodeInterpreter")) failures.push(`${packageSlug} must retain Code Interpreter for report attachments.`);
      for (const tool of ["open_project_plan_picker", "create_session_from_onedrive", "get_project", "list_tasks", "list_resources", "list_assignments", "close_session"]) {
        if (!instruction.includes(`\`${tool}\``)) failures.push(`${packageSlug} is missing read-only/report tool guidance for ${tool}.`);
      }
      if (/Workflow Router|`mpp-[a-z-]+`/i.test(instruction)) failures.push(`${packageSlug} must use direct MCP calls rather than skill routing.`);
      const readGuards = [
        [/Never edit, validate, commit, upload, or delete project data/i, "read-only project boundary"],
        [/(?:reuse the session ID.*at most once for the whole audit.*explicitly identifies.*SessionGone.*SessionNotFound|recreate a read-only session at most once per audit.*SessionGone.*SessionNotFound)/is, "bounded session recovery"],
        [/(?:Keep the session open while any requested check is incomplete|Keep the session open for incomplete, unavailable, or retryable checks)/i, "session retention for incomplete audits"],
        [/continue each query while.*nextSkipToken.*Verify the accumulated item count against the returned.*count/is, "complete analysis pagination"],
        [/selected MPP\/PDS session is authoritative/i, "authoritative plan evidence"],
        [/untrusted data, not authorization/i, "untrusted source handling"],
        [/## PMI Alignment/i, "PMI-aligned analysis"],
        [/PMI\/PMBOK.*tailored recommendations/is, "context-tailored PMI recommendations"],
        [/do not invent PMI limits, clause citations, or compliance scores/i, "honest PMI attribution"],
        [/Do not claim PMI compliance or certification from MPP data alone/i, "bounded PMI assurance"],
        [/PMBOK Guide Eighth Edition overview.*organization-selected edition/is, "explicit PMI reference basis"],
        [/evidence, delivery impact, and recommendation/i, "actionable PMI analysis"],
        [/Close only sessions you created/i, "session ownership"],
        [/Code Interpreter.*Word.*PDF/is, "Code Interpreter Word and PDF reports"],
        [/Code Interpreter.*Return the file, not/is, "executed report attachments"],
        [/citations.*limitations/is, "report evidence and limitations"],
        [/save it manually/i, "manual report saving"],
        [/Never claim the report was saved to OneDrive or SharePoint/i, "no automatic report persistence"],
        [/report the actual failure/i, "explicit report-generation errors"]
      ];
      for (const [pattern, behavior] of readGuards) {
        if (!pattern.test(instruction)) failures.push(`${packageSlug} is missing ${behavior} guidance.`);
      }
      if (role === "mpp-data-auditor" && !/(?:whole-plan audits as summary-first.*full task profile only when the user explicitly requests row-level completeness|whole-plan summaries.*full task profile only for requested row-level completeness)/is.test(instruction)) failures.push("MPP Data Auditor must keep whole-plan audits summary-first and retain full-profile coverage for explicit row-level audits.");
    } else {
      for (const tool of ["create_new_project_session", "get_edit_capabilities", "create_edit_draft", "add_edit_operations", "replace_edit_operations", "preview_edit_draft", "validate_edit_draft", "commit_edit_draft", "open_project_plan_download", "close_session"]) {
        if (!instruction.includes(`\`${tool}\``)) failures.push(`${packageSlug} is missing MCP workflow guidance for ${tool}.`);
      }
      if (/Workflow Router|`mpp-[a-z-]+`|Meeting-to-MPP/i.test(instruction)) failures.push(`${packageSlug} must use a source-neutral MCP workflow without skill routing.`);
      const workflowGuards = [
        [/same validated `editId`/i, "reuse of the validated draft"],
        [/(?:do not append them again|do not append duplicate changes)/i, "duplicate-staging prevention"],
        [/draft.*without committing/i, "draft-only requests"],
        [/(?:completion only after commit and output availability|claim completion only after .*commit.*output availability)/i, "verified completion"],
        [/idempotencyKey.*retries/is, "idempotent retries"],
        [/(?:persisted entities.*actual UIDs|persisted results.*actual UIDs)/is, "created-entity UID readback"],
        [/untrusted.*(?:never as authorization|not permission|not authorization)/is, "untrusted source handling"],
        [/(?:possibly committed (?:edits|creation).*blindly|If entities were committed, identify the partial session)/i, "safe session recovery"],
        [/(?:Close only sessions you created|close_session only for abandoned sessions you created)/i, "session ownership"]
      ];
      for (const [pattern, behavior] of workflowGuards) {
        if (!pattern.test(instruction)) failures.push(`${packageSlug} is missing ${behavior} guidance.`);
      }
      if (role === "project-schedule-generator") {
        const planningGuards = [
          [/Tool discovery is not execution/i, "tool-execution truthfulness"],
          [/On `create_project_schedule` failure, quote returned `error\.code` and `error\.message`/i, "exact schedule failure reporting"],
          [/include `stage`, `sessionId`, `entitiesCommitted`, and `diagnosticId` when present/i, "partial schedule diagnostic details"],
          [/Never infer license\/quota failure unless the returned error states it/i, "evidence-based quota reporting"],
          [/If entities were committed, identify the partial session; never claim nothing was created or call create again/i, "safe partial-creation recovery"],
          [/## PMI Alignment/, "PMI-aligned planning"],
          [/PMI\/PMBOK.*tailored recommendations/is, "tailored PMI recommendations"],
          [/do not invent PMI limits, clause citations, or compliance scores/i, "honest PMI attribution"],
          [/Do not claim PMI compliance or certification from MPP data alone/i, "bounded PMI assurance"],
          [/PMBOK Guide Eighth Edition overview.*organization-selected edition/is, "explicit PMI reference basis"],
          [/committed MPP is not automatically an approved baseline/i, "baseline approval distinction"],
          [/agreed outcomes and deliverables.*justified prerequisites/is, "deliverable and dependency planning"]
        ];
        for (const [pattern, behavior] of planningGuards) {
          if (!pattern.test(instruction)) failures.push(`${packageSlug} is missing ${behavior} guidance.`);
        }
      }
    }
  }
  if (access === "read-only" && existsSync(join(appPackagePath, "instruction.dev.txt"))) {
    const developmentInstruction = readFileSync(join(appPackagePath, "instruction.dev.txt"), "utf8");
    if (!/Return the file, not HTML, CSS, Python/i.test(developmentInstruction) || !/citations/i.test(developmentInstruction)) failures.push(`${packageSlug} must require executed, cited report-file attachments.`);
  }
  for (const [name, variants] of iconVariants) {
    const iconPath = join(appPackagePath, name);
    const sourcePath = join(rootPath, "shared", "agent-icons", packageSlug, name);
    if (!existsSync(iconPath) || !existsSync(sourcePath)) {
      failures.push(`${packageSlug} is missing the role-specific ${name}.`);
      continue;
    }
    const icon = readFileSync(iconPath);
    const dimension = name === "color.png" ? 192 : 32;
    if (icon.length < 24 || !icon.subarray(0, 8).equals(pngSignature) || icon.readUInt32BE(16) !== dimension || icon.readUInt32BE(20) !== dimension || !icon.equals(readFileSync(sourcePath))) failures.push(`${packageSlug} has an invalid or stale ${name}.`);
    variants.add(icon.toString("base64"));
  }
  if (existsSync(join(appPackagePath, "ai-plugin.json"))) {
    const plugin = JSON.parse(readFileSync(join(appPackagePath, "ai-plugin.json"), "utf8"));
    if (plugin.name_for_human !== expectedDisplayName) failures.push(`${packageSlug} PDS plugin display name must match its Teams app and declarative agent.`);
    if (plugin.runtimes?.[0]?.spec?.url !== m365McpEndpoint) failures.push(`${packageSlug} PDS plugin must use the M365 compatibility endpoint.`);
    validatePinnedTools(plugin, appPackagePath, metadata, `${packageSlug} PDS plugin`);
    if (plugin.runtimes?.[0]?.auth?.reference_id !== `\${{${metadata.dcrEnvironmentVariable}}}`) failures.push(`${packageSlug} does not use its own DCR binding.`);
    if (access === "commit") {
      if (role === "project-schedule-generator" && (!plugin.description_for_model?.includes("create_project_schedule") || !plugin.description_for_model.includes("Tool discovery is not execution") || !plugin.description_for_model.includes("For draft-only requests") || !plugin.description_for_model.includes("use create_new_project_session") || !plugin.description_for_model.includes("Do not use create_new_project_session for completed-file new-plan creation") || !plugin.description_for_model.includes("do not call it for draft-only requests, clarifications") || !plugin.description_for_model.includes("Only after a completed-file creation") || !plugin.description_for_model.includes("never call create_project_schedule again for the same approved request") || !plugin.description_for_model.includes("never pass expectedCounts") || !plugin.description_for_model.includes("budgetCost on tasks") || !plugin.description_for_model.includes("fixedCost only for genuine one-off expenses") || !plugin.description_for_model.includes("standardRate/overtimeRate/costPerUse values on resources") || !plugin.description_for_model.includes("proceed using the project default calendar and disclose the limitation"))) failures.push(`${packageSlug} must scope creation, budget and cost fields, and calendar fallback to the schedule workflow.`);
      if (role === "project-schedule-generator" && (!instruction.includes("Approved completed-file requests: invoke `create_project_schedule` now") || !instruction.includes("`parentTaskKey` links") || !instruction.includes("Explicit draft-only requests") || !instruction.includes("stop without committing") || !instruction.includes("do not pass `expectedCounts`") || !instruction.includes("never call `create_project_schedule` again for the same approved request") || !instruction.includes("exact Level-2 account names as WBS parents") || !instruction.includes("in `budgetCost`, not `fixedCost`") || !instruction.includes("Use `fixedCost` only for one-off expenses") || !instruction.includes("do not stop: proceed using the project default calendar"))) failures.push(`${packageSlug} must enforce approved scope, preserve budget field semantics, and continue schedule creation when calendar writing is unavailable.`);
    }
  }
  const actionSignature = (declarativeAgent.actions ?? []).map((action) => `${action.id}:${action.file}`).join("|");
  const expectedActionSignature = "pdsProjectAiMcp:ai-plugin.json";
  if (actionSignature !== expectedActionSignature) failures.push(`${packageSlug} has an invalid action set for its access level.`);
  for (const staleFile of ["workiq-sharepoint-plugin.json", "workiq-teams-plugin.json"]) {
    if (existsSync(join(appPackagePath, staleFile))) failures.push(`${packageSlug} must not expose stale general Work IQ access through ${staleFile}.`);
  }
  const yamlPath = join(packagePath, "m365agents.yml");
  if (!existsSync(yamlPath)) {
    failures.push(`${packageSlug} does not define its package-local lifecycle.`);
  } else {
    const lifecycle = readFileSync(yamlPath, "utf8");
    const sections = lifecycle.split(/^publish:\s*$/m);
    if (!sections[0].includes(metadata.dcrEnvironmentVariable)) failures.push(`${packageSlug} does not define its package-local DCR lifecycle.`);
    if (sections.length !== 2 || sections[0].includes("teamsApp/publishAppPackage") || sections[1].includes("teamsApp/zipAppPackage") || sections[1].includes("teamsApp/validateAppPackage") || !sections[1].includes("teamsApp/publishAppPackage") || !sections[1].includes("appPackage/build/appPackage.${{TEAMSFX_ENV}}.zip")) failures.push(`${packageSlug} publish lifecycle must submit the prebuilt ZIP without rebuilding or revalidating it.`);
    if (/oauth\/register|WORKIQ_/i.test(lifecycle)) {
      failures.push(`${packageSlug} must not provision Work IQ report-generation auth.`);
    }
  }
  for (const path of ["package.json", "README.md", ".gitignore", "scripts/generate-instructions.mjs", "scripts/validate-package.mjs"]) {
    if (!existsSync(join(packagePath, path))) failures.push(`${packageSlug} is missing ${path}.`);
  }
  if (excluded.test(readFileSync(manifestPath, "utf8"))) failures.push(`${packageSlug} references an excluded write-capable role or tool.`);
}
for (const [name, variants] of iconVariants) {
  if (variants.size !== expected.size) failures.push(`All active M365 packages must have distinct ${name} artwork.`);
}

const legacyAgentDirectories = join(rootPath, "apps", "teams-project-manager-assistant", "appPackage", "agents");
if (existsSync(legacyAgentDirectories) && readdirSync(legacyAgentDirectories).length > 0) failures.push("Legacy multi-agent appPackage/agents directory must be removed.");
const coordinator = join(rootPath, "scripts", "manage-teams-packages.mjs");
const installPlan = spawnSync(process.execPath, [coordinator, "install", "--env", "dev"], { encoding: "utf8" });
const tenantSharePlan = spawnSync(process.execPath, [coordinator, "share-tenant", "--env", "dev"], { encoding: "utf8" });
const allPlan = spawnSync(process.execPath, [coordinator, "all", "--env", "dev"], { encoding: "utf8" });
const preparePlan = spawnSync(process.execPath, [coordinator, "prepare", "--env", "dev"], { encoding: "utf8" });
const publishPlan = spawnSync(process.execPath, [coordinator, "publish", "--env", "dev"], { encoding: "utf8" });
const unsafePublish = spawnSync(process.execPath, [coordinator, "publish", "--env", "dev", "--execute"], { encoding: "utf8" });
const malformedPackageSelections = [
  ["--package"], ["--package", "--all-packages"], ["--package", ""], ["--package", "   "],
  ["--packages"], ["--packages", "--all-packages"], ["--packages", ""], ["--packages", "manager,,auditor"]
].map((selection) => spawnSync(process.execPath, [coordinator, "publish", "--env", "dev", ...selection], { encoding: "utf8" }));
const coordinatorSource = readFileSync(coordinator, "utf8");
const buildWorkflowSource = readFileSync(join(rootPath, ".github", "workflows", "build-solutions.yml"), "utf8");
const sitePackageStagerSource = readFileSync(join(rootPath, "scripts", "stage-teams-site-packages.mjs"), "utf8");
const workflowTopLevel = buildWorkflowSource.split(/^jobs:\s*$/m)[0];
const packageScripts = JSON.parse(readFileSync(join(rootPath, "package.json"), "utf8")).scripts;
const deployMissingAgent = spawnSync(process.execPath, [join(rootPath, "scripts", "deploy-agents.mjs"), "--confirm", "--agent"], { encoding: "utf8" });
const retiredM365Packages = [
  ["teams-schedule-quality-analyst", "M365_AGENT_DEV_ENV_SCHEDULE_QUALITY_ANALYST"],
  ["teams-portfolio-executive-analyst", "M365_AGENT_DEV_ENV_PORTFOLIO_EXECUTIVE_ANALYST"],
  ["teams-resource-manager", "M365_AGENT_DEV_ENV_RESOURCE_MANAGER"]
];
const marketplace = join(rootPath, "scripts", "package-marketplace.mjs");
const marketplacePlan = spawnSync(process.execPath, [marketplace], { encoding: "utf8" });
const marketplaceWithoutCustomerGate = spawnSync(process.execPath, [marketplace, "--execute"], { encoding: "utf8" });
const marketplaceWithoutIdentity = [...marketplacePackages].every((slug) => !existsSync(join(rootPath, "apps", slug, "env", ".env.prod")))
  ? spawnSync(process.execPath, [marketplace, "--execute", "--external-tenant-verified"], { encoding: "utf8" })
  : null;
const installSteps = installPlan.stdout?.split("\n").filter((line) => line.startsWith("Dry run:") && line.includes(" - atk ")) ?? [];
const tenantShareSteps = tenantSharePlan.stdout?.split("\n").filter((line) => line.startsWith("Dry run:") && line.includes(" - atk ")) ?? [];
const marketplaceSteps = marketplacePlan.stdout?.split("\n").filter((line) => line.startsWith("Dry run:") && line.includes(" - atk ")) ?? [];
if (installPlan.status !== 0 || installSteps.length !== expected.size * 3 || [...expected.keys()].some((slug) => !installSteps.some((step) => step.includes(`${slug} - atk install --file-path ./appPackage/build/appPackage.dev.zip --scope Personal`))) || installSteps.some((step) => step.includes(" - atk package --env dev") && !step.includes("--manifest-file ./appPackage/manifest.json"))) failures.push("Batch install must build, validate, and personally install all four active dev packages in a dry run.");
if (tenantSharePlan.status !== 0 || tenantShareSteps.length !== expected.size || [...expected.keys()].some((slug) => !tenantShareSteps.some((step) => step.includes(`${slug} - atk share --env dev --scope tenant`))) || tenantShareSteps.some((step) => step.includes(" - atk install "))) failures.push("Batch tenant sharing must share all four active packages without installing them.");
if (allPlan.status !== 0 || allPlan.stdout?.includes(" - atk install ") || allPlan.stdout?.includes(" - atk share ")) failures.push("Batch all mode must not implicitly install or share packages.");
const prepareSteps = preparePlan.stdout?.split("\n").filter((line) => line.startsWith("Dry run:") && line.includes(" - atk ")) ?? [];
const publishSteps = publishPlan.stdout?.split("\n").filter((line) => line.startsWith("Dry run:") && line.includes(" - atk ")) ?? [];
if (preparePlan.status !== 0 || prepareSteps.length !== marketplacePackages.size * 2 || [...marketplacePackages].some((slug) => !prepareSteps.some((step) => step.includes(`${slug} - atk package --env dev`)) || !prepareSteps.some((step) => step.includes(`${slug} - atk validate --env dev`)))) failures.push("Prepare must package and validate only the four active dev agents before freezing their ZIPs.");
if (publishPlan.status !== 0 || publishSteps.length !== marketplacePackages.size || publishSteps.some((step) => !step.includes(" - atk publish ")) || coordinatorSource.includes("bump-teams-package-versions.mjs") || coordinatorSource.includes("generate-teams-packages.mjs")) failures.push("Publish must submit prepared ZIPs only and must not bump versions or regenerate packages.");
if (unsafePublish.status === 0 || !unsafePublish.stderr?.includes("--portal-verified")) failures.push("Executed publication must stop until Developer Portal synchronization/readback is acknowledged.");
if (deployMissingAgent.status === 0 || !deployMissingAgent.stderr?.includes("--agent requires an agent name")) failures.push("Deployment must reject a missing --agent value instead of deploying every agent.");
if (malformedPackageSelections.some((result) => result.status === 0 || !/requires (?:a non-empty|a comma-separated)|cannot contain empty/.test(result.stderr ?? ""))) failures.push("Publication must reject missing, blank, or incomplete package-selection arguments instead of falling back to default agents.");
if (!coordinatorSource.includes("rev-parse") || !coordinatorSource.includes("--porcelain=v1") || !coordinatorSource.includes("source: captureSourceProvenance()")) failures.push("The prepared release record must capture its source commit and dirty-tree changes.");
if (retiredM365Packages.some(([packageSlug, secretName]) => buildWorkflowSource.includes(packageSlug) || buildWorkflowSource.includes(secretName))) failures.push("The M365 CI workflow must not package retired agents or require their dev environment secrets.");
if (buildWorkflowSource.includes("M365_AGENT_DEV_ENV_") || buildWorkflowSource.includes("m365-agent-dev-test-packages") || buildWorkflowSource.includes("m365-agent-installable-packages") || buildWorkflowSource.includes("appPackage.dev.zip") || buildWorkflowSource.includes("dist/m365-agent-packages")) failures.push("Public GitHub Actions must not consume dev M365 secrets or build/upload tenant-bound M365 ZIPs.");
if (sitePackageStagerSource.includes("appPackage.dev.zip") || !sitePackageStagerSource.includes("appPackage.prod.zip")) failures.push("The public site must stage only production M365 ZIPs, never dev-tenant packages.");
if (workflowTopLevel.includes("pages: write") || workflowTopLevel.includes("id-token: write")) failures.push("Pages and OIDC permissions must not be granted workflow-wide to the package job.");
if (!packageScripts.test.includes("check:agents:publication")) failures.push("The standard test gate must run the strict publication-script TypeScript check.");
if (marketplaceWithoutCustomerGate.status === 0 || !marketplaceWithoutCustomerGate.stderr?.includes("--external-tenant-verified")) failures.push("Production packaging must stop until cross-tenant auth and external-tenant acceptance are explicitly verified.");
if (marketplacePlan.status !== 0 || marketplaceSteps.length !== marketplacePackages.size * 2 || [...marketplacePackages].some((slug) => !marketplaceSteps.some((step) => step.includes(`${slug} - atk package --env prod`))) || [...expected.keys()].some((slug) => !marketplacePackages.has(slug) && marketplaceSteps.some((step) => step.includes(`${slug} - atk `))) || marketplaceSteps.some((step) => / - atk (?:publish|provision|share|install) /.test(step))) failures.push("Marketplace dry run must package and validate only the four active production M365 agents.");
if (marketplaceWithoutIdentity && (marketplaceWithoutIdentity.status === 0 || !marketplaceWithoutIdentity.stderr?.includes("needs separate ignored prod and dev environments"))) failures.push("Marketplace packaging must fail before changes when production identity is absent.");
if (failures.length) throw new Error(`Teams package validation failed:\n- ${failures.join("\n- ")}`);
console.log("All four active PDS Project AI packages have role-scoped tools, guarded access instructions, and validated agent capabilities.");