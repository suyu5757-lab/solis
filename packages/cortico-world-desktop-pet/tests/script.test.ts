import { describe, expect, it } from 'vitest';
import { BUBBLE_SPEED_MAX, DESKTOP_PET_DEFAULTS } from '../src/config.ts';
import { figurePacks } from '../src/packs.ts';
import { attachFallbackExpressions, estimateSeconds, inferFallbackExpression, parseActions as actionsIn, parseScript as scriptIn, parseScriptWithSpans, vocabId, vocabTable, INLINE_TAG_MAX, TONE_TAG_MAX } from '../src/script.ts';

// Coo's words, as the body on screen gives them
const VOCAB = figurePacks([]).packs.find((p) => p.id === 'coo')!.manifest.vocab;
const parseScript = (s: string) => scriptIn(s, VOCAB);
const parseActions = (list: unknown[]) => actionsIn(list, VOCAB);

describe('parseScript', () => {
  it('splits bubbles at blocking markers and keeps inline markers at their character offset', () => {
    const { beats, dropped } = parseScript('【开心】你好呀!<眨眼>今天也加油。【jump, 点头】看我!');
    expect(dropped).toEqual([]);
    expect(beats).toEqual([
      { actions: ['happy'], text: '你好呀!今天也加油。', anchors: [{ at: 4, actions: ['wink'] }] },
      { actions: ['jump', 'nod'], text: '看我!', anchors: [] },
    ]);
  });

  it('reports unknown words and drops them', () => {
    const { beats, dropped } = parseScript('【开心,飞起来】好');
    expect(dropped).toEqual(['飞起来']);
    expect(beats[0].actions).toEqual(['happy']);
  });

  it('treats an over-long or multi-line inline marker as text', () => {
    const long = `<${'x'.repeat(INLINE_TAG_MAX + 1)}>`;
    expect(parseScript(`a${long}b`).beats[0].text).toBe(`a${long}b`);
    expect(parseScript('a<开\n心>b').beats[0].text).toBe('a<开\n心>b');
  });

  it('keeps an unclosed blocking marker as text', () => {
    expect(parseScript('你好【开心').beats[0].text).toBe('你好【开心');
  });

  it('allows a beat with actions only', () => {
    expect(parseScript('【sleep】').beats).toEqual([{ actions: ['sleep'], text: '', anchors: [] }]);
  });

  it('strips U+FFFD replacement characters and lone surrogates while keeping valid emoji and inline anchors intact', () => {
    const { beats } = parseScript('【开心】嗯，那我就在这儿歇着。<眨眼>\uFFFD\uFFFD\uFFFD不是想赖着不动，是你说停的。🐾\uD800');
    expect(beats).toEqual([
      {
        actions: ['happy'],
        text: '嗯，那我就在这儿歇着。不是想赖着不动，是你说停的。🐾',
        anchors: [{ at: 11, actions: ['wink'] }],
      },
    ]);
  });

  it('silently strips <tone: ...> / full-width / Chinese / blocking tone markers without advancing strippedOffset or polluting dropped', () => {
    const vocabWithShy = [
      ...VOCAB,
      { id: 'shy', kind: 'expression' as const, seconds: 1, names: { zh: ['害羞'], en: ['shy'] }, about: { zh: '害羞', en: 'shy' } },
    ];
    const res = parseScriptWithSpans('【害羞】<tone: 声音放轻带点不好意思和微颤>别这么看着我啦', vocabWithShy);
    expect(res.dropped).toEqual([]);
    expect(res.beats).toEqual([
      { actions: ['shy'], text: '别这么看着我啦', anchors: [] },
    ]);
    expect(res.spans).toEqual([{ scriptStart: 0, scriptEnd: 7 }]);

    const fullWidth = parseScriptWithSpans('＜tone：温柔轻声带点笑意＞晚安啦<语气: 轻轻叹气>好梦', vocabWithShy);
    expect(fullWidth.dropped).toEqual([]);
    expect(fullWidth.beats).toEqual([
      { actions: [], text: '晚安啦好梦', anchors: [] },
    ]);
    expect(fullWidth.spans).toEqual([{ scriptStart: 0, scriptEnd: 5 }]);

    const blocking = parseScriptWithSpans('【害羞, tone: 声音放轻】嗯……【tone: 委屈放慢】别走嘛', vocabWithShy);
    expect(blocking.dropped).toEqual([]);
    expect(blocking.beats).toEqual([
      { actions: ['shy'], text: '嗯……别走嘛', anchors: [] },
    ]);
    expect(blocking.spans).toEqual([
      { scriptStart: 0, scriptEnd: 6 },
    ]);
  });

  it('keeps over-long tone markers (> TONE_TAG_MAX) as plain text while normal tags stay capped at INLINE_TAG_MAX', () => {
    const overTone = `<tone: ${'轻'.repeat(TONE_TAG_MAX)}>`;
    expect(parseScript(`a${overTone}b`).beats[0].text).toBe(`a${overTone}b`);
    const okTone = `<tone: ${'轻'.repeat(TONE_TAG_MAX - 10)}>`;
    expect(parseScript(`a${okTone}b`).beats[0].text).toBe('ab');
  });
});

