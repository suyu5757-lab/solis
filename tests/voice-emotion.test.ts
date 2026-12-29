/**
 * 三层导演级流式情感注入单元测试：
 * 1. parseToneMarker / isToneMarkerText / sanitizeVoiceInstruct
 * 2. resolveVoiceEmotion 三层优先级（tone > mood+标点 > none）与克制无加戏原则
 * 3. 纯动作词过滤（不覆盖上一句情绪）
 * 4. MarkerFilter & MarkupFilter 跨 chunk 切片零字符剥离、正交 mood/tone 隔离、换表情自动清空旧 tone
 */
import { describe, expect, it } from 'vitest';
import {
  TONE_MARKER_MAX,
  VOICE_INSTRUCT_MAX,
  isEmotionMood,
  isToneMarkerText,
  parseToneMarker,
  resolveVoiceEmotion,
  sanitizeVoiceInstruct,
} from '../packages/solis-voice/src/voice-emotion.ts';
import { MarkerFilter, GuardedSentenceChunker as SentenceChunker } from '../packages/solis-voice/src/streaming-tts-guard.ts';
import { parseScriptWithSpans } from '../packages/cortico-world-desktop-pet/src/script.ts';
import { figurePacks } from '../packages/cortico-world-desktop-pet/src/packs.ts';

const COO_VOCAB = figurePacks([]).packs.find((p) => p.id === 'coo')!.manifest.vocab;

describe('voice-emotion parser & sanitizer', () => {
  it('parses half-width, full-width, Chinese/English tone markers and rejects non-tone markers', () => {
    expect(isToneMarkerText('tone: 轻快带笑调侃')).toBe(true);
    expect(isToneMarkerText('TONE：放轻声音温柔安慰')).toBe(true);
    expect(isToneMarkerText('语气: 炸毛生气地反驳')).toBe(true);
    expect(isToneMarkerText('语气：困倦拖长尾音')).toBe(true);
    expect(isToneMarkerText('happy')).toBe(false);
    expect(isToneMarkerText('nod')).toBe(false);

    expect(parseToneMarker('tone: 轻快带笑调侃')).toBe('轻快带笑调侃');
    expect(parseToneMarker('语气：声音放轻带点不好意思')).toBe('声音放轻带点不好意思');
    expect(parseToneMarker('happy')).toBeNull();
  });

  it('sanitizes control chars, strips pseudo Key:Value parameters, and caps length at 60 chars', () => {
    expect(sanitizeVoiceInstruct('Tempo:+20% Pitch:+5Hz 轻快带笑地吐槽\n\t多行')).toBe('轻快带笑地吐槽 多行');
    expect(sanitizeVoiceInstruct('Speed=1.2x Volume:-3dB 温柔安慰')).toBe('温柔安慰');
    expect(sanitizeVoiceInstruct('Tempo:+20% Pitch:high')).toBeUndefined();
    expect(sanitizeVoiceInstruct('   \n\r\t  ')).toBeUndefined();

    const long = '声音放轻带着一点不好意思和微微颤抖的语调认真地哄着对方慢慢说下去并且一直保持温和自然的节奏不要太快也不要太慢同时加上很多很多额外冗余形容词超过八十个字会被安全截断';
    const sanitized = sanitizeVoiceInstruct(long);
    expect(sanitized).toBeDefined();
    expect(sanitized!.length).toBeLessThanOrEqual(VOICE_INSTRUCT_MAX);
  });

  it('filters pure motion markers so motions never overwrite vocal emotion', () => {
    for (const motion of ['jump', 'nod', 'stand', 'walk', 'wave', 'spin', '点头', '站立', '挥手', 'jump, nod']) {
      expect(isEmotionMood(motion)).toBe(false);
    }
    for (const mood of ['happy', 'shy', '害羞', '生气', 'happy, jump', '得意, nod']) {
      expect(isEmotionMood(mood)).toBe(true);
    }
  });
});

