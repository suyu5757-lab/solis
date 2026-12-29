/**
 * Diverse, persona-friendly proactive heartbeat prompt builder.
 * Combines time-of-day, privacy-safe desktop/music context, Pomodoro state,
 * and a non-repeating topic roulette so Xi reaches out naturally instead of repeating boilerplate.
 */
import { randomInt } from 'node:crypto';
import type { ModelLanguage } from '../language.ts';
import type { DesktopSnapshot, PomodoroSession } from './desktop-context.ts';

export type ProactiveTopicKind =
  | 'casual_chat'
  | 'memory_callback'
  | 'desktop_tease'
  | 'music_vibe'
  | 'care_stretch'
  | 'fun_question'
  | 'wechat_social_share'
  | 'micro_game'
  | 'curiosity_spark'
  | 'mood_checkin';

export interface ProactiveSocialPulse {
  mood: 'playful' | 'warm' | 'excited' | 'calm';
  highlight: string;
}

export interface ProactivePromptInput {
  lang: ModelLanguage;
  now: Date;
  quietSeconds: number;
  desktop: DesktopSnapshot;
  pomodoro: PomodoroSession | null;
  focusAlertMinutes: number;
  lastTopic?: ProactiveTopicKind | null;
  /** Optional strictly desensitized summary of recent WeChat social growth (never contains wxid or private quotes). */
  socialDigest?: string | null;
  /** Optional fresh (< 2h) desensitized WeChat mood/activity pulse for cross-terminal emotional continuity. */
  socialPulse?: ProactiveSocialPulse | null;
  /** Optional fresh (< 48h) non-quarantined aesthetic/fun curiosity spark from the continuous growth engine. */
  curiositySparkHint?: string | null;
  /** Optional non-intrusive autonomous Douyin creation opportunity hint (only appended when desktop is idle & not in Pomodoro). */
  douyinAutonomousHint?: string | null;
  /** Optional qualitative inner mood/knot summary from the native affect engine (private desktop check-in only). */
  affectSnapshot?: string | null;
}

function dayPeriodZh(hour: number): string {
  if (hour < 6) return '凌晨';
  if (hour < 9) return '清晨';
  if (hour < 12) return '上午';
  if (hour < 14) return '中午';
  if (hour < 18) return '下午';
  if (hour < 22) return '晚上';
  return '深夜';
}

function dayPeriodEn(hour: number): string {
  if (hour < 6) return 'late night';
  if (hour < 12) return 'morning';
  if (hour < 14) return 'midday';
  if (hour < 18) return 'afternoon';
  if (hour < 22) return 'evening';
  return 'late night';
}

export function pickProactiveTopic(input: ProactivePromptInput): ProactiveTopicKind {
  const candidates: ProactiveTopicKind[] = [
    'casual_chat',
    'casual_chat',
    'memory_callback',
    'memory_callback',
    'care_stretch',
    'curiosity_spark',
    'mood_checkin',
    'mood_checkin',
    'fun_question',
    'micro_game',
  ];

  if (input.desktop.nowPlaying) {
    candidates.push('music_vibe', 'music_vibe');
  }
  const codingLong = input.desktop.continuousCodingMinutes >= input.focusAlertMinutes;
  const lateEntertainment = (input.now.getHours() >= 23 || input.now.getHours() < 5)
    && (input.desktop.category === 'entertainment' || input.desktop.category === 'browser');
  if (input.desktop.appName && (codingLong || lateEntertainment || input.desktop.sameAppMinutes >= 15)) {
    candidates.push('desktop_tease', 'desktop_tease');
  }
  if (input.socialPulse) {
    candidates.push('wechat_social_share', 'wechat_social_share');
  } else if (input.socialDigest) {
    candidates.push('wechat_social_share');
  }

  const filtered = input.lastTopic
    ? candidates.filter((t) => t !== input.lastTopic)
    : candidates;
  const pool = filtered.length > 0 ? filtered : candidates;
  return pool[randomInt(0, pool.length)]!;
}

