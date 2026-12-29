import { GROWTH_POLICY_FILE } from './growth/policies.ts';
/**
 * The app's Core process: Cormini as the Persona, the console, desktop-pet, coopanion and browser Worlds,
 * Coo Pet Provider (DeepSeek and the other model services Coo offers) and its `chatgpt` module (a ChatGPT
 * plan, signed in) next to Cortico's built-in providers, and Worlds or providers installed from npm
 * through the console's extension page.
 *
 * The desktop-pet World is wired to the app: the header of the pet's right-click menu pauses and
 * resumes the run, opens the settings window and quits the app, as the console's rail foot does.
 *
 * The `coopanion` World (`notice.ts`) tells Coo what the app has to say: the release notes after
 * an update, and the settings the person changes. The browser World (`browser/`) gives Coo her own
 * window for time of her own; the Electron main process owns the window (`app/browser.cjs`).
 *
 * The app language (`config.language`, `language.ts`) picks the text people read and the language of
 * what Coo reads: the bundled Worlds' events, receipts and environment prompts, and the seeded persona
 * file, which is swapped for the other language's while it is still exactly as seeded. Each read takes
 * the language as it is then; the prompt follows at the next prefix rebuild. A change, written on the
 * 「习惯」 page through the WebUI config API, goes out from `watchLanguage` the moment the live
 * config takes it: to the persona file, to Coopanion's config group titles, to the Electron main
 * process (tray menu, settings window), to the pet's pages, and to the settings window's colour scheme names.
 *
 * The settings window's colours follow the pet's look (`console-theme.ts`): at start and whenever the
 * dressing page saves one.
 *
 * First start writes the files in `seed.ts`; after that every value is the operator's, edited in
 * the console. While the active endpoint has no key, event delivery starts paused. The first start
 * runs the introduction (`guide.ts`) in the pet's bubble, the key box included; after it, the pet
 * asks for a missing key in its bubble now and then, for as long as no key is set; with a key, a
 * run of failed model requests is told in the bubble with the upstream's reason. However the
 * introduction ends, the `coopanion` World hands Coo its record; walked through to the end, also
 * that the persona, the names and the rest are now its to settle with the person, and the prompt
 * page is where both of them edit it.
 *
 * The parent (Electron main) gets `{ type: 'companion:ready', port, dataDir, keyMissing, language }` once the
 * console listens, `{ type: 'companion:language', language }` after the app language changes, `{ type: 'companion:open', path }` to show the settings window at a console
 * route, `{ type: 'companion:browse', url }` to open the ChatGPT sign-in page in the system browser,
 * `{ type: 'companion:hide' }` to put it away (the introduction runs again on the desktop)
 * and `{ type: 'companion:quit' }` to quit the whole app; it asks for a clean stop with
 * `{ type: 'companion:shutdown' }`. A start that cannot go on says why before it exits:
 * `{ type: 'companion:locked', pid, file }` when another process holds the data directory, and
 * `{ type: 'companion:ports-busy', from, to }` when every console port Cortico tried could not be listened on.
 */
import { existsSync, readdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { BotDefinition } from 'cortico/bot.ts';
import { createBot } from 'cortico/bot.ts';
import { announceDataDir, consumeBootFlags } from 'cortico/boot.ts';
import type { WakeBus } from 'cortico/core/bus.ts';
import { getByPath, setByPath, type ConfigGroup } from 'cortico/core/config-schema.ts';
import { updateJsonObject } from 'cortico/config-file.ts';
import { LANGUAGES, LANGUAGE_NAMES, isLanguage, type Language } from 'cortico/core/language.ts';
import { GenerationError } from 'cortico/core/generation.ts';
import { secretReader } from 'cortico/core/secrets.ts';
import type { Core } from 'cortico/core/core.ts';
import type { CoreConfig, UsageRecord } from 'cortico/core/types.ts';
import { loadDeployment } from 'cortico/deploy.ts';
import { extensionsDir, loadExtensions, readInstalled, type ExtensionSet } from 'cortico/extensions.ts';
import { deploymentRoot, providersRoot, repoRoot } from 'cortico/paths.ts';
import { providerModules, registerProviderModules } from 'cortico/providers/registry.ts';
import LLAMACPP_PROVIDER from 'cortico/providers/llamacpp/index.ts';
import RESPONSES_PROVIDER from 'cortico/providers/openai-responses-compat/index.ts';
import { withWorlds, type WorldDefinition, type WorldSection } from 'cortico/world.ts';
import { ActionGate } from './action-gate.ts';
import { authorizeFileSystemAction, authorizeFileSystemActionEx, type FileSystemActionAuthorizationRequest, type WorkspaceAuthorization } from './action-authorization.ts';
import { actionReceiptDuplicateKey } from './action-receipts.ts';
import { TaskContinuationJournal } from './task-continuation.ts';
import { isWorkspaceAppendPreapproved, parseWorkspaceAppendPaths } from './workspace-append-approval.ts';
import { WorkspacePermissionStore, type WorkspacePrompt, type WorkspacePromptAnswer } from './workspace-permissions.ts';
import { InstanceLockedError } from 'cortico/core/instance-lock.ts';
import { CONSOLE } from 'cortico/worlds/console/definition.ts';
import { desktopPetDefinition, figurePacks, isSupportedCuaTarget, DESKTOP_PET_TRUSTED_TEMPLATE_DIGESTS, type DesktopPetWorld } from 'cortico-world-desktop-pet';
import CODEX from 'cortico-world-codex';
import { insideRoot, opencodeDefinition, OPENCODE_DEFAULTS, readConfig as readOpencodeConfig, workRoots as opencodeWorkRoots, type OpencodeConfigSection } from 'cortico-world-opencode';
import { STREAMVOICE_ID, streamVoiceDefinition, type StreamVoiceWorld } from 'solis-voice';
import COO, { CHATGPT, CHATGPT_PROVIDER, signedIn, usageLimited, vendorOf } from 'cortico-provider-coo';
import { appWebUiAsset, bundledWebUiAssets } from './bundled-panels.ts';
import { SOLIS_XI_SCHEME, followPetLook } from './console-theme.ts';
import { coopanionWorldPromptTrust, withTrustedConsoleVariables, withTrustedWorldVariables } from './world-prompt-trust.ts';

import { NOTICE_ID, noticeDefinition, type NoticeWorld } from './notice.ts';
import { browserDefinition, BROWSER_ID } from './browser/definition.ts';
import type { BrowserWorld } from './browser/world.ts';
import { BROWSER_TOOL_DECLS } from './browser/tools.ts';
const BROWSER_TOOL_NAMES = new Set(BROWSER_TOOL_DECLS.map((decl) => decl.name));
import { BrowserBridge } from './browser/bridge.ts';
import { BrowserTaskActionJournal } from './browser/task-actions.ts';
import { hashContent } from './browser/actions.ts';
import { BROWSER_PERMISSIONS_DEFAULTS, readBrowserPermissions, readSelfTime } from './browser/config.ts';
import { CAPABILITIES_DEFAULTS, capabilitiesConfigGroup, readCapabilities } from './capabilities.ts';
import { readResourcePressure } from './resource-pressure.ts';
import { GROWTH_DEFAULTS, migrateLegacyGrowthConfig, readGrowth } from './growth/config.ts';
import { isTrustedGrowthToolText } from './growth/review.ts';
import { isTrustedEndTurnReceipt, sourceMapEndTurnReceipts } from './end-turn-evidence.ts';
import { isTrustedMemorySearchNotice, isTrustedMemoryWriteReceipt } from './memory/model-text.ts';

import { animeStudioConfigGroup, animeStudioDefinition, ANIME_STUDIO_ID } from './anime-studio/definition.ts';
import { ANIME_STUDIO_TOOL_DECLS } from './anime-studio/tools.ts';
import { proactiveDefinition, PROACTIVE_ID } from './proactive/definition.ts';
import { PROACTIVE_TOOL_DECLS } from './proactive/tools.ts';
import { affectConfigGroup, affectDefinition, AFFECT_ID, classifyTurnReplyValence, readAffectConfig, TouchReactionSelector, type AffectWorld } from './affect/index.ts';
import { macControlDefinition, MAC_CONTROL_ID } from './mac-control/definition.ts';
import { readMacControlConfig } from './mac-control/config.ts';
import { MAC_CONTROL_TOOL_DECLS } from './mac-control/tools.ts';
import { isWithinQuietHours, pickRandomHeartbeatMinutes, readProactiveHeartbeat } from './proactive/config.ts';
import { AUTONOMOUS_EXPLORE_PLATFORM_META, DEFAULT_AUTONOMOUS_EXPLORE, readAutonomousExploreConfig } from './proactive/exploration-config.ts';
import { AutonomousExplorationScheduler } from './proactive/exploration-scheduler.ts';
import { DesktopContextMonitor, PomodoroManager } from './proactive/desktop-context.ts';
import { DesktopAttentionTrigger } from './proactive/attention-trigger.ts';
import { buildAutonomousExplorePrompt, buildPomodoroCompletePrompt, buildProactiveTickPrompt, type ProactiveTopicKind } from './proactive/prompt.ts';
import { PragmaticLexiconStore } from './growth/pragmatic-lexicon.ts';
import {
  buildDesktopPetStyleHint,
  buildWeChatPublicSelfCard,
  classifyWeChatIntent,
  describeImageWithVisionEndpoint,
  extractLocalImageOcr,
  formatSanitizedPresenceHint,
  readWeChatConfig,
  rewriteWeChatStyleWithLocalRouter,
  wechatConfigGroup,
  wechatDefinition,
  WeChatStyleExemplarStore,
  WeChatStyleFeedbackStore,
  WECHAT_ID,
  WECHAT_TOOL_DECLS,
  type WeChatSocialActivitySignal,
  type WeChatVisionEndpoint,
  type WeChatWorld,
} from './worlds/wechat/index.ts';
import {
  CREATOR_ID,
  CREATOR_TOOL_DECLS,
  creatorConfigGroup,
  creatorDefinition,
  readCreatorConfig,
  type CreatorWorld,
} from './worlds/creator/index.ts';
import { sanitizeBannedWeChatPhrases } from './worlds/wechat/style-rewriter.ts';
import { companionGroup, LANGUAGE_OPTIONS } from './bootstrap/config-groups.ts';
import { createCompanionActionGate } from './bootstrap/gate.ts';
import { hasKey, hintFailures, sayUpdates, withBoundedWorldToolReceipts, type UpdateStep } from './bootstrap/llm-failover.ts';
import { installVoiceSyncChunkRewriter } from './bootstrap/voice-sync.ts';

const ANIME_STUDIO_TOOL_NAMES = new Set(ANIME_STUDIO_TOOL_DECLS.map((t) => t.name));
const PROACTIVE_TOOL_NAMES = new Set(PROACTIVE_TOOL_DECLS.map((t) => t.name));
const WECHAT_TOOL_NAMES = new Set(WECHAT_TOOL_DECLS.map((t) => t.name));
const CREATOR_TOOL_NAMES = new Set(CREATOR_TOOL_DECLS.map((t) => t.name));
const MAC_CONTROL_TOOL_NAMES = new Set(MAC_CONTROL_TOOL_DECLS.map((t) => t.name));
import { coreText } from './i18n/index.ts';
import { petToolDescriber } from './pet-status.ts';
import { appLanguage, modelLanguage, replyLanguage, SUPPORTED_LANGUAGES } from './language.ts';
import { CONSOLE_PORT, DEPLOYMENT, DISPLAY_NAME, seed } from './seed.ts';
import { coopanionPersona, isTrustedPartnerReadText, type CoopanionPersona, type MemoryDeps } from './persona.ts';
import { COOPANION_TOOL_SCHEMA_DIGESTS, isTrustedWorldToolOutcome } from './tool-schema-roots.ts';
import { isAutonomousExploreTriggerTurn, resolveRuntimeForcedDomains, selectToolsForContext } from './tools/registry.ts';
import { HindsightMemory } from './memory/hindsight.ts';
import { RelationshipJournal } from './memory/journal.ts';
import { loadHindsightConfig, type HindsightFileConfig } from './memory/config.ts';
import { hindsightConfigGroup } from './memory/config-group.ts';
import { memoryToolDescribes } from './memory/tools.ts';
import { PromptProvenance } from './prompt-provenance.ts';
import { cleanSpeech } from './memory/format.ts';
import type { Cormini } from '../vendor/cortico/bots/cormini/persona/persona.ts';
import type { contextStageConfigGroup } from '../vendor/cortico/bots/cormini/persona/config.ts';
import type { CorminiConfig } from '../vendor/cortico/bots/cormini/index.ts';

/** The app's version, as the Electron main process passes it; `dev` in a development run. */
const APP_VERSION = process.env.COOPANION_VERSION ?? 'dev';
const TEST_CHANNEL = process.env.CORTICO_TEST_CHANNEL === '1';
/** The program directory; crash reports name files relative to it. */
const APP_ROOT = fileURLToPath(new URL('../', import.meta.url));
/** The last version the `coopanion` World told Coo about, in the deployment directory. */
const NOTICE_FILE = 'notice.json';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function watchLanguage(config: CoreConfig, onChange: (language: Language) => void): void {
  let value: unknown = config.language;
  Object.defineProperty(config, 'language', {
    enumerable: true,
    configurable: true,
    get: () => value,
    set: (next: unknown) => {
      const was = appLanguage(value);
      value = next;
      if (appLanguage(next) !== was) onChange(appLanguage(next));
    },
  });
}

/** Files in the workspace (Coo's memory), `.git` left out; stops counting at `cap`. */
function countFiles(dir: string, cap = 10_000): number {
  let n = 0;
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (n >= cap) return;
      if (e.name === '.git') continue;
      if (e.isDirectory()) walk(join(d, e.name));
      else n += 1;
    }
  };
  try { walk(dir); } catch { /* unreadable: what was counted so far */ }
  return n;
}





