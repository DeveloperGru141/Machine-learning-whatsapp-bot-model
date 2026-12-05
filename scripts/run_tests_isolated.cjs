const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const repoRoot = path.resolve(__dirname, '..');
const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-bot-test-run-'));
const scripts = [
  'test_new_features.cjs',
  'test_boss_relay.mjs',
  'test_group_admin.mjs',
  'test_anti_hallucination.cjs',
  'test_new_helper_features.cjs',
  'scripts/test_websearch_image_harness.cjs',
  'scripts/test_document_reader.cjs',
  'scripts/test_course_materials.cjs',
  'scripts/test_study_checkins.cjs',
  'scripts/test_pdf_creation.cjs',
  'scripts/test_tool_integrity.cjs',
  'scripts/test_all_harness_tools.cjs',
  'scripts/test_reliability_simulations.cjs',
  'scripts/test_plugin_simulations.cjs',
];

fs.writeFileSync(path.join(testRoot, '.env'), [
  'GROQ_API_KEY=test-key-1,test-key-2,test-key-3',
  'BOT_OWNERS=08108574293,2348108574293,102409552584830@lid',
  `DATABASE_PATH=${path.join(testRoot, 'bot.sqlite')}`,
  `SESSIONS_DIR=${path.join(testRoot, 'sessions')}`,
  'TURSO_DATABASE_URL=',
  'TURSO_AUTH_TOKEN=',
  'FIRECRAWL_API_KEY=',
  'RENDER_API_KEY=',
  'RENDER_SERVICE_ID=',
  'HF_TOKEN=',
  'HUGGINGFACE_API_KEY=',
].join('\n'));

try {
  for (const script of scripts) {
    console.log(`\n=== Running ${script} in isolated test storage ===`);
    const result = spawnSync(process.execPath, [path.join(repoRoot, script)], {
      cwd: testRoot,
      env: { ...process.env, NODE_ENV: 'test' },
      stdio: 'inherit',
    });
    if (result.error) throw result.error;
    if (result.status !== 0) {
      process.exitCode = result.status || 1;
      break;
    }
  }
} finally {
  fs.rmSync(testRoot, { recursive: true, force: true });
}
