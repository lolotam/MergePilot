import { describe, expect, it } from 'vitest';
import { foldBot, foldFinding } from './consensus-fold.fixtures.js';
import { mergePanelFindings, promoteSurvivingCluster, withFoundBy } from './consensus.js';
import { renderFindingComment } from './render.js';

describe('consensus near-member metadata preservation on cluster promotion (#221)', () => {
  it('preserves nearby-member titles in Also raised as and emits newly-distant members into mp:ff when promoted', async () => {
    const repBot1 = foldFinding('rep', {
      path: 'src/a.ts',
      line: 10,
      severity: 'high',
      title: 'Scheduler releases expired leases during export',
    });
    const nearBot2 = foldFinding('near', {
      path: 'src/a.ts',
      line: 12,
      severity: 'medium',
      title: 'Expired export leases leave active archive workers running',
    });
    const distantBot3 = foldFinding('distant', {
      path: 'src/b.ts',
      line: 75,
      severity: 'medium',
      title: 'Active workers write duplicate archives after lease release',
    });

    const merged = await mergePanelFindings({
      minAgreement: 1,
      bots: [foldBot(1, repBot1), foldBot(2, nearBot2), foldBot(3, distantBot3)],
    });

    expect(merged.kept).toHaveLength(1);
    const cluster = merged.kept[0]!;
    expect(cluster.finding).toBe(repBot1);
    expect(cluster.nearMembers).toHaveLength(1);

    // Representative (repBot1) was already published, so distantBot3 is promoted.
    const promoted = promoteSurvivingCluster(cluster, new Set([distantBot3]));
    expect(promoted).not.toBeNull();
    expect(promoted!.finding).toBe(distantBot3);
    expect(promoted!.foldedTitles).toEqual([{ title: nearBot2.title, name: 'Reviewer 2' }]);
    expect(promoted!.distantMembers?.map((m) => m.finding)).toEqual([nearBot2]);

    const annotated = withFoundBy(promoted!, 3, 'en');
    expect(annotated.body).toContain(`_Also raised as: "${nearBot2.title}" (Reviewer 2)_`);
    const rendered = renderFindingComment(annotated, { language: 'en', suggestionsAsCode: false });
    expect(rendered).toContain('<!-- mp:ff=');
    const ffLine = rendered.split('\n').find((l) => l.startsWith('<!-- mp:ff='));
    expect(ffLine).toBeDefined();
    expect(ffLine!.split('@')).toHaveLength(5);
  });
});