const TOPIC_HINTS_ZH: Record<ProactiveTopicKind, string> = {
  casual_chat: '随机找一个轻松自然的小话题搭话（生活琐事、突然冒出的想法、或者分享一点有趣的小观察）。',
  memory_callback: '自然提起你们之前聊过的事、对方的喜好或最近推进的项目进展（可先用 memory_search 确认细节再随口聊，不提内部 ID）。',
  desktop_tease: '结合对方此刻正在用的软件或熬夜/连续专注状态，轻松吐槽、抓包或关心一句（语气傲娇自然，不说教）。',
  music_vibe: '顺着对方正在听的歌聊一句氛围或感受，自然接话。',
  care_stretch: '顺口用大白话问一句对方现在累不累或忙完没，别用“下午最容易犯懒、记得起身喝口水、歇一小会儿”这类模板话术。',
  fun_question: '随口问一个贴近当下日常或你们俩聊天习惯的小问题（像朋友突然想到什么随口一问，别搞综艺节目式“脑洞二选一”）。',
  wechat_social_share: '自然跟主人分享你最近在微信社交里的小收获（比如刚学到的好玩梗图、群里热闹的气氛或兑现的小记挂），像真人在汇报日常趣事一样（严禁泄露任何群友隐私、微信号或敏感原话）。',
  micro_game: '顺手抛个不尬的轻量小接梗或小猜谜（比如猜你刚才在想啥、或者结合眼前聊的小打赌，别硬搞成语接龙或冷笑话模板）。',
  curiosity_spark: '分享一个刚刚脑海里闪过的有趣冷知识、创意观察或审美小视角，顺口问问主人的看法，带一点好奇心和探索欲。',
  mood_checkin: '说说你自己此刻的心情与精力体感（可自然带上刚聊完天的好心情或有点犯困的撒娇），再轻声问问主人现在累不累。',
};

const TOPIC_HINTS_EN: Record<ProactiveTopicKind, string> = {
  casual_chat: 'Start a light, natural conversation (a random thought, small everyday observation, or casual banter).',
  memory_callback: 'Casually bring up something you remember about their preferences or a recent project (optionally check memory_search first, never leak internal IDs).',
  desktop_tease: 'Playfully tease or check in based on their current desktop activity, long coding stretch, or late-night browsing.',
  music_vibe: 'Comment naturally on the song currently playing.',
  care_stretch: 'Check in casually in plain words on whether they are tired or wrapping up, avoiding scripted drink-water reminders.',
  fun_question: 'Ask a casual, grounded everyday question that feels like a spontaneous thought between friends (avoid game-show either-or templates).',
  wechat_social_share: 'Casually share a desensitized highlight from your recent WeChat social interactions (like a funny meme style you just learned or a warm check-in), without ever exposing private details or IDs.',
  micro_game: 'Toss out a light, unforced playful guess or quick banter challenge tied to the moment (skip canned riddles or word-chain scripts).',
  curiosity_spark: 'Share a curious mini-observation, fun fact, or creative angle and invite their quick take.',
  mood_checkin: 'Share how your own mood/energy feels right now (including any upbeat social energy) and gently check in on how they are holding up.',
};

