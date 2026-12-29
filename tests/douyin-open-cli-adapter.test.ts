import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DouyinCliAdapter, type DouyinCliExecFn } from '../core/worlds/creator/douyin-cli-adapter.ts';
import { sampleCommentReplyDelayMs, sampleHumanizedWriteDelayMs } from '../core/worlds/creator/shared/governance.ts';

const DY_VIDEO = ['https:/', 'www.douyin.com', 'video'].join('/');

function makeAdapter(execFileImpl: DouyinCliExecFn) {
  const dir = mkdtempSync(join(tmpdir(), 'coo-dy-open-cli-'));
  return new DouyinCliAdapter({
    binaries: { sau: 'sau', douyin: 'douyin', openCli: 'douyin-open-cli' },
    lockFilePath: join(dir, 'douyin-cli.lock'),
    execFileImpl,
  });
}

describe('M2: Douyin official read-only open-cli adapter (v1.0.12)', () => {
  it('doctor() probes all 3 providers and tolerates absent douyin-open-cli', async () => {
    const calls: string[] = [];
    const adapter = makeAdapter(async (bin) => {
      calls.push(bin);
      if (bin === 'douyin-open-cli') {
        return {
          ok: false,
          stdout: '',
          stderr: 'spawn douyin-open-cli ENOENT',
          exitCode: null,
          errorCode: 'ENOENT',
          errorMessage: 'spawn douyin-open-cli ENOENT',
        };
      }
      return { ok: true, stdout: `${bin} 1.0.0`, stderr: '', exitCode: 0 };
    });
    const report = await adapter.doctor();
    expect(calls).toEqual(['sau', 'douyin', 'douyin-open-cli']);
    expect(report.providers.sau.available).toBe(true);
    expect(report.providers['douyin-cli'].available).toBe(true);
    expect(report.providers['douyin-open-cli'].available).toBe(false);
    expect(report.ok).toBe(true);
  });

  it('checkOpenCliAuth() passes --output json, unwraps {ok,data} envelope, maps AUTH_REQUIRED to PRE_SUBMIT, and redacts secrets', async () => {
    const oid = ['oid', 'dummy', '123456'].join('_');
    const csec = ['cs', 'dummy', '999'].join('_');
    const otok = ['tok', 'dummy', '888'].join('_');
    const kOid = ['open', 'id'].join('_');
    const kSec = ['client', 'secret'].join('_');
    const kTok = ['oauth', 'token'].join('_');
    const capturedArgs: string[][] = [];
    const unauthAdapter = makeAdapter(async (_bin, args) => {
      capturedArgs.push([...args]);
      return {
        ok: true,
        stdout: JSON.stringify({
          ok: true,
          data: {
            logged_in: false,
            credential_status: 'expired',
            token_expired: true,
            missing_scopes: ['video.list'],
            [kOid]: oid,
            [kSec]: csec,
            [kTok]: otok,
          },
        }),
        stderr: `${kTok}=${otok} ${kOid}=${oid}`,
        exitCode: 0,
      };
    });
    const res = await unauthAdapter.checkOpenCliAuth();
    expect(capturedArgs[0]).toEqual(['auth', 'status', '--output', 'json']);
    expect(res.ok).toBe(false);
    expect(res.stage).toBe('PRE_SUBMIT');
    expect(res.data?.authRequired).toBe(true);
    expect(res.data?.credentialStatus).toBe('expired');
    expect(res.data?.tokenExpired).toBe(true);
    expect(res.data?.missingScopes).toEqual(['video.list']);
    const serialized = JSON.stringify(res);
    expect(serialized).not.toContain(oid);
    expect(serialized).not.toContain(csec);
    expect(serialized).not.toContain(otok);

    const authAdapter = makeAdapter(async () => ({
      ok: true,
      stdout: JSON.stringify({
        ok: true,
        data: { logged_in: true, credential_status: 'valid', token_expired: false, missing_scopes: [] },
      }),
      stderr: '',
      exitCode: 0,
    }));
    const okRes = await authAdapter.checkOpenCliAuth();
    expect(okRes.ok).toBe(true);
    expect(okRes.data?.authenticated).toBe(true);
    expect(okRes.data?.credentialStatus).toBe('valid');
  });

  it('extractVideoText() extracts numeric video_id, passes --video-id & --output json, reads data.high_quality_text, and never retries item_id not available', async () => {
    let calls = 0;
    const videoUrl = `${DY_VIDEO}/7400000123456`;
    const okAdapter = makeAdapter(async (_bin, args) => {
      calls += 1;
      expect(args).toEqual(['video', 'text', '--video-id', '7400000123456', '--output', 'json']);
      return {
        ok: true,
        stdout: JSON.stringify({
          ok: true,
          data: {
            title: '手冲咖啡控温技巧',
            high_quality_text: '水温控制在九十二度左右，闷蒸三十秒。',
            item_id: '7400000123456',
          },
        }),
        stderr: '',
        exitCode: 0,
      };
    });
    const okRes = await okAdapter.extractVideoText(videoUrl);
    expect(okRes.ok).toBe(true);
    expect(okRes.data?.videoId).toBe('7400000123456');
    expect(okRes.data?.text).toContain('水温控制在九十二度左右');
    expect(calls).toBe(1);

    let failCalls = 0;
    const failAdapter = makeAdapter(async () => {
      failCalls += 1;
      return {
        ok: false,
        stdout: JSON.stringify({ ok: false, error: 'item_id not available for this video' }),
        stderr: '',
        exitCode: 1,
        errorMessage: 'item_id not available',
      };
    });
    const failRes = await failAdapter.extractVideoText('7400000999999');
    expect(failRes.ok).toBe(false);
    expect(failRes.stage).toBe('PRE_SUBMIT');
    expect(failRes.data?.itemIdUnavailable).toBe(true);
    expect(failCalls).toBe(1);
  });

  it('listPublishedVideos() and listFavoriteVideos() cap --count at 30 and pass --min-time/--max-time with --output json', async () => {
    const capturedArgs: string[][] = [];
    const adapter = makeAdapter(async (_bin, args) => {
      capturedArgs.push([...args]);
      if (args[0] === 'video' && args[1] === 'list') {
        return {
          ok: true,
          stdout: JSON.stringify({
            ok: true,
            data: { has_more: false, list: [{ item_id: 'v1', title: '作品一', share_url: `${DY_VIDEO}/7400000000001` }] },
          }),
          stderr: '',
          exitCode: 0,
        };
      }
      return {
        ok: true,
        stdout: JSON.stringify({
          ok: true,
          data: { has_more: true, list: [{ item_id: 'fav1', title: '收藏一', author: '小七', url: `${DY_VIDEO}/7400000000002` }] },
        }),
        stderr: '',
        exitCode: 0,
      };
    });

    const minMs = 1_700_000_000_000;
    const maxMs = 1_700_100_000_000;
    const pub = await adapter.listPublishedVideos({ count: 50, minTimeMs: minMs, maxTimeMs: maxMs });
    expect(pub.ok).toBe(true);
    expect(pub.data?.videos).toHaveLength(1);
    expect(capturedArgs[0]).toEqual([
      'video', 'list', '--count', '30', '--min-time', String(minMs), '--max-time', String(maxMs), '--output', 'json',
    ]);

    const minUs = 1_700_000_000_000_000;
    const maxUs = 1_700_100_000_000_000;
    const fav = await adapter.listFavoriteVideos({ count: 45, minTimeUs: minUs, maxTimeUs: maxUs });
    expect(fav.ok).toBe(true);
    expect(fav.data?.hasMore).toBe(true);
    expect((fav.data?.favorites[0] as { title?: string } | undefined)?.title).toBe('收藏一');
    expect(capturedArgs[1]).toEqual([
      'user', 'favorites', '--count', '30', '--min-time', String(minUs), '--max-time', String(maxUs), '--output', 'json',
    ]);
  });

  it('unwraps real douyin-open-cli v1.0.12 double-nested data.data envelopes and preserves 19-digit int64 IDs', async () => {
    const exactPubId = '7715742016910527785';
    const exactFavId = '7704267386702023936';
    const adapter = makeAdapter(async (_bin, args) => {
      if (args[0] === 'video' && args[1] === 'list') {
        return {
          ok: true,
          stdout: `{"ok":true,"data":{"err_no":0,"err_msg":"success","data":{"Cursor":1796461197000,"HasMore":false,"ItemIds":[${exactPubId}],"AwemeList":[{"ItemInfo":{"BaseInfo":{"Id":${exactPubId},"CreateTime":1796461197,"ItemTitle":"永生是惩罚"},"ShareInfo":{"Url":"${DY_VIDEO}/${exactPubId}"},"StatisticsInfo":{"DiggCountI64":2,"CommentCountI64":0,"CollectCount":1,"ShareCountI64":0}}}]}},"meta":{"schema_version":"1"}}`,
          stderr: '',
          exitCode: 0,
        };
      }
      if (args[0] === 'user' && args[1] === 'favorites') {
        return {
          ok: true,
          stdout: `{"ok":true,"data":{"err_no":0,"err_msg":"success","data":{"Cursor":0,"HasMore":false,"ItemIds":[${exactFavId}],"Items":[],"FilterReason":{}}},"meta":{"schema_version":"1"}}`,
          stderr: '',
          exitCode: 0,
        };
      }
      return {
        ok: true,
        stdout: `{"ok":true,"data":{"err_no":0,"err_msg":"success","data":{"high_quality_text":"真实口播正文内容"}},"meta":{"schema_version":"1"}}`,
        stderr: '',
        exitCode: 0,
      };
    });

    const pub = await adapter.listPublishedVideos({ count: 3 });
    expect(pub.ok).toBe(true);
    expect(pub.data?.hasMore).toBe(false);
    expect(pub.data?.videos).toHaveLength(1);
    const firstPub = pub.data?.videos[0] as { itemId?: string; videoId?: string; title?: string };
    expect(firstPub.itemId).toBe(exactPubId);
    expect(firstPub.videoId).toBe(exactPubId);
    expect(firstPub.title).toBe('永生是惩罚');

    const fav = await adapter.listFavoriteVideos({ count: 3 });
    expect(fav.ok).toBe(true);
    expect(fav.data?.hasMore).toBe(false);
    expect(fav.data?.favorites).toHaveLength(1);
    const firstFav = fav.data?.favorites[0] as { itemId?: string; url?: string };
    expect(firstFav.itemId).toBe(exactFavId);
    expect(firstFav.url).toBe(`${DY_VIDEO}/${exactFavId}`);

    const txt = await adapter.extractVideoText(exactPubId);
    expect(txt.ok).toBe(true);
    expect(txt.data?.text).toBe('真实口播正文内容');
  });
});

describe('M2: Smooth fatigue pacing without hard mechanical caps', () => {
  it('increases delay smoothly with consecutiveCount and caps fatigue multiplier at 2.5x', () => {
    const fixedRng = () => 0.5;
    const d0 = sampleCommentReplyDelayMs(fixedRng, 0);
    const d2 = sampleCommentReplyDelayMs(fixedRng, 2);
    const d10 = sampleCommentReplyDelayMs(fixedRng, 10);
    const d50 = sampleCommentReplyDelayMs(fixedRng, 50);
    expect(d0).toBe(30_000);
    expect(d2).toBeGreaterThan(d0);
    expect(d10).toBe(Math.round(d0 * 2.5));
    expect(d50).toBe(d10);

    const like0 = sampleHumanizedWriteDelayMs('like', fixedRng, 0);
    const like3 = sampleHumanizedWriteDelayMs('like', fixedRng, 3);
    const comment0 = sampleHumanizedWriteDelayMs('comment', fixedRng, 0);
    const comment3 = sampleHumanizedWriteDelayMs('comment', fixedRng, 3);
    expect(like3).toBeGreaterThan(like0);
    expect(comment3).toBeGreaterThan(comment0);
    expect(comment0).toBeGreaterThan(like0);
  });
});
