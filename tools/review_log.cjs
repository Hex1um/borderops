#!/usr/bin/env node
/* =========================================================================
 * review_log.cjs — 审核流水工具（AGENTS.md / docs/REVIEW-PROTOCOL.md 的配套）
 *
 * 用法：
 *   node tools/review_log.cjs new 0.41.2 --title "一句话说明"
 *       跑门禁（check / verify / lint / review），把结果填进三段式骨架，
 *       追加到 docs/REVIEW-PROTOCOL.md 末尾的「审核流水」。证据自动生成，
 *       人只需要补「就地修复 / 发现但不修」。
 *
 *   node tools/review_log.cjs check
 *       校验 CHANGELOG 最新版本在审核流水里有条目、且三段齐全。
 *       给 CI / 提交前用；退出码非 0 表示不合规。
 * ========================================================================= */
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const DOC = path.join(ROOT, 'docs', 'REVIEW-PROTOCOL.md');
const CHANGELOG = path.join(ROOT, 'CHANGELOG.md');

function sh(cmd) {
  try {
    const out = execSync(cmd, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return { ok: true, out: out.trim() };
  } catch (e) {
    const out = ((e.stdout || '') + (e.stderr || '')).toString().trim();
    return { ok: false, out };
  }
}

function latestChangelogVersion() {
  const text = fs.readFileSync(CHANGELOG, 'utf8');
  const m = text.match(/^## v(\d+\.\d+\.\d+)/m);
  return m ? m[1] : null;
}

function reviewEntryExists(version) {
  const doc = fs.readFileSync(DOC, 'utf8');
  const re = new RegExp('^### v' + version.replace(/\./g, '\\.') + '\\b', 'm');
  if (!re.test(doc)) return false;
  const start = doc.search(re);
  const rest = doc.slice(start);
  const nextEntry = rest.slice(3).search(/^### v\d/m);
  const body = nextEntry === -1 ? rest : rest.slice(0, nextEntry + 3);
  return /#### # Static/.test(body) && /#### # Runtime/.test(body) && /#### # Verdict/.test(body);
}

function cmdCheck() {
  const v = latestChangelogVersion();
  if (!v) { console.error('✗ CHANGELOG 里找不到最新版本号'); process.exit(1); }
  if (!reviewEntryExists(v)) {
    console.error(`✗ v${v} 缺少审核流水条目（docs/REVIEW-PROTOCOL.md 里要有 ### v${v}，含 # Static / # Runtime / # Verdict 三段）`);
    console.error(`  修：node tools/review_log.cjs new ${v}`);
    process.exit(1);
  }
  console.log(`✓ v${v} 审核流水齐全（Static / Runtime / Verdict 三段）`);
}

function cmdNew(argv) {
  const version = argv[0];
  if (!/^\d+\.\d+\.\d+$/.test(version || '')) {
    console.error('用法：node tools/review_log.cjs new <x.y.z> [--title "说明"]');
    process.exit(1);
  }
  if (reviewEntryExists(version)) {
    console.error(`✗ v${version} 的审核流水条目已存在，未覆盖`);
    process.exit(1);
  }
  const ti = argv.indexOf('--title');
  const title = ti >= 0 ? (argv[ti + 1] || '') : '';

  console.log('[review] 跑门禁收集证据…');
  const check = sh('node check_version.js');
  const verify = sh('node verify.cjs');
  const lint = sh('npx eslint src/');
  const review = sh('node tools/review_check.cjs');

  /* 红的时候 execSync 会抛，输出在 e.stdout 里；两条流都拼上，并留一个兜底正则，
     免得「门禁失败」这种最该留证据的情况反而记录成「未取得结果」。 */
  const verifyLine = (verify.out.match(/=== RESULT:[^\n]*/) ||
                      verify.out.match(/\d+ passed[^\n]*/) ||
                      ['(未取得结果)'])[0];
  const lintLine = lint.ok ? '0 error' : (lint.out.split('\n').filter(Boolean).slice(-3).join(' / ') || '见输出');
  const reviewLine = (review.out.match(/^结论：.*$/m) || ['(未取得结论)'])[0];

  const entry = `
### v${version} — ${new Date().toISOString().slice(0, 10)}${title ? '　' + title : ''}

#### # Static（静态）
- 检查面：
- 就地修复：
- 发现但不修（需决策）：
- 判定：

#### # Runtime（运行时）
- 证据：
  - \`node check_version.js\` → ${check.ok ? '全部通过' : '未通过'}
  - \`node verify.cjs\` → ${verifyLine.replace('=== RESULT: ', '')}
  - \`npx eslint src/\` → ${lintLine}
  - \`node tools/review_check.cjs\` → ${reviewLine.replace('结论：', '')}
- 判定：${verify.ok && check.ok ? 'PASS' : 'FAIL'}

#### # Verdict（终审）
- 
`;
  fs.appendFileSync(DOC, entry, 'utf8');
  console.log(`✓ 已追加 v${version} 的审核流水骨架；请补齐「检查面 / 就地修复 / 判定」`);
  if (!check.ok || !verify.ok) {
    console.log('⚠ 门禁未全绿，条目里的判定已标 FAIL —— 修完再更新这一段');
  }
}

const [cmd, ...rest] = process.argv.slice(2);
if (cmd === 'new') cmdNew(rest);
else if (cmd === 'check') cmdCheck();
else {
  console.log('用法：');
  console.log('  node tools/review_log.cjs new <x.y.z> [--title "说明"]');
  console.log('  node tools/review_log.cjs check');
  process.exit(cmd ? 1 : 0);
}
