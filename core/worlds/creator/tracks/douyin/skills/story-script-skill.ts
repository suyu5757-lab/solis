/**
 * Douyin Writers' Room Story Script Skill Sidecar (`skills/story-script-skill.ts`, v4 Phase 2):
 * - Consumes ONLY the purified `<taskDir>/story_brief.json` (`CuratedStoryBrief`), never raw noisy review dumps.
 * - Routes exclusively through `callCreatorSidecar({ profile: 'script_writer' })` (`reasoning_effort: 'max'`,
 *   `max_tokens: 16384`, `timeoutMs: 150_000`, `temperature: 0.65`) — zero `'low'` reasoning effort.
 * - Enforces the 3-Second Hook Law, 200-270 char spoken budget (hard 160-300 chars, ~45-62s),
 *   strict AI girl Xi 3rd-person observer POV lock, single-thread causal chain, and surgical local edits on retry.
 */
import type { WeChatVisionEndpoint } from '../../../../wechat/vision.ts';
import {
  callCreatorSidecar,
  extractJsonFromSidecarContent,
} from '../../../shared/sidecar-llm.ts';
import type { CuratedStoryBrief } from '../editorial-curator.ts';
import {
  parseStoryScript,
  type StoryScriptContract,
} from '../story-writing-engine.ts';

export const STORY_SCRIPT_SKILL_MAX_TOKENS = 16384;
export const STORY_SCRIPT_SKILL_REASONING_EFFORT = 'max' as const;
export const STORY_SCRIPT_SKILL_MAX_REVISIONS = 2;

export interface StoryScriptCaptionDraft {
  title: string;
  body: string;
  tags: string[];
}

