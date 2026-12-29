/**
 * 按句切块的机器：委托给主仓库 SSOT `GuardedSentenceChunker`（`streaming-tts-guard.ts`）。
 */
export {
  GuardedSentenceChunker as SentenceChunker,
  type ChunkLimits,
  type ChunkSpan,
} from './streaming-tts-guard.ts';