/** Cormini's bot definition, its Persona class and its context config group, from the staged Cortico. */
async function cormini(deps: MemoryDeps) {
  const load = <T>(...path: string[]) => import(pathToFileURL(join(repoRoot(), 'bots', 'cormini', ...path)).href) as Promise<T>;
  const [definition, persona, config] = await Promise.all([
    load<{ default: BotDefinition<CorminiConfig> }>('index.ts'),
    load<{ Cormini: typeof Cormini }>('persona', 'persona.ts'),
    load<{ contextStageConfigGroup: typeof contextStageConfigGroup }>('persona', 'config.ts'),
  ]);
  return { definition: definition.default, Persona: coopanionPersona(persona.Cormini, deps), contextGroup: config.contextStageConfigGroup('cormini') };
}

export async function main(): Promise<void> {
  let pet: DesktopPetWorld | null = null;
  /** Set once the bot exists; the pet's menu reads it only after the pet page connects. */
  let bus: WakeBus | null = null;
  /** Set once the bot exists. */
  let core: Core<CoreConfig> | null = null;
  /** Set once the deployment is loaded. */
  let config: CoreConfig | null = null;
  let notice: NoticeWorld | null = null;
  let personaWorkspaceRoot = '';
  const opencodeSettings = (): OpencodeConfigSection => {
    const raw = config
      ? getByPath(config as unknown as Record<string, unknown>, 'worlds.opencode') as Partial<OpencodeConfigSection> | undefined
      : undefined;
    return readOpencodeConfig({ ...OPENCODE_DEFAULTS, ...(raw ?? {}), enabled: raw?.enabled === true });
  };
  const allowedOpencodeRoots = () => opencodeWorkRoots(opencodeSettings()).map((root) => {
    try { return realpathSync(root); } catch { return resolve(root); }
  });
  const canonicalRoot = (root: string) => {
    try { return realpathSync(root); } catch { return resolve(root); }
  };
  const home = deploymentRoot();
  const deployDir = join(home, DEPLOYMENT);
  const promptProvenance = new PromptProvenance();
  const videoWorkspaceRoot = join(deployDir, 'video');
  /** Set once the durable policy store exists; the gate only reads it during a later action. */
  let workspacePolicyGeneration = (): string => '';
  const wechatSettings = () => readWeChatConfig(
    config ? (getByPath(config as unknown as Record<string, unknown>, 'worlds.wechat') as Record<string, unknown> | undefined) : undefined,
  );
  const creatorSettings = () => readCreatorConfig(
    config ? (getByPath(config as unknown as Record<string, unknown>, 'worlds.creator') as Record<string, unknown> | undefined) : undefined,
  );
  const gate = createCompanionActionGate({
    getConfig: () => config,
    deployDir,
    videoWorkspaceRoot,
    getPersonaWorkspaceRoot: () => personaWorkspaceRoot,
    canonicalRoot,
    opencodeSettings,
    allowedOpencodeRoots,
    getWorkspacePolicyGeneration: () => workspacePolicyGeneration(),
    wechatSettings,
  });
  /** Rules, the pending queue and daily quota for Coo's own low-risk workspace writes. */
  const workspacePermissions = new WorkspacePermissionStore({
    file: join(deployDir, 'workspace-permissions.json'),
    timezone: () => config?.timezone ?? 'UTC',
    onPending: (pending) => {
      const text = coreText(language()).workspaceAction;
      process.send?.({ type: 'companion:notify', title: text.pendingTitle, body: text.pendingBody(pending.count, pending.path) });
    },
  });
  workspacePolicyGeneration = () => workspacePermissions.generation();
  const actionReceiptFile = join(deployDir, 'browser', 'task-actions.json');
  const taskJournalFile = join(deployDir, 'browser', 'task-journal.json');
  let actionReceipts: BrowserTaskActionJournal | null = null;
  let taskJournal: TaskContinuationJournal | null = null;
  let activeResumeTaskId: string | null = null;
  try {
    actionReceipts = new BrowserTaskActionJournal(actionReceiptFile);
    actionReceipts.recoverInterrupted();
  } catch (err) {
    console.warn('[companion] ActionReceiptLedger unavailable:', err);
    actionReceipts = null; /* Browser and CUA writes fail closed if the ledger is unreadable */
  }
  try {
    taskJournal = new TaskContinuationJournal(taskJournalFile);
    taskJournal.recoverAfterRestart();
    activeResumeTaskId = taskJournal.findResumableTask()?.taskId ?? null;
  } catch { taskJournal = null; }
  const desktopInputInstanceId = randomUUID();
  const cuaTaskGrants = new Map<string, string>();
  const browserBridge = new BrowserBridge();

  /** The app language as the live config has it, Chinese before the config is loaded. */
  const language = () => appLanguage(config?.language);
  /** Extra figure pack directories besides the data directory's `figures/`. */
  const packRoots = (process.env.COOPANION_PACK_ROOTS ?? '').split(delimiter).filter(Boolean);
  const desktopStyleExemplars = new WeChatStyleExemplarStore(join(deployDir, 'wechat', 'style-exemplars.json'));
  const desktopStyleFeedback = new WeChatStyleFeedbackStore(join(deployDir, 'wechat'));
  const desktopPragmaticLexicon = new PragmaticLexiconStore(join(deployDir, 'continuous-growth', 'pragmatic-lexicon.json'));
  const resolveVisionEndpoint = (): WeChatVisionEndpoint | null => {
    if (!config?.providers) return null;
    const isAllowedSidecar = (name: string, entry: NonNullable<CoreConfig['providers']>[string] | undefined): boolean => {
      if (!entry) return false;
      if (name === 'local-qwen35' || entry.kind === 'llamacpp' || entry.kind === 'openai-responses-compat') return false;
      if (entry.multimodal !== true) return false;
      const baseUrl = typeof entry.baseUrl === 'string' ? entry.baseUrl.trim() : '';
      const model = typeof entry.spec?.model === 'string' ? entry.spec.model.trim() : '';
      return Boolean(baseUrl && model);
    };
    const toEndpoint = (name: string, entry: NonNullable<CoreConfig['providers']>[string]): WeChatVisionEndpoint | null => {
      const baseUrl = typeof entry.baseUrl === 'string' ? entry.baseUrl.trim() : '';
      const model = typeof entry.spec?.model === 'string' ? entry.spec.model.trim() : '';
      if (!baseUrl || !model) return null;
      const apiKey = entry.secret ? secretReader(join(providersRoot(), name, '.env'))(entry.secret) : '';
      if (entry.secret && !apiKey) return null;
      const extraHeaders: Record<string, string> = {};
      if (baseUrl.includes('opencode.ai')) extraHeaders['x-opencode-session'] = 'coopanion-wechat-vision';
      return {
        baseUrl,
        model,
        ...(apiKey ? { apiKey } : {}),
        ...(Object.keys(extraHeaders).length ? { headers: extraHeaders } : {}),
      };
    };

    // Priority 1: opencode-go (multimodal: true, deepseek-v4.1-flash, standard /chat/completions).
    const opencodeGo = config.providers['opencode-go'];
    if (isAllowedSidecar('opencode-go', opencodeGo) && opencodeGo) {
      const ep = toEndpoint('opencode-go', opencodeGo);
      if (ep) return ep;
    }

    // Priority 2+: any other multimodal Chat Completions provider, strictly excluding local-qwen35 / llamacpp.
    const ranked = Object.entries(config.providers)
      .filter(([name, entry]) => name !== 'opencode-go' && isAllowedSidecar(name, entry))
      .sort(([aName, a], [bName, b]) => {
        const score = (name: string, p: typeof a) =>
          (name.includes('opencode-go') ? 10 : 0)
          + (p.multimodal === true ? 5 : 0)
          + (p.kind === 'coo' ? 3 : 0);
        return score(bName, b) - score(aName, a);
      });
    for (const [name, entry] of ranked) {
      const ep = toEndpoint(name, entry);
      if (ep) return ep;
    }
    return null;
  };
  const DESKTOP_PET = desktopPetDefinition({
    cuaDriver: {
      binaryPath: process.env.CORTICO_CUA_DRIVER_BIN ?? '',
      endpoint: 'unix-socket',
      socketPath: process.env.CORTICO_CUA_DRIVER_SOCKET ?? '',
      session: process.env.CORTICO_CUA_DRIVER_SESSION ?? '',
      lifecycle: 'external-managed',
    },
    // `displayName` of the live config: a rename reaches the menu header, the chat page and computer use's question without a restart
    botName: () => DISPLAY_NAME,
    packRoots: () => packRoots,
    describeTool: petToolDescriber(language),
    // the menu's header lends pause/resume, settings and quit; its dress tile opens the settings window's dress page, the typing bubble's expand button its chat page
    controls: {
      isPaused: () => bus?.isPaused() ?? false,
      setPaused: (paused) => {
        if (paused) {
          for (const taskId of cuaTaskGrants.keys()) gate.revokeTask(taskId);
          cuaTaskGrants.clear();
        }
        bus?.setPaused(paused);
      },
      openSettings: () => process.send?.({ type: 'companion:open', path: '' }),
      openChat: () => process.send?.({ type: 'companion:open', path: '#/chat' }),
      openCuaSettings: () => process.send?.({ type: 'companion:open', path: '#/pet?cua=enable' }),
      quit: () => process.send?.({ type: 'companion:quit' }),
      quitLabel: () => coreText(language()).quit,
    },
    modelLanguage: () => modelLanguage(config?.language),
    replyLanguage: () => replyLanguage(config?.language),
    language,
    stylePromptHint: () => {
      const cfg = wechatSettings();
      const bundle = desktopStyleExemplars.recall('日常聊天 吐槽 平淡 无所谓 别闹', 'chitchat', 4);
      const feedback = desktopStyleFeedback.snapshot();
      const bias = affectWorldRef?.toLexiconBias();
      const lexicon = desktopPragmaticLexicon.selectForPrompt({
        perValence: 3,
        ...(bias ? { valenceCounts: bias } : {}),
      });
      return buildDesktopPetStyleHint(cfg.bannedPhrases, bundle, feedback, lexicon, coo?.getInteractionToneNotes(4) ?? []);
    },
    getSkillPlaybooksHint: () => coo?.getSkillPlaybooksHint('desktop_cua') ?? null,
    describeImage: async ({ bytes, mime }) => {
      const ext = mime === 'image/png' ? '.png' : mime === 'image/webp' ? '.webp' : mime === 'image/gif' ? '.gif' : '.jpg';
      const tmpFile = join(tmpdir(), `coopanion-pet-img-${randomUUID()}${ext}`);
      try {
        writeFileSync(tmpFile, bytes);
        const endpoint = resolveVisionEndpoint();
        const [vis, ocrText] = await Promise.all([
          endpoint
            ? describeImageWithVisionEndpoint({ filePath: tmpFile, mimeType: mime, purpose: 'photo', detail: true, endpoint }).catch(() => null)
            : Promise.resolve(null),
          extractLocalImageOcr(tmpFile).catch(() => ''),
        ]);
        const caption = vis?.caption?.trim() || undefined;
        const ocr = ocrText.trim() || undefined;
        return caption || ocr ? { ...(caption ? { caption } : {}), ...(ocr ? { ocrText: ocr } : {}) } : null;
      } catch {
        return null;
      } finally {
        try { unlinkSync(tmpFile); } catch { /* ignore */ }
      }
    },
    styleRewriter: {
      isVoiceActive: () => {
        const sv = getByPath(config as unknown as Record<string, unknown>, 'worlds.streamvoice') as { enabled?: boolean; readSay?: boolean } | undefined;
        const dpSpeech = getByPath(config as unknown as Record<string, unknown>, 'worlds.desktop-pet.speech') as { enabled?: boolean } | undefined;
        const streamVoiceOn = Boolean(sv && sv.enabled !== false && sv.readSay !== false);
        const petSpeechOn = readCapabilities(config).petSyllableSound && dpSpeech?.enabled === true;
        return streamVoiceOn || petSpeechOn;
      },
      sanitizeBanned: (text) => {
        const cfg = wechatSettings();
        const feedback = desktopStyleFeedback.snapshot();
        return sanitizeBannedWeChatPhrases(text, [...(cfg.bannedPhrases ?? []), ...(feedback?.bannedPhrases ?? [])]);
      },
      rewriteText: async (draftText, { lastUserText }) => {
        const cfg = wechatSettings();
        const feedback = desktopStyleFeedback.snapshot();
        const extraBanned = [...(cfg.bannedPhrases ?? []), ...(feedback?.bannedPhrases ?? [])];
        if (cfg.styleRewriteMode === 'off' || !cfg.localStyleModelUrl) {
          const cleaned = sanitizeBannedWeChatPhrases(draftText, extraBanned);
          return cleaned !== draftText ? cleaned : null;
        }
        const intentMode = lastUserText ? classifyWeChatIntent(lastUserText) : undefined;
        const outcome = await rewriteWeChatStyleWithLocalRouter({
          draftText,
          baseUrl: cfg.localStyleModelUrl,
          model: cfg.localStyleModelName || 'local-wechat-rewriter',
          mode: cfg.styleRewriteMode,
          preservePunctuation: true,
          intentMode,
          lastUserText,
          extraBanned,
          audit: { enabled: cfg.styleRewriteAuditLog === true, channel: 'desktop_text' },
        });
        if (outcome.rewritten) {
          console.info('[desktop-pet] bubble style-rewritten by local router', {
            model: cfg.localStyleModelName || 'local-wechat-rewriter',
            latencyMs: outcome.latencyMs,
            draftChars: draftText.length,
            rewrittenChars: outcome.text.length,
          });
          return outcome.text;
        }
        return null;
      },
    },
    cuaEnabled: () => readCapabilities(config).desktopCua,
    syllableSoundEnabled: () => readCapabilities(config).petSyllableSound,
    guestAvatarEnabled: () => readCapabilities(config).opencodeGuestAvatar,
    realtimeTouchVoice: () => readAffectConfig(config).realtimeTouchVoice,
    onTouch: (touch, now) => {
      const outcome = affectWorldRef?.ingestTouchWithWake(touch, now);
      if (outcome?.wakeNow === true) {
        streamVoiceWorldRef?.hushMicroReaction('boundary-wake');
        return {
          wakeNow: true,
          wakeTrigger: 'flush',
          suppressBaseWake: true,
          archiveOnly: true,
        };
      }
      const rtEnabled = readAffectConfig(config).realtimeTouchVoice;
      const loopState = coreLoopStatusRef?.().phase.state ?? 'idle';
      if (rtEnabled && loopState === 'idle') {
        const moodBucket = affectWorldRef?.toTouchReactionMood() ?? 'calm_neutral';
        const picked = touchReactionSelector.pick({
          moodBucket,
          zone: touch.zone,
          gesture: touch.kind,
          sensitivity: touch.sensitivity,
          sensitive: touch.sensitive,
          shaken: touch.shaken,
          crashed: touch.crashed,
          lang: modelLanguage(config?.language) === 'en' ? 'en' : 'zh',
          now,
        });
        if (picked) {
          const spoken = streamVoiceWorldRef?.speakMicroReaction({
            text: picked.text,
            mood: picked.voiceMood,
            instruct: picked.instruct,
            speedDelta: picked.speedDelta,
            samplingProfile: picked.samplingProfile,
          });
          if (spoken?.ok && spoken.generationId) {
            pet?.emitTouchVoicePreview({
              generationId: spoken.generationId,
              text: picked.text,
              expression: picked.expression,
            });
          }
        }
        return {
          wakeNow: false,
          suppressBaseWake: true,
          archiveOnly: true,
        };
      }
      return {
        wakeNow: false,
        archiveOnly: true,
      };
    },
    onCreate: (world) => {
      pet = world;
      const mood = affectWorldRef?.toAmbientMoodHint();
      if (mood) world.setAmbientMood({ expression: mood.expression, intensity: mood.intensity, tag: mood.mood });
    },
    cuaInstanceId: desktopInputInstanceId,
    revokeCuaTask: (taskId) => {
      cuaTaskGrants.delete(taskId);
      gate.revokeTask(taskId);
      if (activeResumeTaskId === taskId) activeResumeTaskId = null;
      taskJournal?.cancelTask(taskId, 'revoked by CUA or user');
    },
    suspendCuaTask: (taskId) => {
      cuaTaskGrants.delete(taskId);
      gate.revokeTask(taskId);
    },
    resumeCuaTaskId: () => activeResumeTaskId,
    allowsOrdinaryCuaInput: ({ tool, target, expectedChange }) =>
      !bus?.isPaused() && gate.allowsOrdinaryDesktopStep(tool, { target, expectedChange, risk: 'REVERSIBLE_LOCAL' }),
    authorizeCuaInput: async (request) => {
      const receipts = actionReceipts;
      if (!receipts || bus?.isPaused()) return null;
      const ordinary = gate.allowsOrdinaryDesktopStep(request.tool, {
        target: request.target,
        expectedChange: request.expectedChange,
        risk: request.risk ?? 'EXTERNAL_MUTATION',
      });
      const risk = ordinary ? 'REVERSIBLE_LOCAL' : request.risk ?? 'EXTERNAL_MUTATION';
      const payloadDigest = hashContent(request.taskText);
      const duplicateKey = actionReceiptDuplicateKey('computer-input', request.target, payloadDigest, request.expectedChange);
      const journalTask = taskJournal?.ensureTask({
        taskId: request.taskId,
        objective: `${request.target.bundleId}:${request.tool}`,
        scope: 'desktop-ordinary-cua',
        allowedImpact: ['computer-input'],
      });
      const taskEpoch = journalTask?.generation ?? 1;
      let receipt;
      try {
        receipt = receipts.begin({
          taskId: request.taskId,
          intent: 'computer-input',
          action: request.tool,
          risk,
          target: request.target,
          payloadDigest,
          files: [],
          duplicateKey,
        });
        receipts.awaitingApproval(receipt.id);
      } catch {
        return null;
      }
      const matchedPlanned = taskJournal?.findPlannedStep(request.taskId, request.tool, request.target.bundleId) ?? null;
      const journalStepId = matchedPlanned?.stepId ?? receipt.id;
      if (!matchedPlanned) {
        taskJournal?.planStep(request.taskId, {
          stepId: journalStepId,
          intent: 'computer-input',
          tool: request.tool,
          target: { surface: 'desktop', bundleId: request.target.bundleId, snapshotRef: request.target.snapshotId },
          payloadDigest,
        });
      }
      let authorization;
      try {
        if (ordinary) {
          const ruleId = 'desktop-ordinary-background';
          authorization = await gate.requestDesktopStep({
            taskId: receipt.id,
            taskText: request.tool,
            expectedChange: request.expectedChange,
            risk,
            target: request.target,
            expiresInMs: 30_000,
            maxSteps: 1,
            policyRuleId: ruleId,
          }, async () => ({ approved: !bus?.isPaused(), channel: 'durable-rule', ruleId }));
        } else if (request.reuseTaskGrant) {
          const grantId = cuaTaskGrants.get(request.taskId);
          authorization = grantId ? gate.authorizeDesktopTaskStep(grantId, {
            target: request.target,
            expectedChange: request.expectedChange,
            risk,
          }) : null;
          if (!authorization) cuaTaskGrants.delete(request.taskId);
        } else if (request.maxSteps > 1 || request.unbounded) {
          const handle = await gate.requestDesktopTaskGrant({
            taskId: request.taskId,
            taskText: request.taskText,
            risk,
            target: request.target,
            expiresInMs: request.expiresInMs,
            maxSteps: request.maxSteps,
            unbounded: request.unbounded,
          }, request.confirmInCoreUi);
          if (handle) {
            cuaTaskGrants.set(request.taskId, handle.grantId);
            authorization = gate.authorizeDesktopTaskStep(handle.grantId, {
              target: request.target,
              expectedChange: request.expectedChange,
              risk,
            });
            if (!authorization) {
              cuaTaskGrants.delete(request.taskId);
              handle.revoke();
            }
          } else {
            authorization = null;
          }
        } else {
          authorization = await gate.requestDesktopStep({
            taskId: request.taskId,
            taskText: request.taskText,
            expectedChange: request.expectedChange,
            risk,
            target: request.target,
            expiresInMs: request.expiresInMs,
            maxSteps: 1,
          }, request.confirmInCoreUi);
        }
      } catch {
        receipts.finish(receipt.id, 'cancelled', 'the Core task grant could not be created');
        taskJournal?.recordReceipt(request.taskId, journalStepId, taskEpoch, { status: 'cancelled', note: 'grant creation failed' });
        return null;
      }
      if (!authorization) {
        receipts.finish(receipt.id, 'cancelled', 'the Core task grant was not approved');
        taskJournal?.recordReceipt(request.taskId, journalStepId, taskEpoch, { status: 'cancelled', note: 'grant not approved' });
        return null;
      }
      try {
        receipts.acting(receipt.id, authorization.grantDigest, authorization.approvedAt, authorization.expiresAt, Date.now(), {
          channel: authorization.approvalChannel,
          ...(ordinary ? { ruleId: 'desktop-ordinary-background' } : {}),
        });
      } catch {
        authorization.revoke();
        receipts.finish(receipt.id, 'cancelled', 'the approved grant could not be recorded');
        taskJournal?.recordReceipt(request.taskId, journalStepId, taskEpoch, { status: 'cancelled', note: 'acting record failed' });
        return null;
      }
      return {
        consume: (target, expectedChange) => {
          if (bus?.isPaused()) {
            authorization.revoke();
            receipts.finish(receipt.id, 'cancelled', 'the desktop task is paused');
            taskJournal?.recordReceipt(request.taskId, journalStepId, taskEpoch, { status: 'cancelled', note: 'paused' });
            return false;
          }
          const consumed = authorization.consume(target, expectedChange);
          if (!consumed) {
            receipts.finish(receipt.id, 'cancelled', 'the target evidence changed before dispatch');
            taskJournal?.recordReceipt(request.taskId, journalStepId, taskEpoch, { status: 'cancelled', note: 'target changed' });
          } else {
            taskJournal?.markDispatched(request.taskId, journalStepId, receipt.id, taskEpoch);
          }
          return consumed;
        },
        revoke: () => {
          authorization.revoke();
          receipts.finish(receipt.id, 'cancelled', 'the CUA step was revoked before dispatch');
          taskJournal?.recordReceipt(request.taskId, journalStepId, taskEpoch, { status: 'cancelled', note: 'revoked' });
        },
        complete: (result) => {
          const now = Date.now();
          const evidence = {
            source: 'cua-driver',
            status: result.effect,
            summary: result.effect,
            ...(result.summary ? { digest: hashContent(result.summary) } : {}),
            observedAt: now,
          };
          try {
            const note = `CUA driver effect: ${result.effect}`;
            if (result.outcome === 'ui-observed') {
              receipts.complete(receipt.id, { phase: 'verified', dispatchState: 'delivered', outcome: 'ui-observed', note, evidence }, now);
              taskJournal?.recordReceipt(request.taskId, journalStepId, taskEpoch, { status: 'verified', externalCheckDigest: evidence.digest, note }, now);
              if (activeResumeTaskId === request.taskId && taskJournal?.getTask(request.taskId)?.status === 'completed') activeResumeTaskId = null;
            } else if (result.outcome === 'cancelled') {
              receipts.complete(receipt.id, { phase: 'cancelled', dispatchState: 'not-dispatched', outcome: 'cancelled', note, evidence }, now);
              taskJournal?.recordReceipt(request.taskId, journalStepId, taskEpoch, { status: 'cancelled', note }, now);
            } else {
              receipts.complete(receipt.id, { phase: 'unknown', dispatchState: result.dispatchState, outcome: 'unknown', note, evidence }, now);
              taskJournal?.recordReceipt(request.taskId, journalStepId, taskEpoch, { status: 'unknown', note }, now);
            }
          } catch { /* an acting receipt remains unresolved and recovers as unknown */ }
        },
      };
    },
    onBotChange: () => (notice as NoticeWorld | null)?.acceptCurrent(),
    onSkin: (skin) => followPetLook(join(deploymentRoot(), DEPLOYMENT), skin, (pet as DesktopPetWorld | null)?.packs() ?? [], language()),
  });
  // the system's language, as the Electron main process read it; Chinese when the Core runs without it
  const system = process.env.COOPANION_SYSTEM_LANGUAGE;
  seed(home, isLanguage(system) ? system : 'zh');
  const NOTICE = noticeDefinition({
    version: APP_VERSION,
    notesDir: join(APP_ROOT, 'docs', 'releases'),
    stateFile: join(deployDir, NOTICE_FILE),
    alarmsFile: join(deployDir, 'alarms.json'),
    newInstall: () => config === null || !hasKey(config),
    read: (path) => (config ? getByPath(config as unknown as Record<string, unknown>, path) : undefined),
    petConnected: () => (pet as DesktopPetWorld | null)?.petState().connected === true,
    refreshTools: async () => { if (core?.loop.modulePrefixDrift().length) await core.loop.reloadSystemPrefix(); },
    onCreate: (world) => { notice = world; },
    label: () => coreText(language()).noticeLabel,
  });
  /** Coopanion's config group; the console reads this object, retitled in place when the app language changes. */
  const settingsGroup = companionGroup('zh');
  const capabilitiesGroup = capabilitiesConfigGroup('zh');
  const hindsightGroup = hindsightConfigGroup('zh');
  const animeStudioGroup = animeStudioConfigGroup('zh');
  const wechatGroup = wechatConfigGroup('zh');
  const creatorGroup = creatorConfigGroup('zh');
  const affectGroup = affectConfigGroup('zh');
  const longTerm = new HindsightMemory();
  const journal = new RelationshipJournal();
  let nextProactiveWakeAt: number | null = null;
  let lastProactiveTopic: ProactiveTopicKind | null = null;
  let browserWorldRef: BrowserWorld | null = null;
  let wechatWorldRef: WeChatWorld | null = null;
  let creatorWorldRef: CreatorWorld | null = null;
  let affectWorldRef: AffectWorld | null = null;
  let streamVoiceWorldRef: StreamVoiceWorld | null = null;
  let coreLoopStatusRef: (() => { phase: { state: string } }) | null = null;
  const touchReactionSelector = new TouchReactionSelector(1800);
  let latestWeChatPulse: WeChatSocialActivitySignal | null = null;
  const desktopMonitor = new DesktopContextMonitor({
    desktopAwareness: () => readProactiveHeartbeat(config).desktopAwareness,
    musicAwareness: () => readProactiveHeartbeat(config).musicAwareness,
  });
  const attentionTrigger = new DesktopAttentionTrigger({
    enabled: () => {
      const petCfg = config ? (getByPath(config as unknown as Record<string, unknown>, 'worlds.desktop-pet') as Record<string, unknown> | undefined) : undefined;
      return (typeof petCfg?.autoScreenInteract === 'boolean' ? petCfg.autoScreenInteract : true) && readProactiveHeartbeat(config).desktopAwareness;
    },
    cooldownSec: () => {
      const petCfg = config ? (getByPath(config as unknown as Record<string, unknown>, 'worlds.desktop-pet') as Record<string, unknown> | undefined) : undefined;
      return typeof petCfg?.autoScreenCooldownSec === 'number' ? petCfg.autoScreenCooldownSec : 180;
    },
    isBusy: () => {
      if (!coo || !core || readResourcePressure().paused) return true;
      const st = core.loop.getStatus();
      return st.paused || st.phase.state !== 'idle' || st.phase.running.length > 0;
    },
    onTrigger: (_snap, prompt) => {
      coo?.injectSystemNotice('desktop-attention', prompt);
    },
  });
  desktopMonitor.onSnapshotChange((snap) => {
    const hour = new Date().getHours();
    pet?.pushContextSignal({
      category: snap.category,
      appName: snap.category === 'private' ? null : snap.appName,
      frontAppFullscreen: snap.frontAppFullscreen,
      dwellSeconds: snap.dwellSeconds,
      nowPlaying: snap.nowPlaying ? { player: snap.nowPlaying.player, track: snap.nowPlaying.track, artist: snap.nowPlaying.artist } : null,
      idleSeconds: snap.idleSeconds ?? 0,
      lateNight: hour < 5,
      highLoad: readResourcePressure().paused,
    });
  });
  desktopMonitor.onSample((snap) => {
    attentionTrigger.evaluate(snap);
  });
  const pomodoroManager = new PomodoroManager(({ label, durationMinutes }) => {
    affectWorldRef?.ingestDesktopSignal({ pomodoroCompleted: true });
    const noticeText = buildPomodoroCompletePrompt(modelLanguage(config?.language), label, durationMinutes);
    coo?.injectSystemNotice('pomodoro', noticeText);
  });
  const autonomousExploreScheduler = new AutonomousExplorationScheduler({
    stateFile: join(deployDir, 'proactive', 'autonomous-explore-state.json'),
  });
  const tryTriggerAutonomousExplore = (
    now: Date,
    quietSeconds: number,
    opts: { source: 'heartbeat' | 'timer'; quietHoursActive?: boolean; desktopIdleSeconds?: number | null },
  ): string | null => {
    const exploreCfg = readAutonomousExploreConfig(
      getByPath((config ?? {}) as unknown as Record<string, unknown>, 'companion.autonomousExplore'),
    );
    const pomodoroStatus = pomodoroManager.status();
    const exploreDecision = autonomousExploreScheduler.evaluate({
      config: exploreCfg,
      now,
      quietSeconds,
      pomodoroActive: Boolean(pomodoroStatus?.active),
      quietHoursActive: opts.quietHoursActive ?? false,
      resourcePaused: readResourcePressure().paused,
      browserBusy: Boolean(browserWorldRef?.isBusyForAutonomousExplore({ nowMs: now.getTime() })),
      activeCreatorTask: Boolean(creatorWorldRef?.hasRunningCreatorPipeline({ nowMs: now.getTime() })),
      idleExplorerRunning: Boolean(coo?.isIdleExplorerRunning()),
    });
    if (!exploreDecision.trigger) {
      if (opts.source === 'heartbeat' && exploreDecision.reason !== 'disabled') {
        console.info('[autonomous-explore] skipped', {
          reason: exploreDecision.reason,
          quietSeconds,
          desktopIdleSeconds: opts.desktopIdleSeconds ?? null,
        });
      }
      return null;
    }
    const effectiveMode = exploreDecision.mode === 'platforms' && exploreCfg.openWebEnabled && exploreCfg.platforms.length > 0
      ? 'unified'
      : exploreDecision.mode;
    console.info('[autonomous-explore] triggered', {
      source: opts.source,
      mode: effectiveMode,
      triggerKind: exploreDecision.triggerKind,
      sessionNumberToday: exploreDecision.sessionNumberToday,
      maxSessionsForMode: exploreDecision.maxSessionsForMode,
      quietSeconds,
    });
    autonomousExploreScheduler.recordStart(now, exploreDecision.triggerKind, effectiveMode);
    browserWorldRef?.beginAutonomousExploreSession({
      mode: effectiveMode,
      muteAudio: exploreCfg.muteAudio,
      maxWritesPerSession: exploreCfg.maxWritesPerSession,
      allowSocialInteract: exploreCfg.allowSocialInteract,
      maxMinutesPerSession: exploreCfg.maxMinutesPerSession,
    });
    const perms = readBrowserPermissions(config);
    const exploreLang = modelLanguage(config?.language);
    const platforms = exploreCfg.platforms.map((id) => {
      const meta = AUTONOMOUS_EXPLORE_PLATFORM_META[id];
      const interactAllowed = exploreCfg.allowSocialInteract
        && perms.actions
        && (meta.siteDomain === 'douyin.com'
          ? perms.douyinAutonomousInteract && perms.autonomousInteractSites.includes('douyin.com')
          : perms.autonomousInteractSites.includes(meta.siteDomain));
      return {
        id,
        label: exploreLang === 'en' ? meta.labelEn : meta.labelZh,
        entryUrl: meta.entryUrl,
        interactAllowed,
      };
    });
    const affectForExplore = affectWorldRef?.toProactiveSummary() ?? null;
    return buildAutonomousExplorePrompt({
      lang: exploreLang,
      now,
      mode: effectiveMode,
      triggerKind: exploreDecision.triggerKind,
      sessionNumberToday: exploreDecision.sessionNumberToday,
      maxSessionsPerDay: exploreDecision.maxSessionsForMode,
      maxMinutesPerSession: exploreCfg.maxMinutesPerSession,
      maxWritesPerSession: exploreCfg.maxWritesPerSession,
      allowSocialInteract: exploreCfg.allowSocialInteract,
      muteAudio: exploreCfg.muteAudio,
      platforms,
      interestSummary: coo?.getExplorationPreferenceSummary() ?? null,
      selfEvolutionSummary: coo?.getSelfEvolutionPromptHint(280) ?? null,
      exploreMoodCue: affectForExplore?.exploreMoodCue ?? null,
    });
  };
  const promptWorkspaceWrite: WorkspacePrompt = async (prompt) => {
    if (!pet) return 'unavailable';
    const text = coreText(language()).workspaceAction;
    const label = prompt.operation === 'delete' ? text.deleteFile
      : prompt.operation === 'append' ? text.appendFile : text.fileWrite;
    const details = `${prompt.path} — ${prompt.bytes} bytes — sha256 ${prompt.digest}`;
    const scope = prompt.ruleEligible
      ? `\n\n${text.alwaysScope(prompt.scope)}`
      : `\n\n${text.highRisk}`;
    const question = text.question(label, prompt.path, details) + scope;
    const answer = await pet.confirm(question, prompt.ruleEligible ? [text.yes, text.always, text.no] : [text.yes, text.no]);
    return (answer === 'dismissed' ? 'no' : answer) as WorkspacePromptAnswer;
  };
  /** OpenCode and video worlds keep their own per-operation confirmation; no durable rule applies. */
  const confirmWorldWorkspaceAction = async (request: Pick<FileSystemActionAuthorizationRequest, 'action' | 'target' | 'taskText' | 'files'>): Promise<boolean> => {
    const text = coreText(language()).workspaceAction;
    const label = request.action === 'file-write' ? text.fileWrite : text.commandExecution;
    const target = request.target.path === '.' ? request.target.workspaceRoot : join(request.target.workspaceRoot, request.target.path);
    const files = request.files.map((file) => `${file.path} — ${file.bytes} bytes — sha256 ${file.digest}`).join('\n');
    const details = [request.taskText, ...(files ? [`Approved files:\n${files}`] : [])].join('\n');
    return (await pet?.confirm(text.question(label, target, details), [text.yes, text.no]) ?? 'unavailable') === 'yes';
  };
  const authorizeWorkspaceWrite = async (request: FileSystemActionAuthorizationRequest): Promise<WorkspaceAuthorization> => {
    const appendPaths = parseWorkspaceAppendPaths(getByPath(
      (config ?? {}) as unknown as Record<string, unknown>,
      'companion.workspaceAppendPath',
    ));
    if (isWorkspaceAppendPreapproved({
      action: request.action,
      actionName: request.actionName,
      expectedChange: request.expectedChange,
      target: request.target,
      files: request.files,
    }, personaWorkspaceRoot, appendPaths, canonicalRoot)) {
      return { decision: 'AUTO_ALLOW', reason: 'legacy-append-path', channel: 'durable-rule', ruleId: 'legacy-append-path' };
    }
    const file = request.files[0];
    return workspacePermissions.authorize({
      workspaceRoot: request.target.workspaceRoot,
      absolutePath: join(request.target.workspaceRoot, request.target.path),
      path: request.target.path,
      tool: request.actionName,
      operation: request.operation ?? 'create',
      targetState: request.targetState ?? 'absent',
      baseDigest: request.baseDigest ?? null,
      payloadDigest: request.payloadDigest,
      payloadBytes: file?.bytes ?? 0,
      deltaBytes: request.deltaBytes ?? (file?.bytes ?? 0),
      mime: file?.mime ?? '',
      source: request.target.source,
      taskId: request.taskId,
      sessionId: request.sessionId ?? 'main',
      background: request.background ?? true,
    }, promptWorkspaceWrite);
  };

  const base = await cormini({
    canonicalPersona: true,
    memory: longTerm,
    reloadPrefix: async () => { await core?.loop.reloadSystemPrefix(); },
    sourceSafeToolResults: true,

    modelLanguage: () => modelLanguage(config?.language),
    growth: () => readGrowth(config),
    growthStateFile: join(deployDir, 'growth.json'),
    authorizeGrowthPolicyAction: request => authorizeFileSystemActionEx(actionReceipts, gate, request, {
      authorize: async candidate => ({
        decision: candidate.target.instanceId === 'coopanion-growth-policy'
          && candidate.target.path === GROWTH_POLICY_FILE && canonicalRoot(candidate.target.workspaceRoot) === canonicalRoot(deployDir)
          && candidate.action === 'file-write' && candidate.files.length === 1 && candidate.files[0]?.path === GROWTH_POLICY_FILE
          && (readGrowth(config).autoApply === true || ['growth-policy-revoke', 'growth-policy-focus-context', 'growth-policy-owner-review'].includes(candidate.actionName))
          ? 'AUTO_ALLOW' : 'DENY',
        reason: 'bounded-growth-policy-target', channel: 'durable-rule', ruleId: 'growth-controlled-policy',
      }),
    }),
    paused: () => core?.bus.isPaused() === true || readResourcePressure().paused,
    timezone: () => config?.timezone ?? 'UTC',
    authorizeWorkspaceAction: (request) => authorizeFileSystemActionEx(
      actionReceipts,
      gate,
      request,
      { authorize: authorizeWorkspaceWrite },
    ),
    actionReceipts: () => actionReceipts,
    workspacePermissions,
    promptProvenance,
    getSidecarEndpoint: () => resolveVisionEndpoint(),
    getDesktopSnapshot: () => desktopMonitor.snapshot(),
    getPomodoroStatus: () => pomodoroManager.status(),
    getTopicFocus: () => creatorSettings().douyinTopicFocus ?? [],
    isAutonomousExploreActive: () => Boolean(browserWorldRef?.isAutonomousExploreActive()),
    getAutonomousExploreStatus: () => autonomousExploreScheduler.snapshot(
      readAutonomousExploreConfig(getByPath((config ?? {}) as unknown as Record<string, unknown>, 'companion.autonomousExplore')),
    ),
    onExploreAffect: (signal) => {
      affectWorldRef?.ingestExploreOutcome({
        kind: 'learned',
        count: signal.count,
        summary: signal.summary,
      });
    },
    proactiveTick: (quietSeconds) => {
      const hb = readProactiveHeartbeat(config);
      if (!hb.enabled) return null;
      const now = new Date();
      if (isWithinQuietHours(now, hb.quietHoursStart, hb.quietHoursEnd)) return null;
      // Independent autonomous Douyin story-video scheduler (M5 + v1.2 P3): checked BEFORE ownerHeartbeatRoute
      // so unfinished story_video drafts or golden-window autonomous creation are never swallowed by WeChat/desktop chitchat,
      // while strictly respecting active Pomodoro focus sessions.
      const desktopSnap = desktopMonitor.snapshot();
      affectWorldRef?.ingestDesktopSignal({
        quietMinutes: Math.floor(quietSeconds / 60),
        lateNight: now.getHours() >= 23 || now.getHours() < 5,
        continuousCodingMinutes: desktopSnap.category === 'coding' ? Math.floor((desktopSnap.dwellSeconds ?? 0) / 60) : 0,
        appCategory: desktopSnap.category,
      });
      const pomodoroStatus = pomodoroManager.status();
      const storyTrigger = creatorWorldRef?.getAutonomousDouyinStoryTrigger(now, {
        idleSeconds: desktopSnap.idleSeconds ?? quietSeconds,
        pomodoroActive: Boolean(pomodoroStatus?.active),
      }) ?? null;
      if (storyTrigger) {
        return storyTrigger.prompt;
      }
      const explorePrompt = tryTriggerAutonomousExplore(now, quietSeconds, {
        source: 'heartbeat',
        quietHoursActive: false,
        desktopIdleSeconds: desktopSnap.idleSeconds ?? null,
      });
      if (explorePrompt) {
        return explorePrompt;
      }
      const freshPulse = latestWeChatPulse && (now.getTime() - latestWeChatPulse.at <= 2 * 3_600_000)
        ? { mood: latestWeChatPulse.mood, highlight: latestWeChatPulse.highlight }
        : null;
      const socialDigest = wechatWorldRef?.getDesensitizedGrowthDigest(24, now.getTime())?.summaryText ?? null;
      const affectSummary = affectWorldRef?.toProactiveSummary() ?? null;
      const built = buildProactiveTickPrompt({
        lang: modelLanguage(config?.language),
        now,
        quietSeconds,
        desktop: desktopSnap,
        pomodoro: pomodoroStatus,
        focusAlertMinutes: hb.focusAlertMinutes,
        lastTopic: lastProactiveTopic,
        socialDigest,
        socialPulse: freshPulse,
        curiositySparkHint: coo?.getCuriositySparkHint() ?? null,
        douyinAutonomousHint: creatorWorldRef?.getAutonomousDouyinOpportunity(now) ?? null,
        affectSnapshot: affectSummary?.privateSummary ?? null,
      });
      lastProactiveTopic = built.topic;
      const route = wechatWorldRef?.ownerHeartbeatRoute(quietSeconds, now.getTime());
      if (route?.channel === 'silent') return null;
      if (route?.channel === 'wechat') return `[system] The owner has been away from the desktop for at least 25 minutes. If a gentle check-in is appropriate, use wechat_proactive_check(target="owner") then wechat_send to chat_id=${route.chatId}. Do not call pet_say or pet_ask for this check-in. Respect cooldown, unanswered backoff and quiet hours. Unfinished conversation cues: ${JSON.stringify(route.openLoops ?? [])}. If you use a supplied cue, pass its ID in wechat_send.used_open_loop_ids. Do not disclose private desktop activity.`;
      return built.text;
    },
  });
  /** Coo's Persona, once the bot is built. */
  let coo: CoopanionPersona | null = null;
  const definitionBase: BotDefinition<CorminiConfig> = {
    ...base.definition,
    declares: [CONSOLE.id, DESKTOP_PET.id, NOTICE.id, BROWSER_ID, PROACTIVE_ID, AFFECT_ID, WECHAT_ID, CREATOR_ID, STREAMVOICE_ID, MAC_CONTROL_ID],
    // Cormini's tools under the same names; the memory differs by PARTNER.md and the version history
    describe: {
      tools: [...(base.definition.describe?.tools ?? []), ...memoryToolDescribes({ memory: () => null })],
      memory: {
        form: {
          zh: '工作区里的文本文件（CONSTITUTION.md、SELF.md、SELF.history.md、mind/、agenda/、self-review/、PARTNER.md、partner/）加 Git 版本历史，再接原生情感状态与本机 Hindsight 长期记忆：每轮对话自动写入，会话开始时注入画像、情感余波和关系摘要，记不清时用 memory_search 查。',
          en: 'Text files in the workspace (CONSTITUTION.md, SELF.md, SELF.history.md, mind/, agenda/, self-review/, PARTNER.md, partner/) with Git history, plus native affect state and local Hindsight long-term memory: each turn is retained automatically, a portrait, emotional lingering state and relationship summary are injected at session start, and memory_search looks things up on demand.',
        },
      },
    },
    defaults: () => ({
      ...base.definition.defaults(),
      displayName: DISPLAY_NAME,
      web: { port: TEST_CHANNEL ? 0 : CONSOLE_PORT, theme: SOLIS_XI_SCHEME },
      // Cormini's 6/12 end a computer-use task partway through; 20/40 are the caps the desktop-pet
      // e2e harnesses give their persona
      rounds: { soft: 45, hard: 90 },
      context: { ...base.definition.defaults().context, maxTokens: 64_000, keepRatio: 0.25 },
      features: { ...CAPABILITIES_DEFAULTS },
      permissions: {
        browser: { ...BROWSER_PERMISSIONS_DEFAULTS, actions: false },
      },
      companion: {
        contextRing: false,
        workspaceAppendPath: '',
        growth: { ...GROWTH_DEFAULTS, enabled: false },
        autonomousExplore: { ...DEFAULT_AUTONOMOUS_EXPLORE },
      },
    }),
    // Cormini's own build with Coo's Persona class; the workspace is snapshotted before Coo can write to it
    build: (loaded, worlds) => {
      const cfg = loaded.config;
      cfg.displayName = DISPLAY_NAME;
      const memoryOverrides = getByPath(loaded.config as unknown as Record<string, unknown>, 'hindsight') as Partial<HindsightFileConfig> | undefined;
      const memoryConfig = loadHindsightConfig(loaded.rootDir, memoryOverrides);
      const memoryLog = {
        warn: (message: string, data?: unknown) => console.warn(message, data ?? ''),
        error: (message: string, data?: unknown) => console.error(message, data ?? ''),
      };
      // W4 compatibility: an old dual-track switch may still be in config.json. It is read by
      // nothing now; workspace files are never historical sources, and the value cannot re-open
      // the old path. The line is auditable and does not rewrite the person's config.
      if (getByPath(loaded.config as unknown as Record<string, unknown>, 'w3.legacyReadMode') !== undefined) {
        memoryLog.warn('[memory] w3.legacyReadMode is ignored after W4; workspace files are never historical memory');
      }
      longTerm.configure(loaded.rootDir, memoryLog, memoryOverrides);
      promptProvenance.configure({ rootDir: loaded.rootDir, memoryDir: loaded.memoryDir });
      journal.configure({
        memory: longTerm,
        rootDir: loaded.rootDir,
        timezone: cfg.timezone,
        enabled: memoryConfig.enabled && memoryConfig.affection.enabled,
        log: memoryLog,
      });
      const persona = new base.Persona({
        memoryDir: loaded.memoryDir,
        context: () => cfg.context,
        rounds: { ...cfg.rounds },
        worlds,
        orientationOverrideFile: join(loaded.rootDir, 'prompts', 'ORIENTATION.md'),
        firstTurnDir: join(loaded.rootDir, 'prompts'),
        tickDelayMs: (now) => {
          const paused = readResourcePressure().paused;
          if (paused) {
            nextProactiveWakeAt = null;
            return null;
          }
          const hb = readProactiveHeartbeat(cfg);
          if (hb.enabled) {
            if (isWithinQuietHours(now, hb.quietHoursStart, hb.quietHoursEnd)) {
              nextProactiveWakeAt = null;
              return null;
            }
            const mins = pickRandomHeartbeatMinutes(hb);
            const delayMs = mins * 60_000;
            nextProactiveWakeAt = now.getTime() + delayMs;
            console.info('[proactive-heartbeat] next random wake scheduled', {
              minutes: mins,
              range: `${hb.minMinutes}-${hb.maxMinutes}`,
              nextWakeAt: new Date(nextProactiveWakeAt).toISOString(),
            });
            return delayMs;
          }
          nextProactiveWakeAt = null;
          return cfg.tick?.intervalMinutes == null ? null : cfg.tick.intervalMinutes * 60_000;
        },
      });
      sourceMapEndTurnReceipts(persona);
      personaWorkspaceRoot = loaded.memoryDir;
      persona.snapshot(APP_VERSION);
      coo = persona;
      return {
        persona,
        requireCompleteEvidence: true,
        trustedToolSchemaDigests: [...COOPANION_TOOL_SCHEMA_DIGESTS],
        trustedProviderModules: [LLAMACPP_PROVIDER, RESPONSES_PROVIDER, COO, CHATGPT_PROVIDER],
        worldPromptTrust: (world) => {
          const trust = world === pet
            ? { templateDigests: DESKTOP_PET_TRUSTED_TEMPLATE_DIGESTS, independentVariables: true }
            : coopanionWorldPromptTrust(world);
          return trust ? {
            ...trust,
            deploymentOverride: (path: string, digest: string) => promptProvenance.verifyWorldTemplate(world.id, path, digest),
          } : undefined;
        },
        worldEventTrust: (world, event) => (world === pet
          && (['desktop-pet.message', 'desktop-pet.speech', 'desktop-pet.touch', 'desktop-pet.self', 'desktop-pet.figure'].includes(event.type)
            || (['desktop-pet.answer', 'desktop-pet.guide-answer'].includes(event.type) && pet.admitUserAnswer(event))))
          || (world.id === BROWSER_ID && ['browser.closed', 'browser.unresolved'].includes(event.type))
          || (world.id === WECHAT_ID && event.type === 'wechat.message' && event.meta?.canTriggerLocalWrite === true),
        worldToolOutcomeTrust: (world, tool, outcome) => (world === pet && (
          (tool === 'pet_say' && pet.admitSayReceipt(outcome))
          || (tool === 'pet_ask' && pet.admitAskReceipt(outcome))
          || (tool === 'pet_act' && pet.admitActReceipt(outcome))
          // Every other pet tool (move/set/quiet and the CUA helpers) answers with a Host-rendered
          // template about the pet's own screen or settings; without admission the next request
          // would be blocked for a line the Host itself wrote.
          || !['pet_say', 'pet_ask', 'pet_act'].includes(tool)
        )) || (
          // Browser/AnimeStudio/Proactive/WeChat/Creator/MacControl/StreamVoice/Coopanion/OpenCode/Codex
          // World outcomes are Host-formatted readouts/receipts validated against exact per-world allowlists
          // (zero wildcards; excludes opencode_answer and default-disabled wechat_send_voice).
          isTrustedWorldToolOutcome(world.id, tool, outcome)
        ),
        worldDeferredTrust: (world, type, rendered) => notice !== null && world === notice
          && ((type === 'coopanion.updated' && notice.admitUpdate(rendered))
            || (type === 'coopanion.settings-changed' && notice.admitSettingsChange(rendered))
            || ((type === 'coopanion.alarm' || type === 'coopanion.alarm-cancelled') && notice.admitAlarmNotice(rendered))),
        toolTextTrust: (tool, text) => isTrustedEndTurnReceipt(tool, text)
          || isTrustedMemorySearchNotice(tool, text) || isTrustedMemoryWriteReceipt(tool, text) || isTrustedGrowthToolText(tool, text)
          || (coo?.trustWorkspaceToolText(tool, text) ?? false)
          || (tool === 'read_file' && isTrustedPartnerReadText(text)),
        selectToolsForRequest: (records, schemas) => {
          // If a previous autonomous exploration wakeup ended via `end_turn` without ever opening
          // the browser, clear its pending mute/write-cap guardrails before an unrelated turn runs.
          if (!browserWorldRef?.currentPageUrl() && !isAutonomousExploreTriggerTurn(records)) {
            browserWorldRef?.endAutonomousExploreSession();
          }
          const progressive = process.env.COOPANION_PROGRESSIVE_TOOLS !== '0';
          const forcedDomains = progressive
            ? resolveRuntimeForcedDomains({
                records,
                hasActiveUnfinishedTasks: creatorWorldRef?.hasActiveUnfinishedTasks() ?? false,
                liveBrowserUrl: browserWorldRef?.currentPageUrl() ?? '',
                autonomousExploreActive: Boolean(browserWorldRef?.isAutonomousExploreActive()),
              })
            : undefined;
          const capabilities = readCapabilities(cfg);
          return selectToolsForContext(records, schemas, {
            enabled: progressive,
            ...(forcedDomains?.size ? { forcedDomains } : {}),
            capabilities,
          });
        },
        onPromptWrite: ({ key, path, content }) => {
          const effective = key === 'orientation' || key === 'constitution' ? content.trim() : content;
          promptProvenance.attest({ key, path, content: effective });
        },
        onPromptReset: ({ key }) => {
          promptProvenance.revoke(key);
        },
        onPromptAttest: (documents) => {
          const attested: string[] = [];
          const skipped: string[] = [];
          for (const doc of documents) {
            const effective = doc.key === 'orientation' || doc.key === 'constitution' ? doc.content.trim() : doc.content;
            if (promptProvenance.attest({ key: doc.key, path: doc.path, content: effective })) attested.push(doc.key);
            else skipped.push(doc.key);
          }
          const partner = join(loaded.memoryDir, 'PARTNER.md');
          try {
            if (existsSync(partner) && promptProvenance.attest({
              key: 'partner', path: partner, content: readFileSync(partner, 'utf8'),
            })) attested.push('partner');
          } catch { /* the partner file stays un-attested; its paragraphs remain withheld */ }
          return { attested, skipped };
        },
        onStart: () => persona.startRhythm(),
        onStop: () => { persona.stopRhythm(); persona.stopGrowth(); },
        webUi: {
          configGroups: [base.contextGroup, settingsGroup, capabilitiesGroup, hindsightGroup, affectGroup, animeStudioGroup, wechatGroup, creatorGroup],
          status: () => ({ context: { maxTokens: cfg.context.maxTokens, softRatio: cfg.context.softRatio } }),
          configOptions: (kind) => (kind === LANGUAGE_OPTIONS ? SUPPORTED_LANGUAGES.map((value) => ({ value, label: LANGUAGE_NAMES[value] })) : []),
        },
      };
    },
  };
  const BROWSER = browserDefinition({
    bridge: browserBridge,
    selfTime: () => readSelfTime(config),
    modelLanguage: () => modelLanguage(config?.language),
    language: () => language(),
    gate,
    ask: (question, choices) => pet?.confirm(question, choices) ?? Promise.resolve('unavailable'),
    journalFile: join(deployDir, 'browser', 'actions.json'),
    replyJournalFile: join(deployDir, 'browser', 'replies.json'),
    taskJournalFile: join(deployDir, 'browser', 'task-actions.json'),
    workspaceDir: join(deployDir, 'workspace'),
    mediaDir: join(deployDir, 'data', 'video', 'media'),
    ...(actionReceipts ? { taskJournal: actionReceipts } : {}),
    transcribe: (pcm) => pet
      ? pet.transcribePcm(pcm)
      : Promise.resolve({ text: '', error: 'the desktop pet is not running' }),
    onSessionEnd: () => coo?.restartRhythm(),
    hasActiveCreatorTask: () => creatorWorldRef?.hasRunningCreatorPipeline() ?? false,
    chatgptImageEnabled: () => readCapabilities(config).chatgptImage,
    googleFlowEnabled: () => readCapabilities(config).googleFlow,
    onDouyinLearning: (input) => coo?.recordDouyinBrowseLearning(input) ?? null,
    extractDouyinVideoText: async (videoUrl) => {
      const cli = creatorWorldRef?.getDouyinCliAdapter();
      if (!cli) return { ok: false, error: 'douyin_cli_unavailable' };
      const res = await cli.extractVideoText(videoUrl);
      if (!res.ok) return { ok: false, error: res.error ?? 'extract_video_text_failed' };
      return { ok: true, text: res.data?.text ?? '', ...(res.data?.title ? { title: res.data.title } : {}) };
    },
    getSkillPlaybooksHint: () => coo?.getSkillPlaybooksHint('browser') ?? null,
    onWorldCreated: (world) => { browserWorldRef = world; },
  });
  const OPENCODE = opencodeDefinition({
    enabled: () => readCapabilities(config).opencodeAgent,
    modelLanguage: () => modelLanguage(config?.language),
    // the avatar beside the pet; gated by opencodeGuestAvatar capability
    onState: (state) => { if (readCapabilities(config).opencodeGuestAvatar) pet?.guest(state); },
    authorizeAction: (request, confirmInCoreUi) => authorizeFileSystemAction(actionReceipts, gate, request, confirmInCoreUi),
    confirmAction: confirmWorldWorkspaceAction,
  });

  const ANIME_STUDIO = animeStudioDefinition({
    modelLanguage: () => modelLanguage(config?.language),
    language: () => language(),
    enabled: () => readCapabilities(config).animeStudio,
    command: () => String(getByPath(config as unknown as Record<string, unknown>, 'worlds.anime-studio.command') ?? ''),
    scriptPath: () => String(getByPath(config as unknown as Record<string, unknown>, 'worlds.anime-studio.scriptPath') ?? ''),
    comfyuiUrl: () => String(getByPath(config as unknown as Record<string, unknown>, 'worlds.anime-studio.comfyuiUrl') ?? ''),
    timeoutMs: () => {
      const raw = Number(getByPath(config as unknown as Record<string, unknown>, 'worlds.anime-studio.timeoutMs'));
      return Number.isFinite(raw) && raw > 0 ? raw : 60_000;
    },
    experienceLogFile: join(deployDir, 'browser', 'growth', 'operation-experiences.jsonl'),
    aestheticRecipesHint: () => coo?.getAnimeStudioRecipesHint() ?? '',
  });
  const ANIME_STUDIO_TRUSTED = {
    ...ANIME_STUDIO,
    create: (ctx: Parameters<typeof ANIME_STUDIO.create>[0]) => withTrustedWorldVariables(ANIME_STUDIO.create(ctx)),
  } as WorldDefinition<WorldSection>;
  const PROACTIVE = proactiveDefinition({
    modelLanguage: () => modelLanguage(config?.language),
    language: () => language(),
    heartbeatConfig: () => readProactiveHeartbeat(config),
    monitor: desktopMonitor,
    pomodoro: pomodoroManager,
    nextWakeAt: () => nextProactiveWakeAt,
    autonomousExploreStatus: () => ({
      ...autonomousExploreScheduler.snapshot(
        readAutonomousExploreConfig(
          getByPath((config ?? {}) as unknown as Record<string, unknown>, 'companion.autonomousExplore'),
        ),
      ),
    }),
  });
  const PROACTIVE_TRUSTED = {
    ...PROACTIVE,
    create: (ctx: Parameters<typeof PROACTIVE.create>[0]) => withTrustedWorldVariables(PROACTIVE.create(ctx)),
  } as WorldDefinition<WorldSection>;
  const AFFECT = affectDefinition({
    modelLanguage: () => modelLanguage(config?.language),
    language: () => language(),
    readConfig: () => readAffectConfig(config),
    dataDir: join(deployDir, 'affect'),
    onCreated: (world) => {
      affectWorldRef = world;
    },
    onStateChange: (world, change) => {
      if (change) longTerm.retainAffectChange({ ...change });
      const mood = world.toAmbientMoodHint();
      (pet as DesktopPetWorld | null)?.setAmbientMood(
        mood ? { expression: mood.expression, intensity: mood.intensity, tag: mood.mood } : null,
      );
    },
  });
  const AFFECT_TRUSTED = {
    ...AFFECT,
    create: (ctx: Parameters<typeof AFFECT.create>[0]) => withTrustedWorldVariables(AFFECT.create(ctx)),
  } as WorldDefinition<WorldSection>;
  const MAC_CONTROL = macControlDefinition({
    modelLanguage: () => modelLanguage(config?.language),
    language: () => language(),
    enabled: () => readCapabilities(config).macControl,
    getSkillPlaybooksHint: () => coo?.getSkillPlaybooksHint('mac_control') ?? null,
    config: () => readMacControlConfig(config),
    workspaceRoot: () => join(deployDir, 'workspace'),
    extraAuthorizedRoots: () => [
      join(deployDir, 'data', 'video', 'media'),
      join(deployDir, 'video', 'media'),
    ],
    confirm: async (question: string) => {
      const choices: [string, string] = language() === 'en' ? ['Allow once', 'Deny'] : ['允许一次', '拒绝'];
      const answer = await (pet?.confirm(question, choices) ?? Promise.resolve('unavailable'));
      return answer === 'yes' || answer === choices[0];
    },
    authorizeDir: async (dirPath: string, actionLabel: string) => {
      const en = language() === 'en';
      const home = homedir();
      const displayDir = dirPath === home
        ? '~'
        : dirPath.startsWith(`${home}/`)
          ? `~/${dirPath.slice(home.length + 1)}`
          : dirPath;
      const question = en
        ? `Allow Xi to access this folder (${actionLabel})?\n${displayDir}`
        : `允许 Xi 访问该目录（${actionLabel}）？\n${displayDir}`;
      const choices: [string, string, string] = en
        ? ['Allow once', 'Always allow folder', 'Deny']
        : ['允许一次', '始终允许该目录', '拒绝'];
      const answer = await (pet?.confirm(question, choices) ?? Promise.resolve('unavailable'));
      if (answer === 'always' || answer === choices[1]) {
        const currentDirs = readMacControlConfig(config).authorizedDirs;
        const nextDirs = [...new Set([...currentDirs, displayDir])];
        const serialized = nextDirs.join(', ');
        if (config) {
          setByPath(config as unknown as Record<string, unknown>, 'worlds.mac-control.authorizedDirs', serialized);
        }
        try {
          updateJsonObject(join(deployDir, 'config.json'), (raw) => {
            setByPath(raw, 'worlds.mac-control.authorizedDirs', serialized);
          });
        } catch (err) {
          console.warn('[mac-control] failed to persist authorizedDirs to config.json:', err);
        }
        return 'always';
      }
      if (answer === 'yes' || answer === choices[0]) return 'once';
      return 'deny';
    },
  });
  const MAC_CONTROL_TRUSTED = {
    ...MAC_CONTROL,
    create: (ctx: Parameters<typeof MAC_CONTROL.create>[0]) => withTrustedWorldVariables(MAC_CONTROL.create(ctx)),
  } as WorldDefinition<WorldSection>;
  const WECHAT = wechatDefinition({
    modelLanguage: () => modelLanguage(config?.language),
    language: () => language(),
    readConfig: wechatSettings,
    socialDataDir: join(deployDir, 'wechat'),
    timezone: () => config?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
    getPresenceHint: () => formatSanitizedPresenceHint(desktopMonitor.snapshot(), pomodoroManager.status()),
    getDesktopSnapshot: () => desktopMonitor.snapshot(),
    focusActive: () => pomodoroManager.status()?.active === true,
    outboundRoots: () => [
      join(deployDir, 'workspace'),
      join(deployDir, 'video', 'media'),
      join(deployDir, 'data', 'video', 'media'),
      join(deployDir, 'wechat', 'group-generated'),
    ],
    groupTaskExecutor: {
      isBusy: () => browserWorldRef?.isDelegatedTaskBusy() ?? false,
      runWebLookup: (req) => browserWorldRef
        ? browserWorldRef.executeDelegatedWebLookup(req)
        : Promise.resolve({ ok: false, error: 'browser_unavailable' }),
      runWebImageGeneration: (req) => browserWorldRef
        ? browserWorldRef.executeDelegatedWebImageGeneration(req)
        : Promise.resolve({ ok: false, error: 'browser_unavailable' }),
    },
    retainSocial: (text, meta) => coo?.retainWeChatSocial(text, meta) ?? null,
    socialSourceVisible: documentId => coo?.wechatSocialSourceVisible(documentId) ?? false,
    gate,
    receipts: () => actionReceipts,
    confirmSend: async (chatId, text, bundleId) => {
      const preview = text.length > 160 ? `${text.slice(0, 160)}…` : text;
      const question = language() === 'en'
        ? `Send WeChat message via isolated replica (${bundleId}) to ${chatId}?\n\n${preview}`
        : `确认通过独立微信副本（${bundleId}）向 ${chatId} 发送以下消息？\n\n${preview}`;
      const choices: [string, string] = language() === 'en' ? ['Send', 'Cancel'] : ['确认发送', '取消'];
      const answer = await (pet?.confirm(question, choices) ?? Promise.resolve('unavailable'));
      return answer === 'yes' || answer === choices[0];
    },
    experienceLogFile: join(deployDir, 'browser', 'growth', 'operation-experiences.jsonl'),
    getSkillPlaybooksHint: () => coo?.getSkillPlaybooksHint('wechat') ?? null,
    getInteractionToneNotes: () => coo?.getInteractionToneNotes(4) ?? [],
    onOutboundReplySent: (text) => {
      desktopPragmaticLexicon.markUsedFromReplyText(text);
      coo?.recordSkillPlaybookFeedback('wechat', 'helpful');
    },
    onWorldCreated: (world) => { wechatWorldRef = world; },
    onSocialActivity: (signal) => {
      latestWeChatPulse = signal;
      affectWorldRef?.ingestWeChatPulse({
        kind: signal.mood === 'calm' ? 'quiet_gap' : signal.mood === 'excited' ? 'group_buzz' : 'warm_chat',
        summary: signal.highlight,
      });
    },
    getVisionEndpoint: () => resolveVisionEndpoint(),
    onEpisodicSignal: (signal) => coo?.recordWeChatEpisodicSignal(signal),
    getReadyMemes: (limit) => coo?.getReadyWeChatMemes(limit) ?? [],
    getAmbientMoodHint: () => affectWorldRef?.toSocialAmbientMood() ?? null,
    getPublicSelfCard: () => {
      const cr = creatorSettings();
      const activeProviderId = config?.activeProvider || '';
      const activeModel = activeProviderId
        ? (config?.providers?.[activeProviderId]?.spec?.model ?? null)
        : null;
      const constitutionPath = join(deployDir, 'workspace', 'CONSTITUTION.md');
      let constitutionText: string | null = null;
      if (existsSync(constitutionPath)) {
        try { constitutionText = readFileSync(constitutionPath, 'utf8'); } catch { constitutionText = null; }
      }
      const caps = readCapabilities(config);
      return buildWeChatPublicSelfCard({
        constitutionText,
        creatorEnabled: cr.enabled,
        douyinAccountName: cr.douyinAccountName,
        xhsEnabled: Boolean(caps.xhsCli || cr.xhsCliAccount || cr.xhsMcpUrl),
        activeModel,
      });
    },
    onOwnerMessage: (msg) => creatorWorldRef?.handleWeChatOwnerMessage(msg) ?? null,
    onOwnerDmSent: (text) => { affectWorldRef?.noteTurnSentiment(classifyTurnReplyValence(text)); },
  });
  const WECHAT_TRUSTED = {
    ...WECHAT,
    create: (ctx: Parameters<typeof WECHAT.create>[0]) => withTrustedWorldVariables(WECHAT.create(ctx)),
  } as WorldDefinition<WorldSection>;
  const CREATOR = creatorDefinition({
    modelLanguage: () => modelLanguage(config?.language),
    language: () => language(),
    readConfig: creatorSettings,
    workspaceDir: join(deployDir, 'workspace'),
    runtimeDir: join(dirname(deployDir), 'runtimes', 'creator'),
    experienceLogFile: join(deployDir, 'browser', 'growth', 'operation-experiences.jsonl'),
    getSkillPlaybooksHint: () => coo?.getSkillPlaybooksHint('creator') ?? null,
    gate,
    getVisionEndpoint: () => resolveVisionEndpoint(),
    getLocalStyleModel: () => {
      const wc = wechatSettings();
      return wc.styleRewriteMode !== 'off' && wc.localStyleModelUrl
        ? { baseUrl: wc.localStyleModelUrl, model: wc.localStyleModelName || 'local-wechat-rewriter' }
        : null;
    },
    getXhsLocalStyleModel: () => {
      const cr = creatorSettings();
      const url = typeof cr.xhsLocalStyleModelUrl === 'string' ? cr.xhsLocalStyleModelUrl.trim() : '';
      return url
        ? { baseUrl: url, model: cr.xhsLocalStyleModelName?.trim() || 'xhs-rewriter-v1-7b' }
        : null;
    },
    getExtraBannedPhrases: () => {
      const wc = wechatSettings();
      const feedback = desktopStyleFeedback.snapshot();
      return [...(wc.bannedPhrases ?? []), ...(feedback?.bannedPhrases ?? [])];
    },
    sendOwnerWeChat: (payload) => wechatWorldRef
      ? wechatWorldRef.sendOwnerNotice(payload)
      : Promise.resolve({ ok: false, error: 'wechat_world_unavailable' }),
    douyinBrowserPublisher: (req) => browserWorldRef
      ? browserWorldRef.executeVerifiedCreatorDouyinPublish(req)
      : Promise.resolve({ ok: false, stage: 'PRE_PUBLISH_ABORT', error: 'browser_world_unavailable' }),
    creativeCanvasRenderer: (req) => browserWorldRef
      ? browserWorldRef.renderCreativeCanvas(req)
      : Promise.resolve({ ok: false, error: 'browser_world_unavailable' }),
    getDouyinGrowthBriefs: (opts) => {
      const cfg = creatorSettings();
      return coo?.getDouyinGrowthTopicBriefs({
        ...opts,
        observationPillars: opts?.observationPillars ?? cfg.douyinObservationPillars,
        topicFocus: opts?.topicFocus ?? cfg.douyinTopicFocus,
      }) ?? null;
    },
    hydrateDouyinStorySource: (nodeIds, opts) => coo?.hydrateDouyinStorySource(nodeIds, opts) ?? Promise.resolve(null),
    markDouyinGrowthConsumed: (input) => coo?.markDouyinGrowthTopicsConsumed(input),
    listDouyinStoryPoolCandidates: (opts) => coo?.listDouyinStoryPoolCandidates(opts) ?? [],
    getDouyinStoryPoolItem: (id) => coo?.getDouyinStoryPoolItem(id) ?? null,
    updateDouyinStoryPoolStatus: (input) => Boolean(coo?.updateDouyinStoryPoolStatus(input)),
    recordDouyinGrowthFeedback: (input) => coo?.recordDouyinPerformanceFeedback(input) ?? null,
    douyinCliEnabled: () => readCapabilities(config).douyinCli,
    xhsCliEnabled: () => readCapabilities(config).xhsCli,
    onOutcome: (outcome) => { affectWorldRef?.ingestCreatorOutcome(outcome); },
    onWorldCreated: (world) => { creatorWorldRef = world; },
  });
  const CREATOR_TRUSTED = {
    ...CREATOR,
    create: (ctx: Parameters<typeof CREATOR.create>[0]) => withTrustedWorldVariables(CREATOR.create(ctx)),
  } as WorldDefinition<WorldSection>;
  const CONSOLE_TRUSTED = {
    ...CONSOLE,
    create: (ctx: Parameters<typeof CONSOLE.create>[0]) => withTrustedConsoleVariables(CONSOLE.create(ctx)),
  } as WorldDefinition<WorldSection>;
  const OPENCODE_TRUSTED = {
    ...OPENCODE,
    create: (ctx: Parameters<typeof OPENCODE.create>[0]) => withTrustedWorldVariables(OPENCODE.create(ctx)),
  } as WorldDefinition<WorldSection>;
  const CODEX_TRUSTED = {
    ...CODEX,
    create: (ctx: Parameters<typeof CODEX.create>[0]) => withTrustedWorldVariables(
      CODEX.create({ ...ctx, enabled: () => readCapabilities(config).codexAgent } as Parameters<typeof CODEX.create>[0]),
    ),
  } as WorldDefinition<WorldSection>;
  const STREAMVOICE_TRUSTED = {
    ...streamVoiceDefinition,
    create: (ctx: Parameters<typeof streamVoiceDefinition.create>[0]) => {
      const world = streamVoiceDefinition.create(ctx);
      streamVoiceWorldRef = world as StreamVoiceWorld;
      if ('setBaselineMoodProvider' in world && typeof (world as { setBaselineMoodProvider?: unknown }).setBaselineMoodProvider === 'function') {
        (world as {
          setBaselineMoodProvider: (fn: () => { mood: string; speedDelta?: number; intensity?: number; sharpTongue?: boolean } | null) => void;
        })
          .setBaselineMoodProvider(() => {
            const base = affectWorldRef?.toVoiceBaseline() ?? null;
            if (!base) return null;
            const mood = base.kind === 'angry' && base.sharpTongue && base.intensity >= 0.72 ? 'furious' : base.kind;
            return {
              mood,
              intensity: base.intensity,
              sharpTongue: base.sharpTongue,
              speedDelta: base.sharpTongue ? 0.025 : 0,
              ...(base.source ? { source: base.source } : {}),
            };
          });
      }
      return withTrustedWorldVariables(world);
    },
  } as WorldDefinition<WorldSection>;
  const bundled = [
    CONSOLE_TRUSTED,
    DESKTOP_PET,
    NOTICE,
    withBoundedWorldToolReceipts(STREAMVOICE_TRUSTED),
    withBoundedWorldToolReceipts(BROWSER as WorldDefinition<WorldSection>),
    withBoundedWorldToolReceipts(OPENCODE_TRUSTED),
    withBoundedWorldToolReceipts(CODEX_TRUSTED),
    withBoundedWorldToolReceipts(ANIME_STUDIO_TRUSTED),
    withBoundedWorldToolReceipts(PROACTIVE_TRUSTED),
    withBoundedWorldToolReceipts(AFFECT_TRUSTED),
    withBoundedWorldToolReceipts(WECHAT_TRUSTED),
    withBoundedWorldToolReceipts(CREATOR_TRUSTED),
    withBoundedWorldToolReceipts(MAC_CONTROL_TRUSTED),
  ] as WorldDefinition<WorldSection>[];

  // Retired external extension packages (now removed or consolidated into built-in workspace packages).
  const RETIRED_EXTENSION_PACKAGES = [
    'cortico-world-qq',
    'cortico-world-tts',
    'cortico-world-audio-play',
    'cortico-world-affinity-alont1',
    'cortico-world-streamvoice',
  ] as const;
  // extension providers must be registered before endpoints are resolved
  const extensions = await loadExtensions(repoRoot(), {
    reserved: bundled.map((w) => w.id),
    reservedProviders: [...providerModules.map((m) => m.id), COO.id, CHATGPT_PROVIDER.id],
    retiredPackages: RETIRED_EXTENSION_PACKAGES,
  });
  registerProviderModules([COO, CHATGPT_PROVIDER, ...extensions.providers]);
  extensions.webUiAssets.push(...bundledWebUiAssets([
    { id: DESKTOP_PET.id, packageName: 'cortico-world-desktop-pet' },
  ]), ...appWebUiAsset(NOTICE_ID, join(APP_ROOT, 'build', 'panels', 'coopanion'), APP_VERSION));
  const definition = withWorlds(definitionBase, [
    ...bundled,
    ...extensions.worlds,
  ]);

  const loaded = loadDeployment(definition, deployDir, repoRoot(), join(repoRoot(), 'bots', 'cormini'), providersRoot());
  const growthDisabled = migrateLegacyGrowthConfig(loaded.rootDir, loaded.config, {
    warn: (message, data) => console.warn(message, data ?? ''),
  });
  if (growthDisabled) console.info('[growth] disabled the previously saved schedule until G2 acceptance');
  config = loaded.config;
  Object.assign(settingsGroup, companionGroup(language()));
  Object.assign(capabilitiesGroup, capabilitiesConfigGroup(language()));
  Object.assign(hindsightGroup, hindsightConfigGroup(language()));
  Object.assign(affectGroup, affectConfigGroup(language()));
  Object.assign(animeStudioGroup, animeStudioConfigGroup(language()));
  Object.assign(wechatGroup, wechatConfigGroup(language()));
  Object.assign(creatorGroup, creatorConfigGroup(language()));
  watchLanguage(loaded.config, (next) => {
    Object.assign(settingsGroup, companionGroup(next));
    Object.assign(capabilitiesGroup, capabilitiesConfigGroup(next));
    Object.assign(hindsightGroup, hindsightConfigGroup(next));
    Object.assign(affectGroup, affectConfigGroup(next));
    Object.assign(animeStudioGroup, animeStudioConfigGroup(next));
    Object.assign(wechatGroup, wechatConfigGroup(next));
    Object.assign(creatorGroup, creatorConfigGroup(next));
    process.send?.({ type: 'companion:language', language: next });
    (pet as DesktopPetWorld | null)?.refresh();
    followPetLook(deployDir, getByPath(loaded.config as unknown as Record<string, unknown>, 'worlds.desktop-pet.skin') as { figure?: string; scheme?: string } | undefined,
      (pet as DesktopPetWorld | null)?.packs() ?? [], next);
  });
  announceDataDir(loaded.dataDir);
  followPetLook(deployDir, getByPath(loaded.config as unknown as Record<string, unknown>, 'worlds.desktop-pet.skin') as { figure?: string; scheme?: string } | undefined,
    figurePacks([join(loaded.dataDir, 'figures'), ...packRoots]).packs, language());
  consumeBootFlags(loaded.dataDir);

  const bot = createBot(loaded, definition, { extensions });
  bus = bot.core.bus;
  core = bot.core;
  coreLoopStatusRef = () => bot.core.loop.getStatus();

  // a changed interval or switch re-arms the next self-review without a restart
  let growth = readGrowth(loaded.config);
  const growthTimer = setInterval(() => {
    const next = readGrowth(loaded.config);
    if (next.enabled === growth.enabled && next.everyDays === growth.everyDays) return;
    growth = next;
    coo?.restartGrowth();
  }, 5000);
  growthTimer.unref();
  // Independent 60s periodic check for autonomous exploration so chatting (noteActivity) never delays
  // exploration when idleActivateMinutes === 0 or during scheduled windows, while still respecting
  // quiet hours, active turns, Pomodoro, browser busy, and active creator tasks.
  const autonomousExploreTimer = setInterval(() => {
    if (!coo || !core || !config || bus?.isPaused() || readResourcePressure().paused) return;
    const exploreCfg = readAutonomousExploreConfig(
      getByPath(config as unknown as Record<string, unknown>, 'companion.autonomousExplore'),
    );
    if (!exploreCfg.enabled) return;
    if (
      exploreCfg.idleActivateMinutes > 0
      && exploreCfg.scheduledWindows.length === 0
      && exploreCfg.openWebScheduledWindows.length === 0
    ) return;
    const st = core.loop.getStatus();
    if (st.paused || st.phase.state !== 'idle' || st.phase.running.length > 0) return;
    if (browserWorldRef?.isAutonomousExploreActive()) return;
    const now = new Date();
    const hb = readProactiveHeartbeat(config);
    const quietHoursActive = isWithinQuietHours(now, hb.quietHoursStart, hb.quietHoursEnd);
    if (quietHoursActive) return;
    const prompt = tryTriggerAutonomousExplore(now, 0, {
      source: 'timer',
      quietHoursActive: false,
      desktopIdleSeconds: desktopMonitor.snapshot().idleSeconds ?? null,
    });
    if (prompt) {
      coo.injectSystemNotice('autonomous-explore', prompt);
    }
  }, 60_000);
  autonomousExploreTimer.unref();
  const writeTool = bot.core.toolLog.write.bind(bot.core.toolLog);
  bot.core.toolLog.write = (input) => {
    const entry = writeTool(input);
    if (!input.failed && input.args) {
      const rawSpeech = input.tool === 'pet_say' && typeof input.args.script === 'string'
        ? input.args.script
        : input.tool === 'pet_ask' && typeof input.args.question === 'string'
          ? input.args.question
          : '';
      const said = rawSpeech ? cleanSpeech(rawSpeech) : '';
      if (said) {
        coo?.retainCooOutput(said, { session: input.role, callId: entry.call, timestamp: entry.ts });
        try { desktopPragmaticLexicon.markUsedFromReplyText(said); } catch { /* best-effort */ }
      }
      if (rawSpeech) {
        affectWorldRef?.noteTurnSentiment(classifyTurnReplyValence(rawSpeech));
      }
    }
    const pbDomain = BROWSER_TOOL_NAMES.has(input.tool) ? 'browser'
      : CREATOR_TOOL_NAMES.has(input.tool) ? 'creator'
        : MAC_CONTROL_TOOL_NAMES.has(input.tool) ? 'mac_control'
          : input.tool.startsWith('pet_cua_') ? 'desktop_cua'
            : null;
    if (pbDomain) {
      coo?.recordSkillPlaybookFeedback(pbDomain, input.failed ? 'harmful' : 'helpful');
    }
    return entry;
  };
  hintFailures(bot.core, loaded.config, () => pet);
  delete process.env.COOPANION_CORE_EXIT;
  // without a key every model call fails: hold events until the home page saves one and resumes
  const keyMissing = !hasKey(loaded.config);
  if (keyMissing) bot.core.bus.setPaused(true);
  const { port } = await bot.start().catch(async (err: unknown) => {
    const tell = (msg: object) => new Promise<void>((done) => { if (!process.send?.(msg, () => done())) done(); });
    // the app says why, rather than restarting this Core into the same wall: another process holds the data
    // directory, or the console found no port to listen on (Cortico throws the last candidate's listen error)
    if (err instanceof InstanceLockedError) await tell({ type: 'companion:locked', pid: err.pid, file: err.file });
    const { code, port: last } = (err ?? {}) as { code?: string; port?: number };
    const from = loaded.config.web.port;
    if ((code === 'EADDRINUSE' || code === 'EACCES') && typeof last === 'number' && last >= from) await tell({ type: 'companion:ports-busy', from, to: last });
    throw err;
  });
  journal.start();
  const styleWarmupTimer = installVoiceSyncChunkRewriter({
    wechatSettings,
    desktopStyleFeedback,
  });
  process.send?.({ type: 'companion:ready', port, dataDir: loaded.dataDir, keyMissing, language: language() });
  if (readCapabilities(loaded.config).desktopCua && taskJournal && activeResumeTaskId && !bus?.isPaused()) {
    const resumeTaskId = activeResumeTaskId;
    void (async () => {
      const decision = await taskJournal.planResume(resumeTaskId, async (step) => {
        if (step.target.path && existsSync(step.target.path) && step.externalCheckDigest) {
          const digest = hashContent(readFileSync(step.target.path, 'utf8'));
          if (digest === step.externalCheckDigest) return { state: 'verified', digest, note: 'read-only disk SHA matched on restart' };
        }
        return { state: 'unknown', note: 'unverified step requires explicit read-only check before retry' };
      });
      console.info('[cua-resume] planResume', decision);
      if (!decision || !decision.nextStep || decision.status === 'cancelled' || decision.status === 'completed') {
        if (activeResumeTaskId === resumeTaskId) activeResumeTaskId = null;
        return;
      }
      await sleep(1500);
      const livePet = pet as DesktopPetWorld | null;
      if (!livePet || bus?.isPaused()) return;
      const next = decision.nextStep;
      const targetHint = next.target.bundleId ? `${next.target.bundleId}${next.target.windowTitle ? ` (${next.target.windowTitle})` : ''}` : '目标普通窗口';
      const resumePrompt = [
        `[系统自动续作 taskId=${decision.taskId} generation=${decision.generation}] Core 重启恢复：已验证跳过步骤 [${decision.skippedStepIds.join(', ')}]（严禁重复执行）。`,
        `请只使用 pet_cua_* 工具重新发现当前窗口（不要复用重启前旧 windowId），选中 ${targetHint}，执行待完成步骤 ${next.stepId}（工具=${next.tool}，意图=${next.intent}），并在动作前后各调用一次 pet_cua_accessibility 回读状态变化，最后简短汇报结果。`,
      ].join('\n');
      await livePet.pushContinuationResume(resumePrompt, { taskId: decision.taskId, stepId: next.stepId, generation: decision.generation });
    })().catch((err) => console.warn('[cua-resume] 续作编排失败', String(err)));
  }
  if (keyMissing) {
    process.send?.({ type: 'companion:open', path: '#/home' });
  }

  let stopping = false;
  const shutdown = async (reason: string) => {
    if (stopping) return;
    stopping = true;
    clearInterval(growthTimer);
    clearInterval(autonomousExploreTimer);
    clearInterval(styleWarmupTimer);
    journal.stop();
    const done = await Promise.race([
      bot.shutdown(reason).then(() => true),
      new Promise<false>((r) => setTimeout(() => r(false), 30_000)),
    ]);
    browserBridge.close();
    process.exit(done ? 0 : 1);
  };
  const update = sayUpdates(loaded.config, () => pet, () => false);
  process.on('message', (msg: { type?: string } & Partial<UpdateStep>) => {
    if (msg?.type === 'companion:shutdown') void shutdown('应用退出');
    else if (msg?.type === 'companion:update' && typeof msg.version === 'string' && (msg.phase === 'downloading' || msg.phase === 'ready' || msg.phase === 'failed')) {
      update({ phase: msg.phase, version: msg.version, reason: typeof msg.reason === 'string' ? msg.reason : undefined });
    }
  });
  process.on('disconnect', () => void shutdown('应用进程已退出'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  const log = bot.core.runlog.logger('process');
  process.on('uncaughtException', (err) => {
    log.emit('error', '未捕获异常,正在关机', { event: 'uncaught-exception', err });
    void shutdown('uncaughtException');
  });
  process.on('unhandledRejection', (reason) => {
    log.emit('error', '未处理的 promise 拒绝', { event: 'unhandled-rejection', err: reason });
  });
  // an exited main loop delivers nothing more; the app restarts a Core process that exits on its own
  bot.core.runlog.onWrite((entry) => {
    if (entry.event !== 'loop-exit') return;
    void shutdown('主循环异常退出');
  });
}