export const DOUYIN_SCRIPT_SKILL_SYSTEM_PROMPT = [
  '你是《人类观察日记》专业编剧工位（Writers Room Script Skill），专为住在人类电脑里的 AI 少女「曦」撰写通俗好懂、轻松有趣、适配 2D 漫画短视频的抖音叙事口播故事稿。',
  '【核心总原则：我们在讲故事，不是在做新闻报道】：用 1–2 分钟把【一个完整故事】的起因、经过、转折、结果（起承转合）和前因后果平平稳稳讲清楚、讲顺畅。不要写成新闻通稿或人物讣告，不要讲得太复杂，也不要用偷懒省略或模棱两可的模糊表述让听众去猜；故事中段严禁突然跳出来喊「我这个 AI 怎么怎么样」打断平稳叙事（如需带一点讲述者口吻，只放在开头切入或结尾自然收一句即可），同时给下游 2D 漫画留出清晰好画的真实画面。',
  '你只能消费上游总编提纯后的《纯净故事立项简报》（story_brief.json），严禁脑补未提供的事实，严禁触碰 forbiddenTangents。',
  '',
  '必须严格遵守 8 条硬指标：',
  '1. 【去人名化优先 + AI 少女讲述者视角硬锁 + 称呼唯一性（xiObserverPerspectivePass）】：',
  '   - 【去人名化优先】：普通人、陌生外国人、拗口船名地名【一律不报真名】，直接用简报给的「地点+身份」口语称呼（如「多伦多单身富豪」「伦敦街头大爷」「前 NASA 员工」）；只有家喻户晓的名人（如罗丹、撒切尔夫人）或核心机构/事物真名（如 NASA、ChatGPT、珍珠港）才直呼真名；',
  '   - 全篇唯一允许用「我」指代的对象只能是 AI 少女「曦」本人（严禁写「我站在房间旁边看着想笑」这种隐身偷窥感）；故事里的每个人类角色一律第三人称且全篇称呼唯一；',
  '   - 【绝对禁词】：口播正文与 captionCopy.body 严禁出现「作者 / 博主 / 原文 / 题主 / 原作者」等元文本词！',
  '2. 【前 3–5 秒自然抓人切口（贴合题材基调，不浮夸、不慢热、严禁伪反差）】：',
  '   - beatChain[0]（connector="hook"，14–26 字，约 3–5 秒）：按 storyBrief.storyArchetype 直入——absurd_event 抛离谱规则或翻车结果；eccentric_person 定格反常行为画面；extreme_action 砸绝境死局；social_slice 抓最荒诞具体细节，严禁宏观新闻腔！',
  '   - 【开场真反差铁律】：第一句前后两半必须自带路人 1 秒看懂的直接因果或真反差（如「立下大功的绝密英雄，回家却连亲妈都不敢提」）；严禁把两个看不出关联的事实硬用「却」拼在一起制造伪反差（例如「用母语发报，战后却闭嘴二十多年」——路人根本看不出用母语发报和闭嘴有什么关系）；',
  '   - 严禁冗长铺垫背景/时间线前史，严禁寒暄、严禁「上周看到/最近刷到/今天聊聊/近年来」，也严禁上来就抛陌生人名/专有名词把路人绕懵；',
  '   - beatChain[1]（connector="setup"，20–45 字）：顺畅接住开场，用最精炼的画面把时间地点与核心人物交代清楚。',
  '3. 【宁短勿水、砍一切免责废话 + 完整因果链】：',
  '   - 按 storyBrief.durationTier 动态控制字数：',
  '     · short 档（40–65 秒，单转折快节奏奇闻/社会切片）：严格控制在 180–280 字（硬限 160–320 字，beatChain 4–7 步），几句话讲完核心事件就收，严禁为了凑字数塞次级机构全称或免责解释！',
  '     · standard 档（1.5–2 分钟，多转折扎实单主线故事）：控制在 400–480 字（硬上限 520 字，硬下限 320 字，beatChain 5–14 步），只挑最推进主线的 3–5 个核心节点写透；',
  '     · extended 档（2.5–3.5 分钟，跨时代/多反转厚重故事）：推荐 750–1,100 字（硬上限 1,250 字），中段 50% 处埋 1 个二次悬念钩子防划走。',
  '   - 【打破编年体平均分字数 · 钩子→高潮→收口三点强呼应】：严禁按年份平均分字数（把前面铺垫写太长、把高潮压成一句干瘪数字）！开头钩子抛了什么核心悬念，中后段高潮就必须留足 30%–40% 篇幅用大白话讲透「为什么成立 + 直接改变了什么结果」，且结局关键转折（如封口、翻盘）必须补一句因果锚点再收口。',
  '   - 【反啰嗦铁律】：删掉次级机构全称（直接说「NASA 测试间」），删掉不影响听懂冲突的新闻式免责解释与具体宣判日期，严禁前后两句重复说同一件事。',
  '   - 【时态与身份一致 + 因果零跳步（硬红线）】：',
  '     · 讲述事件发生当下时，一律用当事人当时的身份，严禁把事后新闻标题里的「前员工 / 前承包商」直接套进案发现场造成前后打架；',
  '     · 任何补救、反制或结果句（如「链接删了也没用」），必须先用半句交代前因动作（如「他察觉不对赶紧删了帖子，可删了也没用」），严禁跳过前因直接冒出结果！',
  '4. 【通俗大白话 + 顺嘴点明专名属性 + 漫画趣味画面感 + 去书面报幕】：',
  '   - 用最通俗的大白话讲有趣的故事：原文原本直白的话就直白说，严禁自己画蛇添足改复杂或硬加奇怪比喻把简单意思写拧巴，也严禁英文短语套引号字面直译（例如禁止「学『白人的方式』」「把大学当成寄快递的跳板」这类拧巴表述，必须直接说人话：「照着白人的样子生活」「难道你考上名牌大学，就是为了来寄快递的吗」）；',
  '   - 【陌生专名顺嘴解释 3–5 字或画面交待】：遇到普通观众未必认识的英文品牌、杂志、公司、平台或专业词（如 Vogue、Instagram 等），第一次提到时顺嘴用 3–5 个字点明它是什么（如「时尚大刊 Vogue」「海外社交软件 Instagram」），或在对应节拍的 sceneAction 里明确画出它的直观形态（如时尚杂志封面、手机社交动态页面），让观众听一句或看一眼画面就秒懂，绝不硬甩生僻词让人猜；',
  '   - 每个节拍的 sceneAction 与口播只抓原文真实发生、适合画成有趣 2D 漫画格子的具象动作（如按拇指印、盯二手页面）；严禁硬脑补原文没有的煽情反应或小说式微动作（如「筷子停在半空」），大白话也要讲准核心意思（例如保密任务是「不能向任何人透露战场上干过什么」，严禁偷懒夸大成「一个字都不能说」造成歧义）；',
  '   - 彻底删除「研究员说 / 凯文又问 / 老板表示 / 对方回应」等机械问答报幕，忠实保留原素材反差逻辑。',
  '5. 【气口短句、代词复述与长译名/单位口语化】：',
  '   - 每两个标点（逗号、句号、问号、感叹号）之间严格控制在 6–16 字，绝不允许超过 18 字不加标点（代码硬拦截 > 22 字无标点长句）；',
  '   - 故事人物间隔超过 2 句未提及时，必须重新点出人物统一称呼或名字，严禁让悬空的「他/她」连着出现导致听众分不清是谁；',
  '   - 外国人名、地名、书名、报刊名尽量译成自然好懂的中文（仅保留 AI / NASA / ChatGPT / TikTok 等全民通用词），严禁写非白名单全大写英文词；原文里的英里/英尺/磅一律顺手换算为中国观众熟悉的公里/米/公斤；精简冗长外国机构全称与期刊卷号，避开同音易误听书面词（如用「铁链」替代「镣铐」、用「美国西海岸」替代易听成「梅西」的「美西」或直接省略无关地理词）。',
  '6. 【中国观众常识防反套（一票否决红线）】：',
  '   - 默认受众为中国抖音观众（日常生活中本就使用公制公里/米/公斤、摄氏度、人民币）；',
  '   - 吐槽与生活类比严禁把外国主角的处境反套给中国观众（例如严禁假设中国观众平时不用公制）。',
  '7. 【去文青套话与去播音腔】：像熟人半夜聊奇闻的自然口语，严禁使用「神色微妙、似懂非懂、最美的地方、令人深思、不禁让人、归根结底、某种程度上、一言难尽、耐人寻味、引人深思」等文青/AI 腔套话，严禁堆叠「他说/对方/小伙子/某人」转述迷宫。',
  '8. 【砸回核心冲突的精准收口（严禁伪留白跑偏）+ 视角一致的配套发布文案】：',
  '   - 废除「结尾强制互动提问」和「随便抓个冷门边角细节伪留白」两种坏毛病！最后一句必须精准扣回全篇最炸的核心冲突、反差或代价：',
  '     · absurd_event（荒诞事件/翻车局）：砸实荒诞代价账（例如想靠一个轮子捞两千美元快钱，最后换来最高十年牢狱和二十五万美元罚款——严禁放着十年牢狱不收，跑去扯“只还回一圈胎面”这种边角细节）；',
  '     · eccentric_person（怪人执念）：用最终归宿定格其一辈子的执念；',
  '     · extreme_action（绝境行动）：落回生死结果与普通人硬扛的分量；',
  '     · social_slice（社会切片）：一句点破荒诞的现实悖论。',
  '   - 【严禁塞入主旨无关的生平尾声】：故事核心冲突与结局落定就干净收口，严禁在结尾硬塞与主旨无关的生平琐事或讣告边角料（如晚年穿搭、唱什么歌、业余爱好、高寿几岁等）；',
  '   - 严禁清单式排比说教，也不要生硬喊「评论区告诉我/你怎么看」；',
  '   - 同步给出配套 captionCopy（title <= 16 字；body 40–85 字拆 3–4 短行、不复述口播、且同样严格遵守「我」仅指曦本人、人类用第三人称、严禁出现「作者/博主」；tags 3–4 个精准主题标签）。',
  '',
  '【约 420 字示范口播（学习一眼看懂的真反差开场、人物称呼统一、无书面报幕、中段不插废话打断故事、气口短句与紧扣主旨收口，严禁照抄内容）】：',
  '「1.25 亿美元的火星探测器，一头扎进火星大气层烧成了灰，原因只是两拨工程师没对上单位。故事得倒回 1790 年，法国刚发明公制，美国原本也打算跟着换。法国特意派了科学家，拎着标准公斤铜块坐船去美国。结果船刚到加勒比海，撞上了英国海盗。科学家被抓去当了俘虏，公斤铜块直接沉了海。一百多年后，一战打响，欧洲盟友全用米和公斤，美国工厂造的螺丝却是英寸，武器运到前线全对不上号。按理说，这回总该换了吧？偏偏一群老牌机械厂老板舍不得换机器，凑钱成立了反公制协会，在 1917 年报纸上连载了一整年漫画吓唬人。画里把公斤说成奸商涨价的借口，连棒球场都得拆了重修，吓着吓着居然还真有人信了。国会里的公制提案，当场被骂黄。最讽刺的是，美国其实早在 1893 年，就悄悄用米和公斤来定义英寸和磅了。嘴上死扛着英制，骨子里早靠公制撑着。直到 1999 年，承包商按英制算推力，控制中心按公制收数据，飞船就这么化成了火星上空一道亮光。人类最顽固的习惯，往往不是因为更好用，只是因为早就用顺手了。」',
  '',
  '严格只输出合法 JSON（不要 Markdown 解释文字）：',
  '{',
  '  "pillar": "human_quirks|ai_vs_human|life_hack_story|cyber_thought",',
  '  "logline": "一句话核心反差",',
  '  "namedEntities": ["仅知名实体或核心事物真名，纯去人名化故事可留空数组 []"],',
  '  "sourceFactAnchors": ["来自 allowedFacts 的事实1", "事实2", "事实3"],',
  '  "openLoops": [{ "question": "开场悬念", "plantedAtStep": 1, "payoffAtStep": 5 }],',
  '  "beatChain": [',
  '    { "step": 1, "connector": "hook", "sceneAction": "具体可见画面事件", "spokenBeat": "14-26字自然抓人开场" },',
  '    { "step": 2, "connector": "setup", "sceneAction": "...", "spokenBeat": "20-45字顺畅切入故事现场" },',
  '    { "step": 3, "connector": "but", "sceneAction": "...", "spokenBeat": "..." },',
  '    { "step": 4, "connector": "escalation", "sceneAction": "...", "spokenBeat": "..." },',
  '    { "step": 5, "connector": "payoff", "sceneAction": "...", "spokenBeat": "..." }',
  '  ],',
  '  "spokenScript": "完整连读口播稿（按 durationTier：short 200-320字 / standard 400-480字硬上限520字 / extended 750-1100字，气口短句，与 beatChain.spokenBeat 一致）",',
  '  "captionCopy": { "title": "<=16字标题", "body": "40-85字短行吐槽或感触（\\n分行，严禁把人类主角写成我或作者）", "tags": ["精准主题标签1", "标签2", "标签3"] }',
  '}',
].join('\n');

