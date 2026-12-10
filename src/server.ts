import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
  type CallToolResult,
} from "@modelcontextprotocol/sdk/types.js";
import type { z } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";
import { SERVER_NAME, SERVER_VERSION, type Config } from "./config.js";
import type { VerselyClient } from "./client.js";
import { ToolRegistry } from "./tools/_registry.js";
import { allToolDefinitions, registeredTools } from "./tools/index.js";
import { errorResult, formatErr } from "./tools/_helpers.js";
import { securitySchemesFor, tokenChallenge, WWW_AUTHENTICATE_META, type DirectoryPath, type SecurityScheme } from "./tools/_security.js";
import { CLAUDE_DESCRIPTIONS, CLAUDE_ENUM_LIMITS } from "./tools/_claude.js";
import { VerselyApiError } from "./errors.js";
import type { Tool, ToolContext, ToolResult } from "./tools/_types.js";
import { assertPolicyCoverage, getToolPolicy, type ToolPolicy } from "./tools/_policy.js";
import { OPENAI_DIRECTORY_NAMES, buildDirectoryListing } from "./tools/_directory.js";
import {
  CONFIRM_REPEAT_KEY,
  OPENAI_STRIPPED_INPUTS,
  applyCardSafetyNet,
  applyParamDescriptions,
  dropDeprecatedProperties,
  acceptsLinks,
  narrowEnumInputs,
  hideProperties,
  injectConfirmRepeat,
  omitKeys,
  shapeResultForOpenai,
  stripSafetyKeys,
} from "./tools/_shaping.js";
import { MEDIA_CARD_URI, UI_MIME_TYPE, mediaCardUriFor, resolveUiResource, uiResourcesFor } from "./ui/templates.js";
import { serverInstructions, type Profile } from "./profiles.js";
import { runWithCallContext, subjectFromMeta } from "./requestContext.js";
import { dedupeKey, dedupeNote, duplicateCallGuard } from "./idempotency.js";

/** Display name hosts show for this server (MCP Implementation.title). */
export const SERVER_TITLE = "Versely";

export interface ServerOptions {
  /** Tool profile the caller resolved to (see profiles.ts). */
  profile: Profile;
  /**
   * sha256 of the caller's identity (JWT `sub`, or the vsk_ key). Scopes the
   * duplicate-call guard so identical requests from different users never
   * share a result.
   */
  ownerKey: string;
  /** The connection came in on a directory endpoint (/mcp/openai, /mcp/claude): auth challenges name its own metadata. */
  endpoint?: DirectoryPath;
  /**
   * Serve the ChatGPT directory catalog (tools/_directory.ts) instead of the
   * whole openai profile: the plugin endpoint and ChatGPT's own tokens.
   */
  directory?: boolean;
}

// --- Registry ------------------------------------------------------------------
// Built lazily from config rather than at import time: the bundle runs module
// bodies before index.ts loads .env, so an env-gated tool list read here at
// import would ignore .env entirely.

let registryMemo: { debug: boolean; registry: ToolRegistry } | null = null;

function getRegistry(config: Config): ToolRegistry {
  if (registryMemo && registryMemo.debug === config.enableDebugTools) return registryMemo.registry;
  // Refuse to start with a tool the policy table doesn't describe: every tool
  // needs a title and reviewed annotations before any host sees it.
  assertPolicyCoverage(allToolDefinitions.map((t) => t.name));
  const registry = new ToolRegistry();
  registry.registerMany(registeredTools({ enableDebugTools: config.enableDebugTools }));
  registryMemo = { debug: config.enableDebugTools, registry };
  return registry;
}

// --- Per-profile catalog ---------------------------------------------------------
// Everything a profile's tools/list and tools/call need, computed once per
// profile and reused by every session — this used to re-run zodToJsonSchema
// for all ~90 tools on every tools/list.

type Json = Record<string, unknown>;

