/* =========================================================================
 * world-gen.js — 无限战区：客户端触发 / Pollinations 调用 / 结果落地（v0.43.0）
 *
 * 流程：
 *   1. Raid._start 完成基础地图后 → onRaidStart() 立即按玩家朝向调用 expand()
 *   2. 玩家靠近当前世界边界时 → tick() 自动向该方向再生成一片新战区
 *   3. expand() 优先 POST 同源 /api/world/expand（server.js：拼世界记忆 →
 *      调 Pollinations → 落盘 record → 返回新地图包与下一条种子链）；
 *      静态 Pages 没有服务时退化为直连 Pollinations + localStorage 记忆；
 *      两者都失败时用 WorldPack.fallbackPack 本地保底，游戏不中断。
 *   4. applyPack() 把归一化坐标(0~1000)映射进新战区矩形，写入
 *      walls/roomRects/roads/props/containers/ops/decals，扩展世界边界并重建导航网格。
 *
 * 说明：联机时只由房主触发（客户端等房主同步；本轮尚未做新战区实体的逐项网络同步）。
 * ========================================================================= */
const WorldGen = {
  SECTOR_SIZE: 6400,
  _sessionId: "",
  _lastNetErr: "",

  init(R){
    R.world = {
      minX:0, minY:0, maxX:RAID_MAP_W, maxY:RAID_MAP_H,
      expansions:0, busy:false, lastAt:0, dirAt:{}, tickT:0,
      sectors:[], history:[], seed:"", seq:0, lastSource:"", lastErr:"",
    };
    R.map = R.map || {}; R.map.w = RAID_MAP_W; R.map.h = RAID_MAP_H;
    R.map.minX = 0; R.map.minY = 0; R.map.maxX = RAID_MAP_W; R.map.maxY = RAID_MAP_H;
  },

  bounds(R){
    const w = R && R.world;
    return w ? { minX:w.minX, minY:w.minY, maxX:w.maxX, maxY:w.maxY }
             : { minX:0, minY:0, maxX:RAID_MAP_W, maxY:RAID_MAP_H };
  },

  _sid(){
    if(!this._sessionId){
      this._sessionId = "w" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    }
    return this._sessionId;
  },

  dirFromAngle(a){
    const c = Math.cos(a||0), s = Math.sin(a||0);
    if(Math.abs(s) >= Math.abs(c)) return s < 0 ? "north" : "south";
    return c < 0 ? "west" : "east";
  },
  dirLabel(d){ return ({ north:"北", south:"南", east:"东", west:"西" })[d] || d; },

  _toast(R, game, msg){
    try{ if(game && game.toast) game.toast(msg); }catch(e){ /* 忽略 */ }
  },

  /* v0.43.1：后端已部署到 WorkBuddy 云服务（分享链接需带 sharecode） */
  BACKEND_URL: "https://borderops-backend.app.workbuddy.host",
  BACKEND_CODE: "VDNUBCPHHH",
  _apiBase(){
    try{
      if(typeof window !== "undefined" && window.BORDER_WORLD_API !== undefined)
        return String(window.BORDER_WORLD_API).replace(/\/$/, "");
      if(typeof location !== "undefined"){
        const h = location.hostname || "";
        if(/(^|\.)workbuddy\.host$/.test(h) || h === "127.0.0.1" || h === "localhost") return "";
      }
    }catch(e){ /* 忽略 */ }
    return this.BACKEND_URL;
  },
  _shareCode(){
    try{
      if(typeof window !== "undefined" && window.BORDER_WORLD_SHARECODE !== undefined)
        return String(window.BORDER_WORLD_SHARECODE);
      if(typeof location !== "undefined" && /[?&]sharecode=/.test(location.search || "")){
        const m = /[?&]sharecode=([^&]+)/.exec(location.search);
        if(m) return decodeURIComponent(m[1]);
      }
    }catch(e){ /* 忽略 */ }
    return this.BACKEND_CODE;
  },

  async _api(path, opts){
    opts = opts || {};
    const ctrl = (typeof AbortController !== "undefined") ? new AbortController() : null;
    const timer = ctrl ? setTimeout(()=>ctrl.abort(), opts.timeout || 22000) : 0;
    try{
      const base = this._apiBase();
      let url = base + path;
      const code = this._shareCode();
      if(code) url += (path.indexOf("?") >= 0 ? "&" : "?") + "sharecode=" + encodeURIComponent(code);
      const res = await fetch(url, {
        method: opts.method || "GET",
        headers: { "Content-Type": "application/json" },
        body: opts.body,
        signal: ctrl ? ctrl.signal : undefined,
      });
      const text = await res.text();
      let j = null;
      try{ j = JSON.parse(text); }catch(e){ /* 非 JSON（Pages 404 HTML 等） */ }
      if(!res.ok || !j || j.ok === false) throw new Error((j && j.msg) || ("HTTP " + res.status));
      return j;
    } finally { if(timer) clearTimeout(timer); }
  },

  _localState(){
    try{
      if(typeof Store !== "undefined" && Store.getJSON){
        const s = Store.getJSON("borderops_world_v1", null, v => v && typeof v === "object" && !Array.isArray(v));
        if(s) return s;
      }
    }catch(e){ /* 忽略 */ }
    return { seed:"", seq:0, updated:0, totals:{ expansions:0, enemies:0, containers:0, props:0, buildings:0, landmarks:0 }, history:[] };
  },
  _saveLocalState(st){
    try{ if(typeof Store !== "undefined" && Store.setJSON) Store.setJSON("borderops_world_v1", st); }
    catch(e){ /* 忽略 */ }
  },

  /* 直接问 Pollinations（静态托管无服务端时使用；免费 legacy 端点，浏览器跨域可用性不保证） */
  async _direct(payload, R){
    if(typeof fetch !== "function") throw new Error("no fetch");
    const st = this._localState();
    const seq = (st.seq || 0) + 1;
    const prevSeed = st.seed || payload.sessionId || "genesis";
    const hist = Array.isArray(st.history) ? st.history : [];
    const last = hist.length ? hist[hist.length - 1] : {};
    const ctx = { seed:prevSeed, seq, direction:payload.direction, sessionId:payload.sessionId,
      history:hist.slice(-10), totals:st.totals || {}, nextHint:last.nextHint || "" };
    const messages = WorldPrompt.buildWorldMessages(ctx);
    const seedNum = WorldPack.hashSeed(prevSeed + "|" + seq + "|" + payload.direction) & 0x7fffffff;
    const body = { model:"openai-fast", messages };
    const ctrl = (typeof AbortController !== "undefined") ? new AbortController() : null;
    const timer = ctrl ? setTimeout(()=>ctrl.abort(), 9500) : 0;
    let j;
    try{
      const res = await fetch("https://text.pollinations.ai/openai", {
        method:"POST", headers:{ "Content-Type":"application/json", "Accept":"application/json" }, body:JSON.stringify(body),
        signal: ctrl ? ctrl.signal : undefined,
      });
      if(!res.ok) throw new Error("pollinations http " + res.status);
      j = await res.json();
    } finally { if(timer) clearTimeout(timer); }
    const txt = (j && j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content)
      || (j && j.choices && j.choices[0] && j.choices[0].text) || j;
    let raw = txt;
    if(typeof raw === "string"){
      let s = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "");
      try{ raw = JSON.parse(s); }catch(e){
        const a = s.indexOf("{"), b = s.lastIndexOf("}");
        if(a >= 0 && b > a) raw = JSON.parse(s.slice(a, b + 1));
      }
    }
    const pack = WorldPack.normalizePack(raw);
    if(!pack || !WorldPack.isRich(pack)) throw new Error("模型返回内容不足或格式不合法");
    if(!pack.lore && last.nextHint) pack.lore = last.nextHint;
    const digest = WorldPack.hashSeed(JSON.stringify(pack) + "|" + seq).toString(16);
    const nextSeed = WorldPack.hashSeed(prevSeed + "|" + digest + "|" + seq + "|" + payload.direction).toString(16);
    const counts = WorldPack.counts(pack);
    st.seed = nextSeed; st.seq = seq; st.updated = Date.now();
    st.totals = st.totals || { expansions:0, enemies:0, containers:0, props:0, buildings:0, landmarks:0 };
    st.totals.expansions = (st.totals.expansions || 0) + 1;
    for(const k of ["enemies","containers","props","buildings","landmarks"]) st.totals[k] = (st.totals[k] || 0) + (counts[k] || 0);
    st.history = hist.concat([{ seq, at:Date.now(), direction:payload.direction, name:pack.name, theme:pack.theme,
      summary:pack.summary, lore:pack.lore, nextHint:pack.nextHint,
      landmarks:pack.landmarks.map(l => l[0]).slice(0, 8), counts, source:"pollinations-direct", seed:nextSeed }]).slice(-40);
    this._saveLocalState(st);
    return { pack, state:st, source:"pollinations-direct" };
  },

  async _generate(payload, R){
    /* ① 同源 server.js：生成 + 落盘 + 世界记忆全在服务器 */
    try{
      const r = await this._api("/api/world/expand", { method:"POST", body:JSON.stringify(payload), timeout:22000 });
      if(r && r.pack) return { pack:r.pack, state:r.state || null, source:r.source || "server" };
    }catch(e){ this._lastNetErr = String(e && e.message || e).slice(0, 160); }
    /* ② 静态托管：浏览器直连 Pollinations + localStorage 链式记忆 */
    try{
      if(typeof fetch === "function") return await this._direct(payload, R);
    }catch(e){ this._lastNetErr = String(e && e.message || e).slice(0, 160); }
    return { pack:null, state:null, source:"local-fallback" };
  },

  async expand(R, dir, game, opts){
    opts = opts || {};
    if(!R.world) this.init(R);
    const W = R.world;
    if(W.busy) return null;
    W.busy = true;
    W.dirAt[dir] = Date.now();
    const b = this.bounds(R), S = this.SECTOR_SIZE;
    let area;
    if(dir === "north")      area = { x:b.minX,      y:b.minY - S, w:b.maxX - b.minX, h:S };
    else if(dir === "south") area = { x:b.minX,      y:b.maxY,     w:b.maxX - b.minX, h:S };
    else if(dir === "west")  area = { x:b.minX - S,  y:b.minY,     w:S, h:b.maxY - b.minY };
    else                     area = { x:b.maxX,      y:b.minY,     w:S, h:b.maxY - b.minY };
    const payload = { sessionId:this._sid(), direction:dir, area,
      anchor:{ x:(R.player && R.player.x) || 0, y:(R.player && R.player.y) || 0 },
      explored:W.expansions || 0, seedHint:W.seed || "" };
    if(!opts.silent) this._toast(R, game, "正在调用 AI 生成" + this.dirLabel(dir) + "侧新战区…");
    try{
      const res = await this._generate(payload, R);
      let pack = res && res.pack ? WorldPack.normalizePack(res.pack) : null;
      let source = (res && res.source) || "unknown";
      if(!pack || !WorldPack.isRich(pack)){
        const stRes = (res && res.state) || null;
        pack = WorldPack.fallbackPack({ seed:(stRes && stRes.seed) || W.seed || payload.sessionId,
          seq:(stRes && stRes.seq) || (W.seq || 0) + 1, direction:dir, history:W.history || [] });
        if(source === "unknown") source = "local-fallback";
      }
      if(res && res.state){
        W.seed = res.state.seed || W.seed;
        W.seq = res.state.seq || W.seq;
        if(Array.isArray(res.state.history)) W.history = res.state.history.slice(-12);
      }
      W.lastSource = source;
      const info = this.applyPack(R, pack, area, dir, game);
      W.lastAt = Date.now(); W.lastErr = "";
      this._toast(R, game, "新战区「" + pack.name + "」已接入：" + info.enemies + " 敌人 / " +
        info.containers + " 箱子 / " + info.props + " 地物 / " + info.extracts + " 撤离点 / " + info.shops +
        " 商店 / " + info.gadgets + " 设施 / " + info.bosses + " Boss" + (source.indexOf("pollinations") >= 0 ? "（AI）" : "（备用生成）"));
      if(R._feed) R._feed("探索", "新战区「" + pack.name + "」——" + (pack.summary || ""), "AI 生成", false, "info");
      return pack;
    }catch(err){
      W.lastErr = String(err && err.message || err).slice(0, 160);
      try{
        const pack = WorldPack.fallbackPack({ seed:W.seed || payload.sessionId, seq:(W.seq || 0) + 1,
          direction:dir, history:W.history || [] });
        this.applyPack(R, pack, area, dir, game);
        W.lastSource = "local-fallback"; W.lastAt = Date.now();
        this._toast(R, game, "AI 生成失败，已接入备用战区「" + pack.name + "」");
        return pack;
      }catch(e2){ W.lastErr = String(e2 && e2.message || e2).slice(0, 160); return null; }
    } finally { W.busy = false; }
  },

  /* 进入战区（海关流域）后：立刻按玩家朝向请求第一片扩展战区 */
  onRaidStart(R, game){
    if(R.online && typeof Net !== "undefined" && !Net.isHost) return;   // 联机只由房主生成
    if(!R.world) this.init(R);
    const dir = this.dirFromAngle(R.player ? R.player.angle : -Math.PI / 2);
    const run = ()=>{ try{ this.expand(R, dir, game, { initial:true }); }catch(e){ /* 静默 */ } };
    if(typeof setTimeout === "function") setTimeout(run, 350); else Promise.resolve().then(run);
  },

  /* 每帧轻量检测：靠近当前世界任意边界时，向那个方向生成新战区（12s 冷却） */
  tick(R, dt, game){
    const W = R && R.world;
    if(!W || W.busy || !R.active) return;
    if(R.online && typeof Net !== "undefined" && !Net.isHost) return;
    W.tickT = (W.tickT || 0) + (dt || 0);
    if(W.tickT < 0.5) return;
    W.tickT = 0;
    const p = R.player;
    if(!p || !p.alive) return;
    const b = this.bounds(R), MARGIN = 1100;
    let dir = null;
    if(p.y - b.minY < MARGIN) dir = "north";
    else if(b.maxY - p.y < MARGIN) dir = "south";
    else if(p.x - b.minX < MARGIN) dir = "west";
    else if(b.maxX - p.x < MARGIN) dir = "east";
    if(!dir) return;
    const now = Date.now();
    if(now - (W.lastAt || 0) < 8000) return;
    if((W.dirAt[dir] || 0) > now - 15000) return;
    this.expand(R, dir, game, { initial:false });
  },

  /* 把归一化数据包映射到新战区矩形并接入 Raid 的全部实体数组 */
  applyPack(R, pack, area, dir, game){
    pack = (typeof WorldPack !== "undefined") ? WorldPack.normalizePack(pack) : pack;
    if(!pack || !R) return { enemies:0, containers:0, props:0, buildings:0 };
    if(!R.world) this.init(R);
    const W = R.world;
    const padX = area.w * 0.05, padY = area.h * 0.05;
    const innerW = Math.max(1, area.w - padX * 2), innerH = Math.max(1, area.h - padY * 2);
    const X = v => area.x + padX + (M.clamp(Number(v) || 0, 0, 1000) / 1000) * innerW;
    const Y = v => area.y + padY + (M.clamp(Number(v) || 0, 0, 1000) / 1000) * innerH;
    /* v0.45.0：北/南侧新战区是 13000×6400 的整条横带，东/西侧是 6400×9600。
       原先整条只铺一份「6400 级别」内容 → 密度被摊薄，看着空旷。
       现在按每 6400px 一个子区重复填充（横带 2 份，纵带 2 份），相邻子区镜像避免机械重复。 */
    const tilesX = area.w > this.SECTOR_SIZE * 1.25 ? 2 : 1;
    const tilesY = area.h > this.SECTOR_SIZE * 1.25 ? 2 : 1;
    const tn = (v, i, n, flip) => {
      const q = M.clamp(Number(v) || 0, 0, 1000) / 1000;
      return M.clamp((i + (flip ? 1 - q : q)) / n * 1000, 0, 1000);
    };
    const ts = (v, n) => M.clamp((Number(v) || 0) / n, 1, 1000);
    const tiled = { landmarks:[], buildings:[], roads:[], props:[], containers:[], enemies:[], decor:[],
                  extracts:[], shops:[], gadgets:[] };
    for(let ty=0; ty<tilesY; ty++){
      for(let tx=0; tx<tilesX; tx++){
        const fx = (tx + ty) % 2 === 1, fy = ty % 2 === 1;
        const pt = (a)=>[tn(a[0],tx,tilesX,fx), tn(a[1],ty,tilesY,fy)].concat(a.slice(2));
        tiled.landmarks.push(...pack.landmarks.map(pt));
        tiled.buildings.push(...pack.buildings.map(a=>[tn(a[0],tx,tilesX,fx),tn(a[1],ty,tilesY,fy),ts(a[2],tilesX),ts(a[3],tilesY),a[4]]));
        tiled.roads.push(...pack.roads.map(a=>[tn(a[0],tx,tilesX,fx),tn(a[1],ty,tilesY,fy),ts(a[2],tilesX),ts(a[3],tilesY)]));
        tiled.props.push(...pack.props.map(pt));
        tiled.containers.push(...pack.containers.map(pt));
        tiled.enemies.push(...pack.enemies.map(pt));
        tiled.decor.push(...pack.decor.map(pt));
        tiled.extracts.push(...pack.extracts.map(a=>[tn(a[0],tx,tilesX,fx),tn(a[1],ty,tilesY,fy),
          ts(a[2],tilesX),ts(a[3],tilesY),a[4]]));
        tiled.shops.push(...pack.shops.map(pt));
        tiled.gadgets.push(...pack.gadgets.map(pt));
      }
    }
    const src = tiled;
    const p = R.player;
    const nearPlayer = (x, y, d) => !!(p && Math.hypot(x - p.x, y - p.y) < d);
    /* 局内商店 / 交互设施的落点：限制在本片战区内，避开墙、箱子、撤离区与已有摊位 */
    const freeSpot = (cx, cy, r) => {
      const cl = v => M.clamp(v, area.x + 90, area.x + area.w - 90);
      const offs = [[0,0],[180,0],[-180,0],[0,180],[0,-180],[260,160],[-260,-160],[260,-160],[-260,160]];
      for(const o of offs){
        const x = cl(cx + o[0]), y = M.clamp(cy + o[1], area.y + 90, area.y + area.h - 90);
        let bad = false;
        for(const w of R.walls){
          const nx=M.clamp(x,w.x,w.x+w.w), ny=M.clamp(y,w.y,w.y+w.h);
          if((x-nx)*(x-nx)+(y-ny)*(y-ny) < (r+28)*(r+28)){ bad=true; break; }
        }
        if(bad) continue;
        for(const arr of [R.containers,R.extracts,R.shops,R.gadgets]){
          for(const it of arr){
            const ix = (typeof it.x === "number") ? it.x : 0, iy = (typeof it.y === "number") ? it.y : 0;
            const rr = (typeof it.r === "number") ? it.r : 60;
            if(M.dist(x,y,ix,iy) < rr + r + 40){ bad=true; break; }
          }
          if(bad) break;
        }
        if(!bad) return { x, y };
      }
      return { x:cl(cx), y:M.clamp(cy, area.y + 90, area.y + area.h - 90) };
    };
    R.walls = R.walls || []; R.roomRects = R.roomRects || []; R.roads = R.roads || [];
    R.props = R.props || []; R.containers = R.containers || []; R.ops = R.ops || []; R.decals = R.decals || [];
    R.extracts = R.extracts || []; R.shops = R.shops || []; R.gadgets = R.gadgets || []; R.grounds = R.grounds || [];
    R.patrolPts = R.patrolPts || [];

    /* ---- 建筑：四周围墙 + 一个门洞 + 室内地砖 + 一个保底箱子 ---- */
    let bN = 0;
    /* v0.46.1：建筑按风格给不同墙高 / 厚度 / 门数 / 室内结构，消除「一排一样高的盒子」 */
    const BLD = {
      warehouse:{ label:"仓储区", h:[118,168], t:[20,28], doors:3, decor:"courtyard" },
      tower:     { label:"瞭望塔", h:[235,310], t:[26,38], doors:2, decor:"walkway" },
      bunker:    { label:"掩体堡", h:[142,190], t:[26,38], doors:2, decor:"cell" },
      shed:      { label:"临时棚", h:[86,122],  t:[16,22], doors:2, decor:"rubble" },
      ruin:      { label:"废墟",   h:[98,176],  t:[18,30], doors:2, decor:"rubble" },
      hall:      { label:"大厅",   h:[178,245], t:[22,32], doors:3, decor:"walkway" },
    };
    const addWall = (x, y, w, h, hgt, style) => {
      if(w < 2 || h < 2) return;
      const wl = { x, y, w, h, kind:"wall", gen:true, hgt, style };
      if(style === "bunker") wl.cell = true;
      if(style === "warehouse") wl.dam = true;
      R.walls.push(wl);
    };
    R.roomDecor = R.roomDecor || [];
    for(let i=0; i<src.buildings.length; i++){
      const b = src.buildings[i];
      const bw = M.clamp((b[2] / 1000) * innerW, 130, innerW * 0.48);
      const bh = M.clamp((b[3] / 1000) * innerH, 130, innerH * 0.48);
      const bx = M.clamp(X(b[0]), area.x + 40, area.x + area.w - bw - 40);
      const by = M.clamp(Y(b[1]), area.y + 40, area.y + area.h - bh - 40);
      if(nearPlayer(bx + bw / 2, by + bh / 2, 240)) continue;
      const rid = "gen" + W.expansions + "_" + i;
      const style = (BLD[b[4]] ? b[4] : "shed");
      const def = BLD[style];
      const rv = ((typeof WorldPack !== "undefined" ? WorldPack.hashSeed(rid) : 12345) >>> 0) % 1000 / 1000;
      const hgt = Math.round(def.h[0] + rv * (def.h[1] - def.h[0]));
      const th = Math.round(M.clamp(Math.min(bw, bh) * (0.045 + def.t[0] / 1000), def.t[0], def.t[1]));
      const gap = M.clamp(Math.min(bw, bh) * (style === "tower" ? 0.17 : 0.28), 68, 138);
      R.roomRects.push({ id:rid, x:bx, y:by, w:bw, h:bh, gen:true,
        name:def.label + "·" + (i + 1), style, hgt, _shape:style });
      const doorSide = ({ north:"south", south:"north", east:"west", west:"east" })[dir] || "south";
      const opposite = ({ north:"south", south:"north", east:"west", west:"east" })[doorSide];
      /* v0.46.3：每栋建筑至少 2 个门（入口 + 对侧）；warehouse / hall 给第 3 个侧门，
         侧门朝向按房间 id 派生，保证同一种子结果稳定。 */
      const lateral = (["north","south"].indexOf(doorSide) >= 0)
        ? ((Number(String(rid).replace(/\D/g,"")) || i) % 2 ? "east" : "west")
        : ((Number(String(rid).replace(/\D/g,"")) || i) % 2 ? "south" : "north");
      const doors = def.doors >= 3 ? [doorSide, opposite, lateral] : [doorSide, opposite];
      const side = (x0, y0, len, horiz, door) => {
        if(!door){ horiz ? addWall(x0, y0, len, th, hgt, style) : addWall(x0, y0, th, len, hgt, style); return; }
        const c = (horiz ? x0 : y0) + len / 2, g0 = c - gap / 2, g1 = c + gap / 2;
        if(horiz){
          addWall(x0, y0, Math.max(1, g0 - x0), th, hgt, style);
          addWall(g1, y0, Math.max(1, x0 + len - g1), th, hgt, style);
        } else {
          addWall(x0, y0, th, Math.max(1, g0 - y0), hgt, style);
          addWall(x0, g1, th, Math.max(1, y0 + len - g1), hgt, style);
        }
      };
      side(bx, by, bw, true, doors.indexOf("north") >= 0);
      side(bx, by + bh - th, bw, true, doors.indexOf("south") >= 0);
      side(bx, by, bh, false, doors.indexOf("west") >= 0);
      side(bx + bw - th, by, bh, false, doors.indexOf("east") >= 0);
      /* 2D 室内结构差异：纯视觉 rect，不参与碰撞 */
      const d = def.decor;
      R.roomDecor.push({ room:rid, t:d, x:bx + th + 12, y:by + th + 12,
        w:Math.max(20, bw - th*2 - 24), h:Math.max(20, bh - th*2 - 24) });
      R.containers.push({ x:bx + bw * 0.5, y:by + bh * 0.55, tier:1, kind:"random",
        searched:false, drop:null, gen:true });
      bN++;
    }

    /* ---- 道路 ---- */
    for(const rd of src.roads){
      R.roads.push({ x:X(rd[0]), y:Y(rd[1]), w:Math.max(24, (rd[2] / 1000) * innerW),
        h:Math.max(24, (rd[3] / 1000) * innerH), gen:true });
    }

    /* ---- 地物（props） ---- */
    const tplOf = (k) => {
      if(k === "tree") return { kind:"tree", w:92, h:92, sight:false, decor:true, fill:"#2b4529", edge:"#16220f" };
      const list = (typeof RAID_PROPS !== "undefined" ? RAID_PROPS : []).concat(typeof RAID_INDOOR !== "undefined" ? RAID_INDOOR : []);
      const t = list.find(it => it.kind === k);
      return t ? Object.assign({}, t) : (list[0] ? Object.assign({}, list[0]) : null);
    };
    let pN = 0;
    for(const pr of src.props){
      const t = tplOf(pr[2]); if(!t) continue;
      const cx = X(pr[0]), cy = Y(pr[1]);
      const px = cx - t.w / 2, py = cy - t.h / 2;
      if(px < area.x + 8 || py < area.y + 8 || px + t.w > area.x + area.w - 8 || py + t.h > area.y + area.h - 8) continue;
      if(nearPlayer(cx, cy, 130)) continue;
      if(typeof R._pushProp === "function"){
        try{ R._pushProp(t, px, py); pN++; }catch(e){ /* 单个地物失败不影响整片 */ }
      }
    }

    /* ---- 箱子 ---- */
    let cN = 0;
    for(const c of src.containers){
      const cx = X(c[0]), cy = Y(c[1]);
      if(nearPlayer(cx, cy, 150)) continue;
      const kind = c[3], tier = c[2];
      const o = { x:cx, y:cy, tier, kind: kind === "locked" ? "random" : kind,
        searched:false, drop:null, gen:true };
      if(kind === "locked"){ o.locked = true; o.lockLv = M.clamp(tier + 1, 1, 5); }
      R.containers.push(o); cN++;
    }

    /* ---- v0.46.0：撤离点 / 商店 / 可交互设施 ---- */
    let xN = 0, sN = 0, gN = 0;
    for(let i=0; i<src.extracts.length; i++){
      const e = src.extracts[i];
      const ew = M.clamp((e[2] / 1000) * innerW, 120, innerW * 0.28);
      const eh = M.clamp((e[3] / 1000) * innerH, 90, innerH * 0.28);
      const ex = M.clamp(X(e[0]) - ew/2, area.x + 40, area.x + area.w - ew - 40);
      const ey = M.clamp(Y(e[1]) - eh/2, area.y + 40, area.y + area.h - eh - 40);
      if(nearPlayer(ex + ew/2, ey + eh/2, 360)) continue;
      R.extracts.push({ id:"gen" + W.expansions + "_ex" + i, name:e[4] || "新战区撤离线",
        x:ex, y:ey, w:ew, h:eh, need:8, cost:0, feeRate:0, closed:false,
        note:"新战区临时撤离点 · 坚守 8 秒", gen:true });
      xN++;
    }
    const SHOP_DEFS = {
      gun:{ name:"前线枪械摊", tag:"GUNS", color:"#ffb44a" },
      mat:{ name:"补给材料摊", tag:"MATERIALS", color:"#8fe07a" },
      rec:{ name:"流动回收站", tag:"RECYCLE", color:"#62c8ff" },
      black:{ name:"边境黑市", tag:"BLACK MARKET", color:"#ffd23f" },
    };
    for(let i=0; i<src.shops.length; i++){
      const sh = src.shops[i], def = SHOP_DEFS[sh[2]] || SHOP_DEFS.gun;
      const spot = freeSpot(X(sh[0]), Y(sh[1]), 70);
      const obj = Object.assign({}, def, { id:"gen" + W.expansions + "_shop" + i,
        x:spot.x, y:spot.y, r:66, kind:sh[2], gen:true });
      obj.stock = (typeof R._shopStock === "function") ? R._shopStock(obj.kind) : null;
      obj.wants = obj.stock && obj.stock.wants || null;
      R.shops.push(obj); sN++;
    }
    const GADGET_LABELS = { med:"战地急救站", ammo:"野战弹药箱", siren:"信号警报器" };
    for(let i=0; i<src.gadgets.length; i++){
      const gd = src.gadgets[i], kind = gd[2];
      const spot = freeSpot(X(gd[0]), Y(gd[1]), kind === "siren" ? 32 : 28);
      R.gadgets.push({ kind, x:spot.x, y:spot.y, r:kind === "siren" ? 24 : 22,
        label:gd[3] || GADGET_LABELS[kind] || "可交互设施", used:false, cdUntil:0, gen:true });
      gN++;
    }

    /* ---- 敌人（仅房主/单机生成） ---- */
    let eN = 0, bossN = 0;
    const canSpawn = (!R.online) || (typeof Net !== "undefined" && Net.isHost);
    if(canSpawn && typeof RaidOperator === "function"){
      const colors = ["#e06a4a","#e0b84a","#b06ae0","#4ae0a0","#e04a8a","#7a9be0","#d0d04a","#4ac0d0","#d06a6a"];
      const names = ["流浪者","拾荒客","哨兵","工头","夜行者","旧军","护林员","信号员",
        "断指","铁钉","灰鸦","独眼","老烟枪","铁皮","瘦狼","疤脸","油鬼","冷枪","mailman","夜班",
        "锈斧","沙狐","空包","老钳","碎镜","黑闸","灰隼","半瓶"];
      const tags = ["α","β","γ","δ","-07","-12","-19","·北","·南","·旧线","·新线","·外围"];
      for(let i=0; i<src.enemies.length; i++){
        const e = src.enemies[i];
        const cls = e[2] === "scav" ? "scav" : "pmc";
        const arch = e[3] || "";
        const boss = Number(e[4]) === 2;
        const elite = Number(e[4]) >= 1;
        let x = X(e[0]), y = Y(e[1]);
        if(nearPlayer(x, y, 480) && p){
          const a = Math.atan2(y - p.y, x - p.x) || 0;
          x += Math.cos(a) * 500; y += Math.sin(a) * 500;
        }
        if(x < area.x + 36 || x > area.x + area.w - 36 || y < area.y + 36 || y > area.y + area.h - 36) continue;
        if(typeof R._blockedAt === "function" && R._blockedAt(x, y, 16)){
          let ok = false;
          for(const off of [[48,0],[-48,0],[0,48],[0,-48],[64,64]]){
            if(!R._blockedAt(x + off[0], y + off[1], 16)){ x += off[0]; y += off[1]; ok = true; break; }
          }
          if(!ok) continue;
        }
        let g;
        if(cls === "scav"){
          g = (typeof raidScavGun === "function") ? raidScavGun(RNG.ri(2, 7))
            : blGunGen(6, { type:"pistol", rarity:"green" });
        } else {
          g = blGunGen(RNG.ri(boss ? 16 : 9, boss ? 20 : 16), { type:RNG.pick(["rifle","smg","shotgun","sniper"]),
            rarity: boss ? "orange" : (elite ? "purple" : "blue") });
        }
        if(!g) continue;
        g.uid = (typeof R._uid === "function") ? R._uid() : ("gw" + W.expansions + "_" + i);
        g.kind = "weapon";
        let hp = cls === "scav" ? RNG.ri(65, 95) : RNG.ri(95, 135);
        let armorTier = cls === "scav" ? RNG.ri(0, 2) : RNG.ri(2, 4);
        let helmetTier = cls === "scav" ? RNG.ri(0, 1) : RNG.ri(1, 3);
        let r = 14, speed = cls === "scav" ? RNG.fr(105, 135) : RNG.fr(120, 155);
        const sp = (arch && typeof RAID_ARCH !== "undefined") ? RAID_ARCH[arch] : null;
        if(sp){ r = sp.r; speed = sp.speed; hp = Math.round(hp * sp.hpMul / 1.8); }
        if(elite){ hp = Math.round(hp * 1.35); armorTier = Math.max(armorTier, 3); helmetTier = Math.max(helmetTier, 2); }
        if(boss){ hp = Math.round(hp * 1.9); armorTier = Math.max(armorTier, 4); helmetTier = Math.max(helmetTier, 3); }
        const arDef = armorTier ? RAID_ARMORS[armorTier] : null;
        const hlDef = helmetTier ? RAID_HELMETS[helmetTier] : null;
        const op = new RaidOperator({
          id:"gen" + W.expansions + "_e" + i, cls, arch: arch || null,
          name:(boss ? "★ 首领·" : (elite ? "★ " : "")) + RNG.pick(names) + RNG.pick(tags),
          bounty:boss,
          x, y, angle:RNG.fr(0, 6.2832), r, speed, hp,
          color: colors[(i + W.expansions) % colors.length],
          gun:g,
          armor: arDef ? arDef.maxArmor : 0, dr: arDef ? arDef.dr : 0, armorTier,
          helmetArmor: hlDef ? hlDef.maxArmor : 0, helmetDr: hlDef ? hlDef.dr : 0, helmetTier,
          smart: elite || !!arch, creds:RNG.ri(boss ? 180 : 30, boss ? 420 : 140), lootLimit:boss ? 8 : 6,
        });
        g.ammoMag = g.mag; g.ammoRes = g.reserve;
        R.ops.push(op); eN++; if(boss) bossN++;
      }
    }

    /* ---- 装饰 decals ---- */
    if(R.decals){
      for(const d of src.decor){
        const x = X(d[0]), y = Y(d[1]), t = d[2];
        if(t === "grass") R.decals.push({ t:"grass", x, y, r:14 + (x % 9) });
        else if(t === "rock") R.decals.push({ t:"rocklet", x, y, r:7 + (y % 5) });
        else if(t === "oil") R.decals.push({ t:"oil", x, y, r:24 + (x % 12), a:0.45 });
        else if(t === "stain") R.decals.push({ t:"stain", x, y, r:28 + (y % 12), a:0.32 });
        else if(t === "crack") R.decals.push({ t:"crack", x, y, w:60 + (x % 30), ang:(x % 628) / 100 });
        else if(t === "blood") R.decals.push({ t:"blood", x, y, r:18 + (x % 10), a:0.32 });
      }
    }

    /* ---- 地标加入巡逻点（AI 漫游也会覆盖新战区） ---- */
    for(const l of src.landmarks){
      R.patrolPts.push([X(l[1]), Y(l[2])]);
    }

    /* ---- 扩展世界边界并重建空间索引 ---- */
    W.minX = Math.min(W.minX, area.x); W.minY = Math.min(W.minY, area.y);
    W.maxX = Math.max(W.maxX, area.x + area.w); W.maxY = Math.max(W.maxY, area.y + area.h);
    R.map = R.map || {};
    R.map.minX = W.minX; R.map.minY = W.minY; R.map.maxX = W.maxX; R.map.maxY = W.maxY;
    R.map.w = W.maxX - W.minX; R.map.h = W.maxY - W.minY;
    R.map.x = W.minX; R.map.y = W.minY;
    W.expansions = (W.expansions || 0) + 1;
    W.sectors.push({ dir, area, name:pack.name, theme:pack.theme, summary:pack.summary,
      landmarks:pack.landmarks, worldLandmarks:pack.landmarks.map(l => [l[0], X(l[1]), Y(l[2])]),
      seq:W.seq, source:W.lastSource, counts:{ buildings:bN, enemies:eN, containers:cN, props:pN,
        extracts:xN, shops:sN, gadgets:gN, bosses:bossN } });
    if(typeof R._buildNavGrid === "function"){
      try{ R._buildNavGrid(); }catch(e){ W.lastErr = "nav:" + String(e && e.message || e).slice(0, 80); }
    }
    return { buildings:bN, enemies:eN, containers:cN, props:pN, extracts:xN, shops:sN, gadgets:gN, bosses:bossN };
  },
};