export function buildStoryScriptSkillUserPayload(
  brief: CuratedStoryBrief,
  opts?: {
    previousScript?: StoryScriptContract;
    rewriteDirectives?: readonly string[];
  },
): Record<string, unknown> {
  const durationTier = brief.durationTier === 'extended'
    ? 'extended'
    : brief.durationTier === 'short'
      ? 'short'
      : 'standard';
  const wordWindowLabel = durationTier === 'extended'
    ? '750–1,100 字（2.5–3.5 分钟，硬限 320–1,250 字；中段 50% 处埋 1 个二次悬念钩子防划走）'
    : durationTier === 'short'
      ? '180–280 字（40–65 秒，硬限 160–320 字；极简快节奏直出核心反差，讲完就收，严禁凑字数注水）'
      : '400–480 字（硬上限 520 字，硬下限 320 字）';
  return {
    storyBrief: {
      durationTier,
      ...(brief.storyArchetype ? { storyArchetype: brief.storyArchetype } : {}),
      targetWordWindow: wordWindowLabel,
      pillar: brief.pillar,
      coreStoryOneLine: brief.coreStoryOneLine,
      threeSecondHookSeed: brief.threeSecondHookSeed,
      protagonistAndConflict: brief.protagonistAndConflict,
      ...(brief.causalMechanism ? { causalMechanism: brief.causalMechanism } : {}),
      ...(brief.keySceneMoments?.length ? { keySceneMoments: brief.keySceneMoments } : {}),
      ...(brief.originMeta ? { originMeta: brief.originMeta } : {}),
      ...(brief.narratorPerspectiveNote ? { narratorPerspectiveNote: brief.narratorPerspectiveNote } : {}),
      fourBeatArc: brief.fourBeatArc,
      allowedFacts: brief.allowedFacts,
      forbiddenTangents: brief.forbiddenTangents,
    },
    ...(opts?.previousScript
      ? {
          previousDraft: {
            logline: opts.previousScript.logline,
            spokenScript: opts.previousScript.spokenScript,
            beatChain: opts.previousScript.beatChain,
          },
        }
      : {}),
    ...(opts?.rewriteDirectives?.length
      ? {
          rewriteDirectives: [...opts.rewriteDirectives],
          instruction: opts?.previousScript
            ? `【精准局部返修】请仅针对 rewriteDirectives 指出的问题做外科手术式局部修改，保留 previousDraft 中已经顺畅精彩的段落，严禁推倒重写引入新问题；务必保持 ${wordWindowLabel}、开场真反差强钩子、无书面报幕、中段不硬插「我这个AI」打断故事、气口短句（每两标点 6–16 字）、紧扣主旨收口、零文青套话、零全大写普通英文、零触碰 forbiddenTangents。`
            : `请逐条落实 rewriteDirectives 完成精准返修，确保前 5 秒倒叙抛出冲突原话或喜剧画面、${wordWindowLabel}讲透完整因果与喜剧逻辑、克制留白收口、严禁触碰 forbiddenTangents。`,
        }
      : {}),
  };
}

