import { describe, expect, it } from 'vitest';
import {
  DEFAULT_ENGLISH_WHITELIST,
  DEFAULT_SPEECH_SANITIZER_CONFIG,
  extractCleanSpans,
  sanitizeForTts,
} from '../packages/solis-voice/src/speech-sanitizer.ts';

function joinPath(...segments: string[]): string {
  return segments.join('/');
}

function assertValidSpans(originalText: string, spans: ReturnType<typeof sanitizeForTts>['skippedSpans']): void {
  let prevEnd = 0;
  for (const span of spans) {
    expect(span.start).toBeGreaterThanOrEqual(prevEnd);
    expect(span.end).toBeGreaterThan(span.start);
    expect(span.end).toBeLessThanOrEqual(originalText.length);
    expect(originalText.slice(span.start, span.end)).toBe(span.raw);
    prevEnd = span.end;
  }
}

describe('Speech Sanitizer Gate v2.0 (core/tts/speech-sanitizer.ts)', () => {
  describe('Real-device regression cases (L16568 / L16571)', () => {
    it('R1: reproduces L16568 — strips spaced macOS path and snake_case ID without dangling colon', () => {
      const campPath = joinPath(
        '',
        'Users',
        'demo',
        'Library',
        'Application Support',
        'Coopanion',
        'home',
        'companion',
        'workspace',
        'creator-ops',
        'xhs-coffee',
        'posts',
        'xhs_camp_02',
      );
      const input = `咖啡那组全过的是 xhs_camp_02，文件夹在这儿：${campPath}`;
      const res = sanitizeForTts(input);

      expect(res.shouldSpeak).toBe(true);
      expect(res.spokenText).not.toContain('xhs_camp_02');
      expect(res.spokenText).not.toContain('Application Support');
      expect(res.spokenText).not.toContain('Users');
      expect(res.spokenText).not.toMatch(/[：:]$/);
      expect(res.spokenText).toContain('文件夹在这儿。');
      expect(res.strippedCategories).toContain('tech_id');
      expect(res.strippedCategories).toContain('file_path');
      assertValidSpans(input, res.skippedSpans);
    });

    it('R2: reproduces L16571 — strips short filename enumeration and cleans orphaned dunhao/colons', () => {
      const input = '里面三张：final_01.png、final_02.jpg、final_03.png，都已经过审了。';
      const res = sanitizeForTts(input);

      expect(res.shouldSpeak).toBe(true);
      expect(res.spokenText).toBe('里面三张，都已经过审了。');
      expect(res.strippedCategories).toContain('filename');
      assertValidSpans(input, res.skippedSpans);
    });
  });

  describe('File paths & contextual replacement', () => {
    it('P1: replaces spaced macOS project path inside prose with "这里"', () => {
      const srcPath = joinPath('', 'Users', 'demo', 'Documents', 'Default Project', 'core', 'tts', 'speech-sanitizer.ts');
      const input = `源码在 ${srcPath}，你可以打开看。`;
      const res = sanitizeForTts(input);

      expect(res.shouldSpeak).toBe(true);
      expect(res.spokenText).toBe('源码在这里，你可以打开看。');
      expect(res.hasSemanticReplacement).toBe(true);
      expect(res.strippedCategories).toContain('file_path');
      assertValidSpans(input, res.skippedSpans);
    });

    it('P2: handles Chinese + spaced macOS path and deduplicates "这里里"', () => {
      const backupPath = joinPath('~', 'Desktop', 'Google Drive', 'Coopanion 备份', 'report_2026.pdf');
      const input = `备份放到了 ${backupPath} 里。`;
      const res = sanitizeForTts(input);

      expect(res.shouldSpeak).toBe(true);
      expect(res.spokenText).toBe('备份放到了这里。');
      expect(res.spokenText).not.toContain('这里里');
      expect(res.strippedCategories).toContain('file_path');
      assertValidSpans(input, res.skippedSpans);
    });

    it('P3: strips Windows backslash paths', () => {
      const winPath = ['C:', 'Users', 'demo', 'Documents', 'report.pdf'].join('\\');
      const input = `报告路径：${winPath}，请核对。`;
      const res = sanitizeForTts(input);

      expect(res.shouldSpeak).toBe(true);
      expect(res.spokenText).not.toContain('Users');
      expect(res.spokenText).not.toContain('report.pdf');
      expect(res.spokenText).toBe('报告路径，请核对。');
      expect(res.strippedCategories).toContain('file_path');
      assertValidSpans(input, res.skippedSpans);
    });

    it('P4: strips relative paths (./ and ../)', () => {
      const relA = joinPath('.', 'scripts', 'sync-app.sh');
      const relB = joinPath('..', 'config', 'app.yaml');
      const input = `我检查了 ${relA} 和 ${relB}，都没有问题。`;
      const res = sanitizeForTts(input);

      expect(res.shouldSpeak).toBe(true);
      expect(res.spokenText).not.toContain('sync-app.sh');
      expect(res.spokenText).not.toContain('app.yaml');
      expect(res.strippedCategories).toContain('file_path');
      assertValidSpans(input, res.skippedSpans);
    });

    it('C1: avoids awkward "路径在这个路径" duplication by using "这里"', () => {
      const imgPath = joinPath('', 'tmp', 'coopanion', 'slot_01_v5.png');
      const input = `图片路径在 ${imgPath}，你点开看。`;
      const res = sanitizeForTts(input);

      expect(res.shouldSpeak).toBe(true);
      expect(res.spokenText).toBe('图片路径在这里，你点开看。');
      expect(res.spokenText).not.toContain('路径在这个路径');
      expect(res.hasSemanticReplacement).toBe(true);
    });

    it('C2: uses "这个路径" / "这个文件" / "这个链接" after action verbs', () => {
      const p = joinPath('', 'opt', 'tools', 'demo.sh');
      expect(sanitizeForTts(`你可以打开 ${p} 看看。`).spokenText).toBe('你可以打开这个路径看看。');
      expect(sanitizeForTts('你可以查看 report.md 确认一下。').spokenText).toBe('你可以查看这个文件确认一下。');
      expect(sanitizeForTts('请点击 https://example.com/demo 查看详情。').spokenText).toBe('请点击这个链接查看详情。');
    });
  });

  describe('Filenames & allowed tech dot names', () => {
    it('F1: strips short filenames while preserving Node.js and Vue.js', () => {
      const input = '检查了 core.log、world.ts 和 a.jpg，另外 Node.js 和 Vue.js 环境正常。';
      const res = sanitizeForTts(input);

      expect(res.shouldSpeak).toBe(true);
      expect(res.spokenText).not.toContain('core.log');
      expect(res.spokenText).not.toContain('world.ts');
      expect(res.spokenText).not.toContain('a.jpg');
      expect(res.spokenText).toContain('Node.js');
      expect(res.spokenText).toContain('Vue.js');
      expect(res.strippedCategories).toContain('filename');
      assertValidSpans(input, res.skippedSpans);
    });

    it('F2: preserves Next.js, React.js, Three.js while stripping .sgmodule/.jsonl/.cjs', () => {
      const input = '框架用 Next.js、React.js 和 Three.js，配置文件 proxy.sgmodule 和 logs.jsonl 已归档。';
      const res = sanitizeForTts(input);

      expect(res.shouldSpeak).toBe(true);
      expect(res.spokenText).toContain('Next.js');
      expect(res.spokenText).toContain('React.js');
      expect(res.spokenText).toContain('Three.js');
      expect(res.spokenText).not.toContain('proxy.sgmodule');
      expect(res.spokenText).not.toContain('logs.jsonl');
    });
  });

  describe('Technical IDs, hashes, digits & log line references', () => {
    it('H1: strips strict mixed digit+letter hex hashes while protecting pure digits and pure words', () => {
      const input = '提交 9b15389 和 MD5 ec48e45a0f912b34c56789012345bbdb 一致，但订单 20261129 和单词 defaced 不要误删。';
      const res = sanitizeForTts(input);

      expect(res.shouldSpeak).toBe(true);
      expect(res.spokenText).not.toContain('9b15389');
      expect(res.spokenText).not.toContain('ec48e45a0f912b34c56789012345bbdb');
      expect(res.spokenText).toContain('MD5');
      expect(res.spokenText).toContain('20261129');
      expect(res.spokenText).toContain('defaced');
      expect(res.strippedCategories).toContain('tech_id');
      assertValidSpans(input, res.skippedSpans);
    });

    it('H2: strips UUIDs completely', () => {
      const input = '任务 550e8400-e29b-41d4-a716-446655440000 已经完成了。';
      const res = sanitizeForTts(input);

      expect(res.shouldSpeak).toBe(true);
      expect(res.spokenText).not.toContain('550e8400');
      expect(res.spokenText).toBe('任务已经完成了。');
      expect(res.strippedCategories).toContain('tech_id');
      assertValidSpans(input, res.skippedSpans);
    });

    it('H3: strips ALL_CAPS >= 4 and CamelCase >= 12 while keeping whitelisted P0/P1/L1', () => {
      const input = '状态退出 MANUAL_INTERVENTION，resolveApprovedAnchorPath 已通过 P0 和 L1 检查。';
      const res = sanitizeForTts(input);

      expect(res.shouldSpeak).toBe(true);
      expect(res.spokenText).not.toContain('MANUAL_INTERVENTION');
      expect(res.spokenText).not.toContain('resolveApprovedAnchorPath');
      expect(res.spokenText).toContain('P0');
      expect(res.spokenText).toContain('L1');
      expect(res.strippedCategories).toContain('tech_id');
    });

    it('H4: strips log line references like L16568 and L16415-16420 while keeping L1', () => {
      const input = '日志 L16568 和 L16415-16420 已修复，继续守住 L1 红线。';
      const res = sanitizeForTts(input);

      expect(res.shouldSpeak).toBe(true);
      expect(res.spokenText).not.toContain('L16568');
      expect(res.spokenText).not.toContain('L16415');
      expect(res.spokenText).toContain('L1');
      expect(res.strippedCategories).toContain('tech_id');
    });
  });

  describe('Extended English whitelist & decimals/units', () => {
    it('W1: preserves all extended whitelist terms, decimals, and performance units', () => {
      const input = '本机 MLX 和 TTS 服务运行在 macOS 上，Gemini 生图、BGM 和 QA 都正常，TTFT 降到了 9.7 秒，占用 22.98 MB。';
      const res = sanitizeForTts(input);

      expect(res.shouldSpeak).toBe(true);
      expect(res.spokenText).toBe(input);
      expect(res.strippedCategories).toEqual([]);
      expect(res.skippedSpans).toEqual([]);
    });

    it('W2: preserves Clash, Shadowrocket, Satori, WebP, TUN, Live2D, Coopanion case-insensitively', () => {
      const input = '开启 clash 的 tun 模式，关闭 shadowrocket，satori 渲染 webp 和 live2d 在 coopanion 里都正常。';
      const res = sanitizeForTts(input);

      expect(res.shouldSpeak).toBe(true);
      expect(res.strippedCategories).toEqual([]);
      expect(res.spokenText).toContain('clash');
      expect(res.spokenText).toContain('shadowrocket');
      expect(res.spokenText).toContain('satori');
    });

    it('W3: strips >= 3 consecutive non-whitelist English words and single >= 10 char non-whitelist words', () => {
      const input = '系统提示 unexpected internal server failure，同时触发了 synchronization 机制。';
      const res = sanitizeForTts(input);

      expect(res.shouldSpeak).toBe(true);
      expect(res.spokenText).not.toContain('unexpected');
      expect(res.spokenText).not.toContain('synchronization');
      expect(res.strippedCategories).toContain('long_english');
      assertValidSpans(input, res.skippedSpans);
    });

    it('W4: supports custom englishWhitelist override', () => {
      const input = '我们启用了 SuperCustomWord 引擎。';
      const defaultRes = sanitizeForTts(input);
      expect(defaultRes.spokenText).not.toContain('SuperCustomWord');

      const customRes = sanitizeForTts(input, {
        englishWhitelist: [...DEFAULT_ENGLISH_WHITELIST, 'SuperCustomWord'],
      });
      expect(customRes.spokenText).toContain('SuperCustomWord');
    });
  });

  describe('URLs, localhost, IPv4 & Markdown structures', () => {
    it('U1: keeps Markdown link title and strips link URL', () => {
      const input = '请打开 [抖音创作者后台](https://creator.douyin.com/creator-micro/content/manage) 查看草稿。';
      const res = sanitizeForTts(input);

      expect(res.shouldSpeak).toBe(true);
      expect(res.spokenText).toBe('请打开抖音创作者后台查看草稿。');
      expect(res.strippedCategories).toContain('markdown_symbol');
      expect(res.strippedCategories).toContain('url');
      assertValidSpans(input, res.skippedSpans);
    });

    it('U2: strips raw URLs, localhost:port, and IPv4/CIDR addresses', () => {
      const input = '探针地址 https://gemini.google.com/app 和 localhost:9881/api/clock 以及 127.0.0.1:8080 都已就绪。';
      const res = sanitizeForTts(input);

      expect(res.shouldSpeak).toBe(true);
      expect(res.spokenText).not.toContain('https://');
      expect(res.spokenText).not.toContain('localhost');
      expect(res.spokenText).not.toContain('127.0.0.1');
      expect(res.strippedCategories).toContain('url');
      assertValidSpans(input, res.skippedSpans);
    });

    it('M1: strips closed and unclosed fenced code blocks while keeping surrounding Chinese', () => {
      const closed = '先看结果。\n```bash\necho "hello"\ncurl -I https://example.com\n```\n上面这条命令跑完了。';
      const resClosed = sanitizeForTts(closed);
      expect(resClosed.shouldSpeak).toBe(true);
      expect(resClosed.spokenText).toBe('先看结果。上面这条命令跑完了。');
      expect(resClosed.strippedCategories).toContain('code_block');
      assertValidSpans(closed, resClosed.skippedSpans);

      const unclosed = '正在输出代码：\n```ts\nconst x = 1;\nconsole.log(x);';
      const resUnclosed = sanitizeForTts(unclosed);
      expect(resUnclosed.shouldSpeak).toBe(true);
      expect(resUnclosed.spokenText).toBe('正在输出代码。');
      expect(resUnclosed.strippedCategories).toContain('code_block');
    });

    it('M2: strips Markdown tables completely while keeping surrounding Chinese', () => {
      const input = [
        '核验汇总如下：',
        '| 模块 | 状态 | 备注 |',
        '| :--- | :---: | :--- |',
        '| 模块 A | PASS | 门禁就绪 |',
        '| 模块 B | READY | 等备稿 |',
        '整体进展很顺利。',
      ].join('\n');
      const res = sanitizeForTts(input);

      expect(res.shouldSpeak).toBe(true);
      expect(res.spokenText).not.toContain('模块 A');
      expect(res.spokenText).not.toContain('|');
      expect(res.spokenText).toContain('核验汇总如下');
      expect(res.spokenText).toContain('整体进展很顺利。');
      expect(res.strippedCategories).toContain('table');
      assertValidSpans(input, res.skippedSpans);
    });

    it('M3: strips Markdown images, headings, blockquotes, checkboxes, emphasis, backticks, and emojis', () => {
      const input = [
        '## ✅ 进度汇总',
        '> - [x] **第一项**已经完成，~~旧方案~~已废弃',
        '![预览图](https://example.com/preview.png)',
        '请检查 `草稿箱` 和 `core_engine_v2` 的状态。',
      ].join('\n');
      const res = sanitizeForTts(input);

      expect(res.shouldSpeak).toBe(true);
      expect(res.spokenText).toContain('进度汇总');
      expect(res.spokenText).toContain('第一项已经完成');
      expect(res.spokenText).toContain('草稿箱');
      expect(res.spokenText).not.toContain('core_engine_v2');
      expect(res.spokenText).not.toContain('##');
      expect(res.spokenText).not.toContain('**');
      expect(res.spokenText).not.toContain('✅');
      expect(res.spokenText).not.toContain('预览图');
      assertValidSpans(input, res.skippedSpans);
    });
  });

  describe('Punctuation repair & dangling cleanup', () => {
    it('L3-1: recursively strips empty nested brackets and quotes after entity removal', () => {
      const input = '配置文件（`config_prod_v2`）【`sync-app.sh`】「`9b15389`」已核对完成。';
      const res = sanitizeForTts(input);

      expect(res.shouldSpeak).toBe(true);
      expect(res.spokenText).toBe('配置文件已核对完成。');
      expect(res.spokenText).not.toMatch(/[（）【】「」]/);
    });

    it('L3-2: converts dangling trailing colon to period and removes colon before comma', () => {
      const p = joinPath('', 'tmp', 'output.json');
      expect(sanitizeForTts(`输出位置：${p}`).spokenText).toBe('输出位置。');
      expect(sanitizeForTts(`输出位置：${p}，请查看。`).spokenText).toBe('输出位置，请查看。');
    });

    it('L3-3: collapses orphaned dunhao and dangling conjunctions', () => {
      const input = '检查了 a.png、b.png 和 c.png，全部合格。';
      const res = sanitizeForTts(input);

      expect(res.shouldSpeak).toBe(true);
      expect(res.spokenText).toBe('检查了，全部合格。');
    });
  });

  describe('skippedSpans offsets & extractCleanSpans baseOffset', () => {
    it('S1: preserves exact UTF-16 slices and shifts offsets by baseOffset', () => {
      const samplePath = joinPath('', 'var', 'tmp', 'demo_file.json');
      const input = `前文提示：${samplePath}，还有 https://example.org/test 链接。`;
      const base = sanitizeForTts(input);
      assertValidSpans(input, base.skippedSpans);
      expect(base.skippedSpans.length).toBeGreaterThanOrEqual(2);

      const shifted = extractCleanSpans(input, 42);
      expect(shifted.skippedSpans.length).toBe(base.skippedSpans.length);
      for (let i = 0; i < base.skippedSpans.length; i++) {
        expect(shifted.skippedSpans[i]!.start).toBe(base.skippedSpans[i]!.start + 42);
        expect(shifted.skippedSpans[i]!.end).toBe(base.skippedSpans[i]!.end + 42);
        expect(shifted.skippedSpans[i]!.raw).toBe(base.skippedSpans[i]!.raw);
      }
    });
  });

  describe('Gate decisions & config toggles', () => {
    it('G1: silences pure technical content (code block, table, path, URL)', () => {
      const pureCode = sanitizeForTts('```yaml\nmode: rule\ntun: true\n```');
      expect(pureCode.shouldSpeak).toBe(false);
      expect(pureCode.skipReason).toBe('pure_technical');
      expect(pureCode.spokenText).toBe('');

      const pureUrl = sanitizeForTts('https://creator.douyin.com/creator-micro/content/manage');
      expect(pureUrl.shouldSpeak).toBe(false);
      expect(pureUrl.skipReason).toBe('pure_technical');

      const purePath = sanitizeForTts(joinPath('', 'Users', 'demo', 'Documents', 'Default Project', 'README.md'));
      expect(purePath.shouldSpeak).toBe(false);
      expect(purePath.skipReason).toBe('pure_technical');
    });

    it('G2: handles empty input and below_min_chars', () => {
      const emptyRes = sanitizeForTts('   \n\t  ');
      expect(emptyRes.shouldSpeak).toBe(false);
      expect(emptyRes.skipReason).toBe('empty');

      // Pure single-char CJK interjection with no stripped noise is allowed to speak (v2 anti-silent-bubble)
      const shortCjkRes = sanitizeForTts('嗯');
      expect(shortCjkRes.shouldSpeak).toBe(true);

      // Single ASCII char or post-strip single-char residue still triggers below_min_chars
      const shortAsciiRes = sanitizeForTts('a');
      expect(shortAsciiRes.shouldSpeak).toBe(false);
      expect(shortAsciiRes.skipReason).toBe('below_min_chars');

      const allowOne = sanitizeForTts('x', { minReadableChars: 1 });
      expect(allowOne.shouldSpeak).toBe(true);
      expect(allowOne.spokenText).toBe('x');
    });

    it('G3: bypasses sanitization when enabled is false', () => {
      const raw = '路径 /tmp/test_file.json 不应该被清洗';
      const res = sanitizeForTts(raw, { ...DEFAULT_SPEECH_SANITIZER_CONFIG, enabled: false });
      expect(res.shouldSpeak).toBe(true);
      expect(res.spokenText).toBe(raw);
      expect(res.strippedCategories).toEqual([]);
      expect(res.skippedSpans).toEqual([]);
    });
  });

  describe('Additional edge cases & boundary guarantees', () => {
    it('E1: preserves clean Chinese prose untouched with zero stripped categories', () => {
      const input = '今天状态很好！我们把三件事都做完了，你觉得怎么样？';
      const res = sanitizeForTts(input);
      expect(res.shouldSpeak).toBe(true);
      expect(res.spokenText).toBe(input);
      expect(res.strippedCategories).toEqual([]);
    });

    it('E2: handles multiple inline code spans mixing Chinese, whitelist, and technical IDs', () => {
      const input = '已启用 `TTS` 门禁，跳过 `post_task.json` 和 `stream_guard_v2`，保留 `草稿箱` 提示。';
      const res = sanitizeForTts(input);
      expect(res.shouldSpeak).toBe(true);
      expect(res.spokenText).toContain('TTS');
      expect(res.spokenText).toContain('草稿箱');
      expect(res.spokenText).not.toContain('post_task.json');
      expect(res.spokenText).not.toContain('stream_guard_v2');
      assertValidSpans(input, res.skippedSpans);
    });

    it('E3: strips repeated emojis and collapses duplicate punctuation cleanly', () => {
      const input = '🎉🎉 太好了！！，，项目已经全部准备好了。。';
      const res = sanitizeForTts(input);
      expect(res.shouldSpeak).toBe(true);
      expect(res.spokenText).not.toContain('🎉');
      expect(res.spokenText).not.toContain('！！');
      expect(res.spokenText).not.toContain('。。');
      expect(res.spokenText).toContain('太好了');
    });

    it('E4: treats pure Markdown table as pure_technical and silences speech', () => {
      const input = [
        '| Key | Value |',
        '| --- | --- |',
        '| status | READY |',
      ].join('\n');
      const res = sanitizeForTts(input);
      expect(res.shouldSpeak).toBe(false);
      expect(res.skipReason).toBe('pure_technical');
      expect(res.strippedCategories).toContain('table');
    });

    it('E5 (Medium-2 regression): back-to-back code fences without newline do not invert state', () => {
      const input = '前文。```js\nconst x = 1;\n``````ts\nconst y = 2;\n```正常中文收尾。';
      const res = sanitizeForTts(input);
      expect(res.shouldSpeak).toBe(true);
      expect(res.spokenText).not.toContain('const x');
      expect(res.spokenText).not.toContain('const y');
      expect(res.spokenText).toContain('前文。');
      expect(res.spokenText).toContain('正常中文收尾。');
      expect(res.strippedCategories).toContain('code_block');
      assertValidSpans(input, res.skippedSpans);
    });

    it('E6: strips bare/wildcard domains and dotted property identifiers while preserving Node.js and decimals', () => {
      const input = '分流建议：creator.douyin.com、*.douyin.com、myip.ipip.net 走直连，整体 networkPreflight.ok 没过，但 Node.js 和 9.7 秒正常。';
      const res = sanitizeForTts(input);
      expect(res.shouldSpeak).toBe(true);
      expect(res.spokenText).not.toContain('douyin.com');
      expect(res.spokenText).not.toContain('myip.ipip.net');
      expect(res.spokenText).not.toContain('.ok');
      expect(res.spokenText).toContain('Node.js');
      expect(res.spokenText).toContain('9.7');
      assertValidSpans(input, res.skippedSpans);
    });
  });

  describe('Performance & ReDoS resilience', () => {
    it('PERF-1: processes 2KB pathological text 500 times in < 1ms/call on average', () => {
      const pathological = [
        '((((((((((（（（（（'.repeat(4),
        '```js\nconst x = 1;\n```\n'.repeat(16),
        '| a | b | c | '.repeat(35),
        'https://example.com/' + 'a'.repeat(240) + '?q=' + '1&'.repeat(60),
        joinPath('', 'Users', 'demo', 'Application Support', 'Default Project', 'a '.repeat(40), 'file.json'),
        'snake_case_'.repeat(50),
        '![alt](' + 'x'.repeat(260) + ')',
        '正常中文收尾说明。',
      ].join('\n');
      expect(pathological.length).toBeGreaterThanOrEqual(2048);

      // Warm up JIT
      for (let i = 0; i < 10; i++) sanitizeForTts(pathological);

      const iterations = 500;
      const start = performance.now();
      for (let i = 0; i < iterations; i++) {
        const res = sanitizeForTts(pathological);
        expect(res.spokenText).toContain('正常中文收尾说明');
      }
      const elapsedMs = performance.now() - start;
      const avgMs = elapsedMs / iterations;
      expect(avgMs).toBeLessThan(1.0);
    });
  });

  describe('v2.1 Chat-First clause dropper (real-device 21:17 #1-#6 regressions)', () => {
    it('CF-1 (benchmark #1): drops tech clauses and smoothly stitches leading Chinese modifier', () => {
      const input = '这次跑通了，整体 networkPreflight.ok = true，warnings 是空数组，四条全绿。';
      const res = sanitizeForTts(input);

      expect(res.shouldSpeak).toBe(true);
      expect(res.spokenText).toBe('这次跑通了，整体四条全绿。');
      expect(res.spokenText).not.toContain('= true');
      expect(res.spokenText).not.toContain('warnings');
      assertValidSpans(input, res.skippedSpans);
    });

    it('CF-2 (real-device #2): preserves clean Chinese when bare domain is parenthesized', () => {
      const domain = ['myip', 'ipip', 'net'].join('.');
      const input = `国内出口实测：中国 黑龙江 哈尔滨 电信（${domain}）。`;
      const res = sanitizeForTts(input);

      expect(res.shouldSpeak).toBe(true);
      expect(res.spokenText).toBe('国内出口实测：中国黑龙江哈尔滨电信。');
      expect(res.spokenText).not.toContain(domain);
      assertValidSpans(input, res.skippedSpans);
    });

    it('CF-3 (real-device #3/#4): silences pure key=value and constant plus combo status lines', () => {
      const d1 = ['creator', 'douyin', 'com'].join('.');
      const d2 = ['creator', 'xiaohongshu', 'com'].join('.');
      const line3 = `${d1}：route=direct，rule=DIRECT + LIVE_CN_DIRECT，expected=direct，ok=true。`;
      const line4 = `${d2}：route=direct，rule=DIRECT + LIVE_CN_DIRECT，expected=direct，ok=true。`;

      const r3 = sanitizeForTts(line3);
      const r4 = sanitizeForTts(line4);
      expect(r3.shouldSpeak).toBe(false);
      expect(r4.shouldSpeak).toBe(false);
      expect(r3.spokenText).toBe('');
      expect(r4.spokenText).toBe('');
    });

    it('CF-4 (real-device #5): bare domain swallows /app path tail with zero /app or = + residue', () => {
      const host = `${['gemini', 'google', 'com'].join('.')}/app`;
      const input = `${host}：route=direct，但这回 rule 是 DIRECT + PROXY_AI，expected=proxy，ok=true。`;
      const res = sanitizeForTts(input);

      expect(res.spokenText).not.toContain('/app');
      expect(res.spokenText).not.toContain('route=direct');
      expect(res.spokenText).not.toContain('= +');
      expect(res.spokenText).not.toContain('expected');
      assertValidSpans(input, res.skippedSpans);
    });

    it('CF-5 (real-device #6): silences field assignment dumps like enabled=true / autonomyLevel=L1 / cookieHealth 空', () => {
      const input = '其他字段：enabled=true，autonomyLevel=L1，allowUnattendedL3=false，cookieHealth 空。';
      const res = sanitizeForTts(input);

      expect(res.shouldSpeak).toBe(false);
      expect(res.spokenText).toBe('');
    });

    it('CF-6 (Gate-A E2E-6 regression): bare domain boundary never slices dotted identifiers like app.config.timeout into nfig.timeout and cleans orphaned conjunction', () => {
      const input = '请打开[抖音创作者后台](https://creator.douyin.com/creator-micro/home)查看，顺便忽略 *.example.com 和 app.config.timeout 这种字段，剩下的中文主干要听着顺耳。';
      const res = sanitizeForTts(input);

      expect(res.shouldSpeak).toBe(true);
      expect(res.spokenText).not.toContain('nfig');
      expect(res.spokenText).not.toContain('timeout');
      expect(res.spokenText).not.toContain('example');
      expect(res.spokenText).not.toContain('忽略和这种');
      expect(res.spokenText).toBe('请打开抖音创作者后台查看，顺便忽略这种字段，剩下的中文主干要听着顺耳。');
      assertValidSpans(input, res.skippedSpans);
    });

    it('CF-7 (Gate-A English & table cue): strips 2-word non-whitelist English phrases and inserts natural table cue after "看下面："', () => {
      const enRes = sanitizeForTts('刚才报了 timeout error 和 invalid token，不过已经自动恢复了。');
      expect(enRes.shouldSpeak).toBe(true);
      expect(enRes.spokenText).not.toContain('timeout');
      expect(enRes.spokenText).not.toContain('invalid');
      expect(enRes.spokenText).toBe('刚才报了，不过已经自动恢复了。');

      const tblRes = sanitizeForTts('先看下面：\n| 项目 | 状态 |\n| --- | --- |\n| 门禁 | 通过 |\n好了。');
      expect(tblRes.shouldSpeak).toBe(true);
      expect(tblRes.spokenText).toContain('先看下面这个表格。');
      expect(tblRes.spokenText).toContain('好了。');
    });

    it('CF-8 (20:18:04 regression): preserves spoken object for snake_case after 没有 and location for 在 <long_english> 里', () => {
      const s1 = sanitizeForTts('不过两个坎：这台会话里没有 creator_qa，七维初审我根本跑不了，图我也看不着，没法自己判。');
      expect(s1.shouldSpeak).toBe(true);
      expect(s1.spokenText).not.toContain('creator_qa');
      expect(s1.spokenText).not.toContain('没有，七维初审');
      expect(s1.spokenText).toBe('不过两个坎：这台会话里没有那个工具，七维初审我根本跑不了，图我也看不着，没法自己判。');
      expect(s1.hasSemanticReplacement).toBe(true);

      const s2 = sanitizeForTts('还有 02 那几个参考图在 creator-ops 里，生图工具只认素材库那边，附不上。');
      expect(s2.shouldSpeak).toBe(true);
      expect(s2.spokenText).not.toContain('creator-ops');
      expect(s2.spokenText).not.toContain('在里');
      expect(s2.spokenText).toBe('还有 02 那几个参考图在那边，生图工具只认素材库那边，附不上。');
      expect(s2.hasSemanticReplacement).toBe(true);
    });

    it('PERF-1: handles pathological unclosed-paren domain strings linearly without catastrophic backtracking', () => {
      const evil = `(${'a'.repeat(5000)}.com ${'b'.repeat(5000)}`;
      const t0 = performance.now();
      const res = sanitizeForTts(evil);
      const elapsedMs = performance.now() - t0;
      expect(elapsedMs).toBeLessThan(200);
      expect(res.shouldSpeak).toBe(false);
    });

    it('Phase 1: replaces stripped quoted English after 搜/查/找 with 那个词 instead of leaving an empty verb', () => {
      const res = sanitizeForTts('我刚才搜了 "timeout error" 的结果，看起来没问题。');
      expect(res.shouldSpeak).toBe(true);
      expect(res.spokenText).toContain('那个词');
      expect(res.spokenText).not.toContain('timeout');
      expect(res.hasSemanticReplacement).toBe(true);
    });

    it('normalizes em-dashes (——) and repeated hyphens (--) into spoken commas for TTS', () => {
      const res = sanitizeForTts('你说这事儿气人不气人——不是想法不对，是时候没到--人也没对。');
      expect(res.shouldSpeak).toBe(true);
      expect(res.spokenText).not.toContain('——');
      expect(res.spokenText).not.toContain('--');
      expect(res.spokenText).toBe('你说这事儿气人不气人，不是想法不对，是时候没到，人也没对。');
    });
  });
});
