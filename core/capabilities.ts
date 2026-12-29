/**
 * Unified "true dormancy" capability switches (`features.*`).
 *
 * All 10 optional capabilities default to `false`. When disabled, each capability
 * upholds the three-zero invariant:
 *   1. 0 bytes of `ENV_PROMPT` injected (via Cortico's native `envPromptVars() => null` or empty slot);
 *   2. 0 tool schemas exposed to the model;
 *   3. 0 child processes, sockets, or background timers started.
 */
import { getByPath, type ConfigGroup } from 'cortico/core/config-schema.ts';
import type { Language } from 'cortico/core/language.ts';

export interface CapabilitiesConfig {
  /** F06: Built-in desktop-pet syllable speech & snore sound effects. */
  petSyllableSound: boolean;
  /** F10: OpenCode desktop guest avatar beside the pet. */
  opencodeGuestAvatar: boolean;
  /** F51: ChatGPT web image generation tools (`browser_chatgpt_*`, 3 tools). */
  chatgptImage: boolean;
  /** F52: Local ComfyUI Anime Studio World (`anime_studio_*`, 5 tools). */
  animeStudio: boolean;
  /** F55: Desktop CUA mouse/keyboard automation (`pet_cua_*` + task continuation). */
  desktopCua: boolean;
  /** F56: OpenCode ACP coding agent World (`opencode_*`, 4 tools). */
  opencodeAgent: boolean;
  /** F57: Codex CLI coding agent World (`codex_*`, 4 tools). */
  codexAgent: boolean;
  /** F58: Google Flow web multimodal image & video generation (`browser_flow_*`, 4 tools). */
  googleFlow: boolean;
  /** F59: Douyin personal-account full-chain CLI operations with browser fallback. */
  douyinCli: boolean;
  /** F60: Xiaohongshu full-chain CLI operations with MCP pre-submit fallback. */
  xhsCli: boolean;
  /** F61: Native macOS local control World (`mac_*`, L1 + L2 + L3, owner desktop session only). */
  macControl: boolean;
}

export const CAPABILITIES_DEFAULTS: Readonly<CapabilitiesConfig> = Object.freeze({
  petSyllableSound: false,
  opencodeGuestAvatar: false,
  chatgptImage: false,
  animeStudio: false,
  desktopCua: false,
  opencodeAgent: false,
  codexAgent: false,
  googleFlow: false,
  douyinCli: false,
  xhsCli: false,
  macControl: true,
});

function readFlag(
  root: Record<string, unknown>,
  featureKey: keyof CapabilitiesConfig,
  legacyPath?: string,
): boolean {
  const direct = getByPath(root, `features.${featureKey}`);
  if (typeof direct === 'boolean') return direct;
  if (legacyPath) {
    const legacy = getByPath(root, legacyPath);
    if (typeof legacy === 'boolean') return legacy;
  }
  return CAPABILITIES_DEFAULTS[featureKey];
}

export function readCapabilities(config: unknown): CapabilitiesConfig {
  const root = (config && typeof config === 'object' ? config : {}) as Record<string, unknown>;
  return {
    petSyllableSound: readFlag(root, 'petSyllableSound'),
    opencodeGuestAvatar: readFlag(root, 'opencodeGuestAvatar'),
    chatgptImage: readFlag(root, 'chatgptImage'),
    animeStudio: readFlag(root, 'animeStudio', 'worlds.anime-studio.enabled'),
    desktopCua: readFlag(root, 'desktopCua', 'worlds.desktop-pet.cua.enabled'),
    opencodeAgent: readFlag(root, 'opencodeAgent', 'worlds.opencode.enabled'),
    codexAgent: readFlag(root, 'codexAgent', 'worlds.codex.enabled'),
    googleFlow: readFlag(root, 'googleFlow'),
    douyinCli: readFlag(root, 'douyinCli'),
    xhsCli: readFlag(root, 'xhsCli'),
    macControl: readFlag(root, 'macControl', 'worlds.mac-control.enabled'),
  };
}