describe('resolveVoiceEmotion three-tier hierarchy', () => {
  it('prioritizes free LLM tone over mood, keeps non-comfort tones verbatim on default profile, and applies V4 warm comfort only to comfort cues', () => {
    const sleepy = resolveVoiceEmotion({
      tone: '困得迷迷糊糊，带着一点梦呓气息',
      mood: 'angry',
      text: '先歇会儿吧。',
    });
    expect(sleepy.source).toBe('tone');
    expect(sleepy.instruct).toBe('困得迷迷糊糊，带着一点梦呓气息');
    expect(sleepy.speedDelta).toBe(-0.04);
    expect(sleepy.samplingProfile).toBe('default');
    expect(sleepy.strongEmotion).toBe(true);

    const comfort = resolveVoiceEmotion({
      tone: '放轻声音温柔安慰',
      mood: 'angry',
      text: '别太自责啦。',
    });
    expect(comfort.source).toBe('tone');
    expect(comfort.instruct).toContain('温柔柔和');
    expect(comfort.instruct!.length).toBeLessThanOrEqual(40);
    expect(comfort.speedDelta).toBe(0.01);
    expect(comfort.samplingProfile).toBe('warm');
    expect(comfort.strongEmotion).toBe(true);

    const furious = resolveVoiceEmotion({
      tone: '炸毛发火、语速偏快带棱角地反驳',
      mood: 'furious',
      text: '喂！你怎么又把刚才那件事给忘了啊！',
    });
    expect(furious.source).toBe('tone');
    expect(furious.instruct).toContain('炸毛发火');
    expect(furious.instruct).toContain('开头「喂」');
    expect(furious.speedDelta).toBe(0.04);
    expect(furious.samplingProfile).toBe('high');
    expect(furious.strongEmotion).toBe(true);

    const intense = resolveVoiceEmotion({
      tone: '轻快带笑地犀利吐槽',
      mood: 'happy',
      text: '这也太离谱了吧！',
    });
    expect(intense.source).toBe('tone');
    expect(intense.instruct).toBe('轻快带笑地犀利吐槽');
    expect(intense.speedDelta).toBe(0.03);
    expect(intense.samplingProfile).toBe('default');
    expect(intense.strongEmotion).toBe(true);

    const smugInterj = resolveVoiceEmotion({
      mood: '得意',
      text: '哼哼，早就跟你说过吧！',
    });
    expect(smugInterj.source).toBe('mood');
    expect(smugInterj.instruct).toContain('开头「哼哼」');
    expect(smugInterj.speedDelta).toBeGreaterThanOrEqual(0.04);
    expect(smugInterj.samplingProfile).toBe('high');

    const shortTone = resolveVoiceEmotion({ tone: '轻柔', text: '晚安。' });
    expect(shortTone.source).toBe('tone');
    expect(shortTone.instruct).toBe('用轻柔的语气说');
    expect(shortTone.speedDelta).toBe(-0.04);
    expect(shortTone.samplingProfile).toBe('default');
  });

  it('synthesizes layered mood + punctuation instruct as tier-2 fallback', () => {
    const angryStrong = resolveVoiceEmotion({ mood: '生气', text: '你认真的吗？！' });
    const crySoft = resolveVoiceEmotion({ mood: '委屈', text: '我就知道你会这么说…' });
    const angryPlain = resolveVoiceEmotion({ mood: '生气', text: '知道了。' });

    expect(angryStrong.source).toBe('mood');
    expect(crySoft.source).toBe('mood');
    expect(angryStrong.instruct).not.toBe(angryPlain.instruct);
    expect(angryStrong.speedDelta).toBeGreaterThan(0);
    expect(crySoft.speedDelta).toBeLessThan(0);
    expect(crySoft.instruct).toContain('委屈');
    expect(angryStrong.strongEmotion).toBe(true);
  });

  it('returns source=none with undefined instruct for neutral or unmarked factual lines', () => {
    expect(resolveVoiceEmotion({ text: 'TypeScript 编译通过，退出码 0。' })).toEqual({
      instruct: undefined,
      speedDelta: 0,
      strongEmotion: false,
      source: 'none',
    });
    expect(resolveVoiceEmotion({ mood: 'neutral', text: '好的，我记下了。' })).toEqual({
      instruct: undefined,
      speedDelta: 0,
      strongEmotion: false,
      source: 'none',
    });
    expect(resolveVoiceEmotion({ mood: 'nod', text: '收到。' })).toEqual({
      instruct: undefined,
      speedDelta: 0,
      strongEmotion: false,
      source: 'none',
    });
    for (const neutralTone of [
      '自然',
      '平静',
      '正常',
      '平淡',
      'neutral',
      'normal',
      '平常说事',
      '平常、报进展',
      '平常口气',
      '报进展',
      '客观陈述',
      '常规汇报',
    ]) {
      expect(resolveVoiceEmotion({ tone: neutralTone, mood: 'happy', text: '我看看。' })).toEqual({
        instruct: undefined,
        speedDelta: 0,
        strongEmotion: false,
        source: 'none',
      });
    }

    const mixedTone = resolveVoiceEmotion({ tone: '平常、有点精神', mood: 'happy', text: '已经跑完了。' });
    expect(mixedTone.source).toBe('tone');
    expect(mixedTone.instruct).toBe('有点精神');
  });

  it('keeps expanded delivery words unwrapped and only wraps short adjective tones', () => {
    expect(resolveVoiceEmotion({ tone: '冷笑吐槽', text: '行吧。' }).instruct).toBe('冷笑吐槽');
    expect(resolveVoiceEmotion({ tone: '气呼呼反驳', text: '才不是！' }).instruct).toBe('气呼呼反驳');
    expect(resolveVoiceEmotion({ tone: '嘀咕两句', text: '真麻烦。' }).instruct).toBe('嘀咕两句');
    expect(resolveVoiceEmotion({ tone: '带点无奈', text: '好吧。' }).instruct).toBe('带点无奈');
    expect(resolveVoiceEmotion({ tone: '冷口气', text: '随你。' }).instruct).toBe('冷口气');
    expect(resolveVoiceEmotion({ tone: '温柔', text: '晚安。' }).instruct).toBe('用温柔的语气说');
  });
});

