import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GenerationEvidenceEnvelope, SourceExposureRef } from 'cortico/core/types.ts';
import { inspectContextEvidence } from 'cortico/core/evidence.ts';
import { inputItem, message, type ContextRecord } from 'cortico/protocol/open-responses/context.ts';
import { HindsightMemory } from '../core/memory/hindsight.ts';
import { closeMemoryStateStores, memoryArtifactScope } from '../core/memory/state-store.ts';

const roots: string[] = [];

afterEach(() => {
  closeMemoryStateStores();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('evidence validation hot-path performance & fail-closed equivalence', () => {
  it('deduplicates canonicalization and avoids SQLite query amplification across 205 repeated sources x 50 rounds', () => {
    const root = mkdtempSync(join(tmpdir(), 'coopanion-evidence-perf-'));
    roots.push(root);
    const bankId = 'perf-bank';
    const endpoint = 'https://memory.local';
    const memory = new HindsightMemory();
    memory.configure(root, { warn: () => {} }, { enabled: true, apiUrl: endpoint, bankId, autostart: false });

    const epoch = memory.evidenceEpoch();
    expect(epoch).toBeTruthy();

    const UNIQUE_SOURCES = 205;
    const ROUNDS = 50;
    const sources: SourceExposureRef[] = [];
    const readBackProofs = (memory as unknown as { readBackProofs: Map<string, string> }).readBackProofs;
    for (let i = 0; i < UNIQUE_SOURCES; i++) {
      const documentId = `user:main:${i}`;
      const contentDigest = createHash('sha256').update(`source-body-${i}`, 'utf8').digest('hex');
      const validationReceipt = createHash('sha256').update(`receipt-${i}`, 'utf8').digest('hex');
      const ref: SourceExposureRef = {
        bankId,
        endpoint,
        documentId,
        validatedEpoch: epoch!,
        revisionState: 'current',
        validationStatus: 'validated',
        validationReceipt,
        contentDigest,
      };
      sources.push(ref);
      readBackProofs.set(
        JSON.stringify([bankId, endpoint, documentId]),
        JSON.stringify([epoch!, validationReceipt, contentDigest]),
      );
    }

    const records: ContextRecord[] = [];
    const envelopes: GenerationEvidenceEnvelope[] = [];
    for (let r = 0; r < ROUNDS; r++) {
      const text = `round-${r} reply`;
      const responseId = `resp_${r}`;
      const envId = `env_${r}`;
      const rec = message('assistant', text, {
        responseId,
        responseStatus: 'completed',
        generationEvidenceId: envId,
      });
      const itemDigest = createHash('sha256').update(JSON.stringify(inputItem(rec)), 'utf8').digest('hex');
      rec.context.generationEvidenceItemDigest = itemDigest;
      records.push(rec);
      envelopes.push({
        id: envId,
        sessionId: 'main',
        sessionGenerationToken: 'tok',
        providerGenerationId: `gen_${r}`,
        providerAttemptId: `att_${r}`,
        responseId,
        responseJoinState: 'matched',
        requestState: 'sent',
        exposedSources: sources,
        mappingState: 'complete',
        actualEvidenceUsed: 'unknown',
        outputToolCalls: [],
        outputMessageDigests: [itemDigest],
        items: [],
        serializedBodyDigest: createHash('sha256').update(`body_${r}`, 'utf8').digest('hex'),
      });
    }

    const store = (memory as unknown as {
      stateStore: {
        supersededSources: (b: string, e: string) => Set<string>;
        isSourceSuperseded: (b: string, e: string, d: string) => boolean;
        saveDerivedArtifact: (input: unknown) => unknown;
        getDerivedArtifact: (id: string) => unknown;
      };
    }).stateStore;
    const supersededSpy = vi.spyOn(store, 'supersededSources');
    const pointSupersededSpy = vi.spyOn(store, 'isSourceSuperseded');
    const canonicalSpy = vi.spyOn(memory, 'canonicalEvidenceSource');

    const t0 = performance.now();
    const inspection = inspectContextEvidence(records, {
      generationEvidence: envelopes,
      canonicalizeSource: (source) => memory.canonicalEvidenceSource(source),
    });
    const tInspect = performance.now() - t0;

    expect(inspection.mappingState).toBe('complete');
    expect(inspection.exposedSources).toHaveLength(UNIQUE_SOURCES);
    expect(canonicalSpy).toHaveBeenCalledTimes(UNIQUE_SOURCES);
    expect(supersededSpy).toHaveBeenCalledTimes(0);
    expect(pointSupersededSpy).toHaveBeenCalledTimes(UNIQUE_SOURCES);

    supersededSpy.mockClear();
    pointSupersededSpy.mockClear();
    const t1 = performance.now();
    const exposureOk = memory.sourceExposureCurrent(inspection.exposedSources);
    const evidenceOk = memory.sourceEvidenceCurrent(inspection);
    const tValidate = performance.now() - t1;

    expect(exposureOk).toBe(true);
    expect(evidenceOk).toBe(true);
    expect(supersededSpy.mock.calls.length).toBeLessThanOrEqual(2);
    expect(pointSupersededSpy).toHaveBeenCalledTimes(0);
    expect(tInspect + tValidate).toBeLessThan(500);
    console.info('HOTPATH_BENCH', JSON.stringify({
      uniqueSources: UNIQUE_SOURCES,
      rounds: ROUNDS,
      rawSourceRefs: UNIQUE_SOURCES * ROUNDS,
      inspectMs: Number(tInspect.toFixed(2)),
      validateMs: Number(tValidate.toFixed(2)),
      totalMs: Number((tInspect + tValidate).toFixed(2)),
      canonicalCalls: canonicalSpy.mock.calls.length,
      supersededFullScans: supersededSpy.mock.calls.length,
    }));

    const artifactSources = sources.slice(0, 40);
    const artifactText = 'verified-derived-artifact-body';
    const artifactDigest = createHash('sha256').update(artifactText, 'utf8').digest('hex');
    const artifactId = 'perf-artifact-40';
    const now = new Date().toISOString();
    store.saveDerivedArtifact({
      artifactId,
      kind: 'experience-context',
      target: 'experience-context/perf.txt',
      scope: memoryArtifactScope(bankId, endpoint),
      creatorSessionId: null,
      creatorGenerationId: null,
      creatorOperationId: 'perf-op',
      bodyDigest: artifactDigest,
      origin: 'model-derived',
      reviewState: 'approved',
      lifecycleState: 'active',
      lineageState: 'complete',
      lineageReceiptDigest: createHash('sha256').update('lineage-receipt', 'utf8').digest('hex'),
      lineageValidatedAt: now,
      statusReason: null,
      createdAt: now,
      updatedAt: now,
      sources: artifactSources.map((s) => ({
        bankId: s.bankId,
        endpoint: s.endpoint,
        documentId: s.documentId,
        validatedEpoch: 0,
        validatedFence: '0',
        revision: s.contentDigest,
        contentDigest: s.contentDigest,
        segmentDigest: artifactDigest,
        validationState: 'validated' as const,
        correlationId: 'perf-op',
      })),
    });
    const artifactProofs = (memory as unknown as { artifactProofs: Map<string, Set<string>> }).artifactProofs;
    for (const s of artifactSources) {
      const key = JSON.stringify([
        JSON.stringify([s.bankId, s.endpoint, s.documentId]),
        JSON.stringify([s.validatedEpoch, s.validationReceipt, s.contentDigest]),
        artifactDigest,
      ]);
      artifactProofs.set(key, new Set([artifactId]));
    }
    const getArtifactSpy = vi.spyOn(store, 'getDerivedArtifact');
    const artifactInspection = {
      exposedSources: artifactSources,
      items: [{
        itemId: 'sys-1',
        disposition: 'verified-source-bearing' as const,
        mappingState: 'complete' as const,
        exposedSources: artifactSources,
        spans: [{
          start: 0,
          end: artifactText.length,
          digest: artifactDigest,
          origin: 'artifact-derived' as const,
          mappingState: 'complete' as const,
          exposedSources: artifactSources,
          serializedRanges: [],
        }],
      }],
    };
    const t2 = performance.now();
    expect(memory.sourceEvidenceCurrent(artifactInspection)).toBe(true);
    const tArtifact = performance.now() - t2;
    expect(getArtifactSpy).toHaveBeenCalledTimes(1);
    expect(tArtifact).toBeLessThan(100);

    pointSupersededSpy.mockImplementation((_b, _e, docId) => docId === 'user:main:100');
    supersededSpy.mockImplementation(() => new Set(['user:main:100']));
    expect(memory.canonicalEvidenceSource(sources[100]!)).toBeNull();
    expect(memory.sourceExposureCurrent(inspection.exposedSources)).toBe(false);
    expect(memory.sourceEvidenceCurrent(inspection)).toBe(false);
  });
});
