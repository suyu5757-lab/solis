/**
 * Trust identities for the bundled World environment prompts Coopanion itself ships.
 *
 * The digest is the full SHA-256 of the template file inside the application. A deployment
 * override is never trusted, even when its text happens to match a bundled template. Each
 * variable still needs its own provenance: `independentVariables` only preserves the spans a
 * World supplies, and a plain string keeps its non-whitespace text unknown.
 */
import { createHash } from 'node:crypto';
import type { World, WorldEnvPromptVars, WorldEnvPromptValue } from 'cortico/core/types.ts';

const sha256 = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex');

/** `vendor/cortico/src/worlds/console/ENV_PROMPT.md` as shipped. */
export const CONSOLE_TRUSTED_TEMPLATE_DIGESTS: readonly string[] = [
  '0037bba0ea659128f6cab069895b49dd8c2630adfa6aca9f34ae4b6901630ac0',
];

/** `core/browser/ENV_PROMPT.md` (zh) and `ENV_PROMPT.en.md` as shipped. */
export const BROWSER_TRUSTED_TEMPLATE_DIGESTS: readonly string[] = [
  '79ec6f586f6ab76377af795efe20f65e7feba9c7618b677f648a7f615eefd9b2',
  'a1c51d58a32bf743d4151d7e8966dc6e725c37100f13121f18ca795b9afdf8fd',
];

/** `packages/cortico-world-opencode/src/ENV_PROMPT.md` (zh) and `.en.md` as shipped. */
export const OPENCODE_TRUSTED_TEMPLATE_DIGESTS: readonly string[] = [
  '4f8f3bbc25e6e8283ffc7902e096ade32c8e2fa62aa4ad07949716438e46ee48',
  'e8335991904493c291be07b99f300735fc4ce2a398a874afe5236c66f429de21',
];

/** `packages/cortico-world-codex/ENV_PROMPT.md` (zh) and `.en.md` as shipped. */
export const CODEX_TRUSTED_TEMPLATE_DIGESTS: readonly string[] = [
  '0ef5f2d58ce81cc2bf2135c3ac13075cbe5db50c388eee1cca4a4a3450361f22',
  'd9bb24c935ff4e318c650efbc0a98854c229ad759bf08b45cf20d9a5ce78f34b',
];

/** Built-in `packages/solis-voice/src/ENV_PROMPT.md` and legacy `cortico-world-streamvoice@0.4.0/src/ENV_PROMPT.md`. */
export const STREAMVOICE_TRUSTED_TEMPLATE_DIGESTS: readonly string[] = [
  'bd254674787b66d192b901bd5cf9c85caf748dc90ef7cf52f1f42301943d6124',
  'ea8497b91eefcf21d7db1e52a21df4e8ab7dc88cf0227e95700585fe2abe86e3',
];

/** `core/anime-studio/ENV_PROMPT.md` (zh) and `ENV_PROMPT.en.md` as shipped. */
export const ANIME_STUDIO_TRUSTED_TEMPLATE_DIGESTS: readonly string[] = [
  '317688bb8965b11c848ef28a549d640a0ed4088853dc1f809d24e1d22cbf4e78',
  'd56b9b5e5ac3dd85a2d7fa4c6fe51700e4573ed30dd8811d9df4ab2e4584732e',
];

/** `core/proactive/ENV_PROMPT.md` (zh) and `ENV_PROMPT.en.md` as shipped. */
export const PROACTIVE_TRUSTED_TEMPLATE_DIGESTS: readonly string[] = [
  '6695f0ed496f639b1f9a9fcfd5a084784b6033ff4a5d2a5de6f9e3df9ed06077',
  '16de618989251beef4a33161151091b4bfbeb2406c513d7fce7883d1415ea6ad',
];

/** `core/worlds/wechat/ENV_PROMPT.md` (zh) and `ENV_PROMPT.en.md` as shipped. */
export const WECHAT_TRUSTED_TEMPLATE_DIGESTS: readonly string[] = [
  'ffe6ef13c7bd0ad18385139727d853e82d329bdbe9eb0616e3d970d8803e904d',
  'a88f9e35fd15cbcbca8f5bd03f1dc24292e22b337a9c400ff799934993022e03',
];

/** `core/worlds/creator/ENV_PROMPT.md` (zh) and `ENV_PROMPT.en.md` as shipped. */
export const CREATOR_TRUSTED_TEMPLATE_DIGESTS: readonly string[] = [
  'cd40c66a0b5a1567a49156b6e376e76c1e21df7edafb4ec1ef530a1928f0dfa3',
  '4321410cc3a975f42ab46eca409477c9726fd7a0086bcb6ec70b61e17f54d031',
];