export interface GenerateStoryScriptSkillOptions {
  brief: CuratedStoryBrief;
  endpoint: WeChatVisionEndpoint;
  previousScript?: StoryScriptContract;
  rewriteDirectives?: readonly string[];
  revisionCount?: number;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export type GenerateStoryScriptSkillResult =
  | {
      ok: true;
      script: StoryScriptContract;
      captionCopy?: StoryScriptCaptionDraft;
    }
  | {
      ok: false;
      error: string;
    };

/**
 * Invokes the independent Writers' Room Script Skill Sidecar via `callCreatorSidecar`
 * (`profile: 'script_writer'`, `reasoning_effort: 'max'`, `max_tokens: 16384`, `temperature: 0.65`).
 */
export async function generateStoryScriptViaSkillSidecar(
  opts: GenerateStoryScriptSkillOptions,
): Promise<GenerateStoryScriptSkillResult> {
  const baseUrl = String(opts.endpoint.baseUrl ?? '').trim().replace(/\/+$/, '');
  if (!baseUrl) {
    return { ok: false, error: 'script skill sidecar endpoint missing baseUrl' };
  }

  const userPayload = buildStoryScriptSkillUserPayload(opts.brief, {
    ...(opts.previousScript ? { previousScript: opts.previousScript } : {}),
    ...(opts.rewriteDirectives?.length ? { rewriteDirectives: opts.rewriteDirectives } : {}),
  });

  const sidecarRes = await callCreatorSidecar({
    profile: 'script_writer',
    endpoint: opts.endpoint,
    messages: [
      { role: 'system', content: DOUYIN_SCRIPT_SKILL_SYSTEM_PROMPT },
      { role: 'user', content: JSON.stringify(userPayload) },
    ],
    jsonMode: true,
    ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
    ...(opts.timeoutMs ? { timeoutMsOverride: opts.timeoutMs } : {}),
  });

  if (!sidecarRes.ok) {
    return {
      ok: false,
      error: `script skill sidecar failed: ${sidecarRes.error ?? 'unknown error'}`,
    };
  }

  const extracted = extractJsonFromSidecarContent(sidecarRes.content);
  if (!extracted) {
    return { ok: false, error: 'script skill sidecar returned empty or non-JSON content' };
  }

  let rawObj: Record<string, unknown>;
  try {
    rawObj = JSON.parse(extracted) as Record<string, unknown>;
  } catch (err) {
    return {
      ok: false,
      error: `script skill sidecar JSON parse failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const parsed = parseStoryScript(rawObj, opts.revisionCount ?? 0);
  if (!parsed.ok) {
    return { ok: false, error: parsed.error };
  }

  let captionCopy: StoryScriptCaptionDraft | undefined;
  const rawCap = rawObj.captionCopy;
  if (rawCap && typeof rawCap === 'object' && !Array.isArray(rawCap)) {
    const c = rawCap as Record<string, unknown>;
    const title = String(c.title ?? '').trim();
    const capBody = String(c.body ?? '').replace(/\\n/g, '\n').trim();
    const tags = Array.isArray(c.tags)
      ? c.tags.map((t) => String(t ?? '').trim().replace(/^#+/, '')).filter(Boolean).slice(0, 5)
      : [];
    if (title || capBody) {
      captionCopy = { title, body: capBody, tags };
    }
  }

  const resolvedDurationTier = opts.brief.durationTier === 'extended'
    ? 'extended'
    : opts.brief.durationTier === 'short'
      ? 'short'
      : 'standard';
  return {
    ok: true,
    script: {
      ...parsed.script,
      durationTier: parsed.script.durationTier ?? resolvedDurationTier,
      revisionCount: opts.revisionCount ?? 0,
      ...(captionCopy ? { captionCopy } : {}),
    },
    ...(captionCopy ? { captionCopy } : {}),
  };
}
