/** Offline import for core/worlds/wechat/sticker-vault.ts. */
import { resolve, join } from 'node:path';
import { WeChatStickerVault } from '../core/worlds/wechat/sticker-vault.ts';
import { extractLocalImageOcr } from '../core/worlds/wechat/vision.ts';

const home = process.argv[2];
if (!home) throw new Error('Usage: tsx scripts/wechat-stickers.ts <companionHome>');
const root = resolve(home);
const vault = new WeChatStickerVault(join(root, 'wechat', 'sticker-vault.sqlite'));
try {
  const indexed = vault.importIndexedStickers(root);
  const globalDir = await vault.importGlobalDirectory(root, extractLocalImageOcr);
  console.log(JSON.stringify({ indexed, globalDir, totalInVault: vault.count() }));
} finally {
  vault.close();
}
