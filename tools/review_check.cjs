#!/usr/bin/env node
/* =========================================================================
 * review_check.cjs — VibeGame 审核清单里「只能人判」的两条，做成可执行检查
 *
 * 规则 A：同一个有效值不许定义在多处
 *   可硬拦：跨命名空间的「同名同值」键 —— 典型复制粘贴，应提成单一来源。
 *   待确认：跨命名空间的「同名异值」键 —— 可能是不同概念（每个职业的 hp 本就不同），
 *           也可能是同一个量写岔了；列出来给人看，不拦 CI。
 *
 * 规则 B：HUD 必须相对定位
 *   我们的 HUD 是 DOM + CSS（不像 VibeGame 是 Phaser 节点），等价要求是：
 *   凡带定位属性的 HUD 选择器，必须锚定到视口（right/bottom）或用 env(safe-area-inset)，
 *   不许用 left/top 把元素钉死在某个屏幕尺寸上。
 *
 * 用法：
 *   node tools/review_check.cjs            # 只报告（人判用）
 *   node tools/review_check.cjs --strict   # 有硬违规则退出码 1（CI 用）
 * ========================================================================= */
const fs = require('fs');
const path = require('path');

const SRC = path.join(__dirname, '..', 'src');
const strict = process.argv.includes('--strict');
const rel = p => path.relative(path.join(__dirname, '..'), p).replace(/\\/g, '/');

/* --------------------------- 规则 A：重复定义 --------------------------- */
function scanDuplicateConstants() {
  const cfg = fs.readFileSync(path.join(SRC, 'config.js'), 'utf8');
  const blocks = [...cfg.matchAll(/\n  (\w+):\s*\{([\s\S]*?)\n  \},/g)];
  const byKey = new Map();

  for (const b of blocks) {
    const ns = b[1];
    for (const [, key, rawVal] of b[2].matchAll(/\n\s{2,6}(\w+)\s*:\s*([^,\n{]+)/g)) {
      const val = rawVal.trim();
      // 只关心数值型（含布尔），字符串/数组/对象各自有语义，易误报
      if (!/^-?\d+(\.\d+)?$/.test(val) && val !== 'true' && val !== 'false') continue;
      if (!byKey.has(key)) byKey.set(key, []);
      byKey.get(key).push({ ns, val });
    }
  }

  const sameValue = [];   // 硬违规：同名同值
  const diffValue = [];   // 待确认：同名异值
  for (const [key, arr] of byKey) {
    const nss = [...new Set(arr.map(a => a.ns))];
    if (nss.length < 2) continue;
    const byVal = new Map();
    for (const it of arr) {
      if (!byVal.has(it.val)) byVal.set(it.val, new Set());
      byVal.get(it.val).add(it.ns);
    }
    for (const [val, set] of byVal) {
      if (set.size > 1) sameValue.push({ key, val, ns: [...set] });
    }
    if (byVal.size > 1) diffValue.push({ key, values: [...byVal.entries()].map(([v, s]) => `${v}(${[...s].join('/')})`) });
  }
  return { sameValue, diffValue };
}

/* --------------------------- 规则 B：HUD 定位 --------------------------- */
const HUD_SELECTOR = /\.(touch-btn|hud|crosshair|minimap|raid-hud|ammo|weapon-name|hp-bar|shield-bar|killfeed|toast)/g;

function scanHudPositioning() {
  const css = fs.readFileSync(path.join(__dirname, '..', 'styles.css'), 'utf8');
  const rules = [...css.matchAll(/([^{}]+)\{([^}]*)\}/g)];
  const pinned = [];
  let anchored = 0;

  for (const [, sel, body] of rules) {
    if (!HUD_SELECTOR.test(sel)) continue;
    HUD_SELECTOR.lastIndex = 0;
    if (!/\b(left|top|right|bottom)\s*:/.test(body)) continue;
    const usesEdgeAnchor = /\b(right|bottom)\s*:/.test(body);
    const usesSafeArea = /calc\(env\(|env\(safe-area/.test(body);
    const usesPercent = /\d%/.test(body);
    if (usesEdgeAnchor || usesSafeArea || usesPercent) { anchored++; continue; }
    pinned.push({ sel: sel.trim().replace(/\s+/g, ' ').slice(0, 48), body: body.replace(/\s+/g, ' ').trim().slice(0, 80) });
  }
  return { pinned, anchored };
}

/* ------------------------------- 输出 ------------------------------- */
function main() {
const { sameValue, diffValue } = scanDuplicateConstants();
const { pinned, anchored } = scanHudPositioning();

console.log('=== 规则 A：同一个有效值不许定义在多处 ===');
if (!sameValue.length) {
  console.log('  ✓ 跨命名空间的同名同值键：0 个');
} else {
  console.log(`  ✗ 同名同值（应提成单一来源）：${sameValue.length} 个`);
  for (const d of sameValue) console.log(`    - ${d.key} = ${d.val}，出现在 ${d.ns.join(' / ')}`);
}
if (diffValue.length) {
  console.log(`  · 同名异值（需人工确认是否同一含义）：${diffValue.length} 个`);
  for (const d of diffValue.slice(0, 20)) console.log(`    - ${d.key}: ${d.values.join('  vs  ')}`);
  if (diffValue.length > 20) console.log(`    …还有 ${diffValue.length - 20} 个`);
} else {
  console.log('  · 同名异值：0 个');
}

console.log('');
console.log('=== 规则 B：HUD 必须相对定位（锚定视口 / 安全区），不许钉死像素 ===');
if (!pinned.length) {
  console.log(`  ✓ 钉死像素：0 个（锚定 ${anchored} 条）`);
} else {
  console.log(`  ✗ 疑似钉死：${pinned.length} 个（锚定 ${anchored} 条）`);
  for (const p of pinned) console.log(`    - ${p.sel}  ::  ${p.body}`);
}

const blocking = sameValue.length + pinned.length;
console.log('');
console.log(`结论：${blocking === 0 ? 'PASS（无硬违规）' : 'FAIL（' + blocking + ' 个硬违规）'}；待人工确认 ${diffValue.length} 项`);

if (strict && blocking > 0) process.exit(1);
}

/* verify 直接 require 本模块复用同一套判据，避免两份逻辑各自漂移 */
module.exports = { scanDuplicateConstants, scanHudPositioning };

if (require.main === module) main();
