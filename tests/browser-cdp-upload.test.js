import { describe, expect, it } from 'vitest';
import { setFileInputFiles, uploadSelector } from '../app/browser-cdp-upload.cjs';

class FakeDebugger {
  attached = false;
  calls = [];
  attach(version) { this.attached = true; this.calls.push(['attach', version]); }
  detach() { this.attached = false; this.calls.push(['detach']); }
  isAttached() { return this.attached; }
  async sendCommand(method, args) {
    this.calls.push([method, args]);
    if (method === 'DOM.getDocument') return { root: { nodeId: 1 } };
    if (method === 'DOM.querySelector') return { nodeId: 42 };
    return {};
  }
}

describe('scoped browser file input selection', () => {
  it('sets only the token-bound file input and detaches the internal debugger', async () => {
    const debuggerClient = new FakeDebugger();
    const token = 'coo-upload-123e4567-e89b-12d3-a456-426614174000';
    await setFileInputFiles(debuggerClient, token, ['/data/video/media/cover.png']);
    expect(debuggerClient.attached).toBe(false);
    expect(debuggerClient.calls).toContainEqual(['DOM.querySelector', {
      nodeId: 1,
      selector: `input[type="file"][data-coo-upload-token="${token}"]`,
    }]);
    expect(debuggerClient.calls).toContainEqual(['DOM.setFileInputFiles', { nodeId: 42, files: ['/data/video/media/cover.png'] }]);
  });

  it('refuses invalid tokens, open DevTools, and non-detachable debugger sessions', async () => {
    expect(() => uploadSelector('input[type=file]')).toThrow(/invalid file input token/);
    const token = 'coo-upload-123e4567-e89b-12d3-a456-426614174000';

    const withDevTools = new FakeDebugger();
    withDevTools.attached = true;
    await expect(setFileInputFiles(withDevTools, token, ['/a.png'], { isDevToolsOpened: () => true }))
      .rejects.toThrow(/another debugging session/);

    const stuck = new FakeDebugger();
    stuck.attached = true;
    stuck.detach = () => { /* remains attached */ };
    await expect(setFileInputFiles(stuck, token, ['/a.png']))
      .rejects.toThrow(/another debugging session/);
  });

  it('recovers from a stale attachment when DevTools is closed and detaches afterwards', async () => {
    const stale = new FakeDebugger();
    stale.attached = true;
    const token = 'coo-upload-123e4567-e89b-12d3-a456-426614174000';
    await setFileInputFiles(stale, token, ['/data/video/media/stale.png'], { isDevToolsOpened: () => false });
    expect(stale.attached).toBe(false);
    expect(stale.calls[0]).toEqual(['detach']);
    expect(stale.calls).toContainEqual(['DOM.setFileInputFiles', { nodeId: 42, files: ['/data/video/media/stale.png'] }]);
  });

  it('detaches when protocol file selection fails', async () => {
    const failed = new FakeDebugger();
    failed.sendCommand = async (method, args) => {
      if (method === 'DOM.getDocument') return { root: { nodeId: 1 } };
      if (method === 'DOM.querySelector') return { nodeId: 0 };
      return {};
    };
    await expect(setFileInputFiles(failed, 'coo-upload-123e4567-e89b-12d3-a456-426614174000', ['/a.png']))
      .rejects.toThrow(/no longer on the page/);
    expect(failed.attached).toBe(false);
  });
});