describe('vocabulary', () => {
  it('resolves every id and every name to the same id', () => {
    for (const v of VOCAB) {
      expect(vocabId(v.id, VOCAB)).toBe(v.id);
      for (const z of Object.values(v.names).flat()) expect(vocabId(z, VOCAB)).toBe(v.id);
    }
  });

  it('shows when to use a word when the pack says so, and leaves the column out otherwise', () => {
    const customVocab = [
      { id: 'knock', kind: 'motion' as const, seconds: 1, names: { zh: ['敲屏幕'], en: ['knock'] }, about: { zh: '敲敲屏幕', en: 'knock on screen' }, when: { zh: '无聊、想让人理她', en: 'bored, or wanting attention' } },
    ];
    const zh = vocabTable(customVocab, 'zh');
    const en = vocabTable(customVocab, 'en');
    expect(zh).toContain('什么时候用');
    expect(zh).toContain('无聊、想让人理她');
    expect(en).toContain('use it when');
    expect(en).toContain('bored, or wanting attention');
    expect(vocabTable(VOCAB, 'zh')).not.toContain('什么时候用');
  });

  it('parseActions separates known from unknown words', () => {
    expect(parseActions(['跳', 'happy', 'fly', 3])).toEqual({ actions: ['jump', 'happy'], dropped: ['fly', '3'] });
  });

  it('estimates longer display for longer text', () => {
    const speed = DESKTOP_PET_DEFAULTS.window.bubbleSpeed;
    expect(estimateSeconds(parseScript('短').beats, speed)).toBeLessThan(estimateSeconds(parseScript('这是一段明显更长的话,要多打一会儿字才能说完。').beats, speed));
  });

  it('divides the typing and reading time of text by the bubble speed, as the page does', () => {
    const { beats } = parseScript('这是一段明显更长的话,要多打一会儿字才能说完,再多说几句让它停得久一些。');
    expect(estimateSeconds(beats, DESKTOP_PET_DEFAULTS.window.bubbleSpeed) / estimateSeconds(beats, BUBBLE_SPEED_MAX)).toBeCloseTo(BUBBLE_SPEED_MAX / DESKTOP_PET_DEFAULTS.window.bubbleSpeed, 1);
  });
});

