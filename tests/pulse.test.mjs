import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function makeTempDir(prefix = 'agy-pulse-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeJsonl(filePath, lines) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');
}

function makeMockUserStatus({
  geminiRemaining = 0.9860435,
  geminiReset = '2026-12-04T20:04:55Z',
  claudeRemaining = 1.0,
  claudeReset = '2026-12-04T20:42:29Z',
} = {}) {
  return {
    userStatus: {
      userTier: { id: 'g1-ultra-tier', name: 'Google AI Ultra' },
      planStatus: {
        planInfo: { planName: 'Pro' },
        availablePromptCredits: 500,
        availableFlowCredits: 100,
      },
      cascadeModelConfigData: {
        clientModelConfigs: [
          {
            label: 'Gemini 4 Neon (High)',
            modelId: 'gemini-4-neon-high',
            modelOrAlias: { model: 'MODEL_PLACEHOLDER_M532' },
            quotaInfo: { remainingFraction: geminiRemaining, resetTime: geminiReset },
          },
          {
            label: 'Gemini 4 Carbon (High)',
            modelId: 'gemini-4-carbon-high',
            modelOrAlias: { model: 'MODEL_PLACEHOLDER_M427' },
            quotaInfo: { remainingFraction: geminiRemaining, resetTime: geminiReset },
          },
          {
            label: 'Orchestrator (Neon)',
            modelId: 'gemini-pro-orchestrator-neon',
            modelOrAlias: { model: 'MODEL_PLACEHOLDER_M537' },
            quotaInfo: { remainingFraction: geminiRemaining, resetTime: geminiReset },
          },
          {
            label: 'Claude Opus 5.5 (High)',
            modelId: 'claude-opus-5-5-high',
            modelOrAlias: { model: 'MODEL_PLACEHOLDER_M402' },
            quotaInfo: { remainingFraction: claudeRemaining, resetTime: claudeReset },
          },
          {
            label: 'Claude Sonnet 5.5 (Medium)',
            modelId: 'claude-sonnet-5-5-medium',
            modelOrAlias: { model: 'MODEL_PLACEHOLDER_M404' },
            quotaInfo: { remainingFraction: claudeRemaining, resetTime: claudeReset },
          },
        ],
      },
    },
  };
}

function makeMockQuotaSummary({
  gemini5hRemaining = 0.9417805,
  gemini5hReset = '2026-12-04T20:04:55Z',
  geminiWeeklyRemaining = 0.90999734,
  geminiWeeklyReset = '2026-12-11T10:04:55Z',
  claude5hRemaining = 1.0,
  claude5hReset = null,
  claudeWeeklyRemaining = 0.96429616,
  claudeWeeklyReset = null,
} = {}) {
  return {
    response: {
      groups: [
        {
          displayName: 'Gemini Models',
          description: 'Models within this group: Gemini 4 Neon, Gemini 4 Carbon, Orchestrator',
          buckets: [
            {
              bucketId: 'gemini-weekly',
              displayName: 'Weekly Limit Remaining',
              description: 'Weekly limit refreshes in 6 days, 17 hours.',
              window: 'weekly',
              remainingFraction: geminiWeeklyRemaining,
              ...(geminiWeeklyReset ? { resetTime: geminiWeeklyReset } : {}),
            },
            {
              bucketId: 'gemini-5h',
              displayName: 'Five Hour Limit Remaining',
              description: '5h limit refreshes soon.',
              window: '5h',
              remainingFraction: gemini5hRemaining,
              ...(gemini5hReset ? { resetTime: gemini5hReset } : {}),
            },
          ],
        },
        {
          displayName: 'Claude and GPT models',
          description: 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5',
          buckets: [
            {
              bucketId: '3p-weekly',
              displayName: 'Weekly Limit Remaining',
              description: 'Weekly limit remaining.',
              window: 'weekly',
              remainingFraction: claudeWeeklyRemaining,
              ...(claudeWeeklyReset ? { resetTime: claudeWeeklyReset } : {}),
            },
            {
              bucketId: '3p-5h',
              displayName: 'Five Hour Limit Remaining',
              description: 'Full 5h quota.',
              window: '5h',
              remainingFraction: claude5hRemaining,
              ...(claude5hReset ? { resetTime: claude5hReset } : {}),
            },
          ],
        },
      ],
      description: 'Quota summary',
    },
  };
}