// --- Job checks (operator diagnostics) ---------------------------------------
// The last N job-related tool results - which job was asked about and what
// state came back - so "the card spins forever" can be traced to the job it
// is waiting on. Ids, states and counts only: no prompts, media or tokens.
// Served by GET /debug/recent-calls (operator token only).
export interface JobCheckRecord {
  ts: string;
  profile: Profile;
  tool: string;
  job_id?: string;
  status?: string;
  assets?: number;
  is_error?: boolean;
  note?: string;
}
const JOB_CHECK_MAX = 100;
const jobChecks: JobCheckRecord[] = [];

export function recentJobChecks(limit = 50): JobCheckRecord[] {
  return jobChecks.slice(-limit).reverse();
}

function recordJobCheck(profile: Profile, tool: string, args: Json, result: ToolResult): void {
  try {
    const sc = (result.structuredContent ?? {}) as Json;
    const pick = (o: Json, keys: string[]) => {
      for (const k of keys) if (typeof o[k] === "string" && o[k]) return String(o[k]).slice(0, 80);
      return undefined;
    };
    const idKeys = ["request_id", "task_id", "movie_id", "show_id", "project_id", "run_id", "workflow_run_id", "slideshow_id", "id"];
    const firstText = result.content?.find((c) => c.type === "text") as { text?: string } | undefined;
    jobChecks.push({
      ts: new Date().toISOString(),
      profile,
      tool,
      ...(pick(args, idKeys) || pick(sc, idKeys) ? { job_id: pick(args, idKeys) ?? pick(sc, idKeys) } : {}),
      ...(typeof sc.status === "string" ? { status: sc.status } : {}),
      ...(Array.isArray(sc.assets) ? { assets: sc.assets.length } : {}),
      ...(result.isError ? { is_error: true, note: String(firstText?.text ?? "").slice(0, 160) } : {}),
    });
    if (jobChecks.length > JOB_CHECK_MAX) jobChecks.shift();
  } catch {
    /* diagnostics must never break a call */
  }
}

// --- Finished job statuses --------------------------------------------------------
// versely_get_task_status results for jobs that are done (completed / failed),
// per owner + profile + request id. Terminal states don't change, so repeats
// within the TTL are answered here without a backend call.
const FINISHED_STATUS_TTL_MS = 10 * 60_000;
const FINISHED_STATUS_MAX = 2_000;
const finishedStatusCache = new Map<string, { at: number; result: ToolResult }>();

function rememberFinishedStatus(key: string, result: ToolResult): void {
  finishedStatusCache.delete(key);
  finishedStatusCache.set(key, { at: Date.now(), result: structuredClone(result) });
  while (finishedStatusCache.size > FINISHED_STATUS_MAX) {
    const oldest = finishedStatusCache.keys().next().value;
    if (oldest === undefined) break;
    finishedStatusCache.delete(oldest);
  }
}

/** Status tools the media card calls from inside the host to follow a job. */
export const CARD_POLL_TARGETS: ReadonlySet<string> = new Set([
  "versely_get_task_status",
  "versely_get_slideshow",
  "versely_get_ai_template_run",
  "versely_get_hooks",
  "versely_get_hook_collection",
  "versely_get_movie_status",
  "versely_get_drama_show",
  "versely_get_workflow_run",
  "versely_get_video_workflow_run",
  "versely_get_dub",
  "versely_get_swap",
  "versely_get_music_video",
  "versely_get_photo_look",
  "versely_get_caption_job",
  "versely_get_ugc_ads",
  "versely_list_ai_creator_episodes",
]);

/** Tools the cards call from inside the host: the poll targets, and versely_browse (the picker's Show more). */
const APP_CALLABLE_TOOLS: ReadonlySet<string> = new Set([...CARD_POLL_TARGETS, "versely_browse"]);