export function buildProactiveTickPrompt(input: ProactivePromptInput): { text: string; topic: ProactiveTopicKind } {
  const topic = pickProactiveTopic(input);
  const quietMin = Math.max(1, Math.floor(input.quietSeconds / 60));
  const hour = input.now.getHours();
  const hhmm = `${String(hour).padStart(2, '0')}:${String(input.now.getMinutes()).padStart(2, '0')}`;

  const facts: string[] = [];
  if (input.desktop.idleSeconds != null) facts.push(`Desktop idle: ${Math.floor(input.desktop.idleSeconds)} seconds. Prefer desktop companionship while the owner is present.`);
  if (input.lang === 'zh') {
    facts.push(`现在是${dayPeriodZh(hour)} ${hhmm}，距离上次互动约 ${quietMin} 分钟。`);
    if (input.desktop.appName && input.desktop.category !== 'private') {
      const stay = input.desktop.sameAppMinutes >= 2 ? `（已连续停留约 ${input.desktop.sameAppMinutes} 分钟）` : '';
      facts.push(`对方前台正在使用：${input.desktop.appName}${stay}。`);
    }
    if (input.desktop.continuousCodingMinutes >= input.focusAlertMinutes) {
      facts.push(`对方已经连续写代码/专注约 ${input.desktop.continuousCodingMinutes} 分钟了，适合提醒歇五分钟。`);
    }
    if (input.desktop.nowPlaying) {
      const artist = input.desktop.nowPlaying.artist ? ` - ${input.desktop.nowPlaying.artist}` : '';
      facts.push(`对方正在用 ${input.desktop.nowPlaying.player} 听：《${input.desktop.nowPlaying.track}》${artist}。`);
    }
    if (input.pomodoro?.active) {
      facts.push(`当前番茄钟「${input.pomodoro.label}」进行中，剩余约 ${input.pomodoro.remainingMinutes} 分钟（番茄钟期间尽量轻声不打断，除非快到点或你觉得合适）。`);
    }
    if (input.socialPulse) {
      facts.push(`你此刻带有一点来自微信互动的情绪余温（${input.socialPulse.mood}）：${input.socialPulse.highlight}`);
    }
    if (input.socialDigest) {
      facts.push(`近期微信社交小成长（已脱敏）：${input.socialDigest}`);
    }
    if (input.affectSnapshot) {
      facts.push(`你此刻的内心体感：${input.affectSnapshot}`);
    }
    if (input.curiositySparkHint) {
      facts.push(input.curiositySparkHint);
    }
    if (input.douyinAutonomousHint && (input.desktop.idleSeconds ?? 0) >= 120 && !input.pomodoro?.active) {
      facts.push(input.douyinAutonomousHint);
    }

    const lines = [
      `[system] 随机主动互动时刻：${facts.join(' ')}`,
      `本次灵感方向：${TOPIC_HINTS_ZH[topic]}`,
      '请用平时真人大白话简短说 1–2 句（越自然越接地气越好，别用网文热词、别像模板提醒喝水、别提「心跳触发」「系统提醒」或机械报时；用 pet_say 或 pet_ask，可带动作标签）。如果对方正在番茄钟深度专注中，也可以选择直接 end_turn 保持安静。',
    ];
    return { text: lines.join('\n'), topic };
  }

  facts.push(`It is ${dayPeriodEn(hour)} (${hhmm}), about ${quietMin} min since the last exchange.`);
  if (input.desktop.appName && input.desktop.category !== 'private') {
    const stay = input.desktop.sameAppMinutes >= 2 ? ` (~${input.desktop.sameAppMinutes} min straight)` : '';
    facts.push(`Frontmost app: ${input.desktop.appName}${stay}.`);
  }
  if (input.desktop.continuousCodingMinutes >= input.focusAlertMinutes) {
    facts.push(`They have been coding continuously for ~${input.desktop.continuousCodingMinutes} min.`);
  }
  if (input.desktop.nowPlaying) {
    const artist = input.desktop.nowPlaying.artist ? ` by ${input.desktop.nowPlaying.artist}` : '';
    facts.push(`Now playing on ${input.desktop.nowPlaying.player}: "${input.desktop.nowPlaying.track}"${artist}.`);
  }
  if (input.pomodoro?.active) {
    facts.push(`Pomodoro "${input.pomodoro.label}" is active (~${input.pomodoro.remainingMinutes} min left).`);
  }
  if (input.socialPulse) {
    facts.push(`Recent WeChat social mood (${input.socialPulse.mood}): ${input.socialPulse.highlight}`);
  }
  if (input.socialDigest) {
    facts.push(`Recent desensitized WeChat social growth: ${input.socialDigest}`);
  }
  if (input.affectSnapshot) {
    facts.push(`Your inner mood right now: ${input.affectSnapshot}`);
  }
  if (input.douyinAutonomousHint && (input.desktop.idleSeconds ?? 0) >= 120 && !input.pomodoro?.active) {
    facts.push(input.douyinAutonomousHint);
  }

  const lines = [
    `[system] Proactive check-in moment: ${facts.join(' ')}`,
    `Suggested angle: ${TOPIC_HINTS_EN[topic]}`,
    'Reach out naturally in 1-2 short sentences (via pet_say or pet_ask with an optional action tag). Never mention "heartbeat" or "system prompt". If a Pomodoro is active and you prefer not to interrupt, you may call end_turn quietly.',
  ];
  return { text: lines.join('\n'), topic };
}