export function capabilitiesConfigGroup(language: Language = 'zh'): ConfigGroup {
  const en = language === 'en';
  return {
    id: 'capabilities',
    owner: 'persona',
    schema: {
      type: 'object',
      title: en ? 'Optional Capabilities (Dormant by Default)' : '可选扩展能力（默认休眠）',
      properties: {
        'features.petSyllableSound': {
          type: 'boolean',
          title: en ? 'Built-in Pet Syllable & Snore Sounds' : '桌宠内置音节声与打鼾音效',
          description: en
            ? 'Enable built-in synthesized syllable sounds and snoring in the desktop pet (off by default when using local MLX voice).'
            : '开启桌宠内置合成音节声与打鼾音效（使用本地语音时默认关闭）。',
          'x-hot': true,
        },
        'features.opencodeGuestAvatar': {
          type: 'boolean',
          title: en ? 'OpenCode Guest Avatar' : 'OpenCode 桌面客串形象',
          description: en
            ? 'Show the companion guest avatar beside the pet when OpenCode tasks run (off by default).'
            : 'OpenCode 执行任务时在桌宠旁展示客串小人形象（默认关闭）。',
          'x-hot': true,
        },
        'features.chatgptImage': {
          type: 'boolean',
          title: en ? 'ChatGPT Web Image Tools' : 'ChatGPT 网页生图工具',
          description: en
            ? 'Expose the 3 ChatGPT web image generation tools in Browser World (off by default; Gemini web image stays active).'
            : '在浏览器中暴露 ChatGPT 网页生图 3 个工具（默认休眠；日常优先使用 Gemini 网页生图）。',
          'x-hot': true,
        },
        'features.animeStudio': {
          type: 'boolean',
          title: en ? 'Local ComfyUI Anime Studio' : '本地 ComfyUI 动漫工作室',
          description: en
            ? 'Expose the 5 local ComfyUI Anime Studio MCP tools and environment prompt (off by default).'
            : '启用本地 ComfyUI Anime Studio 5 个生图工具与环境提示（默认休眠，0 提示词 0 进程占用）。',
          'x-hot': true,
        },
        'features.desktopCua': {
          type: 'boolean',
          title: en ? 'Desktop Computer Use (CUA)' : '桌面键鼠操控（CUA）',
          description: en
            ? 'Enable desktop screenshot/mouse/keyboard tools (pet_cua_*) and restart task continuation (off by default).'
            : '启用桌面键鼠操控工具（pet_cua_*）与重启自动续作（默认休眠）。',
          'x-hot': true,
        },
        'features.opencodeAgent': {
          type: 'boolean',
          title: en ? 'OpenCode Coding Agent' : 'OpenCode 编程代理',
          description: en
            ? 'Expose OpenCode ACP coding agent tools and prompt (off by default).'
            : '启用 OpenCode 编程代理工具与提示词（默认休眠）。',
          'x-hot': true,
        },
        'features.codexAgent': {
          type: 'boolean',
          title: en ? 'Codex Coding Agent' : 'Codex 编程代理',
          description: en
            ? 'Expose Codex CLI coding agent tools and prompt (off by default).'
            : '启用 Codex CLI 编程代理工具与提示词（默认休眠）。',
          'x-hot': true,
        },
        'features.googleFlow': {
          type: 'boolean',
          title: en ? 'Google Flow Image & Video Generation' : 'Google Flow 图与视频生成',
          description: en
            ? 'Expose the 4 Google Flow web image/video generation tools (browser_flow_*) across the 4xPro account pool (off by default).'
            : '启用 Google Flow 网页图片与视频生成 4 个工具（browser_flow_*），复用 4×Pro 账号池（默认休眠）。',
          'x-hot': true,
        },
        'features.douyinCli': {
          type: 'boolean',
          title: en ? 'Douyin Full-Chain CLI' : '抖音全链路 CLI',
          description: en
            ? 'Route Douyin publish, engagement, analytics, and research through local CLI adapters with browser fallback (off by default).'
            : '启用抖音个人号全链路 CLI 适配层（发布、评论互动、数据分析、热点素材）并支持浏览器兜底（默认休眠）。',
          'x-hot': true,
        },
        'features.xhsCli': {
          type: 'boolean',
          title: en ? 'Xiaohongshu Full-Chain CLI' : '小红书全链路 CLI',
          description: en
            ? 'Route Xiaohongshu publish, topic volume probing, search, and comment engagement through local CLI adapters with MCP pre-submit fallback (off by default).'
            : '启用小红书全链路 CLI 适配层（发布、实时话题热度探针、检索与评论互动），仅提交前失败可回退 MCP（默认休眠）。',
          'x-hot': true,
        },
        'features.macControl': {
          type: 'boolean',
          title: en ? 'Mac Local Control (L1–L3)' : 'Mac 本机控制（L1–L3）',
          description: en
            ? 'Expose the 7 mac_* tools for opening authorized folders/apps, organizing files (Trash only), system controls, and confirmed local commands in owner desktop sessions.'
            : '在主人桌面会话中启用 7 个 mac_* 工具：打开授权目录与应用、目录内整理与废纸篓、系统控制与受控本机命令（关闭时 0 工具 0 提示词）。',
          'x-hot': true,
        },
      },
    },
  };
}