/** `core/mac-control/ENV_PROMPT.md` (zh) and `ENV_PROMPT.en.md` as shipped. */
export const MAC_CONTROL_TRUSTED_TEMPLATE_DIGESTS: readonly string[] = [
  'eef8fe9e6b3a0d73deb06f43ae75926f60335f9f199b92906fc9b7b446eafc63',
  'a7f188c4269ef760b5765a0147ffaaa209a9a9de6a613ec33096752a6069c176',
];

/** `core/affect/ENV_PROMPT.md` (zh) and `ENV_PROMPT.en.md` as shipped. */
export const AFFECT_TRUSTED_TEMPLATE_DIGESTS: readonly string[] = [
  'd1ea0e1526f705cc61dc44d3c79370a47c3fc5a66ffbd9c121c2ba3cd1ec13e5',
  '9b33ad151c066fa94a604afcd6f0e74ae7eb219ab80e623d564803d3c4338fff',
];

/** The app's trust policy for the Worlds it builds itself. Desktop-pet keeps its package policy. */
export function coopanionWorldPromptTrust(world: World) {
  if (world.id === 'console') {
    return { templateDigests: CONSOLE_TRUSTED_TEMPLATE_DIGESTS, independentVariables: true };
  }
  if (world.id === 'browser') {
    return { templateDigests: BROWSER_TRUSTED_TEMPLATE_DIGESTS, independentVariables: true };
  }
  if (world.id === 'opencode') {
    return { templateDigests: OPENCODE_TRUSTED_TEMPLATE_DIGESTS, independentVariables: true };
  }
  if (world.id === 'codex') {
    return { templateDigests: CODEX_TRUSTED_TEMPLATE_DIGESTS, independentVariables: true };
  }
  if (world.id === 'streamvoice') {
    return { templateDigests: STREAMVOICE_TRUSTED_TEMPLATE_DIGESTS, independentVariables: true };
  }
  if (world.id === 'anime-studio') {
    return { templateDigests: ANIME_STUDIO_TRUSTED_TEMPLATE_DIGESTS, independentVariables: true };
  }
  if (world.id === 'proactive') {
    return { templateDigests: PROACTIVE_TRUSTED_TEMPLATE_DIGESTS, independentVariables: true };
  }
  if (world.id === 'wechat') {
    return { templateDigests: WECHAT_TRUSTED_TEMPLATE_DIGESTS, independentVariables: true };
  }
  if (world.id === 'creator') {
    return { templateDigests: CREATOR_TRUSTED_TEMPLATE_DIGESTS, independentVariables: true };
  }
  if (world.id === 'mac-control') {
    return { templateDigests: MAC_CONTROL_TRUSTED_TEMPLATE_DIGESTS, independentVariables: true };
  }
  if (world.id === 'affect') {
    return { templateDigests: AFFECT_TRUSTED_TEMPLATE_DIGESTS, independentVariables: true };
  }
  return undefined;
}

function internalValue(text: string): WorldEnvPromptValue {
  return {
    text,
    ...(text ? {
      sourceMapSpans: [{ start: 0, end: text.length, digest: sha256(text), origin: 'core-generated' as const }],
    } : {}),
  };
}

function internalValues(vars: WorldEnvPromptVars): WorldEnvPromptVars {
  return Object.fromEntries(Object.entries(vars).map(([key, value]) => [
    key, typeof value === 'string' ? internalValue(value) : value,
  ]));
}

/**
 * The console World lives in Cortico and reports its PIN as a bare string. The PIN comes from the
 * deployment's console config, so it gets its own core-generated span; the template's literals get
 * theirs from the template digest. No other console text is admitted by this wrapper.
 */
/**
 * The opencode and codex Worlds render config values (roots, task minutes) as plain strings.
 * Their templates are trusted above; this wrapper gives each substituted value its own
 * core-generated span, exactly as the console PIN wrapper does. It does not trust any other
 * World text and does not grant a permission.
 */
export function withTrustedWorldVariables(world: World): World {
  const read = world.envPromptVars.bind(world);
  world.envPromptVars = () => {
    const vars = read();
    if (vars === null) return null;
    return vars && typeof (vars as Promise<WorldEnvPromptVars | null>).then === 'function'
      ? (vars as Promise<WorldEnvPromptVars | null>).then((resolved) => (resolved === null ? null : internalValues(resolved)))
      : internalValues(vars as WorldEnvPromptVars);
  };
  return world;
}

export function withTrustedConsoleVariables(world: World): World {
  const read = world.envPromptVars.bind(world);
  world.envPromptVars = () => {
    const vars = read();
    if (vars === null) return null;
    return vars && typeof (vars as Promise<WorldEnvPromptVars | null>).then === 'function'
      ? (vars as Promise<WorldEnvPromptVars | null>).then((resolved) => (resolved === null ? null : internalValues(resolved)))
      : internalValues(vars as WorldEnvPromptVars);
  };
  return world;
}