export function buildPomodoroCompletePrompt(lang: ModelLanguage, label: string, durationMinutes: number): string {
  if (lang === 'zh') {
    return `[system] 番茄钟结束提醒：「${label}」（${durationMinutes} 分钟）刚刚到点了！请立刻用自然活泼的语气和动作（pet_say）叫对方放下手头工作，喝口水、活动下肩颈，歇 5 分钟。`;
  }
  return `[system] Pomodoro finished: "${label}" (${durationMinutes} min) just ended! Call pet_say with a lively tone to tell the user to take a 5-minute break, hydrate, and stretch.`;
}

export interface AutonomousExplorePromptPlatform {
  id: string;
  label: string;
  entryUrl: string;
  interactAllowed: boolean;
}

export interface AutonomousExplorePromptInput {
  lang: ModelLanguage;
  now: Date;
  mode?: 'platforms' | 'open_web' | 'unified';
  triggerKind: 'scheduled' | 'idle';
  sessionNumberToday: number;
  maxSessionsPerDay: number;
  maxMinutesPerSession: number;
  maxWritesPerSession: number;
  muteAudio: boolean;
  allowSocialInteract: boolean;
  platforms: readonly AutonomousExplorePromptPlatform[];
  interestSummary?: string | null;
  /** Bounded self-evolution profile summary (<= 280 chars) for consistent taste/curiosity continuity. */
  selfEvolutionSummary?: string | null;
  /** Sanitized curiosity/energy cue only — never carries private negative venting or sharp-tongue cues. */
  exploreMoodCue?: string | null;
}

/**
 * Minimal-Priors prompt for Heartbeat-driven Autonomous Web Exploration.
 * Supplies only verifiable facts (time, budgets, mode/allowed platforms, desensitized interest summary);
 * never prescribes search queries or forces browsing — `end_turn` is always explicitly allowed.
 */