interface ListedTool {
  name: string;
  title: string;
  description: string;
  inputSchema: { type: "object"; [k: string]: unknown };
  annotations: Json;
  /** Per-tool auth (tools/_security.ts), mirrored under `_meta` for older clients. Not sent on /mcp/claude. */
  securitySchemes?: SecurityScheme[];
  _meta?: Json;
}

interface ProfileTool {
  name: string;
  policy: ToolPolicy;
  inputSchema: z.ZodTypeAny;
  handler: (input: any, ctx: ToolContext) => Promise<ToolResult>;
  /** Top-level argument keys removed before parsing (their defaults apply). */
  stripKeys: ReadonlySet<string>;
  /** Guarded against duplicate calls (idempotency.ts). */
  dedupe: boolean;
  /** Declares the media card, so every result must carry card state. */
  isCard: boolean;
  listed: ListedTool;
}

export interface ProfileCatalog {
  tools: ReadonlyMap<string, ProfileTool>;
  listed: readonly ListedTool[];
}

const catalogMemo = new WeakMap<Config, Map<Profile, ProfileCatalog>>();

function hasCardMeta(meta: Json | undefined): boolean {
  const ui = meta?.ui as Json | undefined;
  return typeof ui?.resourceUri === "string";
}

function buildProfileTool(tool: Tool, profile: Profile, config: Config): ProfileTool {
  const policy = getToolPolicy(tool.name)!; // guaranteed by assertPolicyCoverage
  const variant = profile === "openai" ? tool.openai : undefined;
  if (variant?.inputSchema && !variant.handler) {
    throw new Error(`${tool.name}: the openai variant replaces the input schema but not the handler`);
  }
  const limits = profile === "claude" ? CLAUDE_ENUM_LIMITS[tool.name] : undefined;
  const baseSchema = variant?.inputSchema ?? tool.inputSchema;
  const inputSchema = limits ? narrowEnumInputs(baseSchema, limits, tool.name) : baseSchema;
  const handler = variant?.handler ?? tool.handler;

  const schema = zodToJsonSchema(inputSchema, {
    $refStrategy: "none",
    target: "jsonSchema7",
  }) as Json;

  const hidden: string[] = [];
  if (profile === "openai") {
    const props = (schema.properties ?? {}) as Json;
    for (const key of variant?.hide ?? []) {
      if (!(key in props)) throw new Error(`${tool.name}: openai hides unknown input "${key}"`);
    }
    const keep = new Set(variant?.keep ?? []);
    hidden.push(...OPENAI_STRIPPED_INPUTS.filter((k) => !keep.has(k)), ...(variant?.hide ?? []));
    hideProperties(schema, hidden);
    dropDeprecatedProperties(schema);
  }
  applyParamDescriptions(schema, variant?.params, tool.name);

  // Publishing is guarded too: a re-sent publish would post twice, publicly.
  const dedupe =
    (policy.class === "create" || policy.class === "publish") && config.dedupeProfiles.has(profile);
  if (dedupe) injectConfirmRepeat(schema);

  const appsUi = !config.disableAppsUi;
  const isCard = appsUi && hasCardMeta(tool.meta);
  // Tool _meta.ui stays exactly { resourceUri, visibility } (claude.ai flags
  // anything more as malformed). ChatGPT's status strings are top-level
  // _meta keys and only ever sent to the openai profile.
  const meta: Json = {
    ...(appsUi && tool.meta ? tool.meta : {}),
    ...(variant?.meta ?? {}),
    ...(profile === "openai" && policy.invoking
      ? { "openai/toolInvocation/invoking": policy.invoking }
      : {}),
    ...(profile === "openai" && policy.invoked
      ? { "openai/toolInvocation/invoked": policy.invoked }
      : {}),
  };
  // A v2-card profile points its tools at the card's hashed URI, so a changed
  // card is a new template to hosts that cache by URI (ChatGPT).
  const ui0 = meta.ui as Json | undefined;
  if (appsUi && ui0 && ui0.resourceUri === MEDIA_CARD_URI && config.cardV2Profiles.has(profile)) {
    meta.ui = { ...ui0, resourceUri: mediaCardUriFor({ cardV2: true }) };
  }
  // The tools the media card polls from inside ChatGPT. ChatGPT only lets a
  // widget call a tool that is explicitly open to it: say so both ways - the
  // MCP Apps visibility list and ChatGPT's own widgetAccessible flag - or the
  // card's polls are refused and it spins on "Generating" forever.
  if (profile === "openai" && appsUi && APP_CALLABLE_TOOLS.has(tool.name)) {
    const ui = (meta.ui && typeof meta.ui === "object" ? (meta.ui as Json) : {}) as Json;
    meta.ui = { ...ui, visibility: ["model", "app"] };
    meta["openai/widgetAccessible"] = true;
  }

  // securitySchemes is OpenAI's per-tool auth field. Claude doesn't read it, and
  // on /mcp/claude its scopes (e.g. generate for a paid tool) would not be the
  // ones that endpoint is granted, so it isn't sent there.
  const schemes = profile === "claude" ? undefined : securitySchemesFor(tool.name, policy.class);
  // A tool that takes a link reaches whatever address the caller passes.
  const annotations = acceptsLinks(schema) ? { ...policy.annotations, openWorldHint: true } : policy.annotations;

  return {
    name: tool.name,
    policy,
    inputSchema,
    handler,
    stripKeys: new Set([CONFIRM_REPEAT_KEY, ...hidden]),
    dedupe,
    isCard,
    listed: {
      name: tool.name,
      title: policy.title,
      description: variant?.description ?? (profile === "claude" ? CLAUDE_DESCRIPTIONS[tool.name] : undefined) ?? tool.description,
      inputSchema: schema as ListedTool["inputSchema"],
      annotations: { title: policy.title, ...annotations },
      ...(schemes ? { securitySchemes: schemes } : {}),
      _meta: { ...meta, ...(schemes ? { securitySchemes: schemes } : {}) },
    },
  };
}

