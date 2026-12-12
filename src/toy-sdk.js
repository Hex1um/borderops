/* =========================================================================
 * toy-sdk.js — B 站 Toy 宿主能力适配层（v0.37.2）
 *
 * 官方文档（2026-11-17 版，2026-12-03 抓取）核对后的真实接口：
 *   toy.getUserProfile()               → { avatar, nickname, toyOpenId? }
 *   toy.getCloudStorage(keys?)         → Record<string,string>   （需登录，不弹资料确认）
 *   toy.setCloudStorage(items)         → Promise<void>           （key ≤128 / value ≤1024B / 单 Toy 128 key）
 *   toy.submitScore({board,score})     → { score }               （board 1~5，不是 0~4！）
 *   toy.getRankList({board,period,limit}) → RankItem[]
 *   toy.getMyRank({board})             → { ranked, rank, score }
 *
 * 重要：上一版是按宿主 toy-host.js 猜的 `toy.storage.*` / `toy.rank.*` 形状，
 * 与官方 SDK 不一致；本版以官方文档为准，宿主桥仅作为老环境兜底。
 *
 * 三条硬约束：
 *   ① getUserProfile 首次调用必须在用户手势里直接触发（不能先 await 别的请求）；
 *      平台弹窗文案固定，Toy 不得自建昵称/头像/登录表单（平台规则明令禁止）。
 *   ② 云存储不是内存：只在结算与页面隐藏时落盘；批量一次写入，不逐 key 循环；
 *      命中 307044 要退避重试，绝不立即重试。
 *   ③ 预览页只读：写操作一律降级为本地存档，且界面如实提示。
 * 任何一步失败都只降级，绝不影响游戏本体。
 * ========================================================================= */
