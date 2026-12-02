/* 死键探针：用与 verify.cjs 第 57 组相同的逻辑，跑一遍指定 config.js，
 * 确认「死键检测」在旧配置上确实会报警、在新配置上确实为 0。 */
const fs = require('fs');
const path = require('path');

const cfgPath = process.argv[2];
const CFG_SRC = fs.readFileSync(cfgPath, 'utf8');
const SRC = path.join(__dirname, '..', 'src');
const CODE_ALL = fs.readdirSync(SRC)
  .filter(f => f.endsWith('.js') && f !== 'config.js')
  .map(f => fs.readFileSync(path.join(SRC, f), 'utf8')).join('\n');

function deadKeysInNamespace(ns) {
  const re = new RegExp('\\n  ' + ns + ':\\s*\\{([\\s\\S]*?)\\n  \\},');
  const m = CFG_SRC.match(re);
  if (!m) return { keys: [], dead: ['NS_NOT_FOUND'] };
  const keys = [...new Set([...m[1].matchAll(/\n\s{2,6}(\w+)\s*:/g)].map(x => x[1]))];
  const dead = keys.filter(k =>
    !CODE_ALL.includes('.' + k) && !CODE_ALL.includes("'" + k + "'") && !CODE_ALL.includes('"' + k + '"'));
  return { keys, dead };
}

let total = 0;
for (const ns of ['player', 'level', 'gamble', 'gear', 'nades']) {
  const r = deadKeysInNamespace(ns);
  total += r.dead.length;
  console.log(`  ${ns.padEnd(8)} 键 ${String(r.keys.length).padStart(2)}  死键 ${r.dead.length}  ${r.dead.join('/')}`);
}
console.log('  死键合计:', total);
