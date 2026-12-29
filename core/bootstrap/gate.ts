/**
 * Central ActionGate factory extracted from `core/companion.ts` (Step 3.3).
 */
import { getByPath } from 'cortico/core/config-schema.ts';
import type { CoreConfig } from 'cortico/core/types.ts';
import { isSupportedCuaTarget } from 'cortico-world-desktop-pet';
import { insideRoot, type OpencodeConfigSection } from 'cortico-world-opencode';
import { ActionGate } from '../action-gate.ts';
import { readBrowserPermissions } from '../browser/config.ts';
import { readGrowth } from '../growth/config.ts';
import { GROWTH_POLICY_FILE } from '../growth/policies.ts';
import type { WeChatWorldConfig } from '../worlds/wechat/index.ts';

export function createCompanionActionGate(deps: {
  getConfig: () => CoreConfig | null;
  deployDir: string;
  videoWorkspaceRoot: string;
  getPersonaWorkspaceRoot: () => string;
  canonicalRoot: (root: string) => string;
  opencodeSettings: () => OpencodeConfigSection;
  allowedOpencodeRoots: () => string[];
  getWorkspacePolicyGeneration: () => string;
  wechatSettings: () => WeChatWorldConfig;
}): ActionGate {
  return new ActionGate({
    platformWrites: () => readBrowserPermissions(deps.getConfig()).actions,
    imageGeneration: () => readBrowserPermissions(deps.getConfig()).imageGeneration,
    imageSaving: () => readBrowserPermissions(deps.getConfig()).imageSaving,
    mediaUpload: () => readBrowserPermissions(deps.getConfig()).mediaUpload,
    mediaDownload: () => readBrowserPermissions(deps.getConfig()).mediaDownload,
    computerInput: () => getByPath((deps.getConfig() ?? {}) as unknown as Record<string, unknown>, 'worlds.desktop-pet.cua.control') === true,
    desktopTargetAllowed: (target) => {
      const raw = getByPath((deps.getConfig() ?? {}) as unknown as Record<string, unknown>, 'worlds.desktop-pet.cua.authorizedBundles');
      const items = Array.isArray(raw)
        ? raw.map((x) => String(x ?? '').trim()).filter(Boolean)
        : typeof raw === 'string'
          ? raw.split(/[\n,]/).map((s) => s.trim()).filter(Boolean)
          : [];
      const authorizedBundles = items.length > 0 ? new Set(items) : undefined;
      return isSupportedCuaTarget(target, authorizedBundles);
    },
    fileSystemActionAllowed: (target, action) => {
      if (target.operation !== action) return false;
      if (target.source === 'opencode-acp') {
        return deps.opencodeSettings().enabled && insideRoot(deps.allowedOpencodeRoots(), target.workspaceRoot);
      }
      if (target.source === 'persona-workspace') {
        if (target.instanceId === 'coopanion-growth-policy') {
          return action === 'file-write'
            && target.path === GROWTH_POLICY_FILE
            && deps.canonicalRoot(target.workspaceRoot) === deps.canonicalRoot(deps.deployDir);
        }
        const root = deps.getPersonaWorkspaceRoot();
        return action === 'file-write' && !!root
          && deps.canonicalRoot(target.workspaceRoot) === deps.canonicalRoot(root);
      }
      return action === 'file-write'
        && deps.canonicalRoot(target.workspaceRoot) === deps.canonicalRoot(deps.videoWorkspaceRoot)
        && (target.path.startsWith('renders/') || target.path.startsWith('media/prepared/'));
    },
    fileSystemPermissionGeneration: () => JSON.stringify({
      opencode: deps.opencodeSettings().enabled ? deps.allowedOpencodeRoots() : [],
      personaWorkspaceRoot: deps.getPersonaWorkspaceRoot() ? deps.canonicalRoot(deps.getPersonaWorkspaceRoot()) : '',
      videoWorkspaceRoot: deps.canonicalRoot(deps.videoWorkspaceRoot),
      workspacePolicy: deps.getWorkspacePolicyGeneration(),
      growthAutoApply: readGrowth(deps.getConfig()).autoApply === true,
    }),
    wechatSendAllowed: (target) => {
      const wc = deps.wechatSettings();
      if (!wc.enabled || target.operation !== 'send_message') return false;
      const isGroup = target.chatId.endsWith('@chatroom');
      return isGroup
        ? wc.policy.allowedGroupChats.includes(target.chatId)
        : wc.policy.allowedPrivateUsers.includes(target.chatId);
    },
    wechatPermissionGeneration: () => {
      const wc = deps.wechatSettings();
      return JSON.stringify({
        enabled: wc.enabled,
        replicaBundleId: wc.replicaBundleId,
        allowedPrivateUsers: wc.policy.allowedPrivateUsers,
        allowedGroupChats: wc.policy.allowedGroupChats,
        requireSendApproval: wc.policy.requireSendApproval,
      });
    },
  });
}