export function getProfileCatalog(config: Config, profile: Profile): ProfileCatalog {
  let byProfile = catalogMemo.get(config);
  if (!byProfile) {
    byProfile = new Map();
    catalogMemo.set(config, byProfile);
  }
  const memo = byProfile.get(profile);
  if (memo) return memo;

  const tools = new Map<string, ProfileTool>();
  for (const tool of getRegistry(config).list()) {
    if (!getToolPolicy(tool.name)!.profiles.includes(profile)) continue;
    tools.set(tool.name, buildProfileTool(tool, profile, config));
  }
  const catalog: ProfileCatalog = { tools, listed: [...tools.values()].map((t) => t.listed) };
  byProfile.set(profile, catalog);
  return catalog;
}

interface DirectoryCatalog {
  names: ReadonlySet<string>;
  listed: readonly ListedTool[];
}

const directoryMemo = new WeakMap<Config, DirectoryCatalog>();

/** The ChatGPT directory: a compactly worded subset of the openai profile. */
export function getDirectoryCatalog(config: Config): DirectoryCatalog {
  const hit = directoryMemo.get(config);
  if (hit) return hit;
  const listed = buildDirectoryListing(getProfileCatalog(config, "openai").listed);
  const built: DirectoryCatalog = { names: OPENAI_DIRECTORY_NAMES, listed };
  directoryMemo.set(config, built);
  return built;
}

export function getDirectoryToolCount(config: Config): number {
  return getDirectoryCatalog(config).listed.length;
}

export function getRegisteredToolCount(config: Config, profile: Profile = "full"): number {
  return getProfileCatalog(config, profile).listed.length;
}

/**
 * Build every profile's catalog now, so a broken policy row, variant or
 * description override fails the process at startup instead of the first
 * tools/list a user sends.
 */
