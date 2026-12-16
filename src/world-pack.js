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
  const SHOP_KINDS = ["gun","mat","rec","black"];
  const GADGET_KINDS = ["med","ammo","siren"];
  const BUILDING_STYLES = ["warehouse","tower","bunker","shed","ruin","hall"];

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
      extracts: [], shops: [], gadgets: [],
    };
    for(const it of arr(raw.landmarks).slice(0, 14)){
      let name = "", x = NaN, y = NaN;
      if(Array.isArray(it)){ name = it[0]; x = it[1]; y = it[2]; }
      else if(it && typeof it === "object"){ name = it.name; x = it.x; y = it.y; }
      name = cleanStr(name, 20);
      if(!name) continue;
      pack.landmarks.push([name, clampInt(x, 20, 980, 500), clampInt(y, 20, 980, 500)]);
    }
    for(const it of arr(raw.buildings).slice(0, 32)){
      const a = Array.isArray(it) ? it : (it && typeof it === "object" ? [it.x, it.y, it.w, it.h] : null);
      if(!a) continue;
      const x = clampInt(a[0], 20, 900, 100), y = clampInt(a[1], 20, 900, 100);
      const w = clampInt(a[2], 50, 220, 120), h = clampInt(a[3], 50, 220, 120);
      const style = oneOf(cleanStr(a[4], 12), BUILDING_STYLES, "shed");
      pack.buildings.push([x, y, Math.min(w, 980 - x), Math.min(h, 980 - y), style]);
    }
    for(const it of arr(raw.roads).slice(0, 14)){
      const a = Array.isArray(it) ? it : (it && typeof it === "object" ? [it.x, it.y, it.w, it.h] : null);
      if(!a) continue;
      const x = clampInt(a[0], 0, 960, 0), y = clampInt(a[1], 0, 960, 0);
      const w = clampInt(a[2], 24, 1000, 120), h = clampInt(a[3], 24, 1000, 120);
      pack.roads.push([x, y, Math.min(w, 1000 - x), Math.min(h, 1000 - y)]);
    }
    for(const it of arr(raw.props).slice(0, 190)){
      const a = Array.isArray(it) ? it : (it && typeof it === "object" ? [it.x, it.y, it.kind] : null);
      if(!a) continue;
      const k = oneOf(cleanStr(a[2], 16), PROP_KINDS, "crate");
      pack.props.push([clampInt(a[0], 20, 980, 500), clampInt(a[1], 20, 980, 500), k]);
    }
    for(const it of arr(raw.containers).slice(0, 130)){
      const a = Array.isArray(it) ? it : (it && typeof it === "object" ? [it.x, it.y, it.tier, it.kind] : null);
      if(!a) continue;
      const kind = oneOf(cleanStr(a[3], 16), CONTAINER_KINDS, "random");
      pack.containers.push([clampInt(a[0], 20, 980, 500), clampInt(a[1], 20, 980, 500), clampInt(a[2], 1, 3, 1), kind]);
    }
    let archHeavy = 0, bossN = 0;
    for(const it of arr(raw.enemies).slice(0, 105)){
      const a = Array.isArray(it) ? it : (it && typeof it === "object" ? [it.x, it.y, it.cls, it.arch, it.elite] : null);
      if(!a) continue;
      const cls = oneOf(cleanStr(a[2], 8), ENEMY_CLASSES, "scav");
      let arch = oneOf(cleanStr(a[3], 16), ENEMY_ARCHS, "");
      if(arch === "wraith" || arch === "broodmother"){
        if(archHeavy >= 2) arch = "";
        else if(arch) archHeavy++;
      }
      let elite = clampInt(a[4], 0, 2, 0);
      if(elite === 2){ if(bossN >= 2) elite = 1; else bossN++; }
      pack.enemies.push([clampInt(a[0], 20, 980, 500), clampInt(a[1], 20, 980, 500), cls, arch, elite]);
    }
    /* v0.46.0：撤离点 / 商店 / 可交互设施 */
    for(const it of arr(raw.extracts).slice(0, 6)){
      const a = Array.isArray(it) ? it : (it && typeof it === "object" ? [it.x,it.y,it.w,it.h,it.name] : null);
      if(!a) continue;
      pack.extracts.push([clampInt(a[0],40,960,500), clampInt(a[1],40,960,500),
        clampInt(a[2],80,220,130), clampInt(a[3],70,180,100), cleanStr(a[4],18)]);
    }
    for(const it of arr(raw.shops).slice(0, 5)){
      const a = Array.isArray(it) ? it : (it && typeof it === "object" ? [it.x,it.y,it.kind] : null);
      if(!a) continue;
      pack.shops.push([clampInt(a[0],40,960,500), clampInt(a[1],40,960,500), oneOf(cleanStr(a[2],8),SHOP_KINDS,"gun")]);
    }
    for(const it of arr(raw.gadgets).slice(0, 8)){
      const a = Array.isArray(it) ? it : (it && typeof it === "object" ? [it.x,it.y,it.kind,it.label] : null);
      if(!a) continue;
      pack.gadgets.push([clampInt(a[0],40,960,500), clampInt(a[1],40,960,500),
        oneOf(cleanStr(a[2],8),GADGET_KINDS,"med"), cleanStr(a[3],20)]);
    }
    for(const it of arr(raw.decor).slice(0, 70)){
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
      decor: pack.decor.length, extracts: pack.extracts.length, shops: pack.shops.length,
      gadgets: pack.gadgets.length, bosses: pack.enemies.filter(e => Number(e[4]) === 2).length,
    };
  }
  function isRich(pack){
    if(!pack) return false;
    const c = counts(pack);
    return c.buildings >= 4 && c.containers >= 10 && c.enemies >= 10 && c.props >= 20
      && c.extracts >= 1 && c.shops >= 1 && c.gadgets >= 1 && c.bosses >= 1;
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

  /* 按种子确定性生成一大片备用战区（不依赖网络）。
     v0.44.0：新战区实际是约 13000×6400 的整条横带，原先 16 建筑/90 地物/60 箱/55 敌人
     摊开后非常空旷 —— 现在加到 24 建筑 / 145 地物 / 85 箱子 / 68 敌人 / 50 装饰，
     建筑改 6×4 网格铺满整条带，地物按「建筑周边 + 野外灌丛」两类成簇摆放。 */
  function fallbackPack(ctx){
    ctx = ctx || {};
    const seedStr = (ctx.seed || ctx.sessionId || "world") + "|" + (ctx.direction || "north") + "|" + (ctx.seq || 0);
    const seed = hashSeed(seedStr);
    const rnd = mulberry32(seed);
    const hist = Array.isArray(ctx.history) ? ctx.history : [];
    const usedNames = {}, usedThemes = {};
    for(const h of hist){ usedNames[h.name] = 1; usedThemes[h.theme] = (usedThemes[h.theme] || 0) + 1; }
    const historyText = hist.length ? (hist[hist.length - 1].lore || hist[hist.length - 1].nextHint || "") : "";
    let name = pick(rnd, REGION_NAMES);
    let nameTry = 0;
    while(usedNames[name] && nameTry < 12){ name = pick(rnd, REGION_NAMES) + "·" + ["东","西","南","北","外","深"][nameTry % 6]; nameTry++; }
    const themePool = THEMES.filter(t => !usedThemes[t]);
    const theme = pick(rnd, themePool.length ? themePool : THEMES);
    const dirLabel = ({north:"北",south:"南",east:"东",west:"西"})[ctx.direction] || "未知方向";

    const pack = {
      name: name, theme: theme,
      summary: "沿" + dirLabel + "侧延伸的" + THEME_NAMES[theme] + "，建筑、补给点与巡逻队密集。",
      lore: (historyText ? "顺着上一片区域的线索继续向前：" : LORE_LINES[seed % LORE_LINES.length]) + "（" + name + "）",
      nextHint: "下一片可沿" + dirLabel + "继续深入" + THEME_NAMES[pick(rnd, THEMES)],
      landmarks: [], buildings: [], roads: [], props: [], containers: [], enemies: [], decor: [],
      extracts: [], shops: [], gadgets: [],
    };
    /* 地标 12 个 */
    for(let i=0;i<12;i++) pack.landmarks.push([LANDMARK_WORDS[(i + seed) % LANDMARK_WORDS.length] + "·" + (i+1), ri(rnd, 90, 900), ri(rnd, 90, 900)]);
    /* 建筑 24 个：6×4 网格抖动，覆盖整条横带 */
    const BSTYLE={
      warehouse:[150,220, 80,130], tower:[70,112, 70,112], bunker:[110,165, 90,145],
      shed:[58,100, 58,98], ruin:[95,170, 80,150], hall:[175,220, 130,200],
    };
    for(let gy=0; gy<4; gy++){
      for(let gx=0; gx<6; gx++){
        const style = pick(rnd, BUILDING_STYLES), rg = BSTYLE[style];
        const w = ri(rnd, rg[0], rg[1]), h = ri(rnd, rg[2], rg[3]);
        const cellW = 160, jitterX = ri(rnd, -18, 18), jitterY = ri(rnd, -16, 16);
        const x = 22 + gx*cellW + jitterX + ri(rnd, 0, Math.max(1, cellW - w - 8));
        const y = 36 + gy*235 + jitterY + ri(rnd, 0, Math.max(1, 235 - h - 10));
        pack.buildings.push([clampInt(x, 24, 978 - w, 60), clampInt(y, 24, 978 - h, 60), w, h, style]);
      }
    }
    /* 道路：4 横 5 纵，贯通整片区域 */
    for(let i=0;i<4;i++){ const y = clampInt(90 + i*265 + ri(rnd,-26,26), 0, 930, 120); pack.roads.push([0, y, 1000, ri(rnd, 40, 58)]); }
    for(let i=0;i<5;i++){ const x = clampInt(95 + i*200 + ri(rnd,-28,28), 0, 930, 120); pack.roads.push([x, 0, ri(rnd, 38, 54), 1000]); }
    pack.roads.push([30, clampInt(ri(rnd,300,460),0,930,380), 940, 34]);
    /* 地物 145 个：建筑周边 55% + 野外成簇 45% */
    const WILD = ["bush","bush","bush","tree","tree","rock","rock","scrap","pipe","barrier","sandbag","crate"];
    const NEAR = ["container","container","crate","barrel","barrier","sandbag","pipe","truck","shelf","machine","locker","table"];
    for(let i=0;i<145;i++){
      const near = i % 100 < 55;
      let x, y;
      if(near){
        const b = pack.buildings[i % pack.buildings.length];
        x = b[0] + ri(rnd, -34, b[2] + 34); y = b[1] + ri(rnd, -34, b[3] + 34);
      } else {
        const l = pack.landmarks[i % pack.landmarks.length];
        x = l[1] + ri(rnd, -90, 90); y = l[2] + ri(rnd, -90, 90);
      }
      pack.props.push([clampInt(x, 16, 984, 500), clampInt(y, 16, 984, 500), pick(rnd, near ? NEAR : WILD)]);
    }
    /* 箱子 85 个：七成在建筑内/旁，三成沿道路与地标 */
    for(let i=0;i<85;i++){
      let x, y;
      if(i % 10 < 7){
        const b = pack.buildings[i % pack.buildings.length];
        x = b[0] + ri(rnd, 10, Math.max(11, b[2] - 10)); y = b[1] + ri(rnd, 10, Math.max(11, b[3] - 10));
      } else {
        const l = pack.landmarks[(i*3) % pack.landmarks.length];
        x = l[1] + ri(rnd, -50, 50); y = l[2] + ri(rnd, -50, 50);
      }
      pack.containers.push([clampInt(x, 16, 984, 500), clampInt(y, 16, 984, 500), ri(rnd, 1, 3), pick(rnd, CONTAINER_KINDS)]);
    }
    /* 敌人 68 个：避开进入侧边缘，其余铺满建筑群/道路/地标 */
    const dir = ctx.direction || "north";
    for(let i=0;i<68;i++){
      let x = ri(rnd, 45, 955), y = ri(rnd, 45, 955);
      if(i % 3 === 0){
        const b = pack.buildings[(i*5) % pack.buildings.length];
        x = b[0] + ri(rnd, 6, Math.max(7, b[2] - 6)); y = b[1] + ri(rnd, 6, Math.max(7, b[3] - 6));
      }
      if(dir === "north") y = Math.max(y, 140);
      else if(dir === "south") y = Math.min(y, 860);
      else if(dir === "east") x = Math.max(x, 140);
      else if(dir === "west") x = Math.min(x, 860);
      const cls = rnd() < 0.58 ? "pmc" : "scav";
      let arch = "";
      if(rnd() < 0.10) arch = pick(rnd, ["sniper","medic","shieldbearer"]);
      else if(rnd() < 0.022) arch = pick(rnd, ["wraith","broodmother"]);
      let elite = (cls === "pmc" && rnd() < 0.07) ? 1 : 0;
      if(i === 6){ elite = 2; arch = "shieldbearer"; }
      else if(i === 38){ elite = 2; arch = "wraith"; }
      pack.enemies.push([clampInt(x, 20, 980, 500), clampInt(y, 20, 980, 500), cls, arch, elite]);
    }
    /* v0.46.0：撤离点 2 个 / 商店 2 个 / 可交互设施 5 个 */
    const exA = pack.landmarks[0], exB = pack.landmarks[Math.floor(pack.landmarks.length/2)];
    pack.extracts.push([exA[1], exA[2], 138, 104, "前哨撤离线"]);
    pack.extracts.push([exB[1], exB[2], 120, 96, "补给站撤离线"]);
    pack.shops.push([ri(rnd, 180, 380), ri(rnd, 260, 520), "gun"]);
    pack.shops.push([ri(rnd, 620, 860), ri(rnd, 560, 840), "mat"]);
    const gpos = [[210,700,"ammo","野战弹药箱"],[760,240,"med","战地急救站"],
                  [520,620,"siren","信号警报器"],[330,420,"med","营地医疗箱"],[880,700,"ammo","补给弹药箱"]];
    for(const q of gpos) pack.gadgets.push([q[0],q[1],q[2],q[3]]);
    /* 装饰 50 个 */
    for(let i=0;i<50;i++) pack.decor.push([ri(rnd, 24, 976), ri(rnd, 24, 976), pick(rnd, DECOR_TYPES)]);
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
