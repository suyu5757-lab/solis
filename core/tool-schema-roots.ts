/**
 * Canonical digests of the built-in model-visible tool schemas.
 *
 * Two groups exist:
 * - the built-in Persona/World tools below, whose text lives in this repository;
 * - the World tools in `WORLD_TOOL_SCHEMA_ROOTS`, each bound to its World,
 *   exact tool name, schema revision and source file. `tests/tool-schema-roots.test.ts`
 *   recomputes every digest from the actual World definitions, so a schema edit that is not
 *   reflected here fails the test instead of silently widening the trust root.
 *
 * Schema trust only says the tool definition is the reviewed one. Execution still goes through
 * Core → ActionGate → World → Receipt; it never grants a permission by itself.
 */

export interface WorldToolSchemaRoot {
  world: 'opencode' | 'codex' | 'browser' | 'desktop-pet' | 'anime-studio' | 'proactive' | 'wechat' | 'creator' | 'mac-control' | 'streamvoice' | 'coopanion' | 'affect';
  tool: string;
  digest: string;
  /** Exact source file and declaration the digest was computed from. */
  source: string;
  schemaRevision: string;
  /** Runtime environment the root is valid for. */
  environment: 'coopanion-core';
}

export const WORLD_TOOL_SCHEMA_ROOTS: readonly WorldToolSchemaRoot[] = [
  // Core-only `opencode_answer` is intentionally excluded from the model-visible trust root.
  { world: 'opencode', tool: 'opencode_task', digest: 'ec47db836b2e5d5a6347db14c5bfc0c48ddc31ff6eac183b2d76ce78b0bd0385', source: 'packages/cortico-world-opencode/src/tools.ts', schemaRevision: '2026-11-16', environment: 'coopanion-core' },
  { world: 'opencode', tool: 'opencode_stop', digest: '57c4a3c61cd62603c0eef08a670de0c856b349c6440a793e6cc779eccb5ee604', source: 'packages/cortico-world-opencode/src/tools.ts', schemaRevision: '2026-11-16', environment: 'coopanion-core' },
  { world: 'opencode', tool: 'opencode_status', digest: '6cfa398eb580fd53197a60b868e263dd140bd29be261fa90cd432e7591df0f35', source: 'packages/cortico-world-opencode/src/tools.ts', schemaRevision: '2026-11-16', environment: 'coopanion-core' },
  { world: 'opencode', tool: 'opencode_review', digest: 'ba7721af3f364d7453894296b0b6029b67e3ba48fb3f449902edbc2e95337cc7', source: 'packages/cortico-world-opencode/src/tools.ts', schemaRevision: '2026-11-16', environment: 'coopanion-core' },
  { world: 'codex', tool: 'codex_task', digest: 'd7c0d3d809063ba9b89970e95d4a5fcee0daa7a8f6158c41859538ae9f5899b3', source: 'packages/cortico-world-codex/index.mjs', schemaRevision: '2026-11-16', environment: 'coopanion-core' },
  { world: 'codex', tool: 'codex_status', digest: '5cc87b5d8f23b0a18c248fbcf00d768896e5bdd4b26de95984876e36915dccff', source: 'packages/cortico-world-codex/index.mjs', schemaRevision: '2026-11-16', environment: 'coopanion-core' },
  { world: 'codex', tool: 'codex_review', digest: '9e8b2c8471e2c6fd1708d7733be2f217cf4d444f58c141f19f1f93065d87f55c', source: 'packages/cortico-world-codex/index.mjs', schemaRevision: '2026-11-16', environment: 'coopanion-core' },
  { world: 'codex', tool: 'codex_stop', digest: 'bc2927eeddd91de76e54dfa260e09d2ca8f3fb642a127635d11da23aabc4ba82', source: 'packages/cortico-world-codex/index.mjs', schemaRevision: '2026-11-16', environment: 'coopanion-core' },
  // Bundled Browser World tools (Rev31 A4/N6). Execution still goes through ActionGate + Receipt.
  { world: 'browser', tool: 'browser_open', digest: '77f95b9e4fefac336f28bbeab518d2261ab44bb0a8aeb0cf334d75e4000b4231', source: 'core/browser/tools.ts', schemaRevision: '2026-11-20', environment: 'coopanion-core' },
  { world: 'browser', tool: 'browser_search', digest: 'affe1822b7aad67c1e510518fc163dc9e0bdcabfabb3b72d4055a495200eae6d', source: 'core/browser/tools.ts', schemaRevision: '2026-11-20', environment: 'coopanion-core' },
  { world: 'browser', tool: 'browser_read', digest: '669f7816caca38342a7ea44c56d2994b826ff11df9c45dfefb1d99b164028301', source: 'core/browser/tools.ts', schemaRevision: '2026-11-20', environment: 'coopanion-core' },
  { world: 'browser', tool: 'browser_text', digest: 'acc9644bcc424b30b4e9e80a7354b7b440a04900e9add55ea31a527e27d2dc30', source: 'core/browser/tools.ts', schemaRevision: '2026-11-20', environment: 'coopanion-core' },
  { world: 'browser', tool: 'browser_find', digest: '650875e06fa5f383545918a605bf5a901cae4df4de35beec288f68166c044d66', source: 'core/browser/tools.ts', schemaRevision: '2026-11-20', environment: 'coopanion-core' },
  { world: 'browser', tool: 'browser_click', digest: '592df9613d8096908b8b7ae39312e8ee6f0d5e77196e67c5ec92d6192fb45af4', source: 'core/browser/tools.ts', schemaRevision: '2026-11-20', environment: 'coopanion-core' },
  { world: 'browser', tool: 'browser_hover', digest: '878678e5a284e29c5eab922ecf630e8631565eea9d6ab6c03cb23a1b857b3185', source: 'core/browser/tools.ts', schemaRevision: '2026-11-20', environment: 'coopanion-core' },
  { world: 'browser', tool: 'browser_share', digest: '480f37c613c7bcf4db7f14abf4b973bbcf89a59c93c27a10c4fec3f7c97155f6', source: 'core/browser/tools.ts', schemaRevision: '2026-11-20', environment: 'coopanion-core' },
  { world: 'browser', tool: 'browser_type', digest: 'b94b7d1377d6362203307f971babc1a29a34fe2885159e188239e2a30bb04249', source: 'core/browser/tools.ts', schemaRevision: '2026-11-20', environment: 'coopanion-core' },
  { world: 'browser', tool: 'browser_press', digest: 'c6cd8de37e533a0a3fb7f27487d92dfe6925207aff5df7e57627b1ef979b52c1', source: 'core/browser/tools.ts', schemaRevision: '2026-11-20', environment: 'coopanion-core' },
  { world: 'browser', tool: 'browser_scroll', digest: 'e86715d35c9197f0553fd3c57fa63f5a99fa48b0f4a59c2c418dbd7cc2275529', source: 'core/browser/tools.ts', schemaRevision: '2026-12-08', environment: 'coopanion-core' },
  { world: 'browser', tool: 'browser_play', digest: '553cbea2eb9d06cbc3acd29c80d5ea10671e53464ab48577a0ac4a485af08269', source: 'core/browser/tools.ts', schemaRevision: '2026-11-20', environment: 'coopanion-core' },
  { world: 'browser', tool: 'browser_watch', digest: '2d8f7c534bcf3829de8bf4de3c86607bbdf8fd93cafa6a51cdb5826b362c992a', source: 'core/browser/tools.ts', schemaRevision: '2026-12-06', environment: 'coopanion-core' },
  { world: 'browser', tool: 'browser_screenshot', digest: '197a0d1a488f4711c283672693f2a1606ac002d533e84828ceb75fdf5d98b7e7', source: 'core/browser/tools.ts', schemaRevision: '2026-12-08', environment: 'coopanion-core' },
  { world: 'browser', tool: 'browser_chatgpt_generate_image', digest: '79a1b1745e2e76e910f69403820783bc0564fb6038820c9674ee07cf2793d567', source: 'core/browser/tools.ts', schemaRevision: '2026-11-21', environment: 'coopanion-core' },
  { world: 'browser', tool: 'browser_chatgpt_image_status', digest: '480ff1e60cc713927c2f273340dcf402f592d981244d7bf71627bd69bbabfcea', source: 'core/browser/tools.ts', schemaRevision: '2026-11-21', environment: 'coopanion-core' },
  { world: 'browser', tool: 'browser_save_chatgpt_image', digest: '0957d2aa9b6a7de8854bc4488f385007f4928dfea9353f529d14db9dee56b64a', source: 'core/browser/tools.ts', schemaRevision: '2026-11-21', environment: 'coopanion-core' },
  { world: 'browser', tool: 'browser_gemini_generate_image', digest: '58670c385c74b5ae1f82316b9475f69396d4384a5feee339a3945c17e51b5d4f', source: 'core/browser/tools.ts', schemaRevision: '2026-12-07', environment: 'coopanion-core' },
  { world: 'browser', tool: 'browser_gemini_image_status', digest: '2f8f700d8391482bc031d45ac295c82337f35d15bb4c74c56ac406add3f831b7', source: 'core/browser/tools.ts', schemaRevision: '2026-12-01', environment: 'coopanion-core' },
  { world: 'browser', tool: 'browser_gemini_switch_account', digest: '5c5d47903f8aa73f19352654488244821455aa744d1354144ffa16a7ee51316d', source: 'core/browser/tools.ts', schemaRevision: '2026-11-28', environment: 'coopanion-core' },
  { world: 'browser', tool: 'browser_save_gemini_image', digest: 'b26c630897eecbc4a0febbfbf6d8d22ba732c14a481cf9e2b941066eaa404d45', source: 'core/browser/tools.ts', schemaRevision: '2026-11-29', environment: 'coopanion-core' },
  { world: 'browser', tool: 'browser_flow_generate', digest: '7cece794b0024eda02982f74712276b2dd3626a152448b107a339ddefaffc057', source: 'core/browser/tools.ts', schemaRevision: '2026-12-09', environment: 'coopanion-core' },
  { world: 'browser', tool: 'browser_flow_status', digest: 'ed2187dd8de89f8ca907a266eef6c65fa5b17036b5a168592cb044d6df0acffb', source: 'core/browser/tools.ts', schemaRevision: '2026-12-04', environment: 'coopanion-core' },
  { world: 'browser', tool: 'browser_flow_save_media', digest: '90f632bfe2d4cff0f871d1557799a75596d1e3e4b34cb5699f4a7a27f36da74b', source: 'core/browser/tools.ts', schemaRevision: '2026-12-04', environment: 'coopanion-core' },
  { world: 'browser', tool: 'browser_flow_switch_account', digest: '5857054917da563e1b6b9db653bac4efe0252b4206b5572e34aa14e80db4f136', source: 'core/browser/tools.ts', schemaRevision: '2026-12-04', environment: 'coopanion-core' },
  { world: 'browser', tool: 'browser_image_workspace', digest: 'b3234ac1910f4fa34ca28e454605e620428d886c1185d74236f13bdd79d81973', source: 'core/browser/tools.ts', schemaRevision: '2026-11-21', environment: 'coopanion-core' },
  { world: 'browser', tool: 'browser_download_media', digest: '89338a8f30ec636c6c3d148ea7f304f6e2f9992881a807831a31baee1a5708fd', source: 'core/browser/tools.ts', schemaRevision: '2026-11-21', environment: 'coopanion-core' },
  { world: 'browser', tool: 'browser_upload_media', digest: '4247e3f8876424cc603fcab2fc488478f30ac7408bb010b47cb980c280882e90', source: 'core/browser/tools.ts', schemaRevision: '2026-11-21', environment: 'coopanion-core' },
  { world: 'browser', tool: 'browser_douyin_task', digest: '63c32de6b81e3095bd0ad04b65ee2e7a2607d0db68a5def11641065166fe0530', source: 'core/browser/tools.ts', schemaRevision: '2026-11-22', environment: 'coopanion-core' },
  { world: 'browser', tool: 'browser_douyin_ops', digest: '6fc7507b9ed4daa35e1b344313fbb8b2df7e043e1487545f92956f32d2609b00', source: 'core/browser/tools.ts', schemaRevision: '2026-11-22', environment: 'coopanion-core' },
  { world: 'browser', tool: 'douyin_prepare_post', digest: 'b3ce56c10bfe61af80eeea9bd8d085b681df4de6df18dddc425352a3942a6e47', source: 'core/browser/tools.ts', schemaRevision: '2026-11-22', environment: 'coopanion-core' },
  { world: 'browser', tool: 'browser_douyin_study', digest: '5487580a25d2a039423e9bb38ec494842db53ddcba039a21961310d4034e153b', source: 'core/browser/tools.ts', schemaRevision: '2026-12-08', environment: 'coopanion-core' },
  { world: 'browser', tool: 'browser_back', digest: '7a7ef3ac92455685dccc76a8bfdeafd2aa8120c42f091a8dee459112e68e81b7', source: 'core/browser/tools.ts', schemaRevision: '2026-11-20', environment: 'coopanion-core' },
  { world: 'browser', tool: 'browser_close', digest: '8c82b3673b9cdcc98d0265b180df629d9312f2773d169002a0ea3bfeb484f609', source: 'core/browser/tools.ts', schemaRevision: '2026-11-20', environment: 'coopanion-core' },
  // Bundled Desktop-Pet built-in CUA tools (Rev31 A4/N6). Execution still goes through ActionGate + Receipt.
  { world: 'desktop-pet', tool: 'pet_cua_screenshot', digest: '02db80a454f8f61fd4fb510b03fab06c654ff3ae913843551fac629e6fc3be25', source: 'packages/cortico-world-desktop-pet/src/cua/tools.ts', schemaRevision: '2026-11-20', environment: 'coopanion-core' },
  { world: 'desktop-pet', tool: 'pet_cua_zoom', digest: '576b19af51eb43de4b765fa623f568a21f1603ac2fa6874a266326afbfe0d03c', source: 'packages/cortico-world-desktop-pet/src/cua/tools.ts', schemaRevision: '2026-11-20', environment: 'coopanion-core' },
  { world: 'desktop-pet', tool: 'pet_cua_click', digest: 'a095179091da4e630768b99189d64f6f8b8b9ec85f3354509511850b4d29c86d', source: 'packages/cortico-world-desktop-pet/src/cua/tools.ts', schemaRevision: '2026-11-20', environment: 'coopanion-core' },
  { world: 'desktop-pet', tool: 'pet_cua_move', digest: '9d3f523ff2d86f0cad5c30f81bdc36938e8cdc0d3ba7dcf49c6d98ac370bebb9', source: 'packages/cortico-world-desktop-pet/src/cua/tools.ts', schemaRevision: '2026-11-20', environment: 'coopanion-core' },
  { world: 'desktop-pet', tool: 'pet_cua_drag', digest: 'ac435dad56ff950a700dd24c2059f21ec0c8dc140054585a067424ff6cf1fe1d', source: 'packages/cortico-world-desktop-pet/src/cua/tools.ts', schemaRevision: '2026-11-20', environment: 'coopanion-core' },
  { world: 'desktop-pet', tool: 'pet_cua_scroll', digest: 'f12d7cf252828ce678ded4512c0edc37f9513ccaba88aa044b7c703898a60c4d', source: 'packages/cortico-world-desktop-pet/src/cua/tools.ts', schemaRevision: '2026-11-20', environment: 'coopanion-core' },
  { world: 'desktop-pet', tool: 'pet_cua_type', digest: '633a9762412e3aa25aec71b6941907fe525ae3a6bf4e3257f0b661b7b4984850', source: 'packages/cortico-world-desktop-pet/src/cua/tools.ts', schemaRevision: '2026-11-20', environment: 'coopanion-core' },
  { world: 'desktop-pet', tool: 'pet_cua_key', digest: '187e5e3f738a87dc7eed23cd5624d319d6ed6d2b522a948462939e3286583ea4', source: 'packages/cortico-world-desktop-pet/src/cua/tools.ts', schemaRevision: '2026-11-20', environment: 'coopanion-core' },
  { world: 'desktop-pet', tool: 'pet_cua_windows', digest: '8c120aa932c7e9a7d4f1fc42954cdc3179be02eca4878981d370f726a6f56dac', source: 'packages/cortico-world-desktop-pet/src/cua/tools.ts', schemaRevision: '2026-11-20', environment: 'coopanion-core' },
  { world: 'desktop-pet', tool: 'pet_cua_window', digest: '53f2255ac19f73532d2c7bfa3891a564f38a77f5b48d3900992c37a0fea287e6', source: 'packages/cortico-world-desktop-pet/src/cua/tools.ts', schemaRevision: '2026-11-20', environment: 'coopanion-core' },
  { world: 'desktop-pet', tool: 'pet_cua_accessibility', digest: '7d9c45eefca117e01dc6127d2f30fa6c71cc7b718bab08f93a6eeb930988cd33', source: 'packages/cortico-world-desktop-pet/src/cua/tools.ts', schemaRevision: '2026-11-20', environment: 'coopanion-core' },
  { world: 'desktop-pet', tool: 'pet_cua_focus', digest: '9aeaee3375d5809b1cdf6c1cac510169b42671afda89153a6f0332ddbc557f2a', source: 'packages/cortico-world-desktop-pet/src/cua/tools.ts', schemaRevision: '2026-12-05', environment: 'coopanion-core' },
  { world: 'desktop-pet', tool: 'pet_cua_wait', digest: '0127c2d03e99fce22050623e9dcad2c593b072301abe7b7a9bf120ebfde7a9af', source: 'packages/cortico-world-desktop-pet/src/cua/tools.ts', schemaRevision: '2026-11-20', environment: 'coopanion-core' },
  { world: 'desktop-pet', tool: 'pet_cua_open_settings', digest: '802bf51ecaee7156b29601eb836ad4d822f74e490d4fe0cf21d184a8c188a581', source: 'packages/cortico-world-desktop-pet/src/cua/tools.ts', schemaRevision: '2026-11-20', environment: 'coopanion-core' },
  // Bundled Anime Studio (local ComfyUI MCP bridge) tools.
  { world: 'anime-studio', tool: 'anime_studio_assets', digest: '0919489de02bfbd373d3a2ba58491efc85dcd08d2bc1d22d6449fc1f0ffac365', source: 'core/anime-studio/tools.ts', schemaRevision: '2026-11-23', environment: 'coopanion-core' },
  { world: 'anime-studio', tool: 'anime_studio_submit', digest: '82935f87118186d8b03fea5ffce8c0a2f2199ecc815dc33558daf827f8122862', source: 'core/anime-studio/tools.ts', schemaRevision: '2026-11-23', environment: 'coopanion-core' },
  { world: 'anime-studio', tool: 'anime_studio_job', digest: '4dbf34d75e3ee4c337273be9b24d36edbd4d5d137447353bd90c179bc63f188c', source: 'core/anime-studio/tools.ts', schemaRevision: '2026-11-23', environment: 'coopanion-core' },
  { world: 'anime-studio', tool: 'anime_studio_jobs', digest: 'e64b07c255686462c5408eac2fe9b0fe3bba4a8a2776184745ba38ea52928a4a', source: 'core/anime-studio/tools.ts', schemaRevision: '2026-11-23', environment: 'coopanion-core' },
  { world: 'anime-studio', tool: 'anime_studio_cancel', digest: '2a606cdd291a0c39800848ba1b1da8a68cfeeb9944696f17316d43d20f4ec025', source: 'core/anime-studio/tools.ts', schemaRevision: '2026-11-23', environment: 'coopanion-core' },
  // Bundled Proactive Heartbeat, Focus Pomodoro & Desktop Awareness tools.
  { world: 'proactive', tool: 'proactive_status', digest: 'dd22d6bc0f2df2a6de1b9c6710e608cd51f9d9e97f00aaf72d3b867856f0f884', source: 'core/proactive/tools.ts', schemaRevision: '2026-11-23', environment: 'coopanion-core' },
  { world: 'proactive', tool: 'focus_pomodoro', digest: '4a3aeee4c3c1df9b97e8b0cd94d6f31b555d48aedb79cbb6e06dfa1a75b2830e', source: 'core/proactive/tools.ts', schemaRevision: '2026-11-23', environment: 'coopanion-core' },
  // Bundled Isolated WeChat Channel (`wechat-use` 4.1.9 replica) tools.
  // Default-disabled `wechat_send_voice` is intentionally excluded from the trust root.
  { world: 'wechat', tool: 'wechat_status', digest: '994d081bec8640431e2fba857f1ef90b7736a8de69d4237def0977bbfca25ece', source: 'core/worlds/wechat/tools.ts', schemaRevision: '2026-11-23', environment: 'coopanion-core' },
  { world: 'wechat', tool: 'wechat_sessions', digest: '6fdbfa6d881946d123be9e8f38b0c841b4d6c5b01e03f0e69076e39ffcff5d98', source: 'core/worlds/wechat/tools.ts', schemaRevision: '2026-11-23', environment: 'coopanion-core' },
  { world: 'wechat', tool: 'wechat_contacts', digest: '4dddcdb7a12c23787d4973908e9bdd01aaaf21273a6e0c8fdc0953702ac5a3fa', source: 'core/worlds/wechat/tools.ts', schemaRevision: '2026-11-23', environment: 'coopanion-core' },
  { world: 'wechat', tool: 'wechat_history', digest: '2b33fd3308134bb5155ec6369bb19f7995ceb3d636838b60918481640852f9a3', source: 'core/worlds/wechat/tools.ts', schemaRevision: '2026-11-23', environment: 'coopanion-core' },
  { world: 'wechat', tool: 'wechat_search', digest: '6aca6e78a5dcfe113f7a56114b2bb598370fc26824447ef7b081ff7e41e91c5d', source: 'core/worlds/wechat/tools.ts', schemaRevision: '2026-11-23', environment: 'coopanion-core' },
  { world: 'wechat', tool: 'wechat_get_image', digest: '0e4db7a3546db1dc410e44bcc883ecba3ab15e96c8139fbddef2375b5e4d03de', source: 'core/worlds/wechat/tools.ts', schemaRevision: '2026-11-23', environment: 'coopanion-core' },
  { world: 'wechat', tool: 'wechat_transcribe_audio', digest: 'c143ed18db1cb2142f025086b06cc34c28b2b8c3bb60ed9d15237bae0e854bd1', source: 'core/worlds/wechat/tools.ts', schemaRevision: '2026-11-23', environment: 'coopanion-core' },
  { world: 'wechat', tool: 'wechat_send', digest: 'b7a211d0dbc393a90e20b4ff7cd9ec9a13e8b1cae223df62919f979b7da203a6', source: 'core/worlds/wechat/tools.ts', schemaRevision: '2026-11-26', environment: 'coopanion-core' },
  { world: 'wechat', tool: 'wechat_mute', digest: 'd573121282752f64e22eeabc400b18199f2f43f12a4e2acf17bcc9e468a81c8b', source: 'core/worlds/wechat/tools.ts', schemaRevision: '2026-11-23', environment: 'coopanion-core' },
  { world: 'wechat', tool: 'wechat_proactive_check', digest: 'efb831081609829c81a6e85aded52b9fb8c918df1ad110d79337140a958678de', source: 'core/worlds/wechat/tools.ts', schemaRevision: '2026-11-23', environment: 'coopanion-core' },
  { world: 'wechat', tool: 'wechat_sticker_search', digest: '431e22d826b8208215f40158a7cced2398a97e4b250eb3b67efb33eb3a67c9d1', source: 'core/worlds/wechat/tools.ts', schemaRevision: '2026-11-24', environment: 'coopanion-core' },
  { world: 'wechat', tool: 'wechat_whitelist', digest: 'a6bae0e9b07c4e22727547e1baf115855df3ad1302e239ed9ae9a83f071c22a0', source: 'core/worlds/wechat/tools.ts', schemaRevision: '2026-11-25', environment: 'coopanion-core' },
  { world: 'wechat', tool: 'wechat_sticker_manage', digest: 'dad5c83e704ad80be40c4735ff686d55d966d9308f87efbc1d967ede982d6c80', source: 'core/worlds/wechat/tools.ts', schemaRevision: '2026-11-26', environment: 'coopanion-core' },
  // Bundled Creator Ops (Douyin & Xiaohongshu mixed-reality graphic pipeline) tools.
  { world: 'creator', tool: 'creator_status', digest: 'f18edd602f7dca03446dff5a22a6152e24af129f8d3e401d26c46af8d4344441', source: 'core/worlds/creator/tools.ts', schemaRevision: '2026-11-28', environment: 'coopanion-core' },
  { world: 'creator', tool: 'creator_task', digest: 'f87988d86af76a21359e239542bb6e14ce7b12d5d63b94b50a1090195b8be0a2', source: 'core/worlds/creator/tools.ts', schemaRevision: '2026-12-07', environment: 'coopanion-core' },
  { world: 'creator', tool: 'creator_storyboard', digest: '64c3695850dd6f07c82864b1e19516ade104eb4bed4013dd50954a494324bba1', source: 'core/worlds/creator/tools.ts', schemaRevision: '2026-12-07', environment: 'coopanion-core' },
  { world: 'creator', tool: 'creator_prompt', digest: 'e3615d17e92756f526fd864435e68903e2b7b587071e39615d997b81ac69d6ea', source: 'core/worlds/creator/tools.ts', schemaRevision: '2026-12-09', environment: 'coopanion-core' },
  { world: 'creator', tool: 'creator_qa', digest: '1ae2d4ed3e6dcfddc372fc1f75bbe3b5426f4af6da33ce14e82a11eddb2345ac', source: 'core/worlds/creator/tools.ts', schemaRevision: '2026-12-07', environment: 'coopanion-core' },
  { world: 'creator', tool: 'creator_postprocess', digest: '6120d911f2785ddbe28811d25f656075f033414f55cb2abfef1455134aab1e8f', source: 'core/worlds/creator/tools.ts', schemaRevision: '2026-12-02', environment: 'coopanion-core' },
  { world: 'creator', tool: 'creator_prepare_review', digest: 'ab3c6fda0c556fc1f7f3b98b5f730fc0e1901122f05265fe33807e701cbe9fa4', source: 'core/worlds/creator/tools.ts', schemaRevision: '2026-12-06', environment: 'coopanion-core' },
  { world: 'creator', tool: 'creator_publish', digest: '824d899e2b145903ad109a6e6ed123243f86b55ba962d09c847a6db59822a9d5', source: 'core/worlds/creator/tools.ts', schemaRevision: '2026-12-06', environment: 'coopanion-core' },
  { world: 'creator', tool: 'creator_engage', digest: '3ef9a13b58b1be12908393cdbf20c8658366b210e8bca92ecc4c22b6b93ef3dd', source: 'core/worlds/creator/tools.ts', schemaRevision: '2026-12-06', environment: 'coopanion-core' },
  { world: 'creator', tool: 'creator_analytics', digest: '7b5c29ff848a4d8d574d9fdc942f4f8e36743dcbe64ea2cf69f556fb883c6b01', source: 'core/worlds/creator/tools.ts', schemaRevision: '2026-11-27', environment: 'coopanion-core' },
  // Bundled Mac Local Control (L1-L3) tools. Execution still enforces path/command policy and confirmation gates.
  { world: 'mac-control', tool: 'mac_open', digest: '899da6c30dc3ad69c2620510e07f31954a44b9d5b473c71ebdd725f244f04cc5', source: 'core/mac-control/tools.ts', schemaRevision: '2026-12-05', environment: 'coopanion-core' },
  { world: 'mac-control', tool: 'mac_fs_list', digest: '7ece879275b6bf5b4a624e1210cb95b88b8b4e8ae0b770eee8508dbb9165a4d1', source: 'core/mac-control/tools.ts', schemaRevision: '2026-12-05', environment: 'coopanion-core' },
  { world: 'mac-control', tool: 'mac_fs_find', digest: '2f8ace31b35a2ba01ee36530cd1833287278cf97c91082d5170fd804b9d90a2f', source: 'core/mac-control/tools.ts', schemaRevision: '2026-12-05', environment: 'coopanion-core' },
  { world: 'mac-control', tool: 'mac_fs_read', digest: '89ced80035b420949046d548664f75f87fc34adf99c1f836bfb21c38d13d6130', source: 'core/mac-control/tools.ts', schemaRevision: '2026-12-05', environment: 'coopanion-core' },
  { world: 'mac-control', tool: 'mac_fs_organize', digest: 'e0ede386a07f7f57668b8d59dd043b0e072640bbd1531e475ad57259445ed7c0', source: 'core/mac-control/tools.ts', schemaRevision: '2026-12-05', environment: 'coopanion-core' },
  { world: 'mac-control', tool: 'mac_system', digest: '0bc34f6cb4a2dce67c10ab3ff0bd475f086d28b65d4aba3910d814581e31eda0', source: 'core/mac-control/tools.ts', schemaRevision: '2026-12-05', environment: 'coopanion-core' },
  { world: 'mac-control', tool: 'mac_run_command', digest: 'a7878e3a5d59b8f1b68457d2295335da4355e4d349cd3c8ca36ae5a9129f8f9a', source: 'core/mac-control/tools.ts', schemaRevision: '2026-12-05', environment: 'coopanion-core' },
  // Bundled Solis Voice (streamvoice) tools.
  { world: 'streamvoice', tool: 'speech_status', digest: 'c813a73b0a59a56b7732c788807abd35cc066c58470ce53a4e30cd094f1e1a30', source: 'packages/solis-voice/src/tools.ts', schemaRevision: '2026-12-07', environment: 'coopanion-core' },
  { world: 'streamvoice', tool: 'speech_silence', digest: 'c24069c669efae41a6eb351ee8280be6456fee626dbc97238db11cc6c923dd49', source: 'packages/solis-voice/src/tools.ts', schemaRevision: '2026-12-07', environment: 'coopanion-core' },
  { world: 'streamvoice', tool: 'speech_tune', digest: '45bb2ff3362688ddee07c96cfed50332045f794f8ff4b57d95974d14142e59a1', source: 'packages/solis-voice/src/tools.ts', schemaRevision: '2026-12-07', environment: 'coopanion-core' },
  // Bundled Coopanion Notice/Alarm (`coopanion`) tools.
  { world: 'coopanion', tool: 'alarm_set', digest: 'b7349fb38991c9952a40e3ac612e44d855b32c1591e221809dce9646480fcf2d', source: 'core/alarms.ts', schemaRevision: '2026-12-07', environment: 'coopanion-core' },
  { world: 'coopanion', tool: 'alarm_list', digest: '3a6a0399f5ff5c79059f8434282fa28b0f2a3640c0fd57c56aadd9081f5d91da', source: 'core/alarms.ts', schemaRevision: '2026-12-07', environment: 'coopanion-core' },
  { world: 'coopanion', tool: 'alarm_cancel', digest: '53fd5ac8009efb71652d9a44a3c40a4fb7d0b68a5f20f036ce7c9b302c3f8252', source: 'core/alarms.ts', schemaRevision: '2026-12-07', environment: 'coopanion-core' },
  // Bundled native Affect (`affect`) tools.
  { world: 'affect', tool: 'affect_state', digest: 'fe5976be9ad77aa9f66242cff86e81f00614a76003bd9f6d1fd05149b984f8e9', source: 'core/affect/tools.ts', schemaRevision: '2026-12-07', environment: 'coopanion-core' },
  { world: 'affect', tool: 'affect_update', digest: '09f4b573ab793626045341cf288a399183ffd8cbf5c96a04f2c1db7c71bd0fef', source: 'core/affect/tools.ts', schemaRevision: '2026-12-07', environment: 'coopanion-core' },
];