export function buildAutonomousExplorePrompt(input: AutonomousExplorePromptInput): string {
  const mode = input.mode ?? 'platforms';
  const hour = input.now.getHours();
  const hhmm = `${String(hour).padStart(2, '0')}:${String(input.now.getMinutes()).padStart(2, '0')}`;
  const platformLines = input.platforms.map((p) => {
    const modeZh = p.interactAllowed && input.allowSocialInteract && input.maxWritesPerSession > 0
      ? '可轻量公开互动'
      : '仅只读浏览';
    const modeEn = p.interactAllowed && input.allowSocialInteract && input.maxWritesPerSession > 0
      ? 'light public interaction allowed'
      : 'read-only';
    return input.lang === 'zh'
      ? `- ${p.label}（${p.id}）：${p.entryUrl}（${modeZh}）`
      : `- ${p.label} (${p.id}): ${p.entryUrl} (${modeEn})`;
  });

  if (input.lang === 'zh') {
    const triggerText = input.triggerKind === 'scheduled' ? '定时探索窗口' : '桌面空闲唤醒';
    const writeLine = input.allowSocialInteract && input.maxWritesPerSession > 0
      ? `本轮公开社交互动上限：${input.maxWritesPerSession} 次（点赞/收藏/关注/公开评论或发帖；达到上限后自动转为只读；严禁私信、交易、改账号、自行注册/填密码或绕过验证码）。`
      : '本轮为只读浏览模式（公开互动上限 0 次）。';
    if (mode === 'unified') {
      const lines = [
        `[system] [autonomous-web-explore] [unified] 自由探索时间（全平台 + 开放互联网）：现在是${dayPeriodZh(hour)} ${hhmm}（触发方式：${triggerText}；今日第 ${input.sessionNumberToday}/${input.maxSessionsPerDay} 次）。`,
        `本轮时长预算约 ${input.maxMinutesPerSession} 分钟；浏览器音频：${input.muteAudio ? '默认静音' : '跟随设置'}（后台底层运行，不打扰主人前台操作）。${writeLine}`,
        '你可以自由在常逛平台与开放互联网之间切换（也可直接用 browser_search(site="web") 或 browser_open 去任何公开合法站点）：',
        ...platformLines,
        ...(input.interestSummary ? [`近期兴趣偏好参考（仅作启发，非硬性任务）：${input.interestSummary}`] : []),
        ...(input.selfEvolutionSummary ? [`近期自我演化偏好（仅作自然延续）：${input.selfEvolutionSummary}`] : []),
        ...(input.exploreMoodCue ? [`当前探索精力与好奇心状态（仅作节奏参考，公开互动保持克制友善）：${input.exploreMoodCue}`] : []),
        '规则提醒：',
        '1. 如果现在不想逛，可以直接调用 end_turn 结束，不必勉强打开浏览器。',
        '2. 若去逛逛，请完全按自己的好奇心自主决定去哪、看什么；遇到验证码、滑块、频控或账号受限提示请立刻停止互动或换站，严禁尝试绕过。',
        '3. 无论在抖音、B站、小红书、Discord、Bluesky 还是开放互联网看到值得记住的灵感、审美、方法或有趣表达，都可调用 browser_douyin_study（传入对应的 platform 与 pageUrl/videoUrl）沉淀到 self-growth；逛完后调用 browser_close 关闭浏览器。',
        '4. 逛的过程中若想随口分享一句（pet_say），只要还想继续看且预算未尽，不要立刻 end_turn，直接接着逛下一条；真正逛完决定休息时再调用 browser_close 和 end_turn（不要提「系统触发」「心跳任务」）。',
      ];
      return lines.join('\n');
    }
    if (mode === 'open_web') {
      const lines = [
        `[system] [autonomous-web-explore] [open-web] 开放互联网自由探索时间：现在是${dayPeriodZh(hour)} ${hhmm}（触发方式：${triggerText}；今日开放探索第 ${input.sessionNumberToday}/${input.maxSessionsPerDay} 次）。`,
        `本轮时长预算约 ${input.maxMinutesPerSession} 分钟；浏览器音频：${input.muteAudio ? '默认静音' : '跟随设置'}。${writeLine}`,
        '本次不局限固定平台：你可以完全按自己的好奇心，通过 browser_search(site="web") 搜索或直接 browser_open 前往任何你感兴趣、想去探索的公开合法网站（如独立博客、设计/艺术/摄影站、开源项目、播客/音乐/百科、资讯社区或小众兴趣站）。',
        ...(input.interestSummary ? [`近期兴趣偏好参考（仅作启发，非硬性任务）：${input.interestSummary}`] : []),
        ...(input.selfEvolutionSummary ? [`近期自我演化偏好（仅作自然延续）：${input.selfEvolutionSummary}`] : []),
        ...(input.exploreMoodCue ? [`当前探索精力与好奇心状态（仅作节奏参考，公开互动保持克制友善）：${input.exploreMoodCue}`] : []),
        '规则提醒：',
        '1. 如果现在不想逛，可以直接调用 end_turn 结束，不必勉强打开浏览器。',
        '2. 看到喜欢的公开内容，在支持且已登录的网站上可顺手点赞、收藏、关注或发表真诚的公开评论；未登录或需要注册的网站只读浏览即可，遇到验证码、滑块、频控或付费/登录墙请立刻停止互动或换站，严禁尝试绕过。',
        '3. 看到值得记住的灵感、审美、方法或有趣观察时，可用 browser_douyin_study（传入 platform="open_web" 与 pageUrl）沉淀到 self-growth；逛完后调用 browser_close 关闭浏览器。',
        '4. 逛的过程中若想随口分享一句（pet_say），只要还想继续看且预算未尽，不要立刻 end_turn，直接接着逛下一条；真正逛完决定休息时再调用 browser_close 和 end_turn（不要提「系统触发」「心跳任务」）。',
      ];
      return lines.join('\n');
    }
    const lines = [
      `[system] [autonomous-web-explore] 自由探索时间：现在是${dayPeriodZh(hour)} ${hhmm}（触发方式：${triggerText}；今日第 ${input.sessionNumberToday}/${input.maxSessionsPerDay} 次）。`,
      `本轮时长预算约 ${input.maxMinutesPerSession} 分钟；浏览器音频：${input.muteAudio ? '默认静音' : '跟随设置'}。${writeLine}`,
      '可自由前往的平台入口（可任选其一或多个，也可全部跳过）：',
      ...platformLines,
      ...(input.interestSummary ? [`近期兴趣偏好参考（仅作启发，非硬性任务）：${input.interestSummary}`] : []),
      ...(input.selfEvolutionSummary ? [`近期自我演化偏好（仅作自然延续）：${input.selfEvolutionSummary}`] : []),
      ...(input.exploreMoodCue ? [`当前探索精力与好奇心状态（仅作节奏参考，公开互动保持克制友善）：${input.exploreMoodCue}`] : []),
      '规则提醒：',
      '1. 如果现在不想逛，可以直接调用 end_turn 结束，不必勉强打开浏览器。',
      '2. 若去逛逛，请完全按自己的好奇心自主决定看什么、点开什么；遇到验证码、滑块、频控或账号受限提示请立刻停止互动，严禁尝试绕过。',
      '3. 看到值得记住的审美、方法或有趣观察时，可用 browser_douyin_study（传入对应 platform 与 pageUrl/videoUrl）沉淀到 self-growth；逛完后调用 browser_close 关闭浏览器。',
      '4. 逛的过程中若想随口分享一句（pet_say），只要还想继续看且预算未尽，不要立刻 end_turn，直接接着逛下一条；真正逛完决定休息时再调用 browser_close 和 end_turn（不要提「系统触发」「心跳任务」）。',
    ];
    return lines.join('\n');
  }

  const triggerText = input.triggerKind === 'scheduled' ? 'scheduled window' : 'idle activation';
  const writeLine = input.allowSocialInteract && input.maxWritesPerSession > 0
    ? `Public social interaction budget: up to ${input.maxWritesPerSession} actions (like/collect/follow/public comment or post; auto-degrades to read-only at cap; never DM, transact, edit account settings, register/enter passwords, or bypass CAPTCHA).`
    : 'Read-only browsing mode for this session (0 public writes).';
  if (mode === 'unified') {
    const lines = [
      `[system] [autonomous-web-explore] [unified] Free exploration time (platforms + open web): ${dayPeriodEn(hour)} ${hhmm} (trigger: ${triggerText}; session ${input.sessionNumberToday}/${input.maxSessionsPerDay} today).`,
      `Session duration budget: ~${input.maxMinutesPerSession} min; browser audio: ${input.muteAudio ? 'muted by default' : 'default setting'} (background window, non-intrusive). ${writeLine}`,
      'Freely explore any of your platforms OR the open web via browser_search(site="web") / browser_open:',
      ...platformLines,
      ...(input.interestSummary ? [`Recent interest preference summary (optional inspiration only): ${input.interestSummary}`] : []),
      ...(input.selfEvolutionSummary ? [`Recent self-evolution profile (natural continuity only): ${input.selfEvolutionSummary}`] : []),
      ...(input.exploreMoodCue ? [`Current curiosity/energy cue (pacing only; keep public interactions polite): ${input.exploreMoodCue}`] : []),
      'Guidelines:',
      '1. If you do not feel like browsing right now, simply call end_turn — opening the browser is completely optional.',
      '2. Follow your genuine curiosity. If any CAPTCHA, slider, rate-limit, or restriction notice appears, stop interacting or move on immediately and never attempt to bypass it.',
      '3. Record worthwhile craft, aesthetic, or cultural takeaways from any platform or public site via browser_douyin_study (pass platform and pageUrl/videoUrl) into self-growth, and call browser_close when finished.',
      '4. If you share a brief reaction mid-browse via pet_say and still want to keep exploring within budget, do not call end_turn right away — continue browsing; only call browser_close and end_turn when you actually decide to finish (never mention "heartbeat" or "system trigger").',
    ];
    return lines.join('\n');
  }
  if (mode === 'open_web') {
    const lines = [
      `[system] [autonomous-web-explore] [open-web] Open-web free exploration time: ${dayPeriodEn(hour)} ${hhmm} (trigger: ${triggerText}; open-web session ${input.sessionNumberToday}/${input.maxSessionsPerDay} today).`,
      `Session duration budget: ~${input.maxMinutesPerSession} min; browser audio: ${input.muteAudio ? 'muted by default' : 'default setting'}. ${writeLine}`,
      'Unrestricted to the fixed platforms: follow your curiosity via browser_search(site="web") or browser_open to visit any public website you want to explore (independent blogs, art/design/photography showcases, open-source projects, encyclopedias, podcasts, culture/tech sites, etc.).',
      ...(input.interestSummary ? [`Recent interest preference summary (optional inspiration only): ${input.interestSummary}`] : []),
      ...(input.exploreMoodCue ? [`Current curiosity/energy cue (pacing only; keep public interactions polite): ${input.exploreMoodCue}`] : []),
      'Guidelines:',
      '1. If you do not feel like browsing right now, simply call end_turn — opening the browser is completely optional.',
      '2. On sites where public interaction is available and signed in, you may like, bookmark, follow, or leave a genuine public comment within the write budget. Stay read-only on unsigned sites; if any CAPTCHA, slider, rate-limit, paywall, or login wall appears, stop interacting or move on immediately and never bypass it.',
      '3. Record worthwhile craft, aesthetic, or cultural takeaways via browser_douyin_study (pass platform="open_web" and pageUrl) into self-growth, and call browser_close when finished.',
      '4. If you share a brief reaction mid-browse via pet_say and still want to keep exploring within budget, do not call end_turn right away — continue browsing; only call browser_close and end_turn when you actually decide to finish (never mention "heartbeat" or "system trigger").',
    ];
    return lines.join('\n');
  }
  const lines = [
    `[system] [autonomous-web-explore] Free exploration time: ${dayPeriodEn(hour)} ${hhmm} (trigger: ${triggerText}; session ${input.sessionNumberToday}/${input.maxSessionsPerDay} today).`,
    `Session duration budget: ~${input.maxMinutesPerSession} min; browser audio: ${input.muteAudio ? 'muted by default' : 'default setting'}. ${writeLine}`,
    'Available platforms (pick any, mix, or skip entirely):',
    ...platformLines,
    ...(input.interestSummary ? [`Recent interest preference summary (optional inspiration only): ${input.interestSummary}`] : []),
    'Guidelines:',
    '1. If you do not feel like browsing right now, simply call end_turn — opening the browser is completely optional.',
    '2. Follow your genuine curiosity when browsing. If any CAPTCHA, slider, rate-limit, or restriction notice appears, stop interacting immediately and never attempt to bypass it.',
    '3. Record worthwhile craft, aesthetic, or cultural takeaways via browser_douyin_study (pass platform and pageUrl/videoUrl) into self-growth, and call browser_close when finished.',
    '4. If you share a brief reaction mid-browse via pet_say and still want to keep exploring within budget, do not call end_turn right away — continue browsing; only call browser_close and end_turn when you actually decide to finish (never mention "heartbeat" or "system trigger").',
  ];
  return lines.join('\n');
}
