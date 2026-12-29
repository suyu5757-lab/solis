/**
 * Model-visible tool declarations for the bundled WeChat World (`wechat-use` 4.1.9 replica).
 * Read tools route to `wechat-mcp` / `wechat-use` CLI; outbound tools route to `wechat-send-mcp`
 * behind ActionGate, whitelist policy, emergency mute, serial pacing queue, and ActionReceiptLedger.
 */
import type { ToolDef } from 'cortico/core/types.ts';

export type WeChatToolDecl = Omit<ToolDef, 'handler'>;

export const WECHAT_TOOL_DECLS: readonly WeChatToolDecl[] = [
  {
    name: 'wechat_status',
    tags: ['read'],
    description:
      'Check the local isolated WeChat 4.1.9 replica (`wechat-use`) installation, doctor health, ' +
      'bound replica bundle ID, read/send MCP availability, active whitelist/owner policy, mute status, and proactive quiet-hours state.',
    parameters: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'wechat_sessions',
    tags: ['read'],
    description:
      'List recent WeChat conversations (private chats and group chats) from the isolated 4.1.9 replica via read-only `wechat-mcp`.',
    parameters: {
      type: 'object',
      properties: {
        limit: {
          type: 'number',
          description: 'Maximum number of recent sessions to return (1-50, default 20).',
        },
      },
    },
  },
  {
    name: 'wechat_contacts',
    tags: ['read'],
    description:
      'List or filter WeChat contacts and groups from the isolated 4.1.9 replica to resolve exact `chatId` values before reading or sending.',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Optional nickname, remark, or group name filter.',
        },
        limit: {
          type: 'number',
          description: 'Maximum number of contacts to return (1-50, default 30).',
        },
      },
    },
  },
  {
    name: 'wechat_history',
    tags: ['read'],
    description:
      'Read recent message history for an exact `chatId` (e.g. `filehelper`, `wxid_...`, or `...@chatroom`) from the isolated 4.1.9 replica.',
    parameters: {
      type: 'object',
      properties: {
        chat_id: {
          type: 'string',
          description: 'Exact WeChat session/chat ID returned by wechat_sessions or wechat_contacts.',
        },
        limit: {
          type: 'number',
          description: 'Maximum number of messages to return (1-50, default 20).',
        },
        include_images: {
          type: 'boolean',
          description: 'Whether to include decrypted image blocks (default false for metadata/text only).',
        },
      },
      required: ['chat_id'],
    },
  },
  {
    name: 'wechat_search',
    tags: ['read'],
    description:
      'Search messages across the isolated 4.1.9 WeChat replica (optionally scoped to a single `chat_id`).',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Search keywords.',
        },
        chat_id: {
          type: 'string',
          description: 'Optional exact chat_id to scope the search.',
        },
        limit: {
          type: 'number',
          description: 'Maximum number of matching messages (1-50, default 20).',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'wechat_get_image',
    tags: ['read'],
    description:
      'Decrypt and retrieve a specific WeChat image or sticker message from the isolated 4.1.9 replica via `wechat-mcp`.',
    parameters: {
      type: 'object',
      properties: {
        chat_id: {
          type: 'string',
          description: 'Exact WeChat chat ID containing the image message.',
        },
        server_id: {
          type: 'string',
          description: 'Message server_id from wechat_history or inbound event.',
        },
        local_id: {
          type: 'string',
          description: 'Optional local_id from wechat_history.',
        },
        md5: {
          type: 'string',
          description: 'Optional image md5 hash if known.',
        },
        image_ref: {
          type: 'string',
          description: 'Optional imageRef handle from wechat_history.',
        },
      },
      required: ['chat_id'],
    },
  },
  {
    name: 'wechat_transcribe_audio',
    tags: ['read'],
    description:
      'Transcribe an inbound WeChat voice message (SILK_V3) into text using `wechat-use audio transcribe` (SILK -> ffmpeg -> whisper-cli).',
    parameters: {
      type: 'object',
      properties: {
        server_id: {
          type: 'string',
          description: 'Exact message `server_id` (svr_id) of the voice message from wechat_history or inbound event.',
        },
        language: {
          type: 'string',
          description: 'Whisper language code (default `zh`; supports `en`, `ja`, `auto`).',
        },
      },
      required: ['server_id'],
    },
  },
  {
    name: 'wechat_send',
    tags: ['act'],
    description:
      'Send a text message (optionally paired with one matching sticker via `image_path` or `sticker_intent`), a standalone local image/sticker (`image_path`), or a local file (`file_path`) through the isolated 4.1.9 WeChat replica (`wechat-send-mcp`). ' +
      'Requires the exact `chat_id` to be in the configured private/group whitelist, passes ActionGate + Core UI confirmation, ' +
      'and records an idempotent receipt. Never call a second time on `submitted_unconfirmed`/`unknown`; inspect `wechat_history` first.',
    parameters: {
      type: 'object',
      properties: {
        chat_id: {
          type: 'string',
          description: 'Exact whitelisted WeChat chat ID (e.g. `filehelper`, `wxid_...`, `...@chatroom`).',
        },
        used_open_loop_ids: {
          type: 'array', items: { type: 'string' },
          description: 'IDs from this chat’s supplied openLoops that this message naturally follows up. Close only after an accepted submission.',
        },
        text: {
          type: 'string',
          description: 'Plain text message content to send (may be paired with optional `image_path` or `sticker_intent` to follow with 1 sticker in the same atomic turn; mutually exclusive with `file_path`).',
        },
        image_path: {
          type: 'string',
          description: 'Absolute local path to an image or sticker file (PNG/JPG/GIF/WebP) to send standalone or paired right after `text`.',
        },
        sticker_intent: {
          type: 'string',
          description: 'Optional short emotion/reaction cue (e.g. "笑死", "无语", "晚安", "摸鱼") to automatically recall and send 1 matching sticker from StickerVault right after `text`.',
        },
        file_path: {
          type: 'string',
          description: 'Absolute local path to a document, archive, or media file to send as attachment (mutually exclusive with `text`/`image_path`).',
        },
        mentions: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of exact member wxids to @-mention in a whitelisted group chat (text messages only).',
        },
        follow_up_id: {
          type: 'string',
          description: 'Optional due follow-up ID from wechat_proactive_check. Binds this send to the same chat and marks it complete only after delivery is verified.',
        },
      },
      required: ['chat_id'],
    },
  },
  {
    name: 'wechat_mute',
    tags: ['act'],
    description:
      'Inspect, enable, or release the emergency silence (mute) switch for a WeChat chat or group.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'mute', 'unmute'],
          description: 'Action to perform: `status`, `mute`, or `unmute`.',
        },
        chat_id: {
          type: 'string',
          description: 'Exact chat_id to mute or unmute (required for `mute` and `unmute`).',
        },
        minutes: {
          type: 'number',
          description: 'Optional mute duration in minutes when action is `mute` (default 30).',
        },
      },
      required: ['action'],
    },
  },
  {
    name: 'wechat_proactive_check',
    tags: ['read'],
    description:
      'Evaluate whether proactive WeChat outreach to the owner or a whitelisted group icebreaker is currently permitted (checks quietHours, cooldowns, and daily caps).',
    parameters: {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          enum: ['owner', 'group'],
          description: 'Whether to check proactive reach-out for `owner` or a whitelisted `group`.',
        },
        chat_id: {
          type: 'string',
          description: 'Required exact `@chatroom` ID when target is `group`.',
        },
      },
      required: ['target'],
    },
  },
  {
    name: 'wechat_sticker_search',
    tags: ['read'],
    description:
      'Recall up to Top-3 suitable stickers from the local WeChat Sticker Vault by intent/emotion for a specific `chat_id`. ' +
      'Strictly enforces chat scope isolation (`scope = chat_id` or `global`) and excludes stickers already used in that chat within 24 hours.',
    parameters: {
      type: 'object',
      properties: {
        chat_id: {
          type: 'string',
          description: 'Exact WeChat chat ID to enforce scope isolation and 24-hour anti-fatigue cooldown.',
        },
        intent: {
          type: 'string',
          description: 'Desired reaction or meme intent (e.g. `拆台`, `无语`, `吃瓜`, `开心`, `安慰`).',
        },
        limit: {
          type: 'number',
          description: 'Maximum candidate stickers to return (1-5, default 3).',
        },
      },
      required: ['chat_id', 'intent'],
    },
  },
  {
    name: 'wechat_whitelist',
    tags: ['act'],
    description:
      'Owner-only WeChat group whitelist manager (main session only; never available in external group chats). ' +
      'List (`list`), add (`add_group`), or remove (`remove_group`) a verified `@chatroom` group ID in `allowedGroupChats` with immediate hot-reload persistence. ' +
      'When the owner invites Xi into a new group and asks to whitelist it, call `wechat_sessions` or `wechat_contacts` first to resolve its exact `@chatroom` ID, then call `wechat_whitelist(action="add_group", chat_id="...@chatroom", group_name="...")`. ' +
      'Never modifies `ownerIds`, `allowedPrivateUsers`, rate limits, or quiet hours.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'add_group', 'remove_group'],
          description: 'Action to perform: `list`, `add_group`, or `remove_group`.',
        },
        chat_id: {
          type: 'string',
          description: 'Exact `@chatroom` group chat ID (required for `add_group` and `remove_group`).',
        },
        group_name: {
          type: 'string',
          description: 'Optional human-readable group display name for audit clarity.',
        },
      },
      required: ['action'],
    },
  },
  {
    name: 'wechat_sticker_manage',
    tags: ['act'],
    description:
      'Owner-only WeChat Sticker Vault manager (main session only; never available in external group chats). ' +
      'Inspect vault inventory (`status`), hot-sync & clean poisoned entries (`sync`), archive outdated legacy folders inside `workspace/stickers/` (`archive_folder`), ' +
      'register a newly downloaded static image inside `workspace/stickers/global/` with Vision auto-tagging (`import_file`), or remove a specific sticker ID (`delete`).',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'sync', 'archive_folder', 'import_file', 'delete'],
          description: 'Action to perform: `status`, `sync`, `archive_folder`, `import_file`, or `delete`.',
        },
        folder_prefix: {
          type: 'string',
          description: 'Relative folder path inside `workspace/stickers/` to archive (e.g. `general/duck`, `general/panda`) when action is `archive_folder`.',
        },
        file_path: {
          type: 'string',
          description: 'Absolute path to a static PNG/JPG/WebP image inside `workspace/stickers/global/` when action is `import_file`.',
        },
        sticker_id: {
          type: 'string',
          description: 'Exact Sticker Vault ID (e.g. `stk_...`) when action is `delete`.',
        },
        emotion_tags: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional Chinese emotion tags when action is `import_file`.',
        },
        usage_rule: {
          type: 'string',
          description: 'Optional positive usage scenario description when action is `import_file`.',
        },
        avoid_when: {
          type: 'string',
          description: 'Optional scenarios where this sticker should NOT be used when action is `import_file`.',
        },
      },
      required: ['action'],
    },
  },
];

/**
 * CAPABILITY-GAP: Disabled by default (listen-only voice policy) until `wechat-send-mcp`
 * supports native WeChat SILK green voice bubbles instead of MP3/WAV file attachments.
 */
export const WECHAT_OUTBOUND_VOICE_TOOL_DECL: WeChatToolDecl = {
  name: 'wechat_send_voice',
  tags: ['act'],
  description:
    'Synthesize Xi voice audio via local E12 MLX TTS (`127.0.0.1:9882`) and send it to a whitelisted WeChat chat via the isolated 4.1.9 replica.',
  parameters: {
    type: 'object',
    properties: {
      chat_id: {
        type: 'string',
        description: 'Exact whitelisted WeChat chat ID (e.g. `filehelper`, `wxid_...`, `...@chatroom`).',
      },
      text: {
        type: 'string',
        description: 'Spoken script to synthesize in Xi voice and send.',
      },
      voice: {
        type: 'string',
        description: 'Optional E12 TTS voice ID (defaults to Xi voice `n1t2`).',
      },
    },
    required: ['chat_id', 'text'],
  },
};