describe('fallback speech-to-expression matching', () => {
  const XI_LIKE_VOCAB = [
    ...VOCAB,
    { id: 'love', kind: 'expression' as const, seconds: 1, names: { zh: ['心动'], en: ['love'] }, about: { zh: '心动', en: 'love' } },
    { id: 'excited', kind: 'expression' as const, seconds: 1, names: { zh: ['兴奋'], en: ['excited'] }, about: { zh: '兴奋', en: 'excited' } },
    { id: 'confused', kind: 'expression' as const, seconds: 1, names: { zh: ['疑惑'], en: ['confused'] }, about: { zh: '疑惑', en: 'confused' } },
    { id: 'pout', kind: 'expression' as const, seconds: 1, names: { zh: ['鼓腮'], en: ['pout'] }, about: { zh: '鼓腮', en: 'pout' } },
    { id: 'smug', kind: 'expression' as const, seconds: 1, names: { zh: ['得意'], en: ['smug'] }, about: { zh: '得意', en: 'smug' } },
    { id: 'worried', kind: 'expression' as const, seconds: 1, names: { zh: ['担心'], en: ['worried'] }, about: { zh: '担心', en: 'worried' } },
    { id: 'cry', kind: 'expression' as const, seconds: 1, names: { zh: ['哭唧唧'], en: ['cry'] }, about: { zh: '哭', en: 'cry' } },
    { id: 'shy', kind: 'expression' as const, seconds: 1, names: { zh: ['害羞'], en: ['shy'] }, about: { zh: '害羞', en: 'shy' } },
  ];

  it('infers matching expressions for clear emotional cues and stays null for neutral statements', () => {
    expect(inferFallbackExpression('哈哈太棒了，今天终于搞定啦！', XI_LIKE_VOCAB)).toBe('excited');
    expect(inferFallbackExpression('哼！才不是因为担心你呢', XI_LIKE_VOCAB)).toBe('pout');
    expect(inferFallbackExpression('最喜欢你啦，贴贴', XI_LIKE_VOCAB)).toBe('love');
    expect(inferFallbackExpression('这到底是怎么回事呀？', XI_LIKE_VOCAB)).toBe('confused');
    expect(inferFallbackExpression('好困呀，晚安', XI_LIKE_VOCAB)).toBe('sleepy');
    expect(inferFallbackExpression('辛苦了，别熬夜注意休息', XI_LIKE_VOCAB)).toBe('worried');
    expect(inferFallbackExpression('已归档先前的会话，并开始新对话。', XI_LIKE_VOCAB)).toBeNull();
    expect(inferFallbackExpression('A final assistant answer', XI_LIKE_VOCAB)).toBeNull();
  });

  it('degrades gracefully to available vocab expressions without emitting unknown ids', () => {
    const minimalVocab = [
      { id: 'happy', kind: 'expression' as const, seconds: 1, names: { zh: ['开心'], en: ['happy'] }, about: { zh: '开心', en: 'happy' } },
    ];
    expect(inferFallbackExpression('最喜欢你啦', minimalVocab)).toBe('happy');
    expect(inferFallbackExpression('太棒了！', minimalVocab)).toBe('happy');
    expect(inferFallbackExpression('好困呀，晚安', minimalVocab)).toBeNull();
  });

  it('never overrides explicit LLM expression markers and avoids duplicate consecutive fallbacks', () => {
    const beats = [
      { actions: ['sad'], text: '太棒了，但我其实很失落', anchors: [] },
      { actions: [], text: '哈哈好开心呀', anchors: [] },
      { actions: [], text: '嘿嘿真棒', anchors: [] },
      { actions: ['nod'], text: '咦？为什么会这样呢？', anchors: [] },
    ];
    const enriched = attachFallbackExpressions(beats, XI_LIKE_VOCAB);
    expect(enriched[0]!.actions).toEqual(['sad']);
    expect(enriched[1]!.actions).toEqual(['happy']);
    expect(enriched[2]!.actions).toEqual([]);
    expect(enriched[3]!.actions).toEqual(['confused', 'nod']);
  });

  it('infers Phase 6 expressions on extended vocab, degrades cleanly on legacy vocab, and keeps factual lines null', () => {
    const EXTENDED_VOCAB = [
      ...XI_LIKE_VOCAB,
      { id: 'furious', kind: 'expression' as const, seconds: 1, names: { zh: ['暴怒'], en: ['furious'] }, about: { zh: '暴怒', en: 'furious' } },
      { id: 'disgust', kind: 'expression' as const, seconds: 1, names: { zh: ['嫌弃'], en: ['disgust'] }, about: { zh: '嫌弃', en: 'disgust' } },
      { id: 'deadpan', kind: 'expression' as const, seconds: 1, names: { zh: ['死鱼眼'], en: ['deadpan'] }, about: { zh: '死鱼眼', en: 'deadpan' } },
      { id: 'speechless', kind: 'expression' as const, seconds: 1, names: { zh: ['无语'], en: ['speechless'] }, about: { zh: '无语', en: 'speechless' } },
      { id: 'bored', kind: 'expression' as const, seconds: 1, names: { zh: ['发呆'], en: ['bored'] }, about: { zh: '发呆', en: 'bored' } },
      { id: 'tease', kind: 'expression' as const, seconds: 1, names: { zh: ['调侃'], en: ['tease'] }, about: { zh: '调侃', en: 'tease' } },
    ];

    // Full extended vocab picks the new high-precision expressions
    expect(inferFallbackExpression('手拿开！别乱碰！', EXTENDED_VOCAB)).toBe('furious');
    expect(inferFallbackExpression('少来这套，懒得理你', EXTENDED_VOCAB)).toBe('disgust');
    expect(inferFallbackExpression('真服了，你也太离谱了', EXTENDED_VOCAB)).toBe('deadpan');
    expect(inferFallbackExpression('好无聊啊，发呆中', EXTENDED_VOCAB)).toBe('bored');
    expect(inferFallbackExpression('嘿嘿嘿，抓到了吧', EXTENDED_VOCAB)).toBe('tease');

    // Legacy vocab (without the 9 new ids) gracefully degrades via candidate chain
    expect(inferFallbackExpression('手拿开！别乱碰！', XI_LIKE_VOCAB)).toBe('angry');
    expect(inferFallbackExpression('少来这套，懒得理你', XI_LIKE_VOCAB)).toBe('angry');
    expect(inferFallbackExpression('真服了，你也太离谱了', XI_LIKE_VOCAB)).toBe('pout');
    expect(inferFallbackExpression('好无聊啊，发呆中', XI_LIKE_VOCAB)).toBe('sleepy');
    expect(inferFallbackExpression('嘿嘿嘿，抓到了吧', XI_LIKE_VOCAB)).toBe('smug');

    // Pure factual / technical / system statements strictly stay null
    expect(inferFallbackExpression('TypeScript 编译通过，退出码 0。', EXTENDED_VOCAB)).toBeNull();
    expect(inferFallbackExpression('服务已监听在 127.0.0.1:4190。', EXTENDED_VOCAB)).toBeNull();
    expect(inferFallbackExpression('请先运行 npm test 检查单测。', EXTENDED_VOCAB)).toBeNull();
  });
});