const TRUSTED_WORLD_OUTCOME_TOOLS = new Map<string, Set<string>>();
for (const root of WORLD_TOOL_SCHEMA_ROOTS) {
  if (root.world === 'desktop-pet') continue;
  let set = TRUSTED_WORLD_OUTCOME_TOOLS.get(root.world);
  if (!set) {
    set = new Set<string>();
    TRUSTED_WORLD_OUTCOME_TOOLS.set(root.world, set);
  }
  set.add(root.tool);
}

/**
 * Verifies non-pet World tool outcomes for Cortico's evidence gate using exact `(worldId, tool)`
 * allowlists derived from `WORLD_TOOL_SCHEMA_ROOTS` (zero wildcards, excludes `opencode_answer`
 * and default-disabled `wechat_send_voice`).
 */
export function isTrustedWorldToolOutcome(
  worldId: string,
  tool: string,
  outcome: { text?: unknown },
): boolean {
  if (typeof outcome.text !== 'string') return false;
  return TRUSTED_WORLD_OUTCOME_TOOLS.get(worldId)?.has(tool) === true;
}

const BUILTIN_TOOL_SCHEMA_DIGESTS: readonly string[] = [
  'e33daf7b21b5d302bce41f1942b6904dfc999e47803a849124f432b7b0ab6f8a', // read_file
  '903be00fe2e681346f907fa894cc385564c917ca0b2f3592aa3105a7b3d784a5', // write_file
  '149c8a3c772fd0559613186775841bfba96976f67fe50aca8a46b747ba606cc6', // edit_file
  '111f9fc12b20cbe1bdda0ae6e628912999373f4e8370e1cdf7ec6dd7c76f5a78', // append_file
  '498122a0e72f921398557255700113f2826bba85924a53ef5ef23ecf6c8a071d', // delete_file
  'bc1963b567d5472389e30d411cd15b1566f2a5a33fe56aa47e9005f7f66bd18d', // list_files
  '32549242097a1af730743fa9e771146f9f90ebad8e8a0ad743781787412f3e4e', // glob_files
  '587657c63ff45e2bfa0279b1e9b3998fc19c2f2b63fe7532b26347b2e5860e4a', // grep_files
  '78503c97dcfba4d24d6e9e721bec320819e027585d3525e3f4322edda25d2149', // save_blob
  '6f174fff2e1a5e416ee5fa8bcc7d85337bced3a72ae2eb565f690f127822112b', // memory_search (source-safe; no source_id to the person)
  'f85aafb3dedfd00fb0fb5244f739b3644b5bf604ad09bab389d8ae9d7e363d09', // memory_remember
  'e27485ac542c932f000ce8e8ac1c54ffd427f9061a9bdd13f2e964d4b443aea5', // memory_correct
  'f5a215126a939bac6ab6e561819233795746b3e4432d210bda8714d3a3c65b96', // memory_forget
  'dd586e99185efe80abbc937c4680a2d11a4345abbe113cb11ac506ca297e18f8', // memory_reflect
  '0719593b136d4035158220ad76cd5e616a8be84150aa1f17b3557ac2048df4c6', // pet_say
  'f8c9991d7e6e017d30f2799f091305b28a414f665bf49550bf8f5c0b7f5469f2', // pet_ask
  '61a627c0b7d300e3bb3028719aaf85eac7c8a6dde20dbe59d9220d800d3a6078', // pet_ask (non-CJK cap)
  '2ba24c39c25a543772cc246951749466e8afb898ecb881f3e90134556504d8cd', // pet_move_to
  'd7b6ecae6b46512872fed34127429d59309a3190dc72601a35cc6ed9c699bd17', // pet_set
  '24b25b3834e9d74ec23e1f013a7bad0104ab4ed4d17a1a73e4d169decbd15380', // pet_set (non-CJK cap)
  '2955bc466d6fb919269674acab46827391968e233ddea5fdc3d7041f036b564f', // pet_quiet
  'c28017cfd3dd08e8e362240b6118b740614f6d690782041168388cb8d713f226', // pet_act
  'a66ef84bfa0d5ef28fd1fd08b295e57a053e3cd9e03cc39d1744a4a7877da715', // end_turn
  '2cd825f3c61e7e4a8b4db5588c4309e6cc8b2e3e04159dcb10cb8449e9bda44d', // Growth memory_search
  'dd19007497d8dae4de72ed6381f2716d1d5df1ab1998b5c12be50bd61016b861', // propose_growth
  'c9ccf69ea604aa774820a5b2bd65a07433e2751735d1c9ea011916a9a6489dbb', // propose_experience
  'ab444af0aaa48bda6de9936b36d843b4af600ff03442ee2fc89a6716bfa34908', // finish_review
  'b55f43863a4ad304e566d1a647d22fe697665d4f0608f7e83a10ef1ef0f51380', // browser_gemini_generate_image (Google Flow fallback variant)
];


export const COOPANION_TOOL_SCHEMA_DIGESTS: readonly string[] = [
  ...BUILTIN_TOOL_SCHEMA_DIGESTS,
  ...WORLD_TOOL_SCHEMA_ROOTS.map((root) => root.digest),
];
