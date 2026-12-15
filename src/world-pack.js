/* =========================================================================
 * world-pack.js — 无限战区数据包：校验 / 归一化 / 备用生成器（v0.43.0）
 *
 * 同一份代码浏览器与 server.js 共用（UMD 风格导出）：
 *   · normalizePack(raw) 把 Pollinations 返回的任意 JSON 收口成安全、定长的数据包；
 *   · isRich(pack) 判断内容量是否达到「一次喂饱」的最低标准；
 *   · fallbackPack(ctx) 按种子确定性生成一大片备用战区（限流/断网/解析失败时兜底）。
 * 约定：所有坐标是 0~1000 归一化整数；世界坐标换算由客户端 WorldGen 负责。
 * ========================================================================= */
(function(root){
  "use strict";

  const THEMES = ["desert","ruins","camp","ice","swamp","volcano","tech","void","hive","sanctum"];
  const PROP_KINDS = ["container","truck","barrier","crate","pipe","rock","bush","scrap","shelf","table","machine","sandbag","locker","tree"];
  const CONTAINER_KINDS = ["weapon","medical","armor","random","locked"];
  const ENEMY_CLASSES = ["pmc","scav"];
  const ENEMY_ARCHS = ["", "sniper","medic","shieldbearer","wraith","broodmother"];
  const DECOR_TYPES = ["grass","rock","oil","stain","crack","blood"];

  const REGION_NAMES = [
    "锈蚀堤岸","雾锁林场","塌陷矿道","断桥哨站","荒废车站","沙埋货场","冷库废墟","旧灯塔岬",
    "裂谷集落","废土泵站","松脂营地","潮汐滩涂","地下管廊","边境粮仓","焚风窑场","孤峰观测站",
  ];
  const THEME_NAMES = {
    desert:"荒漠戈壁", ruins:"城市废墟", camp:"临时营地", ice:"冰封雪原", swamp:"沼泽湿地",
    volcano:"火山焦土", tech:"科技园区", void:"空洞试验区", hive:"蜂巢聚落", sanctum:"圣所旧址",
  };
  const LANDMARK_WORDS = ["旧瞭望塔","塌陷天桥","信号塔","废弃加油站","地下入口","货运站台","变电所","蓄水池","货柜坟场","旧收费站","林间木屋","雷达阵地","水泥窑","抽水站","断壁钟楼"];
  const LORE_LINES = [
    "守夜人留下的地图被撕去一角，下一条路通向更深处的信号源。",
    "无线电里重复着同一段坐标，似乎有人在下一片区域等待补给。",
    "地面上的履带印还很新，车队往前面去了，没有回来。",
    "墙上的喷漆写着「别回头」，箭头指向下一处高地。",
    "潮水退去后露出一条旧路，尽头有灯光在闪。",
    "遗留的日志提到一座被雪掩埋的中继站，那里还有电。",
  ];

  function clampInt(v, lo, hi, def){
    const n = Math.round(Number(v));
    if(!Number.isFinite(n)) return def;
    return Math.max(lo, Math.min(hi, n));
  }
  function cleanStr(s, max){
    if(typeof s !== "string") s = (s === null || s === undefined) ? "" : String(s);
    s = s.replace(/[<>]/g, "").replace(/\s+/g, " ").trim();
    return s.slice(0, max || 40);
  }
  function arr(v){ return Array.isArray(v) ? v : []; }
  function oneOf(v, list, def){ return list.indexOf(v) >= 0 ? v : def; }

  function normalizePack(raw){
    if(typeof raw === "string"){
      try{ raw = JSON.parse(raw); }catch(e){ return null; }
    }
    if(!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const pack = {
      name: cleanStr(raw.name, 24) || REGION_NAMES[0],
      theme: oneOf(cleanStr(raw.theme, 16), THEMES, "ruins"),
      summary: cleanStr(raw.summary, 80),
      lore: cleanStr(raw.lore, 160),
      nextHint: cleanStr(raw.nextHint, 60),
      landmarks: [], buildings: [], roads: [], props: [], containers: [], enemies: [], decor: [],
    };
    for(const it of arr(raw.landmarks).slice(0, 12)){
      let name = "", x = NaN, y = NaN;
      if(Array.isArray(it)){ name = it[0]; x = it[1]; y = it[2]; }
      else if(it && typeof it === "object"){ name = it.name; x = it.x; y = it.y; }
      name = cleanStr(name, 20);
      if(!name) continue;
      pack.landmarks.push([name, clampInt(x, 20, 980, 500), clampInt(y, 20, 980, 500)]);
    }
    for(const it of arr(raw.buildings).slice(0, 24)){
      const a = Array.isArray(it) ? it : (it && typeof it === "object" ? [it.x, it.y, it.w, it.h] : null);
      if(!a) continue;
      const x = clampInt(a[0], 20, 900, 100), y = clampInt(a[1], 20, 900, 100);
      const w = clampInt(a[2], 50, 220, 120), h = clampInt(a[3], 50, 220, 120);
      pack.buildings.push([x, y, Math.min(w, 980 - x), Math.min(h, 980 - y)]);
    }
    for(const it of arr(raw.roads).slice(0, 12)){
      const a = Array.isArray(it) ? it : (it && typeof it === "object" ? [it.x, it.y, it.w, it.h] : null);
      if(!a) continue;
      const x = clampInt(a[0], 0, 960, 0), y = clampInt(a[1], 0, 960, 0);
      const w = clampInt(a[2], 24, 1000, 120), h = clampInt(a[3], 24, 1000, 120);
      pack.roads.push([x, y, Math.min(w, 1000 - x), Math.min(h, 1000 - y)]);
    }
    for(const it of arr(raw.props).slice(0, 140)){
      const a = Array.isArray(it) ? it : (it && typeof it === "object" ? [it.x, it.y, it.kind] : null);
      if(!a) continue;
      const k = oneOf(cleanStr(a[2], 16), PROP_KINDS, "crate");
      pack.props.push([clampInt(a[0], 20, 980, 500), clampInt(a[1], 20, 980, 500), k]);
    }
    for(const it of arr(raw.containers).slice(0, 100)){
      const a = Array.isArray(it) ? it : (it && typeof it === "object" ? [it.x, it.y, it.tier, it.kind] : null);
      if(!a) continue;
      const kind = oneOf(cleanStr(a[3], 16), CONTAINER_KINDS, "random");
      pack.containers.push([clampInt(a[0], 20, 980, 500), clampInt(a[1], 20, 980, 500), clampInt(a[2], 1, 3, 1), kind]);
    }
    let archHeavy = 0;
    for(const it of arr(raw.enemies).slice(0, 90)){
      const a = Array.isArray(it) ? it : (it && typeof it === "object" ? [it.x, it.y, it.cls, it.arch, it.elite] : null);
      if(!a) continue;
      const cls = oneOf(cleanStr(a[2], 8), ENEMY_CLASSES, "scav");
      let arch = oneOf(cleanStr(a[3], 16), ENEMY_ARCHS, "");
      if(arch === "wraith" || arch === "broodmother"){
        if(archHeavy >= 2) arch = "";
        else if(arch) archHeavy++;
      }
      const elite = (Number(a[4]) === 1 || a[4] === true || a[4] === "1") ? 1 : 0;
      pack.enemies.push([clampInt(a[0], 20, 980, 500), clampInt(a[1], 20, 980, 500), cls, arch, elite]);
    }
    for(const it of arr(raw.decor).slice(0, 60)){
      const a = Array.isArray(it) ? it : (it && typeof it === "object" ? [it.x, it.y, it.type] : null);
      if(!a) continue;
      pack.decor.push([clampInt(a[0], 20, 980, 500), clampInt(a[1], 20, 980, 500), oneOf(cleanStr(a[2], 12), DECOR_TYPES, "grass")]);
    }
    return pack;
  }

  function counts(pack){
    return {
      landmarks: pack.landmarks.length, buildings: pack.buildings.length, roads: pack.roads.length,
      props: pack.props.length, containers: pack.containers.length, enemies: pack.enemies.length,
      decor: pack.decor.length,
    };
  }
  function isRich(pack){
    if(!pack) return false;
    const c = counts(pack);
    return c.buildings >= 4 && c.containers >= 10 && c.enemies >= 10 && c.props >= 20;
  }

  /* 字符串哈希 → 32 位种子 */
  function hashSeed(str){
    let h = 2166136261 >>> 0;
    str = String(str || "");
    for(let i=0;i<str.length;i++){ h ^= str.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
    return h >>> 0;
  }
  function mulberry32(a){
    return function(){
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  function ri(rnd, a, b){ return a + Math.floor(rnd() * (b - a + 1)); }
  function pick(rnd, list){ return list[Math.floor(rnd() * list.length) % list.length]; }

  /* 按种子确定性生成一大片备用战区（不依赖网络）。内容量对齐提示词的目标数。 */
  function fallbackPack(ctx){
    ctx = ctx || {};
    const seedStr = (ctx.seed || ctx.sessionId || "world") + "|" + (ctx.direction || "north") + "|" + (ctx.seq || 0);
    const seed = hashSeed(seedStr);
    const rnd = mulberry32(seed);
    const hist = Array.isArray(ctx.history) ? ctx.history : [];
    const usedNames = {}; const usedThemes = {};
    for(const h of hist){ usedNames[h.name] = 1; usedThemes[h.theme] = (usedThemes[h.theme] || 0) + 1; }
    const historyText = hist.length ? (hist[hist.length - 1].lore || hist[hist.length - 1].nextHint || "") : "";

    let name = pick(rnd, REGION_NAMES);
    for(let k=0;k<8 && (usedNames[name] || name === pick(rnd, REGION_NAMES) && usedNames[name]); k++) name = pick(rnd, REGION_NAMES);
    let nameTry = 0;
    while(usedNames[name] && nameTry < 12){ name = pick(rnd, REGION_NAMES) + "·" + ["东","西","南","北","外","深"][nameTry % 6]; nameTry++; }
    const theme = pick(rnd, THEMES.filter(t => !usedThemes[t]) .length ? THEMES.filter(t => !usedThemes[t]) : THEMES);
    const dirLabel = ({north:"北",south:"南",east:"东",west:"西"})[ctx.direction] || "未知方向";

    const pack = {
      name: name,
      theme: theme,
      summary: "沿" + dirLabel + "侧延伸的" + THEME_NAMES[theme] + "，建筑与补给点密集。",
      lore: (historyText ? "顺着上一片区域的线索继续向前：" : LORE_LINES[seed % LORE_LINES.length]),
      nextHint: "下一片可沿" + dirLabel + "继续深入" + THEME_NAMES[pick(rnd, THEMES)],
      landmarks: [], buildings: [], roads: [], props: [], containers: [], enemies: [], decor: [],
    };
    /* 地标 10 个 */
    for(let i=0;i<10;i++){
      pack.landmarks.push([LANDMARK_WORDS[(i + seed) % LANDMARK_WORDS.length] + "·" + (i+1), ri(rnd, 120, 880), ri(rnd, 120, 880)]);
    }
    /* 建筑 16 个：按 4x4 网格抖动，保证铺满全图且不重叠 */
    for(let gy=0; gy<4; gy++){
      for(let gx=0; gx<4; gx++){
        const w = ri(rnd, 90, 170), h = ri(rnd, 90, 170);
        const colW = 220, x = 40 + gx * 240 + ri(rnd, 0, Math.max(1, 240 - w - 10));
        const y = 40 + gy * 240 + ri(rnd, 0, Math.max(1, 240 - h - 10));
        pack.buildings.push([Math.min(x, 980 - w), Math.min(y, 980 - h), w, h]);
      }
    }
    /* 道路 8 条：3 横 + 3 纵 + 2 条斜向段（用正交矩形近似） */
    for(let i=0;i<3;i++){ const y = 160 + i * 280 + ri(rnd, -30, 30); pack.roads.push([0, Math.max(0,y), 1000, ri(rnd, 42, 64)]); }
    for(let i=0;i<3;i++){ const x = 160 + i * 280 + ri(rnd, -30, 30); pack.roads.push([Math.max(0,x), 0, ri(rnd, 42, 64), 1000]); }
    pack.roads.push([40, ri(rnd, 300, 460), 920, 40]);
    pack.roads.push([ri(rnd, 300, 460), 40, 40, 920]);

    /* 道具 90 个 */
    for(let i=0;i<90;i++){
      const k = pick(rnd, PROP_KINDS);
      const nearB = pack.buildings[i % pack.buildings.length];
      let x, y;
      if(i % 3 === 0){ x = nearB[0] + ri(rnd, -30, nearB[2] + 30); y = nearB[1] + ri(rnd, -30, nearB[3] + 30); }
      else { x = ri(rnd, 40, 960); y = ri(rnd, 40, 960); }
      pack.props.push([clampInt(x, 20, 980, 500), clampInt(y, 20, 980, 500), k]);
    }
    /* 箱子 60 个：七成靠建筑，三成野外 */
    for(let i=0;i<60;i++){
      let x, y;
      if(i % 10 < 7){
        const b = pack.buildings[i % pack.buildings.length];
        x = b[0] + ri(rnd, 12, Math.max(13, b[2] - 12));
        y = b[1] + ri(rnd, 12, Math.max(13, b[3] - 12));
      } else { x = ri(rnd, 40, 960); y = ri(rnd, 40, 960); }
      const kind = pick(rnd, CONTAINER_KINDS);
      pack.containers.push([clampInt(x, 20, 980, 500), clampInt(y, 20, 980, 500), ri(rnd, 1, 3), kind]);
    }
    /* 敌人 55 个：避开进入侧边缘（按方向），其余均匀分布 */
    const dir = ctx.direction || "north";
    for(let i=0;i<55;i++){
      let x = ri(rnd, 60, 940), y = ri(rnd, 60, 940);
      if(dir === "north") y = ri(rnd, 160, 940);
      else if(dir === "south") y = ri(rnd, 60, 840);
      else if(dir === "east") x = ri(rnd, 160, 940);
      else if(dir === "west") x = ri(rnd, 60, 840);
      const cls = rnd() < 0.58 ? "pmc" : "scav";
      let arch = "";
      if(rnd() < 0.12) arch = pick(rnd, ["sniper","medic","shieldbearer"]);
      else if(rnd() < 0.025) arch = pick(rnd, ["wraith","broodmother"]);
      const elite = (cls === "pmc" && rnd() < 0.08) ? 1 : 0;
      pack.enemies.push([x, y, cls, arch, elite]);
    }
    /* 装饰 30 个 */
    for(let i=0;i<30;i++){
      pack.decor.push([ri(rnd, 30, 970), ri(rnd, 30, 970), pick(rnd, DECOR_TYPES)]);
    }
    return normalizePack(pack) || pack;
  }

  function summaryOf(pack, meta){
    meta = meta || {};
    const c = counts(pack);
    return {
      seq: meta.seq || 0, at: meta.at || 0, direction: meta.direction || "",
      name: pack.name, theme: pack.theme, summary: pack.summary, lore: pack.lore,
      nextHint: pack.nextHint, landmarks: pack.landmarks.map(l=>l[0]).slice(0, 8),
      counts: c, source: meta.source || "", seed: meta.seed || "",
    };
  }

  const api = { normalizePack, fallbackPack, isRich, counts, summaryOf, hashSeed, THEMES, PROP_KINDS,
    CONTAINER_KINDS, ENEMY_ARCHS, DECOR_TYPES };
  if(typeof module !== "undefined" && module.exports) module.exports = api;
  if(root) root.WorldPack = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