async function startMockLsServer(getUserStatusPayload, getQuotaSummaryPayload = null) {
  const server = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url?.includes('GetUserStatus')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(typeof getUserStatusPayload === 'function' ? getUserStatusPayload() : getUserStatusPayload));
      return;
    }
    if (req.method === 'POST' && req.url?.includes('RetrieveUserQuotaSummary') && getQuotaSummaryPayload) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(typeof getQuotaSummaryPayload === 'function' ? getQuotaSummaryPayload() : getQuotaSummaryPayload));
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    address: `127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function getBreakdownSum(metrics) {
  const b = metrics.breakdown || metrics.activeBreakdown || metrics.currentContext?.breakdown;
  assert.ok(b, 'Expected breakdown object on metrics');
  if (Array.isArray(b)) {
    return b.reduce((sum, item) => sum + Number(item.tokens || 0), 0);
  }
  const keys = ['system', 'file_read', 'command', 'search_mcp', 'conversation'];
  return keys.reduce((sum, k) => {
    const v = b[k];
    return sum + Number(typeof v === 'object' && v !== null ? v.tokens : (v ?? 0));
  }, 0);
}

// ---------------------------------------------------------------------------
// 1. models.mjs
// ---------------------------------------------------------------------------
test('models.mjs: model context windows, dynamic overrides, and quota pool grouping', async () => {
  const { getModelSpec, groupQuotaPools } = await import(path.join(ROOT, 'src/models.mjs'));

  const g4 = getModelSpec('gemini-4-neon-high');
  assert.equal(g4.contextWindow, 1048576);
  assert.equal(g4.sweetSpotTokens, 200000);

  const g3 = getModelSpec('gemini-3.5-pro');
  assert.equal(g3.contextWindow, 1048576);

  const orch = getModelSpec('gemini-pro-orchestrator-v1');
  assert.equal(orch.contextWindow, 1048576);

  const c55Opus = getModelSpec('claude-opus-5-5-high');
  assert.equal(c55Opus.contextWindow, 1000000);
  assert.equal(c55Opus.sweetSpotTokens, 200000);

  const c55Sonnet = getModelSpec('claude-sonnet-5-5-medium');
  assert.equal(c55Sonnet.contextWindow, 1000000);
  assert.equal(c55Sonnet.sweetSpotTokens, 200000);

  const c3 = getModelSpec('claude-3-7-sonnet');
  assert.equal(c3.contextWindow, 200000);
  assert.equal(c3.sweetSpotTokens, 150000);

  const c4 = getModelSpec('claude-4-opus');
  assert.equal(c4.contextWindow, 200000);
  assert.equal(c4.sweetSpotTokens, 150000);

  const fallback = getModelSpec('unknown-custom-model');
  assert.equal(fallback.contextWindow, 200000);
  assert.equal(fallback.sweetSpotTokens, 150000);

  // Dynamic override from userStatusModels
  const customModels = [
    { modelId: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)', contextWindow: 2097152 },
    { modelId: 'custom-future-model', label: 'Future Model', maxTokens: 512000 },
  ];
  const g4Override = getModelSpec('gemini-4-neon-high', customModels);
  assert.equal(g4Override.contextWindow, 2097152);
  assert.equal(g4Override.label, 'Gemini 4 Neon (High)');

  const maxTokensOverride = getModelSpec('custom-future-model', customModels);
  assert.equal(maxTokensOverride.contextWindow, 512000);
  assert.equal(maxTokensOverride.label, 'Future Model');

  // groupQuotaPools: Gemini shared pool (5h window) vs Claude separate pool (weekly window)
  const fixedNowMs = Date.parse('2026-12-04T16:04:55Z');
  const status = makeMockUserStatus({
    geminiRemaining: 0.9860435,
    geminiReset: '2026-12-04T20:04:55Z', // 4h remaining -> 5h window, 1h elapsed (20%)
    claudeRemaining: 0.72,
    claudeReset: '2026-12-08T16:04:55Z', // 4 days remaining (>6h) -> weekly window
  });
  const pools = groupQuotaPools(status.userStatus.cascadeModelConfigData.clientModelConfigs, fixedNowMs);
  assert.equal(pools.length, 2, `Expected 2 quota pools (Gemini + Claude), got ${pools.length}`);

  const geminiPool = pools.find((p) => p.models.some((m) => m.modelId === 'gemini-4-neon-high'));
  const claudePool = pools.find((p) => p.models.some((m) => m.modelId === 'claude-opus-5-5-high'));
  assert.ok(geminiPool, 'Expected Gemini pool');
  assert.ok(claudePool, 'Expected Claude pool');
  assert.notEqual(geminiPool.poolId, claudePool.poolId);
  assert.equal(geminiPool.models.length, 3, 'All 3 Gemini/Orchestrator models should share one pool');
  assert.equal(claudePool.models.length, 2, 'Both Claude models should share one pool');
  assert.ok(Math.abs(geminiPool.remainingPercent - 98.60435) < 0.01);
  assert.equal(claudePool.remainingPercent, 72);

  // 5-hour quota window metadata assertions
  assert.equal(geminiPool.windowType, '5h');
  assert.equal(geminiPool.windowLabel, '5 小时额度');
  assert.equal(geminiPool.windowDurationSeconds, 18000);
  assert.equal(geminiPool.usedPercent, 1.4);
  assert.equal(geminiPool.windowStartTime, '2026-12-04T15:04:55.000Z');
  assert.equal(geminiPool.windowElapsedSeconds, 3600);
  assert.equal(geminiPool.windowElapsedPercent, 20);

  // Weekly quota window metadata assertions
  assert.equal(claudePool.windowType, 'weekly');
  assert.equal(claudePool.windowLabel, '每周额度上限');
  assert.equal(claudePool.windowDurationSeconds, 604800);
  assert.equal(claudePool.usedPercent, 28);
  assert.equal(claudePool.windowStartTime, '2026-12-01T16:04:55.000Z');
  assert.equal(claudePool.windowElapsedSeconds, 3 * 86400);
  assert.ok(Math.abs(claudePool.windowElapsedPercent - 42.9) < 0.1);

  // buildQuotaGroups: dual-window (5h + weekly) from RetrieveUserQuotaSummary + fallback when null
  const { buildQuotaGroups } = await import(path.join(ROOT, 'src/models.mjs'));
  const groups = buildQuotaGroups(
    makeMockQuotaSummary(),
    status.userStatus.cascadeModelConfigData.clientModelConfigs,
    fixedNowMs,
  );
  assert.equal(groups.length, 2, 'Expected 2 quota groups (Gemini + Claude)');
  const gGroup = groups.find((g) => g.groupId === 'gemini');
  const cGroup = groups.find((g) => g.groupId === 'claude');
  assert.ok(gGroup && cGroup, 'Expected gemini and claude groups');
  assert.equal(gGroup.models.length, 3);
  assert.equal(cGroup.models.length, 2);
  assert.equal(gGroup.fiveHour.bucketId, 'gemini-5h');
  assert.equal(gGroup.fiveHour.windowType, '5h');
  assert.equal(gGroup.fiveHour.windowLabel, '5 小时额度');
  assert.ok(Math.abs(gGroup.fiveHour.remainingPercent - 94.17805) < 0.001);
  assert.equal(gGroup.weekly.bucketId, 'gemini-weekly');
  assert.equal(gGroup.weekly.windowType, 'weekly');
  assert.equal(gGroup.weekly.windowLabel, '每周额度');
  assert.ok(Math.abs(gGroup.weekly.remainingPercent - 90.99973) < 0.001);
  assert.equal(cGroup.fiveHour.bucketId, '3p-5h');
  assert.equal(cGroup.fiveHour.resetTime, null);
  assert.equal(cGroup.weekly.bucketId, '3p-weekly');
  assert.equal(cGroup.weekly.resetTime, null);

  // Fallback when quotaSummary is null
  const fallbackGroups = buildQuotaGroups(null, status.userStatus.cascadeModelConfigData.clientModelConfigs, fixedNowMs);
  assert.equal(fallbackGroups.length, 2, 'Fallback buildQuotaGroups should still build 2 groups from clientModelConfigs');
  assert.ok(fallbackGroups.find((g) => g.groupId === 'gemini')?.fiveHour, 'Fallback gemini group should have fiveHour bucket');
});

// ---------------------------------------------------------------------------
// 2. analyzer.mjs: Out-of-order correlation, exact attribution, Top Offenders
// ---------------------------------------------------------------------------
test('analyzer.mjs: out-of-order step_index correlation, 0-drift invariant, and top offenders', async () => {
  const { computeSessionMetrics, findConversationFiles } = await import(path.join(ROOT, 'src/analyzer.mjs'));

  // Path traversal prevention
  const tmpRoot = makeTempDir();
  assert.equal(findConversationFiles('../../etc/passwd', [tmpRoot]), null);
  assert.equal(findConversationFiles('../outside', [tmpRoot]), null);

  // Build steps intentionally written OUT OF ORDER (step 4 before step 3, step 7 before step 6)
  const steps = [
    {
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-12-04T15:00:00Z',
      content: 'Please inspect main.mjs and run tests',
    },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-04T15:00:02Z',
      model: 'gemini-4-neon-high',
      input_tokens: 15000,
      cache_read_tokens: 0,
      output_tokens: 200,
      tool_calls: [
        { name: 'read_file', args: { Path: '/Users/zhangyi/Desktop/work/src/large_file.mjs' } },
        { name: 'run_command', args: { CommandLine: 'npm test -- --verbose' } },
      ],
    },
    // Intentionally put step 3 (run_command response) BEFORE step 2 (read_file response)
    {
      step_index: 3,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-12-04T15:00:05Z',
      content: 'PASS tests\n' + 'x'.repeat(2000),
    },
    {
      step_index: 2,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-12-04T15:00:04Z',
      content: 'export function huge() {}\n' + 'a'.repeat(18000),
    },
    {
      step_index: 4,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-04T15:00:07Z',
      model: 'gemini-4-neon-high',
      input_tokens: 6000,
      cache_read_tokens: 15000,
      output_tokens: 350,
      tool_calls: [
        { name: 'search_web', args: { query: 'node test runner' } },
      ],
    },
    {
      step_index: 5,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-12-04T15:00:09Z',
      content: 'Search results: ' + 's'.repeat(4000),
    },
    {
      step_index: 6,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-04T15:00:11Z',
      model: 'gemini-4-neon-high',
      input_tokens: 1850,
      cache_read_tokens: 21000,
      output_tokens: 120,
      tool_calls: [],
    },
  ];

  const metrics = computeSessionMetrics(steps, {
    conversationId: 'conv-out-of-order',
    transcriptPath: '/tmp/fake.jsonl',
  });

  // Exact current context = latestPlanner.input_tokens + latestPlanner.cache_read_tokens
  assert.equal(metrics.currentContext.totalTokens, 22850);

  // Exact 0-token drift attribution invariant
  const sum = getBreakdownSum(metrics);
  assert.equal(sum, metrics.currentContext.totalTokens, `Breakdown sum (${sum}) must equal totalTokens (${metrics.currentContext.totalTokens})`);

  // Top offenders: read_file (step 2) should be largest and have filePath; run_command (step 3) should have command summary
  assert.ok(Array.isArray(metrics.topOffenders) && metrics.topOffenders.length >= 2);
  const fileOffender = metrics.topOffenders.find((o) => o.stepIndex === 2);
  const cmdOffender = metrics.topOffenders.find((o) => o.stepIndex === 3);
  assert.ok(fileOffender, 'Expected step 2 read_file in topOffenders');
  assert.equal(fileOffender.toolName, 'read_file');
  assert.equal(fileOffender.category, 'file_read');
  assert.equal(fileOffender.filePath, '/Users/zhangyi/Desktop/work/src/large_file.mjs');

  assert.ok(cmdOffender, 'Expected step 3 run_command in topOffenders');
  assert.equal(cmdOffender.toolName, 'run_command');
  assert.equal(cmdOffender.category, 'command');
  assert.ok(cmdOffender.summary.includes('npm test'), `Expected command summary to contain 'npm test', got: ${cmdOffender.summary}`);
  assert.ok(fileOffender.tokens > cmdOffender.tokens, 'Larger read_file step should get more attributed tokens than smaller run_command step');

  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// 3. analyzer.mjs: Incremental tailing & truncation reset
// ---------------------------------------------------------------------------
test('analyzer.mjs: TranscriptTailer incremental append and truncation reset', async () => {
  const { TranscriptTailer, computeSessionMetrics } = await import(path.join(ROOT, 'src/analyzer.mjs'));
  const tmpDir = makeTempDir();
  const filePath = path.join(tmpDir, 'transcript_full.jsonl');

  const initialLines = [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-04T15:00:00Z', content: 'hi' },
    { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-04T15:00:01Z', model: 'gemini-4-neon-high', input_tokens: 10000, cache_read_tokens: 0, output_tokens: 100, tool_calls: [] },
  ];
  writeJsonl(filePath, initialLines);

  const tailer = new TranscriptTailer();
  const steps1 = tailer.readSteps(filePath);
  assert.equal(steps1.length, 2);

  // Re-read unchanged file -> returns same steps with 0 reparsing
  const steps1Again = tailer.readSteps(filePath);
  assert.equal(steps1Again.length, 2);
  assert.strictEqual(steps1Again, steps1, 'Unchanged file should return cached parsed steps reference');

  // Append a partial line + complete line incrementally
  const line2 = JSON.stringify({
    step_index: 2,
    source: 'USER_EXPLICIT',
    type: 'USER_INPUT',
    status: 'DONE',
    created_at: '2026-12-04T15:00:05Z',
    content: 'next question',
  });
  const line3 = JSON.stringify({
    step_index: 3,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: '2026-12-04T15:00:06Z',
    model: 'gemini-4-neon-high',
    input_tokens: 500,
    cache_read_tokens: 10100,
    output_tokens: 150,
    tool_calls: [],
  });
  fs.appendFileSync(filePath, line2 + '\n' + line3.slice(0, 20), 'utf8');
  const steps2 = tailer.readSteps(filePath);
  assert.equal(steps2.length, 3, 'Should parse complete appended line and buffer partial trailing line');

  fs.appendFileSync(filePath, line3.slice(20) + '\n', 'utf8');
  const steps3 = tailer.readSteps(filePath);
  assert.equal(steps3.length, 4, 'Should complete partial line on next append');
  const m3 = computeSessionMetrics(steps3, { conversationId: 'tail-test', transcriptPath: filePath });
  assert.equal(m3.currentContext.totalTokens, 10600);

  // Truncate/replace file cleanly
  writeJsonl(filePath, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-04T15:10:00Z', content: 'fresh' },
  ]);
  const stepsReset = tailer.readSteps(filePath);
  assert.equal(stepsReset.length, 1, 'Truncated file should reset cached steps cleanly');
  assert.equal(stepsReset[0].content, 'fresh');

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// 4. analyzer.mjs: /compact detection
// ---------------------------------------------------------------------------
test('analyzer.mjs: /compact detection resets active breakdown while preserving cumulative totals', async () => {
  const { computeSessionMetrics } = await import(path.join(ROOT, 'src/analyzer.mjs'));

  const steps = [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-04T15:00:00Z', content: 'Start big task' },
    {
      step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-04T15:00:01Z',
      model: 'gemini-4-neon-high', input_tokens: 15000, cache_read_tokens: 0, output_tokens: 300,
      tool_calls: [{ name: 'read_file', args: { Path: '/repo/huge.ts' } }],
    },
    { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: '2026-12-04T15:00:02Z', content: 'x'.repeat(200000) },
    {
      step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-04T15:00:05Z',
      model: 'gemini-4-neon-high', input_tokens: 85000, cache_read_tokens: 15000, output_tokens: 500,
      tool_calls: [],
    },
    // User runs /compact -> context drops from ~100,500 down to 22,000!
    { step_index: 4, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-04T15:01:00Z', content: '/compact' },
    {
      step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-04T15:01:05Z',
      model: 'gemini-4-neon-high', input_tokens: 22000, cache_read_tokens: 0, output_tokens: 250,
      tool_calls: [],
    },
  ];

  const metrics = computeSessionMetrics(steps, { conversationId: 'compact-test', transcriptPath: '/tmp/c.jsonl' });
  assert.equal(metrics.currentContext.totalTokens, 22000);
  assert.equal(getBreakdownSum(metrics), 22000, 'Post-compaction breakdown sum must equal 22000 exactly');

  assert.ok(Array.isArray(metrics.compactions) && metrics.compactions.length === 1, 'Expected 1 compaction event');
  const comp = metrics.compactions[0];
  assert.ok(comp.beforeTokens >= 100000);
  assert.equal(comp.afterTokens, 22000);
  assert.ok(comp.savedTokens > 70000);
  assert.ok(comp.savedPercent > 70);

  // Pre-compaction file_read offender should NOT remain in active topOffenders
  assert.equal(metrics.topOffenders.some((o) => o.filePath === '/repo/huge.ts'), false, 'Pre-compaction offenders should be cleared');

  // Cumulative totals MUST include all 3 turns
  assert.equal(metrics.totals.turnCount, 3);
  assert.equal(metrics.totals.inputTokens, 15000 + 85000 + 22000);
  assert.equal(metrics.totals.cacheReadTokens, 15000);
  assert.equal(metrics.totals.outputTokens, 300 + 500 + 250);
});

// ---------------------------------------------------------------------------
// 5. quota_tracker.mjs
// ---------------------------------------------------------------------------
test('quota_tracker.mjs: 7-decimal delta, per-session accumulation, burn rate/runway, and reset detection', async () => {
  const { QuotaTracker } = await import(path.join(ROOT, 'src/quota_tracker.mjs'));
  const tmpDir = makeTempDir();

  // Seed history directly or via mocked Date.now to verify exact math over >=1 min intervals
  const realNow = Date.now;
  let fakeNow = Date.parse('2026-12-04T15:00:00Z');
  Date.now = () => fakeNow;

  try {
    const tracker = new QuotaTracker({ dataDir: tmpDir });

    // Snapshot 1: t=15:00:00, remaining = 0.9860435, conv-A
    const s1 = tracker.recordAndSummarize({
      userStatus: makeMockUserStatus({ geminiRemaining: 0.9860435, geminiReset: '2026-12-04T20:00:00Z' }),
      activeConversationId: 'conv-A',
      activeModelId: 'gemini-4-neon-high',
    });
    assert.equal(s1.available, true);
    assert.ok(s1.activePoolId);

    // Snapshot 2: t=15:06:00 (6 min later), remaining = 0.9852435 -> exact -0.08% delta!
    fakeNow = Date.parse('2026-12-04T15:06:00Z');
    const s2 = tracker.recordAndSummarize({
      userStatus: makeMockUserStatus({ geminiRemaining: 0.9852435, geminiReset: '2026-12-04T20:00:00Z' }),
      activeConversationId: 'conv-A',
      activeModelId: 'gemini-4-neon-high',
    });
    const p2 = s2.pools.find((p) => p.poolId === s2.activePoolId);
    assert.ok(p2, 'Active pool must exist');
    assert.equal(p2.windowType, '5h');
    assert.equal(p2.windowLabel, '5 小时额度');
    assert.equal(p2.usedPercent, 1.48);
    assert.equal(p2.windowStartTime, '2026-12-04T15:00:00.000Z');
    assert.equal(p2.windowElapsedPercent, 2);
    assert.ok(Math.abs(p2.lastStepDeltaPercent - (-0.08)) < 1e-4, `Expected -0.08%, got ${p2.lastStepDeltaPercent}`);
    assert.ok(Math.abs(p2.sessionDeltaPercent - (-0.08)) < 1e-4, `Expected sessionDelta -0.08%, got ${p2.sessionDeltaPercent}`);
    // Burn rate: 0.08% over 0.1 hour = 0.8%/hr
    assert.ok(Math.abs(p2.burnRatePerHourPercent - 0.8) < 0.05, `Expected ~0.8%/hr burn rate, got ${p2.burnRatePerHourPercent}`);
    assert.equal(p2.willExhaustBeforeReset, false);
    assert.ok(p2.estimatedRunwayMinutes > 600);

    // Snapshot 3: t=15:12:00, conv-B uses 0.50% (should NOT add to conv-A sessionDeltaPercent)
    fakeNow = Date.parse('2026-12-04T15:12:00Z');
    tracker.recordAndSummarize({
      userStatus: makeMockUserStatus({ geminiRemaining: 0.9802435, geminiReset: '2026-12-04T20:00:00Z' }),
      activeConversationId: 'conv-B',
      activeModelId: 'gemini-4-neon-high',
    });

    // Snapshot 4: t=15:18:00, conv-A uses another 0.12% -> conv-A sessionDelta should be -0.20%
    fakeNow = Date.parse('2026-12-04T15:18:00Z');
    const s4 = tracker.recordAndSummarize({
      userStatus: makeMockUserStatus({ geminiRemaining: 0.9790435, geminiReset: '2026-12-04T20:00:00Z' }),
      activeConversationId: 'conv-A',
      activeModelId: 'gemini-4-neon-high',
    });
    const p4 = s4.pools.find((p) => p.poolId === s4.activePoolId);
    assert.ok(Math.abs(p4.lastStepDeltaPercent - (-0.12)) < 1e-4, `Expected lastStep -0.12%, got ${p4.lastStepDeltaPercent}`);
    assert.ok(Math.abs(p4.sessionDeltaPercent - (-0.20)) < 1e-4, `Expected conv-A sessionDelta -0.20%, got ${p4.sessionDeltaPercent}`);

    // Snapshot 5: Reset event! remaining jumps to 1.0 & resetTime advances
    fakeNow = Date.parse('2026-12-04T20:05:00Z');
    const s5 = tracker.recordAndSummarize({
      userStatus: makeMockUserStatus({ geminiRemaining: 1.0, geminiReset: '2026-12-05T01:05:00Z' }),
      activeConversationId: 'conv-A',
      activeModelId: 'gemini-4-neon-high',
    });
    const p5 = s5.pools.find((p) => p.poolId === s5.activePoolId);
    assert.equal(p5.remainingPercent, 100);
    assert.equal(p5.sessionDeltaPercent, 0, 'Session delta should reset after quota window reset');
    assert.ok(fs.existsSync(path.join(tmpDir, 'quota_history.jsonl')), 'quota_history.jsonl should be persisted');
  } finally {
    Date.now = realNow;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5b. quota_tracker.mjs: Dual-bucket (5h + weekly) 7-decimal delta tracking & fallback
// ---------------------------------------------------------------------------
test('quota_tracker.mjs: dual-bucket (gemini-5h + gemini-weekly) independent 7-decimal deltas & null fallback', async () => {
  const { QuotaTracker } = await import(path.join(ROOT, 'src/quota_tracker.mjs'));
  const tmpDir = makeTempDir();
  const realNow = Date.now;
  let fakeNow = Date.parse('2026-12-04T15:00:00Z');
  Date.now = () => fakeNow;

  try {
    const tracker = new QuotaTracker({ dataDir: tmpDir });
    const us = makeMockUserStatus();

    // T=0: baseline
    const r1 = tracker.recordAndSummarize({
      userStatus: us,
      quotaSummary: makeMockQuotaSummary({
        gemini5hRemaining: 0.9500000,
        geminiWeeklyRemaining: 0.9100000,
      }),
      activeConversationId: 'dual-conv-1',
      activeModelId: 'gemini-4-neon-high',
    });
    assert.equal(r1.available, true);
    assert.equal(r1.activeGroupId, 'gemini');
    assert.ok(r1.activeGroup?.fiveHour && r1.activeGroup?.weekly);

    // T=+6m: 5h drops by 0.08% (0.9500000 -> 0.9492000), weekly drops by 0.02% (0.9100000 -> 0.9098000)
    fakeNow = Date.parse('2026-12-04T15:06:00Z');
    const r2 = tracker.recordAndSummarize({
      userStatus: us,
      quotaSummary: makeMockQuotaSummary({
        gemini5hRemaining: 0.9492000,
        geminiWeeklyRemaining: 0.9098000,
      }),
      activeConversationId: 'dual-conv-1',
      activeModelId: 'gemini-4-neon-high',
    });
    const g2 = r2.groups.find((g) => g.groupId === 'gemini');
    assert.ok(g2 && g2.isActiveGroup);
    assert.ok(Math.abs(g2.fiveHour.lastStepDeltaPercent - (-0.08)) < 1e-4, `Expected 5h delta -0.08%, got ${g2.fiveHour.lastStepDeltaPercent}`);
    assert.ok(Math.abs(g2.fiveHour.sessionDeltaPercent - (-0.08)) < 1e-4);
    assert.ok(Math.abs(g2.weekly.lastStepDeltaPercent - (-0.02)) < 1e-4, `Expected weekly delta -0.02%, got ${g2.weekly.lastStepDeltaPercent}`);
    assert.ok(Math.abs(g2.weekly.sessionDeltaPercent - (-0.02)) < 1e-4);

    // Verify history stores per-bucketId entries
    const latestHist = r2.history[r2.history.length - 1];
    assert.ok(latestHist.pools['gemini-5h'] && latestHist.pools['gemini-weekly'], 'History must store gemini-5h and gemini-weekly bucketIds');
    assert.ok(latestHist.pools['3p-5h'] && latestHist.pools['3p-weekly'], 'History must store 3p-5h and 3p-weekly bucketIds');

    // Fallback when quotaSummary is null
    const fallbackDir = makeTempDir();
    try {
      const trackerFallback = new QuotaTracker({ dataDir: fallbackDir });
      const fb = trackerFallback.recordAndSummarize({
        userStatus: us,
        quotaSummary: null,
        activeConversationId: 'dual-conv-1',
        activeModelId: 'gemini-4-neon-high',
      });
      assert.equal(fb.available, true);
      assert.ok(Array.isArray(fb.groups) && fb.groups.length === 2, 'Null quotaSummary should still populate groups[] via fallback');
      assert.ok(Array.isArray(fb.pools) && fb.pools.length === 2, 'Null quotaSummary should still populate pools[]');
    } finally {
      fs.rmSync(fallbackDir, { recursive: true, force: true });
    }
  } finally {
    Date.now = realNow;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 6. hooks/context_guard.mjs
// ---------------------------------------------------------------------------
test('hooks/context_guard.mjs: zero-token contract, high context & low quota alerts, idempotency', async () => {
  const tmpDir = makeTempDir();
  const pluginDataDir = path.join(tmpDir, 'plugin-data');
  fs.mkdirSync(pluginDataDir, { recursive: true });

  const transcriptPath = path.join(tmpDir, 'transcript_full.jsonl');
  // 80% of 200k legacy Claude = 160,000 tokens -> triggers warn (>=75%)
  writeJsonl(transcriptPath, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-04T15:00:00Z', content: 'big prompt' },
    {
      step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-04T15:00:05Z',
      model: 'claude-4-opus', input_tokens: 160000, cache_read_tokens: 0, output_tokens: 300, tool_calls: [],
    },
  ]);

  const hookScript = path.join(ROOT, 'hooks/context_guard.mjs');

  async function runHook(payload, extraEnv = {}) {
    const child = execFile(process.execPath, [hookScript], {
      env: {
        ...process.env,
        PLUGIN_DATA: pluginDataDir,
        ANTIGRAVITY_LS_ADDRESS: '',
        ANTIGRAVITY_CSRF_TOKEN: '',
        ...extraEnv,
      },
      timeout: 5000,
    });
    child.stdin.end(JSON.stringify(payload));
    const stdout = await new Promise((resolve, reject) => {
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => (out += d));
      child.stderr.on('data', (d) => (err += d));
      child.on('error', reject);
      child.on('close', (code) => {
        if (code !== 0) reject(new Error(`Hook exited ${code}: ${err}`));
        else resolve(out.trim());
      });
    });
    return JSON.parse(stdout);
  }

  // First run at 80% -> MUST fire zero-token alert
  const res1 = await runHook({ conversationId: 'hook-conv-1', transcriptPath, modelName: 'claude-4-opus' });
  assert.ok(Array.isArray(res1.injectSteps) && res1.injectSteps.length >= 1, `Expected injectSteps, got ${JSON.stringify(res1)}`);
  const step1 = res1.injectSteps[0].systemMessage;
  assert.equal(step1.systemMessage, '', 'Zero-token contract violated: systemMessage MUST be empty string ""');
  assert.ok(typeof step1.metadata?.user_markdown === 'string' && step1.metadata.user_markdown.length > 0, 'Expected non-empty metadata.user_markdown');

  // Second run at SAME 80% level -> MUST return {} (idempotent, no spam)
  const res2 = await runHook({ conversationId: 'hook-conv-1', transcriptPath, modelName: 'claude-4-opus' });
  assert.deepEqual(res2, {}, 'Second run at same level must be idempotent and return {}');

  // Low quota test via mock LS server (Gemini pool at 15% <= 20% warn)
  const hookFuture5hReset = new Date(Date.now() + 4 * 3600 * 1000).toISOString();
  const mockLs = await startMockLsServer(makeMockUserStatus({ geminiRemaining: 0.15, geminiReset: hookFuture5hReset }));
  try {
    const lowCtxTranscript = path.join(tmpDir, 'low_ctx.jsonl');
    writeJsonl(lowCtxTranscript, [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-04T15:00:00Z', content: 'hi' },
      {
        step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-04T15:00:02Z',
        model: 'gemini-4-neon-high', input_tokens: 12000, cache_read_tokens: 0, output_tokens: 100, tool_calls: [],
      },
    ]);
    const qRes1 = await runHook(
      { conversationId: 'hook-conv-quota', transcriptPath: lowCtxTranscript, modelName: 'gemini-4-neon-high' },
      { ANTIGRAVITY_LS_ADDRESS: mockLs.address, ANTIGRAVITY_CSRF_TOKEN: 'test-token' },
    );
    assert.ok(Array.isArray(qRes1.injectSteps) && qRes1.injectSteps.length >= 1, `Expected low-quota alert, got ${JSON.stringify(qRes1)}`);
    assert.equal(qRes1.injectSteps[0].systemMessage.systemMessage, '');
    const quotaMd = qRes1.injectSteps[0].systemMessage.metadata?.user_markdown || '';
    assert.ok(quotaMd.length > 0);
    assert.ok(quotaMd.includes('5 小时额度'), `Expected low-quota alert markdown to mention '5 小时额度', got: ${quotaMd}`);

    // Idempotent on second run at 15%
    const qRes2 = await runHook(
      { conversationId: 'hook-conv-quota', transcriptPath: lowCtxTranscript, modelName: 'gemini-4-neon-high' },
      { ANTIGRAVITY_LS_ADDRESS: mockLs.address, ANTIGRAVITY_CSRF_TOKEN: 'test-token' },
    );
    assert.deepEqual(qRes2, {}, 'Second run at same quota level must return {}');

    // Dual-bucket hook test: 5h warn (15%) AND independent weekly warn (12%) via RetrieveUserQuotaSummary
    let dualSummary = makeMockQuotaSummary({
      gemini5hRemaining: 0.15,
      gemini5hReset: hookFuture5hReset,
      geminiWeeklyRemaining: 0.85,
    });
    const dualMockLs = await startMockLsServer(
      makeMockUserStatus({ geminiRemaining: 0.15, geminiReset: hookFuture5hReset }),
      () => dualSummary,
    );
    try {
      const dualRes1 = await runHook(
        { conversationId: 'hook-conv-dual', transcriptPath: lowCtxTranscript, modelName: 'gemini-4-neon-high' },
        { ANTIGRAVITY_LS_ADDRESS: dualMockLs.address, ANTIGRAVITY_CSRF_TOKEN: 'test-token' },
      );
      assert.ok(dualRes1.injectSteps?.length >= 1, 'Expected 5h low-quota alert');
      assert.equal(dualRes1.injectSteps[0].systemMessage.systemMessage, '');
      assert.ok(dualRes1.injectSteps[0].systemMessage.metadata.user_markdown.includes('5 小时额度'));

      // Same 5h (15%) & weekly (85%) -> idempotent {}
      const dualRes2 = await runHook(
        { conversationId: 'hook-conv-dual', transcriptPath: lowCtxTranscript, modelName: 'gemini-4-neon-high' },
        { ANTIGRAVITY_LS_ADDRESS: dualMockLs.address, ANTIGRAVITY_CSRF_TOKEN: 'test-token' },
      );
      assert.deepEqual(dualRes2, {}, 'Duplicate 5h alert must return {}');

      // Now weekly drops to 12% while 5h stays 15% -> MUST fire independent weekly alert!
      dualSummary = makeMockQuotaSummary({
        gemini5hRemaining: 0.15,
        gemini5hReset: hookFuture5hReset,
        geminiWeeklyRemaining: 0.12,
      });
      const dualRes3 = await runHook(
        { conversationId: 'hook-conv-dual', transcriptPath: lowCtxTranscript, modelName: 'gemini-4-neon-high' },
        { ANTIGRAVITY_LS_ADDRESS: dualMockLs.address, ANTIGRAVITY_CSRF_TOKEN: 'test-token' },
      );
      assert.ok(dualRes3.injectSteps?.length >= 1, 'Expected independent weekly low-quota alert');
      assert.equal(dualRes3.injectSteps[0].systemMessage.systemMessage, '');
      assert.ok(dualRes3.injectSteps[0].systemMessage.metadata.user_markdown.includes('每周额度'), 'Expected weekly alert to mention 每周额度');

      // Second run at same weekly (12%) -> idempotent {}
      const dualRes4 = await runHook(
        { conversationId: 'hook-conv-dual', transcriptPath: lowCtxTranscript, modelName: 'gemini-4-neon-high' },
        { ANTIGRAVITY_LS_ADDRESS: dualMockLs.address, ANTIGRAVITY_CSRF_TOKEN: 'test-token' },
      );
      assert.deepEqual(dualRes4, {}, 'Duplicate weekly alert must return {}');
    } finally {
      await dualMockLs.close();
    }

    // Auto-reset after /compact drops context below 60% & 150k, then re-alerts when rising again
    const compactTranscript = path.join(tmpDir, 'compact_hook.jsonl');
    writeJsonl(compactTranscript, [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-04T15:00:00Z', content: 'hi' },
      {
        step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-04T15:00:02Z',
        model: 'claude-4-opus', input_tokens: 40000, cache_read_tokens: 0, output_tokens: 100, tool_calls: [],
      },
    ]);
    const resetRes = await runHook({ conversationId: 'hook-conv-1', transcriptPath: compactTranscript, modelName: 'claude-4-opus' });
    assert.deepEqual(resetRes, {}, 'Post-compact low context should return {} and reset state');
    const reAlertRes = await runHook({ conversationId: 'hook-conv-1', transcriptPath, modelName: 'claude-4-opus' });
    assert.ok(Array.isArray(reAlertRes.injectSteps) && reAlertRes.injectSteps.length >= 1, 'Should re-alert after state reset when context rises again');

    // Malformed stdin still exits 0 and returns {}
    const malformedChild = execFile(process.execPath, [hookScript], {
      env: { ...process.env, PLUGIN_DATA: pluginDataDir, ANTIGRAVITY_LS_ADDRESS: '', ANTIGRAVITY_CSRF_TOKEN: '' },
      timeout: 5000,
    });
    malformedChild.stdin.end('{not valid json');
    const malformedOut = await new Promise((resolve, reject) => {
      let out = '';
      malformedChild.stdout.on('data', (d) => (out += d));
      malformedChild.on('error', reject);
      malformedChild.on('close', (code) => {
        if (code !== 0) reject(new Error(`Malformed stdin exited ${code}`));
        else resolve(out.trim());
      });
    });
    assert.deepEqual(JSON.parse(malformedOut), {}, 'Malformed stdin must exit 0 with {}');
  } finally {
    await mockLs.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 7. global_scanner.mjs
// ---------------------------------------------------------------------------
test('global_scanner.mjs: multi-surface aggregation, mtime caching, rolling5h/today/daily7d', async () => {
  const { scanGlobalUsage } = await import(path.join(ROOT, 'src/global_scanner.mjs'));
  const tmpDir = makeTempDir();
  const desktopDir = path.join(tmpDir, 'antigravity');
  const cliDir = path.join(tmpDir, 'antigravity-cli');
  const nowIso = new Date().toISOString();

  writeJsonl(path.join(desktopDir, 'brain', 'sess-desktop-1', '.system_generated', 'logs', 'transcript.jsonl'), [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: nowIso, content: 'hello' },
    {
      step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: nowIso,
      model: 'gemini-4-neon-high', input_tokens: 10000, cache_read_tokens: 20000, output_tokens: 500, tool_calls: [],
    },
  ]);
  writeJsonl(path.join(cliDir, 'brain', 'sess-cli-1', '.system_generated', 'logs', 'transcript.jsonl'), [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: nowIso, content: 'cli task' },
    {
      step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: nowIso,
      model: 'claude-opus-5-5-high', input_tokens: 5000, cache_read_tokens: 5000, output_tokens: 200, tool_calls: [],
    },
  ]);

  try {
    const cache = new Map();
    const res1 = scanGlobalUsage({ appDataDirs: [desktopDir, cliDir], cache });
    assert.equal(res1.rolling5h.sessions, 2);
    assert.equal(res1.rolling5h.grandTotalTokens, 10000 + 20000 + 500 + 5000 + 5000 + 200);
    assert.ok(res1.rolling5h.byFamily?.gemini && res1.rolling5h.byFamily?.claude, 'Expected rolling5h.byFamily breakdown for gemini and claude');
    assert.equal(res1.rolling5h.byFamily.gemini.grandTotalTokens, 30500);
    assert.equal(res1.rolling5h.byFamily.claude.grandTotalTokens, 10200);
    assert.equal(res1.today.sessions, 2);
    assert.equal(res1.daily7d.length, 7);
    assert.equal(res1.topSessions.length, 2);
    assert.ok(cache.size >= 2, 'Expected mtime cache to be populated');

    const res2 = scanGlobalUsage({ appDataDirs: [desktopDir, cliDir], cache });
    assert.equal(res2.rolling5h.grandTotalTokens, res1.rolling5h.grandTotalTokens);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 8. Plugin manifests & schema contract
// ---------------------------------------------------------------------------
test('manifests: plugin.json allowed keys, hooks.json, and sidecar.json contract', () => {
  const pluginJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugin.json'), 'utf8'));
  const allowedKeys = new Set(['name', 'displayName', 'version', 'description', 'logo', 'suggestedPrompts']);
  for (const key of Object.keys(pluginJson)) {
    assert.ok(allowedKeys.has(key), `Unexpected top-level key in plugin.json: ${key}`);
  }
  assert.equal(pluginJson.name, 'agy-pulse');
  assert.equal(pluginJson.logo, 'assets/logo.png');
  assert.ok(fs.existsSync(path.join(ROOT, pluginJson.logo)), 'plugin.json logo file must exist');

  const hooksJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'hooks.json'), 'utf8'));
  assert.ok(hooksJson['agy-pulse-guard']?.PostInvocation?.length === 1);
  assert.equal(hooksJson['agy-pulse-guard'].PostInvocation[0].command, 'node ./hooks/context_guard.mjs');

  const sidecarJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'sidecars/pulse/sidecar.json'), 'utf8'));
  assert.equal(sidecarJson.has_web_ui, true);
  assert.equal(sidecarJson.ui_config.views[0].entrypoint, 'SIDECAR_UI_ENTRYPOINT_AUX_PANE');
});

// ---------------------------------------------------------------------------
// 7. bin/agy-pulse.mjs
// ---------------------------------------------------------------------------
test('bin/agy-pulse.mjs: --json and pretty output succeed with valid schema and NO dollar costs', async () => {
  const tmpDir = makeTempDir();
  const appDataDir = path.join(tmpDir, 'antigravity');
  const convId = '11111111-2222-3333-4444-555555555555';
  const txPath = path.join(appDataDir, 'brain', convId, '.system_generated', 'logs', 'transcript_full.jsonl');
  const compactTxPath = path.join(appDataDir, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
  const lines = [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: new Date().toISOString(), content: 'Analyze repo' },
    {
      step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: new Date().toISOString(),
      model: 'gemini-4-neon-high', input_tokens: 18000, cache_read_tokens: 12000, output_tokens: 450, tool_calls: [],
    },
  ];
  writeJsonl(txPath, lines);
  writeJsonl(compactTxPath, lines);

  const future5hReset = new Date(Date.now() + 4 * 3600 * 1000).toISOString();
  const futureWeeklyReset = new Date(Date.now() + 6 * 86400 * 1000).toISOString();
  const mockLs = await startMockLsServer(
    makeMockUserStatus({ geminiReset: future5hReset, claudeReset: future5hReset }),
    makeMockQuotaSummary({ gemini5hReset: future5hReset, geminiWeeklyReset: futureWeeklyReset }),
  );
  const cliPath = path.join(ROOT, 'bin/agy-pulse.mjs');
  const env = {
    ...process.env,
    HOME: tmpDir,
    ANTIGRAVITY_SIDECAR_APP_DATA_DIR: appDataDir,
    ANTIGRAVITY_LS_ADDRESS: mockLs.address,
    ANTIGRAVITY_CSRF_TOKEN: 'test-token',
  };

  try {
    const { stdout: jsonOut } = await execFileAsync(process.execPath, [cliPath, '--json', '--session', convId], { env, timeout: 10000 });
    const parsed = JSON.parse(jsonOut);
    assert.ok(parsed && typeof parsed === 'object', 'CLI --json must return valid JSON object');
    assert.ok(Array.isArray(parsed.quota?.groups) && parsed.quota.groups.length === 2, 'CLI --json must include quota.groups');
    assert.equal(parsed.quota.groups[0].fiveHour?.windowLabel, '5 小时额度');
    assert.equal(parsed.quota.groups[0].weekly?.windowLabel, '每周额度');
    assert.equal(/\$\s*\d+(\.\d+)?/.test(jsonOut), false, 'CLI --json must NOT contain dollar cost strings');

    const { stdout: prettyOut } = await execFileAsync(process.execPath, [cliPath, '--no-color', '--session', convId], { env, timeout: 10000 });
    assert.ok(prettyOut.length > 20, 'CLI pretty mode must produce readable output');
    assert.ok(prettyOut.includes('5 小时额度'), 'CLI pretty output must explicitly show 5 小时额度');
    assert.ok(prettyOut.includes('每周额度'), 'CLI pretty output must explicitly show 每周额度');
    assert.ok(prettyOut.includes('已用'), 'CLI pretty output must show used percentage');
    assert.equal(/\$\s*\d+(\.\d+)?/.test(prettyOut), false, 'CLI pretty output must NOT contain dollar cost strings');
  } finally {
    await mockLs.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