describe('MarkerFilter & MarkupFilter orthogonal tone/mood isolation and offset parity', () => {
  it('isolates tone from mood, ignores motion markers, and clears stale tone on new emotion block', () => {
    const f = new MarkerFilter();
    const out1 = f.push('【害羞】<tone: 声音放轻带点不好意思和微颤>别这么看着我啦<nod>');
    expect(out1).toBe('别这么看着我啦');
    expect(f.mood).toBe('害羞');
    expect(f.tone).toBe('声音放轻带点不好意思和微颤');

    // Pure motion block keeps both mood and tone intact
    const out2 = f.push('【jump】再跳一下');
    expect(out2).toBe('再跳一下');
    expect(f.mood).toBe('害羞');
    expect(f.tone).toBe('声音放轻带点不好意思和微颤');

    // New emotion block updates mood and clears previous sentence's tone
    const out3 = f.push('【生气】哼，不理你了！');
    expect(out3).toBe('哼，不理你了！');
    expect(f.mood).toBe('生气');
    expect(f.tone).toBeUndefined();

    // Full-width tone marker updates tone without touching mood
    const out4 = f.push('＜tone：压低声音冷冷吐槽＞真服了你');
    expect(out4).toBe('真服了你');
    expect(f.mood).toBe('生气');
    expect(f.tone).toBe('压低声音冷冷吐槽');
    expect(f.flush()).toBe('');
  });

  it('produces identical stripped output across arbitrary chunk splits and matches parseScriptWithSpans & MarkupFilter', () => {
    const script =
      '【happy】<tone: 轻快带笑调侃，尾音微微上扬>哥，你这也太离谱了吧！' +
      '【shy】＜tone：放轻声音带点不好意思＞好啦不逗你了。' +
      '【tone: 温柔收尾】快去休息吧。' +
      '公式 1 < 2 保持原样。';

    const oneShot = new MarkerFilter();
    const expectedText = oneShot.push(script) + oneShot.flush();

    // Char-by-char and 3-char streaming splits must match one-shot output 100%
    for (const step of [1, 2, 3, 7]) {
      const streamed = new MarkerFilter();
      let acc = '';
      for (let i = 0; i < script.length; i += step) {
        acc += streamed.push(script.slice(i, i + step));
      }
      acc += streamed.flush();
      expect(acc).toBe(expectedText);
      expect(streamed.mood).toBe(oneShot.mood);
      expect(streamed.tone).toBe(oneShot.tone);
    }


    // parseScriptWithSpans total stripped coordinate space must match MarkerFilter 100%
    const parsed = parseScriptWithSpans(script, COO_VOCAB);
    expect(parsed.dropped).toEqual([]);
    const combinedBeatsText = parsed.beats.map((b) => b.text).join('');
    expect(combinedBeatsText).toBe(expectedText);
    expect(parsed.spans[parsed.spans.length - 1]!.scriptEnd).toBe(expectedText.length);
  });

  it('keeps over-long tone markers (> TONE_MARKER_MAX) as plain text safely', () => {
    const tooLongTone = `<tone: ${'轻'.repeat(TONE_MARKER_MAX + 5)}>测试`;
    const f = new MarkerFilter();
    const out = f.push(tooLongTone) + f.flush();
    expect(out).toBe(tooLongTone);
    expect(f.tone).toBeUndefined();
  });

  it('aligns mood/tone per span without backwards bleed across sentence boundaries or one-shot feeds', () => {
    const collect = (chunks: string[]) => {
      const f = new MarkerFilter();
      const chunker = new SentenceChunker({ min: 2, max: 80 });
      const results: Array<{ text: string; mood?: string; tone?: string }> = [];
      for (const ch of chunks) {
        const cleaned = f.push(ch);
        if (!cleaned) continue;
        for (const span of chunker.pushSpans(cleaned)) {
          const state = f.stateForSpan(span.textStart, span.textEnd);
          results.push({ text: span.text, ...state });
        }
      }
      const tail = f.flush();
      if (tail) {
        for (const span of chunker.pushSpans(tail)) {
          const state = f.stateForSpan(span.textStart, span.textEnd);
          results.push({ text: span.text, ...state });
        }
      }
      for (const span of chunker.flushSpans()) {
        const state = f.stateForSpan(span.textStart, span.textEnd);
        results.push({ text: span.text, ...state });
      }
      return results;
    };

    const crossBoundary = collect([
      '【害羞】<tone: 放轻声音害羞>别这么看着我啦',
      '。【生气】<tone: 炸毛反驳>还不许笑！',
    ]);
    expect(crossBoundary).toEqual([
      { text: '别这么看着我啦。', mood: '害羞', tone: '放轻声音害羞' },
      { text: '还不许笑！', mood: '生气', tone: '炸毛反驳' },
    ]);

    const unmarkedThenEmotional = collect([
      '今天天气不错。【生气】你怎么又迟到了！',
    ]);
    expect(unmarkedThenEmotional).toEqual([
      { text: '今天天气不错。', mood: undefined, tone: undefined },
      { text: '你怎么又迟到了！', mood: '生气', tone: undefined },
    ]);
  });

  it('recovers malformed mixed brackets (【happy]) identically in MarkerFilter and parseScriptWithSpans', () => {
    const mixed = '【happy]今天挺顺利的。';
    const f = new MarkerFilter();
    const stripped = f.push(mixed) + f.flush();
    expect(stripped).toBe('今天挺顺利的。');
    expect(f.mood).toBe('happy');
    const parsed = parseScriptWithSpans(mixed, COO_VOCAB);
    expect(parsed.beats.map((b) => b.text).join('')).toBe(stripped);
  });

  it('applies Layer 2.5 baselineMood gently without overriding explicit neutral <tone> or explicit mood', () => {
    // 1. No tone & no mood -> baselineMood applies gently
    const fromBase = resolveVoiceEmotion({
      text: '你回来了。',
      baselineMood: { mood: 'sad', speedDelta: -0.02 },
    });
    expect(fromBase.source).toBe('baseline');
    expect(fromBase.instruct).toBeTruthy();
    expect(fromBase.strongEmotion).toBe(false);
    expect(fromBase.speedDelta).toBe(-0.02);
    expect('pitch' in fromBase).toBe(false);
    expect('volume' in fromBase).toBe(false);

    // 2. Explicit neutral <tone: 平静> MUST NOT be overridden by baselineMood
    const neutralTone = resolveVoiceEmotion({
      tone: '平静',
      text: '这个任务已经完成了。',
      baselineMood: { mood: 'angry', speedDelta: 0.02 },
    });
    expect(neutralTone.source).toBe('none');
    expect(neutralTone.instruct).toBeUndefined();

    // 3. Explicit mood takes precedence over baselineMood
    const explicitMood = resolveVoiceEmotion({
      mood: 'happy',
      text: '太好了！',
      baselineMood: { mood: 'sad', speedDelta: -0.02 },
    });
    expect(explicitMood.source).toBe('mood');
  });

  it('maps all 16 native EmotionKinds and sharp-tongue furious baselineMood without silent null fallback', () => {
    const all16 = [
      'happy', 'excited', 'proud', 'grateful', 'hopeful', 'shy',
      'sad', 'wronged', 'hurt', 'angry', 'jealous', 'disgusted',
      'afraid', 'lonely', 'tired', 'awkward',
    ] as const;
    for (const kind of all16) {
      const res = resolveVoiceEmotion({
        text: '我知道了。',
        baselineMood: { mood: kind },
      });
      expect(res.source, `EmotionKind "${kind}" should resolve to baseline`).toBe('baseline');
      expect(res.instruct, `EmotionKind "${kind}" should produce instruct`).toBeTruthy();
      expect(res.strongEmotion).toBe(false);
    }

    const furiousShort = resolveVoiceEmotion({
      text: '你爱咋咋地。',
      baselineMood: { mood: 'furious', speedDelta: 0.02, intensity: 0.8, sharpTongue: true },
    });
    expect(furiousShort.source).toBe('baseline');
    // Short plain utterances (<= 8 readable chars) stay on default sampling and mild residue for MLX stability
    expect(furiousShort.samplingProfile).toBe('default');
    expect(furiousShort.strongEmotion).toBe(false);
    expect(furiousShort.instruct).toBeTruthy();

    const furiousLong = resolveVoiceEmotion({
      text: '你爱咋咋地吧，我才懒得再管你这堆事！',
      baselineMood: { mood: 'furious', speedDelta: 0.02, intensity: 0.8, sharpTongue: true },
    });
    expect(furiousLong.source).toBe('baseline');
    expect(furiousLong.samplingProfile).toBe('high');
    expect(furiousLong.strongEmotion).toBe(true);
    expect(furiousLong.instruct).toBeTruthy();

    // Weak cognitive marker (<thinking>) must NOT flatten an active sharp negative baseline
    const thinkingWhileFurious = resolveVoiceEmotion({
      mood: 'thinking',
      text: '有事说事，到底找我干嘛呀？',
      baselineMood: { mood: 'angry', intensity: 0.7, sharpTongue: true },
    });
    expect(thinkingWhileFurious.source).toBe('baseline');
    expect(thinkingWhileFurious.samplingProfile).toBe('high');
    expect(thinkingWhileFurious.instruct).toContain('生气');

    // Sharp jealous baseline also gets high sampling profile (> 8 readable chars)
    const sharpJealous = resolveVoiceEmotion({
      text: '那你干脆直接找她聊个够去啊！',
      baselineMood: { mood: 'jealous', intensity: 0.75, sharpTongue: true },
    });
    expect(sharpJealous.source).toBe('baseline');
    expect(sharpJealous.samplingProfile).toBe('high');
    expect(sharpJealous.strongEmotion).toBe(true);
  });

  it('prevents 哎哟/哎呦 and low-volume moods from triggering loud callout cues', () => {
    const aiyoShy = resolveVoiceEmotion({
      mood: 'shy, tidy_hair',
      text: '哎哟，突然夸我。',
    });
    expect(aiyoShy.source).toBe('mood');
    expect(aiyoShy.instruct).not.toContain('提高音量');
    expect(aiyoShy.samplingProfile).toBe('default');

    // Low-volume moods (shy/sleepy/sad/tired) suppress loud callout even on 喂
    const weiSleepy = resolveVoiceEmotion({
      mood: 'sleepy',
      text: '喂，别吵我睡觉，真的好困呀。',
    });
    expect(weiSleepy.instruct).not.toContain('提高音量');
  });

  it('guards neutral Layer 2.5 baseline against weak intensity, short plain utterances, and non-dialogue sources', () => {
    // (a) intensity < 0.45 must not take over neutral
    const weakBase = resolveVoiceEmotion({
      mood: 'neutral',
      text: '今天晚上的安排我都整理好了，你可以直接看。',
      baselineMood: { mood: 'excited', intensity: 0.42 },
    });
    expect(weakBase.source).toBe('none');
    expect(weakBase.instruct).toBeUndefined();

    // (b) <= 8 readable chars without exclamation mark stay neutral
    const timeReport = resolveVoiceEmotion({
      mood: 'neutral',
      text: '两点二十七。',
      baselineMood: { mood: 'excited', intensity: 0.9 },
    });
    expect(timeReport.source).toBe('none');

    const shortQuestion = resolveVoiceEmotion({
      mood: 'neutral',
      text: '你说呢？',
      baselineMood: { mood: 'excited', intensity: 0.9 },
    });
    expect(shortQuestion.source).toBe('none');

    // (c) creator/background source must not color neutral desktop speech
    const creatorBase = resolveVoiceEmotion({
      mood: 'neutral',
      text: '今天晚上的安排我都整理好了，你可以直接看。',
      baselineMood: { mood: 'excited', intensity: 0.95, source: 'creator' },
    });
    expect(creatorBase.source).toBe('none');
  });
});
