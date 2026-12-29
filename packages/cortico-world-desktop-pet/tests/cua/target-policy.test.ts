import { describe, expect, it } from 'vitest';
import { isSupportedCuaTarget } from '../../src/cua/target-policy.ts';

describe('CUA native window target policy', () => {
  it('allows the exact TextEdit app bundle and executable through the private driver', () => {
    expect(isSupportedCuaTarget({
      source: 'cua-driver',
      route: 'background-ax',
      bundleId: 'com.apple.TextEdit',
      executablePath: '/System/Applications/TextEdit.app/Contents/MacOS/TextEdit',
    })).toBe(true);
  });

  it('keeps browser windows, other apps, and non-window routes closed', () => {
    const target = {
      source: 'cua-driver',
      route: 'background-window-pixel',
      bundleId: 'com.apple.TextEdit',
      executablePath: '/System/Applications/TextEdit.app/Contents/MacOS/TextEdit',
    };
    expect(isSupportedCuaTarget({ ...target, bundleId: 'com.apple.Safari' })).toBe(false);
    expect(isSupportedCuaTarget({ ...target, bundleId: 'com.example.Editor' })).toBe(false);
    expect(isSupportedCuaTarget({ ...target, executablePath: '/Applications/TextEdit.app/Contents/MacOS/TextEdit' })).toBe(false);
    expect(isSupportedCuaTarget({ ...target, source: 'display-capture' })).toBe(false);
    expect(isSupportedCuaTarget({ ...target, route: 'foreground' })).toBe(false);
  });

  it('allows user-authorized non-blocked macOS apps while permanently blocking browsers and keychain', () => {
    const authorized = new Set([
      'com.lemon.lvpro',
      'com.apple.Safari',
      'com.google.Chrome',
      'com.apple.keychainaccess',
      'com.apple.systempreferences',
    ]);

    // Authorized third-party app with safe /Applications executable passes
    expect(isSupportedCuaTarget({
      source: 'cua-driver',
      route: 'background-window-pixel',
      bundleId: 'com.lemon.lvpro',
      executablePath: '/Applications/JianyingPro.app/Contents/MacOS/JianyingPro',
    }, authorized)).toBe(true);

    // Unsafe executable path outside /Applications or /System/Applications is blocked even if bundleId is authorized
    expect(isSupportedCuaTarget({
      source: 'cua-driver',
      route: 'background-window-pixel',
      bundleId: 'com.lemon.lvpro',
      executablePath: '/tmp/fake/JianyingPro',
    }, authorized)).toBe(false);

    // Permanent BLOCKED_BUNDLE_IDS cannot be overridden by authorizedBundles
    for (const [bundleId, executablePath] of [
      ['com.apple.Safari', '/Applications/Safari.app/Contents/MacOS/Safari'],
      ['com.google.Chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'],
      ['com.apple.keychainaccess', '/System/Applications/Utilities/Keychain Access.app/Contents/MacOS/Keychain Access'],
      ['com.apple.systempreferences', '/System/Applications/System Settings.app/Contents/MacOS/System Settings'],
    ]) {
      expect(isSupportedCuaTarget({
        source: 'cua-driver',
        route: 'background-window-pixel',
        bundleId,
        executablePath,
      }, authorized), bundleId).toBe(false);
    }
  });
});