export function validateServerSetup(config: Config): Record<Profile, number> {
  getDirectoryCatalog(config);
  return {
    full: getRegisteredToolCount(config, "full"),
    openai: getRegisteredToolCount(config, "openai"),
    claude: getRegisteredToolCount(config, "claude"),
  };
}

// --- Server ------------------------------------------------------------------------

/**
 * Build a fresh MCP `Server` wired to a request-scoped Versely client.
 * Each session (or one-shot request) constructs its own server (cheap — the
 * per-profile catalog is shared) so the per-user bearer stays scoped to it.
 */
export function buildServer(config: Config, client: VerselyClient, opts: ServerOptions): Server {
  const { profile, ownerKey } = opts;
  const catalog = getProfileCatalog(config, profile);
  const directory = opts.directory && profile === "openai" ? getDirectoryCatalog(config) : null;

  // MCP Apps extension capability. claude.ai's initialize advertises
  // `capabilities.extensions["io.modelcontextprotocol/ui"]`; servers must
  // echo a matching declaration on the same path or the host treats `ui://`
  // entries in resources/list as ordinary resources and never calls
  // resources/read to fetch the iframe HTML. `extensions` is a typed key in
  // ServerCapabilitiesSchema (Record<string, object>), so the namespaced
  // sub-key passes through verbatim.
  // MCP_DISABLE_APPS_UI: strip every Apps surface (extension capability,
  // tool _meta.ui, ui:// resources) so hosts treat all tools as ordinary
  // non-interactive tools. See Config.disableAppsUi for why this exists.
  const appsUi = !config.disableAppsUi;
  // The `ui://` resources this profile serves (none on Claude's directory
  // endpoint): the extension is declared only where there is a UI to fetch.
  const resources = uiResourcesFor({ profile, cardV2: config.cardV2Profiles.has(profile) });
  const instructions = serverInstructions(profile, directory !== null);
  const server = new Server(
    { name: SERVER_NAME, version: SERVER_VERSION, title: SERVER_TITLE },
    {
      capabilities: {
        tools: {},
        resources: {},
        ...(appsUi && resources.length > 0
          ? {
              extensions: {
                "io.modelcontextprotocol/ui": {
                  mimeTypes: [UI_MIME_TYPE],
                },
              },
            }
          : {}),
      },
      ...(instructions ? { instructions } : {}),
    },
  );

  // MCP Apps (SEP-1865): tools that declare a UI template carry `_meta.ui`
  // so the host can fetch the linked `ui://` resource and render it inline.
  // Hosts without MCP Apps support ignore it.
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: (directory ? directory.listed : catalog.listed) as ListedTool[],
  }));

  async function callTool(entry: ProfileTool, rawArgs: unknown, requestMeta: unknown): Promise<ToolResult> {
    // Safety switches never reach a handler (or a .passthrough() body), in
    // any profile; hidden inputs are dropped so their defaults apply.
    const cleaned = stripSafetyKeys(rawArgs ?? {}) as Json;
    const confirmRepeat = cleaned[CONFIRM_REPEAT_KEY] === true;
    const args = omitKeys(cleaned, entry.stripKeys);

    let result: ToolResult;
    // Set when the backend refused the connection's token mid-session; the
    // challenge is added after shaping so the ChatGPT scrub cannot drop it.
    let challenge: string | null = null;
    const parsed = entry.inputSchema.safeParse(args);
    if (!parsed.success) {
      result = errorResult(
        `Invalid arguments for ${entry.name}: ${parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ")}`,
      );
    } else {
      const subject = subjectFromMeta(requestMeta);
      const ctx: ToolContext = { client, config, profile };
      const run = () =>
        runWithCallContext({ profile, ...(subject ? { subject } : {}), givenArgs: Object.keys(args) }, async () => {
          try {
            // ToolResult.structuredContent flows through unchanged — the SDK's
            // CallToolResult schema accepts it natively, and MCP Apps-capable
            // hosts hydrate the linked ui:// iframe with that payload.
            return await entry.handler(parsed.data, ctx);
          } catch (err) {
            if (err instanceof VerselyApiError && err.status === 401) challenge = tokenChallenge(config.resourceUrl, opts.endpoint);
            return errorResult(formatErr(err));
          }
        });

      // A finished job's status never changes: answer repeats from memory.
      // A card that loops (a stale ChatGPT tab still ran the pre-fix card and
      // re-polled one finished job 30+ times a minute) then costs no backend call.
      const finishedKey =
        entry.name === "versely_get_task_status" && typeof (parsed.data as Json).request_id === "string"
          ? `${ownerKey}|${profile}|${String((parsed.data as Json).request_id)}`
          : null;
      const cachedFinished = finishedKey ? finishedStatusCache.get(finishedKey) : undefined;
      if (cachedFinished && Date.now() - cachedFinished.at < FINISHED_STATUS_TTL_MS) {
        result = structuredClone(cachedFinished.result);
      } else if (entry.dedupe && !confirmRepeat) {
        const key = dedupeKey(ownerKey, entry.name, parsed.data as Json);
        const outcome = await duplicateCallGuard.run(key, run);
        result =
          outcome.reusedAgeMs !== undefined && !outcome.result.isError
            ? {
                ...outcome.result,
                content: [{ type: "text", text: dedupeNote(outcome.reusedAgeMs) }, ...outcome.result.content],
              }
            : outcome.result;
      } else {
        result = await run();
        const status = (result.structuredContent as Json | undefined)?.status;
        if (finishedKey && !result.isError && (status === "completed" || status === "failed")) {
          rememberFinishedStatus(finishedKey, result);
        }
      }
    }

    if (entry.isCard) result = applyCardSafetyNet(result);
    if (profile === "openai") result = shapeResultForOpenai(result);
    if (challenge && result.isError) {
      result = { ...result, _meta: { ...((result._meta as Json | undefined) ?? {}), [WWW_AUTHENTICATE_META]: [challenge] } };
    }
    if (entry.isCard || CARD_POLL_TARGETS.has(entry.name)) recordJobCheck(profile, entry.name, args, result);
    return result;
  }

  server.setRequestHandler(CallToolRequestSchema, async (request): Promise<CallToolResult> => {
    const { name, arguments: args, _meta } = request.params;
    // A directory connection reaches only the tools OpenAI reviewed.
    const entry = directory && !directory.names.has(name) ? undefined : catalog.tools.get(name);
    if (!entry) {
      // Tools outside the caller's profile are indistinguishable from
      // tools that don't exist: a ChatGPT token can't reach a full-profile
      // tool just by knowing the name.
      return errorResult(`Unknown tool: ${name}`) as CallToolResult;
    }
    return (await callTool(entry, args, _meta)) as CallToolResult;
  });

  // MCP Apps: expose `ui://` resources as a discoverable list. Hosts call
  // resources/list during initialization, then resources/read on the URI
  // declared in a tool's `_meta.ui.resourceUri`. The resource's own _meta
  // carries `ui.csp` (and, for the openai profile, `ui.domain` +
  // `ui.prefersBorder`) per spec. (`resources` is built above, with the
  // capability.)

  server.setRequestHandler(ListResourcesRequestSchema, async () => ({
    resources: (appsUi ? resources : []).map((r) => ({
      uri: r.uri,
      name: r.name,
      description: r.description,
      mimeType: UI_MIME_TYPE,
      _meta: r.meta,
    })),
  }));

  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    const uri = request.params.uri;
    const resource = resolveUiResource(resources, uri);
    if (!resource) {
      throw new Error(`Unknown resource: ${uri}`);
    }
    return {
      contents: [
        {
          uri: resource.uri,
          mimeType: UI_MIME_TYPE,
          text: resource.html,
          _meta: resource.meta,
        },
      ],
    };
  });

  return server;
}