const ToySdk = (function(){
  const T0 = (typeof performance!=="undefined" && performance.now) ? performance.now() : Date.now();
  const W = (typeof window!=="undefined") ? window : {};
  const META = W.__TOY_META__ || null;
  /* v0.37.3：__TOY_META__ 只由外层详情页注入，**游戏 iframe 里没有**。
     官方 SDK 自己靠父窗口 postMessage 握手拿 toyId；我们不能再只认 META，
     否则 iframe 里 inToy=false → 不注入 SDK → window.toy 永远不存在 → 按钮不出现。
     路径判定：/toy/<slug>/ 且域名是 bilibili.com / bilibilitoy.com 即为 Toy 游戏页。 */
  const PATH = (typeof location!=="undefined" && location.pathname) || "";
  const TOY_PATH = /^\/toy\/([A-Za-z0-9_-]+)(?:\/|$)/.exec(PATH);
  const HOST_IS_TOY = (typeof location!=="undefined") &&
    /(^|\.)bilibilitoy\.com$/.test(location.hostname||"") ||
    (typeof location!=="undefined" && /(^|\.)bilibili\.com$/.test(location.hostname||""));
  const toyId = (META && META.toy_id) || (W.toy && "toy") ||
                (HOST_IS_TOY && TOY_PATH && TOY_PATH[1]) || null;
  const inToy = !!toyId;
  const IS_PREVIEW = (typeof location!=="undefined" && /^\/toy\/preview(?:\/|$)/.test(location.pathname||""));
  const SDK_URL = "//s1.hdslb.com/bfs/seed/toy/app/sdk/toy-sdk.js";

  /* 云存档分片：value 上限 1024 字节，留余量按 900 字节切；
     key 上限 128 个，留余量最多 96 片（约 86KB 存档），超出只降级不截断数据。 */
  const CHUNK_BYTES = 900;
  const MAX_CHUNKS = 96;
  const KEY_META = "bo2_meta";
  const KEY_CHUNK = i => "bo2_c" + i;

  const state = {
    probed:false, write:false, read:false, surface:"none", lastErr:"",
    cloudAt:0, cloudOk:0, cloudFail:0, cloudBytes:0,
  };

  function timeout(p, ms){
    return new Promise((res, rej)=>{
      let done=false;
      const t=setTimeout(()=>{ if(!done){ done=true; rej(new Error("timeout")); } }, ms||3000);
      Promise.resolve(p).then(v=>{ if(!done){ done=true; clearTimeout(t); res(v); } },
        e=>{ if(!done){ done=true; clearTimeout(t); rej(e); } });
    });
  }

  /* ------------------------- 官方 SDK 加载 -------------------------
   * 本地/GitHub 环境不加载（inToy=false），避免外部请求污染页面；
   * Toy 页面一进入就开始加载，等玩家点「登录」时早已就绪 —— 这是
   * getUserProfile「必须在用户手势中同步调用」的前提。 */
  let sdkReady = null;
  function ensureSdk(){
    if(sdkReady) return sdkReady;
    if(!inToy || IS_PREVIEW){ sdkReady = Promise.resolve(false); return sdkReady; }
    if(W.toy && typeof W.toy.getCloudStorage==="function"){
      sdkReady = Promise.resolve(true); return sdkReady;
    }
    if(typeof document==="undefined" || !document.head){ sdkReady = Promise.resolve(false); return sdkReady; }
    sdkReady = new Promise(res=>{
      try{
        const s=document.createElement("script");
        s.src = SDK_URL + "?v=" + ((typeof CFG!=="undefined" && CFG.version) || "0");
        s.async = true;
        s.onload = ()=>{
          const ok = !!(W.toy && typeof W.toy.getCloudStorage==="function");
          /* v0.37.3：probe() 只在首次调用时缓存。页面刚加载时官方 SDK 还没到，
             若那时探测过一次就会永远记成「SDK 加载中/不可用」，云存档即使
             后来就绪也不会写。SDK 到货后必须让探测重跑一次。 */
          if(ok){ state.probed=false; probe(); }
          res(ok);
        };
        s.onerror = ()=>res(false);
        document.head.appendChild(s);
      }catch(e){ res(false); }
    });
    return sdkReady;
  }
  ensureSdk();

  function probe(){
    if(state.probed) return state;
    state.probed = true;
    if(!inToy){ state.surface="none"; return state; }
    if(W.toy && typeof W.toy.getCloudStorage==="function"){
      state.surface="toy.sdk"; state.read=true; state.write=!IS_PREVIEW;
      return state;
    }
    /* 老宿主桥兜底：只读登记，写能力不可验证时按只读处理（宁可少写，不可误报成功） */
    if(W.toyHost || W.BiliJsBridge){
      state.surface = W.toyHost ? "toyHost" : "BiliJsBridge";
      state.read = true; state.write = false;
      return state;
    }
    state.surface="SDK 加载中/不可用";
    return state;
  }

  /* 老宿主桥：只给 room 用；官方 SDK 没有共享存档的 storageId，无法迁移 */
  async function legacyCall(type, name, payload){
    const host = W.toyHost || (W.BiliJsBridge && (W.BiliJsBridge.call || W.BiliJsBridge.invoke));
    const fn = (typeof host==="function") ? host : (host && host.call);
    if(typeof fn!=="function") throw new Error("no host bridge");
    const args = Object.assign({ key:name }, payload||{});
    return await timeout(fn.call(W.toyHost||W.BiliJsBridge,
      Object.assign({ kind:type, op:name }, args)), 4000);
  }

  const isRateLimit = e => !!(e && e.type==="http_error" && e.code===307044);
  function errText(e){
    if(!e) return "";
    if(isRateLimit(e)) return "请求过于频繁（307044），已稍后重试";
    return String(e.type||"") + " " + String(e.message||e).replace(/^\[ToySDK\]\s*/, "");
  }

  function byteLen(s){
    if(typeof TextEncoder!=="undefined") return new TextEncoder().encode(s).length;
    return unescape(encodeURIComponent(s)).length;
  }

  /* 按 UTF-8 字节分片，绝不切开一个字符 */
  function chunkify(json){
    const out=[]; let cur="", n=0;
    for(const ch of json){
      const b=byteLen(ch);
      if(n+b>CHUNK_BYTES && cur){ out.push(cur); cur=""; n=0; }
      cur+=ch; n+=b;
    }
    if(cur) out.push(cur);
    return out;
  }

  /* ------------------------------ 云存档 ------------------------------ */
  let pendingJson=null, timer=0, retry=0;
  function save(json){
    if(!inToy) return false;
    pendingJson = json;
    clearTimeout(timer);
    /* v0.37.2：旧版 save() 先 debounce 再立即 flush —— 每次结算写两遍，
       白烧一倍额度。现在只排队一次，页面隐藏时再补一次兜底。 */
    timer = setTimeout(()=>{ timer=0; flush(pendingJson); }, 1800);
    return true;
  }

  async function flush(json){
    const data = (json===undefined || json===null) ? pendingJson : json;
    if(typeof data!=="string" || !data) return false;
    probe();
    if(!state.write || !(W.toy && typeof W.toy.setCloudStorage==="function")) return false;
    try{
      const parts = chunkify(data);
      if(parts.length>MAX_CHUNKS) throw new Error("存档超过 "+MAX_CHUNKS+" 片，未写入云端（本地存档不受影响）");
      const items = {};
      for(let i=0;i<parts.length;i++) items[KEY_CHUNK(i)] = parts[i];
      items[KEY_META] = JSON.stringify({ v:2, n:parts.length, len:byteLen(data), ts:Date.now() });
      /* 一次批量写入：不逐 key 循环（官方最佳实践） */
      await timeout(W.toy.setCloudStorage(items), 5000);
      if(pendingJson===data) pendingJson=null;
      retry=0; state.cloudAt=Date.now(); state.cloudOk++; state.cloudBytes=byteLen(data);
      return true;
    }catch(e){
      state.cloudFail++; state.lastErr=errText(e);
      if(isRateLimit(e) && retry<2){
        const wait=800*Math.pow(2,retry++);
        setTimeout(()=>flush(data), wait);
      }
      return false;
    }
  }

  async function loadCloud(){
    probe();
    if(!state.read || !(W.toy && typeof W.toy.getCloudStorage==="function")) return null;
    try{
      /* 一次读全部：单 Toy 最多 128 key，比先读 meta 再读分片少一次请求 */
      const all = await timeout(W.toy.getCloudStorage(), 5000);
      if(!all || typeof all!=="object") return null;
      if(typeof all[KEY_META]!=="string"){
        /* 兼容上一版若真的写过单 key 的历史存档 */
        return typeof all.borderops_stash==="string" ? all.borderops_stash : null;
      }
      const meta=JSON.parse(all[KEY_META]);
      if(!meta || !Number.isInteger(meta.n) || meta.n<1 || meta.n>MAX_CHUNKS) return null;
      const parts=[];
      for(let i=0;i<meta.n;i++){
        const p=all[KEY_CHUNK(i)];
        if(typeof p!=="string") return null;
        parts.push(p);
      }
      const json=parts.join("");
      if(meta.len && byteLen(json)!==meta.len) return null;   // 半截存档宁可不采纳
      return json;
    }catch(e){ state.lastErr=errText(e); return null; }
  }

  /* 页面隐藏/关闭时补写一次：不保证送达，所以结算时那次才是主力 */
  if(typeof document!=="undefined" && document.addEventListener && inToy){
    document.addEventListener("visibilitychange", ()=>{
      if(document.visibilityState==="hidden" && pendingJson) flush(pendingJson);
    });
    W.addEventListener && W.addEventListener("pagehide", ()=>{ if(pendingJson) flush(pendingJson); });
  }

  /* ------------------------------ B站账号 ------------------------------
   * Toy 默认就是 B站账号登录，**不做自建登录表单**（平台规则禁止第三方登录）。
   * 这里只做「资料授权 + 展示」：昵称/头像全部来自平台返回值，不落 localStorage，
   * toyOpenId 仅在内存中使用，不写埋点、不入存档。 */
  const account = {
    profile:null,
    status:"idle",          // idle | ok | guest | denied | unsupported | error
    error:"",
    available(){ return !!(inToy && W.toy && typeof W.toy.getUserProfile==="function"); },
    async ready(){ return await ensureSdk(); },
    /* ⚠️ 必须由用户点击直接调用：函数体内先同步发起 getUserProfile，不 await 任何东西 */
    login(){
      if(!this.available()){ this.status="unsupported"; this.error="当前环境不支持 B站资料授权"; return Promise.resolve(this.snapshot()); }
      let p;
      try{ p = W.toy.getUserProfile(); }
      catch(e){ this.status="error"; this.error=errText(e); return Promise.resolve(this.snapshot()); }
      return timeout(p, 5000).then(profile=>{
        if(!profile || !profile.nickname){ this.status="error"; this.error="平台未返回昵称"; return this.snapshot(); }
        this.profile={ nickname:String(profile.nickname).slice(0,32), avatar:String(profile.avatar||"") };
        if(profile.toyOpenId) this.profile.toyOpenId=String(profile.toyOpenId);
        this.status="ok"; this.error="";
        return this.snapshot();
      }).catch(e=>{
        const t=(e && e.type)||"";
        this.status = t==="not_logged_in" ? "guest"
                    : t==="user_denied" ? "denied"
                    : t==="unsupported" || IS_PREVIEW ? "unsupported" : "error";
        this.error = this.status==="guest" ? "请先在 B站 App 内登录"
                   : this.status==="denied" ? "你拒绝了资料授权，游戏仍可正常游玩"
                   : errText(e);
        return this.snapshot();
      });
    },
    logout(){ this.profile=null; this.status="idle"; this.error=""; return this.snapshot(); },  // 仅清界面，不撤销平台授权
    snapshot(){ return { status:this.status, error:this.error,
      nickname:this.profile&&this.profile.nickname||"", avatar:this.profile&&this.profile.avatar||"" }; },
  };

  /* --------------------- 云房间（仅登记与大厅，不做实时同步） ---------------------
   * 官方共享存档需要创作中心生成的 storageId，本项目没有；继续走老宿主桥，
   * 不可用时静默关闭大厅登记。逐帧状态仍走 P2P，不占云 KV 额度。 */
  const room = {
    available(){ probe(); return !!(inToy && state.read && (W.toyHost || W.BiliJsBridge)); },
    key(code){ return "room_" + String(code||"").toUpperCase().slice(0,4); },
    async put(code, obj){
      if(!this.available()) return false;
      try{
        await legacyCall("sharedStorage","set",{ key:this.key(code), value:JSON.stringify(Object.assign({},obj,{t:Date.now()})) });
        return true;
      }catch(e){ state.lastErr=errText(e); return false; }
    },
    async get(code){
      if(!this.available()) return null;
      try{
        const r=await legacyCall("sharedStorage","get",{ key:this.key(code) });
        const raw=(r && r.data && (r.data.value || r.data.data || r.data)) || null;
        return raw ? (typeof raw==="string" ? JSON.parse(raw) : raw) : null;
      }catch(e){ state.lastErr=errText(e); return null; }
    },
  };

  /* ------------------------------ 排行榜 ------------------------------
   * 官方 board 固定 1~5（上一版用 0/1 是错的，真机上会直接 invalid_param）。
   * 本项目：1=仓库卢布、2=GP 币，留 3~5 备用。
   * 分数是**绝对值**，服务端只保留历史最高；提交一次即可，失败静默。 */
  const RANK_MAX = 16777215;
  const rank = {
    RUB:1, GP:2,
    _cache:new Map(),
    available(){ return !!inToy && (!!(W.toy && typeof W.toy.getRankList==="function") || !!this._bridge()); },
    canSubmit(){ return this.available() && !IS_PREVIEW &&
      (!!(W.toy && typeof W.toy.submitScore==="function") || !!this._bridge()); },
    _bridge(){ const h=W.toyHost || (W.BiliJsBridge && (W.BiliJsBridge.call || W.BiliJsBridge.invoke));
      const fn=(typeof h==="function")?h:(h&&h.call); return typeof fn==="function" ? h : null; },
    clamp(v){
      const n=Math.floor(Number(v)||0);
      return Math.max(0, Math.min(RANK_MAX, isFinite(n)?n:0));
    },
    _req(op, payload){
      const board=payload.board;
      if(op==="submit") return { board:board, score:this.clamp(payload.score) };
      if(op==="list") return { board:board, period:"all", limit:payload.limit||20 };
      return { board:board };
    },
    async _call(op, payload){
      const req=this._req(op,payload);
      const name={ submit:"submitScore", list:"getRankList", my:"getMyRank" }[op];
      if(W.toy && typeof W.toy[name]==="function") return await timeout(W.toy[name](req), 5000);
      const host=this._bridge();
      if(host){
        const fn=(typeof host==="function")?host:(host&&host.call);
        return await timeout(fn.call(host, Object.assign({kind:"rank", op:op}, req)), 5000);
      }
      throw new Error("no rank api");
    },
    async submit(board, score){
      if(!this.canSubmit()) return false;
      try{ await this._call("submit",{board:board,score:score}); this._cache.delete(board); return true; }
      catch(e){ state.lastErr=errText(e); return false; }
    },
    async list(board, limit){
      if(!this.available()) return null;
      const key="l"+board;
      const hit=this._cache.get(key);
      if(hit && Date.now()-hit.t<8000) return hit.v;     // 缓存 8s，避免打爆共享额度
      try{
        const r=await this._call("list",{board:board,limit:limit||20});
        const v=normalizeRanks(r);
        this._cache.set(key,{t:Date.now(),v:v});
        return v;
      }catch(e){ state.lastErr=errText(e); return null; }
    },
    async my(board){
      if(!this.available()) return null;
      try{
        const r=await this._call("my",{board:board});
        if(r && r.ranked===false) return null;
        if(r && r.rank!==undefined) return { rank:Number(r.rank)||0, name:"我", value:Number(r.score)||0, self:true };
        const v=normalizeRanks(r);
        return (v && v.length) ? v[0] : null;
      }catch(e){ state.lastErr=errText(e); return null; }
    },
  };

  /* 官方 getRankList 直接返回数组；老桥可能包一层 data/list/items */
  function normalizeRanks(raw){
    if(!raw) return null;
    let arr=null;
    const dig=(o,depth)=>{
      if(arr || !o || depth>3) return;
      if(Array.isArray(o)){
        if(o.length && o.some(x=>x && (x.score!==undefined || x.value!==undefined))) arr=o;
        return;
      }
      if(typeof o!=="object") return;
      for(const k of ["data","list","items","ranks","result"]){ dig(o[k], depth+1); if(arr) return; }
    };
    dig(raw,0);
    if(!arr) return null;
    return arr.map((x,i)=>({
      rank:Number(x.rank||(i+1)),
      name:String(x.nickname||x.name||x.uname||("玩家 "+(i+1))).slice(0,24),
      value:Number(x.score!==undefined?x.score:x.value)||0,
      self:!!(x.is_self||x.self||x.isSelf),
    }));
  }

  return {
    toyId, inToy, isPreview:IS_PREVIEW, SDK_URL,
    probe, rank, RANK_MAX, account,
    status(){ probe(); return Object.assign({}, state,
      { toyId, inToy, isPreview:IS_PREVIEW, account:account.status }); },
    save, flush, loadCloud, ensureSdk,
    room,
    describe(){
      const s=this.status();
      if(!s.inToy) return "本地存档（不在 B 站 Toy 环境）";
      if(s.isPreview) return "本地存档（预览页只读，云写入被平台禁用）";
      if(s.surface==="SDK 加载中/不可用") return "本地存档（官方 SDK 尚未就绪）";
      const who = account.status==="ok" ? (" · "+account.profile.nickname) : "";
      return "云存档 + 本地缓存（" + s.surface + (s.write?"":" · 只读") + who + "）";
    },
  };
})();
