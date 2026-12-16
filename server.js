#!/usr/bin/env node
'use strict';
/* =========================================================================
 * server.js — 边境行动 · 联机房服务器
 *   · 同一个端口既托管静态站点，也提供 /api/* 房间接口
 *   · 不依赖任何 npm 包（原生 http / crypto / zlib），发布时无需 install
 *   · 同步模型：HTTP 轮询。房主上传 AI 快照，服务端只做中继；
 *     但 peer 身份、事件类型、数值范围与静态资源都由服务端先校验。
 *
 * v0.14.8 安全热修：
 *   - 每个 peer 一个独立 secret，peerId 公开但无法被冒充
 *   - /api/* 只允许 POST（ping 例外），带速率限制与房间上限
 *   - 客户端事件白名单 + 数值裁剪；corpse/shot/dmg 只能由房主发出
 *   - 静态资源白名单，不再暴露 server.js / *.py / package.json
 *   - gzip / brotli、ETag、404、URI 异常处理与基础安全响应头
 * ========================================================================= */

const http = require('http');
const fs   = require('fs');
const path = require('path');
const os   = require('os');
const zlib = require('zlib');
const crypto = require('crypto');
const Sanitize = require('./src/sanitize.js');   // v0.22.0：与 P2P 客户端 / verify 共用的净化内核
const WorldPack = require('./src/world-pack.js');     // v0.43.0：无限战区数据校验 / 备用生成
const WorldPrompt = require('./src/world-prompt.js'); // v0.43.0：Pollinations 系统提示词

const ROOT = __dirname;
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';

const MIME = {
  '.html':'text/html; charset=utf-8', '.js':'text/javascript; charset=utf-8',
  '.css':'text/css; charset=utf-8', '.json':'application/json; charset=utf-8',
  '.png':'image/png', '.jpg':'image/jpeg', '.jpeg':'image/jpeg', '.svg':'image/svg+xml',
  '.ico':'image/x-icon', '.woff2':'font/woff2', '.woff':'font/woff', '.mp3':'audio/mpeg',
  '.webp':'image/webp', '.txt':'text/plain; charset=utf-8',
};

const SECURITY_HEADERS = {
  'X-Content-Type-Options':'nosniff',
  'Referrer-Policy':'no-referrer',
  // 不设置 X-Frame-Options / frame-ancestors：官方部署可能被 WorkBuddy 平台以 iframe 嵌入。
  'Permissions-Policy':'geolocation=(), microphone=(), camera=()',
  'Content-Security-Policy':[
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "media-src 'self' data:",
    // GitHub Pages / 纯静态托管时联机会切到 WebRTC P2P；server.js 同源部署仍走 /api/*。
    "connect-src 'self' wss://0.peerjs.com https://0.peerjs.com",
    "font-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; '),
};

// v0.43.1：云端后端部署后允许线上前端跨域调用（逗号分隔；设 * 放行全部）
const DEFAULT_CORS = 'https://hex1um.github.io,https://www.bilibili.com,https://www.bilibilitoy.com';
const CORS_ORIGIN = String(process.env.CORS_ORIGIN || DEFAULT_CORS).trim();

/* ----------------------------- 房间 ----------------------------- */
const ROOMS = new Map();          // code -> room
const PEER_TIMEOUT = 20000;       // 20s 没 sync 视为掉线
const ROOM_TTL     = 5*60*1000;   // 空房 5 分钟后回收
const EVENT_KEEP   = 600;         // 每个房间保留的事件条数
const MAX_PEERS    = 4;
const MAX_ROOMS    = Math.max(1, Number(process.env.MAX_ROOMS || 300));
const MAX_BODY     = 256 * 1024;
const MAX_AI       = 80;
const MAX_EVENT_DATA = 32 * 1024;

const RL = new Map();             // 简单内存速率限制：key -> {n, reset}
const COMPRESS_CACHE = new Map(); // 静态压缩缓存：file|mtime|size|enc -> Buffer

function now(){ return Date.now(); }

// v0.21.9：X-Forwarded-For 直连时完全由客户端控制，无条件信任会让限速键可被任意伪造绕过。
// 只有明确部署在反向代理后面（TRUST_PROXY=1）才采信 XFF。
const TRUST_PROXY = process.env.TRUST_PROXY === '1';

function clientIp(req){
  const xff = TRUST_PROXY && req.headers && req.headers['x-forwarded-for'];
  if(xff) return String(xff).split(',')[0].trim();
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}

function rate(key, limit, windowMs){
  const t = now();
  let b = RL.get(key);
  if(!b || t >= b.reset){ b = { n:0, reset:t+windowMs }; RL.set(key, b); }
  b.n++;
  return b.n <= limit;
}
/* v0.31.1：只看额度不消耗，用于「失败率已达上限就直接拒绝」的场景 */
function ratePeek(key, limit, windowMs){
  const t = now(), b = RL.get(key);
  if(!b || t >= b.reset) return true;
  return b.n < limit;
}

function newCode(){
  const ALPH = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for(let attempt=0; attempt<500; attempt++){
    let c='';
    for(let i=0;i<4;i++) c += ALPH[crypto.randomInt(ALPH.length)];
    if(!ROOMS.has(c)) return c;
  }
  return 'R'+crypto.randomInt(1000,9999);
}

function newId(){ return 'p'+crypto.randomBytes(5).toString('hex'); }
function newSecret(){ return crypto.randomBytes(24).toString('hex'); }

function cleanName(v){
  return String(v==null?'':v)
    .replace(/[\u0000-\u001f\u007f<>&"']/g,'')
    .trim()
    .slice(0,16) || '玩家';
}

function makePeer(name){
  return { id:newId(), name:cleanName(name), secret:newSecret(), state:null, last:now() };
}

function makeRoom(code, seed){
  return {
    code, seed: seed || crypto.randomInt(0, 0x7fffffff),
    hostId:null, started:false, startAt:0,
    peers:new Map(),          // peerId -> {id,name,secret,state,last}
    gone:new Map(),           // 掉线 peer 的短期重连凭证（不暴露给客户端）
    ai:[],                    // 房主上传的（已裁剪）AI 快照
    events:[], seq:0, eventBytes:0,   // 事件环形列表（附带字节上限）
    created:now(), touched:now(),
  };
}

function roomPublic(r){
  return {
    code:r.code, seed:r.seed, hostId:r.hostId, started:r.started,
    peers:[...r.peers.values()].map(p=>({
      id:p.id, name:p.name, host:p.id===r.hostId,
      state:p.state || null,
    })),
  };
}

const MAX_ROOM_EVENT_BYTES = 1024 * 1024;   // 单房间事件内存上限；防止大快照/刷事件把进程撑爆

function pushEvent(r, from, type, data){
  r.seq++;
  const ev={ seq:r.seq, from, type, data:data||null, t:now(), bytes:0 };
  ev.bytes=JSON.stringify(ev).length;
  r.events.push(ev);
  r.eventBytes=(r.eventBytes||0)+ev.bytes;
  while(r.events.length>EVENT_KEEP || (r.eventBytes>MAX_ROOM_EVENT_BYTES && r.events.length>1)){
    const old=r.events.shift();
    r.eventBytes-=old.bytes||0;
  }
}

function authPeer(room, body){
  if(!room) return null;
  const pid = String(body.peerId || '');
  const secret = String(body.secret || '');
  const peer = room.peers.get(pid);
  if(!peer || !secret || peer.secret !== secret) return null;
  return peer;
}

function gc(){
  const t=now();
  for(const [code,r] of ROOMS){
    for(const [id,p] of r.peers){
      if(t-p.last>PEER_TIMEOUT){
        r.peers.delete(id);
        // 保留 60 秒重连凭证：必须同时出示同一个 secret 才能恢复，不能像旧版那样凭空加人。
        r.gone.set(id, { name:p.name, secret:p.secret, expires:t+60000 });
        if(r.gone.size>16){ const first=r.gone.keys().next().value; r.gone.delete(first); }
        pushEvent(r, id, 'leave', { id, name:p.name });
        if(r.hostId===id){
          const rest=[...r.peers.keys()];
          r.hostId=rest[0]||null;
          if(r.hostId) pushEvent(r, id, 'host', { id:r.hostId });
        }
      }
    }
    for(const [id,g] of r.gone){ if(t>g.expires) r.gone.delete(id); }
    if(!r.peers.size && !r.gone.size && t-r.touched>ROOM_TTL) ROOMS.delete(code);
  }
}
setInterval(gc, 5000).unref?.();
setInterval(()=>{
  const t=now();
  for(const [k,b] of RL){ if(t>b.reset+60000) RL.delete(k); }
  /* v0.31.1：超上限只淘汰最久未用，不要整表清空 —— 全清会让下一波请求
     同时重新读盘 + 重新 gzip/br，形成压缩风暴。 */
  while(COMPRESS_CACHE.size>120){
    const oldest=COMPRESS_CACHE.keys().next().value;
    if(oldest===undefined) break;
    COMPRESS_CACHE.delete(oldest);
  }
}, 60000).unref?.();

/* ----------------------------- 数据裁剪 ----------------------------- */
function text(v, max){
  // v0.22.0：委托同构净化内核，除控制字符外额外剥离 HTML 危险字符
  return Sanitize.text(v, max==null ? 160 : max);
}
function num(v, min, max){
  return Sanitize.num(v, min, max);
}

function sanitizeState(s){
  if(!s || typeof s!=='object' || Array.isArray(s)) return null;
  return {
    name:text(s.name,16),
    x:num(s.x,0,20000)||0, y:num(s.y,0,20000)||0,
    a:num(s.a,-7,7)||0,
    hp:num(s.hp,0,100000)||0, mhp:num(s.mhp,1,100000)||100,
    alive:!!s.alive,
    gun:(s.gun && typeof s.gun==='object') ? {
      t:text(s.gun.t,32), e:text(s.gun.e,16), n:text(s.gun.n,40),
    } : null,
    maxArmor:num(s.maxArmor,0,100000)||0,
    armor:num(s.armor,0,100000)||0,
    kills:num(s.kills,0,100000)||0,
    // v0.14.10：护甲等级决定目标类型（T4+ 装甲型 / 黄色血条），同步给其他客户端
    at:num(s.at,0,9)||0,
    ext:!!s.ext,
  };
}

function sanitizeAI(o){
  if(!o || typeof o!=='object' || Array.isArray(o)) return null;
  const i=text(o.i,40);
  if(!i) return null;
  return {
    i, n:text(o.n,24),
    x:num(o.x,0,20000)||0, y:num(o.y,0,20000)||0, a:num(o.a,-7,7)||0,
    hp:num(o.hp,0,100000)||0, mhp:num(o.mhp,1,100000)||100, al:o.al?1:0,
    c:text(o.c,12), s:o.s?1:0, b:o.b?1:0,
    g:text(o.g,32), e:text(o.e,16),
    ar:num(o.ar,0,100000)||0, mar:num(o.mar,0,100000)||0,
    t:num(o.t,0,9)||0,      // v0.14.10：AI 护甲等级
    f:num(o.f,0,3)||0,      // v0.14.10：AI 冰冻剩余时间
    bu:num(o.bu,0,5)||0, co:num(o.co,0,4)||0,   // v0.14.11：灼烧 / 破甲
    zk:num(o.zk,0,2)||0, rd:num(o.rd,0,1)||0,   // v0.14.11：电磁干扰 / 辐射标记
    sd:num(o.sd,0,100000)||0,                   // v0.14.11：护盾剩余
    sm:num(o.sm,0,100000)||0,                   // v0.16.0：护盾容量上限
    iv:num(o.iv,0,3)||0,                        // v0.16.0：破盾无敌剩余
    st:text(o.st,16),
  };
}

// 允许客户端发出的类型；join/leave/host/start 是服务端保留事件，客户端一律不能伪造。
const CLIENT_EVENT_TYPES = new Set(['hitai','hitpeer','dmg','loot','shot','corpse','extract','dead','chat','zoneclear']);

function sanitizeEvent(room, peer, ev){
  if(!ev || typeof ev!=='object') return null;
  const type=String(ev.type||'');
  if(!CLIENT_EVENT_TYPES.has(type)) return null;
  const d=(ev.data && typeof ev.data==='object' && !Array.isArray(ev.data)) ? ev.data : {};
  const isHost=peer.id===room.hostId;
  let data=null;

  switch(type){
    case 'hitai': {
      // 客户端命中房主模拟的 AI：只做数值裁剪，并尽量校验 AI id 存在。
      const id=text(d.id,40);
      if(!id) return null;
      if(room.ai.length && !room.ai.some(o=>o && String(o.i)===id)) return null;
      data={ id, dmg:num(d.dmg,1,2000)||1, g:text(d.g,40), by:peer.name };
      break;
    }
    case 'hitpeer': {
      // 玩家 PvP：客户端只发“命中意图”，由房主校验距离/LOS 后再发 dmg。
      if(isHost) return null;
      const to=text(d.to,40);
      if(!to || to===peer.id || !room.peers.has(to)) return null;
      data={ to, dmg:num(d.dmg,1,500)||1, g:text(d.g,40) };
      break;
    }
    case 'dmg': {
      // 只有房主能对远端玩家结算伤害。
      if(!isHost) return null;
      const to=text(d.to,40);
      if(!to || to===peer.id || !room.peers.has(to)) return null;
      data={ to, dmg:num(d.dmg,1,500)||1, by:text(d.by,16)||peer.name };
      break;
    }
    case 'loot': {
      const i=num(d.i,0,99999);
      if(i===null) return null;
      data={ i:Math.floor(i), by:peer.name, n:text(d.n,40) };
      break;
    }
    case 'shot': {
      if(!isHost) return null;
      const x=num(d.x,0,20000), y=num(d.y,0,20000);
      if(x===null || y===null) return null;
      data={ id:text(d.id,40), x, y, a:num(d.a,-7,7)||0, g:text(d.g,32), e:text(d.e,16) };
      break;
    }
    case 'corpse': {
      if(!isHost) return null;
      const x=num(d.x,0,20000), y=num(d.y,0,20000);
      if(x===null || y===null) return null;
      // v0.22.0：掉落数组逐项按 schema 裁剪（kind 白名单 / 数值封顶 / 剥 HTML / 防原型污染）
      data={ x, y, n:text(d.n,24), d:Sanitize.corpseDrops(d.d) };
      break;
    }
    case 'extract': data={ by:peer.name, z:text(d.z,40) }; break;
    case 'dead':    data={ by:peer.name, k:text(d.k,40) }; break;
    case 'chat':    data={ by:peer.name, t:text(d.t,80) }; break;
  }

  if(data && JSON.stringify(data).length > MAX_EVENT_DATA) return null;
  return { type, data };
}

/* ----------------------------- HTTP 工具 ----------------------------- */
function corsHeaders(req){
  if(!CORS_ORIGIN) return {};
  const origin=req.headers && req.headers.origin;
  if(!origin) return {};
  let allow = '';
  if(CORS_ORIGIN === '*') allow = origin;
  else {
    const list = CORS_ORIGIN.split(',').map(s=>s.trim()).filter(Boolean);
    if(list.indexOf(origin) >= 0) allow = origin;
  }
  if(!allow) return {};
  return {
    'Access-Control-Allow-Origin':allow,
    'Access-Control-Allow-Methods':'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers':'content-type',
    'Access-Control-Max-Age':'600',
    'Vary':'Origin',
  };
}

function pickEncoding(req){
  const ae=String((req.headers && req.headers['accept-encoding']) || '');
  if(/\bbr\b/.test(ae)) return 'br';
  if(/\bgzip\b/.test(ae)) return 'gzip';
  return '';
}

function compress(buf, enc){
  // Brotli 默认 quality=11 对 400KB 的 raid.js 太慢（首屏会卡几秒），这里用 5；
  // 体积仍然明显优于 gzip，且只压缩一次后进缓存。
  if(enc==='br') return zlib.brotliCompressSync(buf, { params:{ [zlib.constants.BROTLI_PARAM_QUALITY]:5 } });
  if(enc==='gzip') return zlib.gzipSync(buf, { level:6 });
  return buf;
}

function sendBuffer(req, res, code, headers, body){
  res.writeHead(code, headers);
  if(req.method==='HEAD') res.end();
  else res.end(body);
}

function json(req, res, obj, code=200){
  let body=Buffer.from(JSON.stringify(obj));
  const headers={
    ...SECURITY_HEADERS,
    ...corsHeaders(req),
    'Content-Type':'application/json; charset=utf-8',
    'Cache-Control':'no-store',
  };
  const enc=pickEncoding(req);
  if(body.length>1024 && enc){
    body=compress(body, enc);
    headers['Content-Encoding']=enc;
    headers['Vary']='Accept-Encoding';
  }
  headers['Content-Length']=body.length;
  sendBuffer(req,res,code,headers,body);
}

function sendText(req, res, code, textBody){
  const body=Buffer.from(String(textBody));
  sendBuffer(req,res,code,{
    ...SECURITY_HEADERS,
    'Content-Type':'text/plain; charset=utf-8',
    'Cache-Control':'no-store',
    'Content-Length':body.length,
  },body);
}

function readBody(req, limit=MAX_BODY){
  return new Promise(resolve=>{
    let size=0, chunks=[], done=false;
    const finish=(v)=>{ if(done) return; done=true; resolve(v); };
    req.on('data', d=>{
      if(done) return;
      size+=d.length;
      if(size>limit){
        finish({ ok:false, error:413, msg:'payload too large' });
        req.resume(); // 排空请求体，让客户端能收到 413
        return;
      }
      chunks.push(d);
    });
    req.on('end', ()=>{
      if(done) return;
      if(!chunks.length) return finish({ ok:true, value:{} });
      try{
        const v=JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if(!v || typeof v!=='object' || Array.isArray(v)) return finish({ ok:false, error:400, msg:'bad json' });
        finish({ ok:true, value:v });
      }catch(e){ finish({ ok:false, error:400, msg:'bad json' }); }
    });
    req.on('error', ()=>finish({ ok:false, error:400, msg:'bad request' }));
    req.on('aborted', ()=>finish({ ok:false, error:400, msg:'aborted' }));
  });
}

/* ----------------------------- 静态资源 ----------------------------- */
// 只允许运行游戏真正需要的文件；server.js / *.py / package.json / 点文件一律 404。
const STATIC_ALLOW = /^\/(?:index\.html|styles\.css|favicon\.svg|src\/[A-Za-z0-9_.-]+\.js|vendor\/[A-Za-z0-9_.-]+\.js)$/;

function serveStatic(req, res, rawUrl){
  if(req.method!=='GET' && req.method!=='HEAD'){
    return sendText(req,res,405,'method not allowed');
  }
  let p;
  try{ p=decodeURIComponent(String(rawUrl||'/').split('?')[0]||'/'); }
  catch(e){ return sendText(req,res,400,'bad request'); }
  if(p==='' || p==='/') p='/index.html';
  if(!STATIC_ALLOW.test(p)) return sendText(req,res,404,'not found');

  const file=path.join(ROOT, p.replace(/^\/+/,''));
  const rel=path.relative(ROOT,file);
  if(rel.startsWith('..') || path.isAbsolute(rel)) return sendText(req,res,404,'not found');

  fs.stat(file, (err, st)=>{
    if(err || !st.isFile()) return sendText(req,res,404,'not found');
    const ext=path.extname(file).toLowerCase();
    const etag='"'+st.size.toString(16)+'-'+Math.floor(st.mtimeMs).toString(16)+'"';
    const isHtml=ext==='.html';
    const versioned=/[?&]v=/.test(String(rawUrl));
    const cache=isHtml ? 'no-cache' : (versioned ? 'public, max-age=31536000, immutable' : 'public, max-age=3600');
    const baseHeaders={
      ...SECURITY_HEADERS,
      'Content-Type':MIME[ext]||'application/octet-stream',
      'Cache-Control':cache,
      'ETag':etag,
    };

    if(req.headers && req.headers['if-none-match']===etag){
      return sendBuffer(req,res,304,baseHeaders,Buffer.alloc(0));
    }

    const enc=pickEncoding(req);
    const key=file+'|'+st.mtimeMs+'|'+st.size+'|'+enc;
    let body=COMPRESS_CACHE.get(key);
    if(body){ COMPRESS_CACHE.delete(key); COMPRESS_CACHE.set(key, body); }  // 命中提升为最近使用
    if(!body){
      try{ body=fs.readFileSync(file); }
      catch(e){ return sendText(req,res,404,'not found'); }
      if(enc) body=compress(body, enc);
      COMPRESS_CACHE.set(key, body);
    }
    const headers={ ...baseHeaders, 'Content-Length':body.length };
    if(enc){ headers['Content-Encoding']=enc; headers['Vary']='Accept-Encoding'; }
    sendBuffer(req,res,200,headers,body);
  });
}

/* --------------------- v0.43.0 无限战区（Pollinations） ---------------------
 * 每次生成结果都落盘为 world-state.json：
 *   · history 保存最近 60 片区域的摘要（名称/主题/线索/统计/种子）
 *   · 每次 seed = sha256(上一片 seed + 本次内容摘要 + 序号 + 方向) → 后续必然受前次影响
 *   · 服务端调用 Pollinations（密钥只留在服务端；无 Key 走免费 legacy 端点）
 *   · 限流 / 断网 / 解析失败 → fallbackPack 保底（仍然落盘），游戏不会卡死
 * 静态 GitHub Pages 没有这个服务时，客户端走直连 + localStorage 降级。 */
const WORLD_FILE = process.env.WORLD_STATE_FILE || path.join(ROOT, 'world-state.json');
const WORLD_HISTORY_MAX = 60;
let WORLD_STATE = null;
let WORLD_CHAIN = Promise.resolve();

function worldEmptyState(){
  const boot = crypto.createHash('sha256').update('borderops-world-genesis-' + (ROOT || '')).digest('hex').slice(0, 24);
  return { seed: boot, seq: 0, updated: 0, totals: { expansions:0, enemies:0, containers:0, props:0, buildings:0, landmarks:0, errors:0 }, history: [] };
}
function worldSanitizeState(j){
  const st = worldEmptyState();
  if(!j || typeof j !== 'object') return st;
  if(typeof j.seed === 'string' && j.seed.length <= 64) st.seed = j.seed;
  st.seq = Math.max(0, Math.min(1e9, Number(j.seq) || 0));
  st.updated = Number(j.updated) || 0;
  const t = (j.totals && typeof j.totals === 'object') ? j.totals : {};
  for(const k of Object.keys(st.totals)) st.totals[k] = Math.max(0, Math.min(1e9, Number(t[k]) || 0));
  if(Array.isArray(j.history)){
    st.history = j.history.slice(-WORLD_HISTORY_MAX).filter(h => h && typeof h === 'object').map(h => ({
      seq: Math.max(0, Number(h.seq) || 0), at: Number(h.at) || 0,
      direction: ['north','south','east','west'].indexOf(h.direction) >= 0 ? h.direction : 'north',
      name: String(h.name || '').slice(0, 32), theme: String(h.theme || '').slice(0, 20),
      summary: String(h.summary || '').slice(0, 120), lore: String(h.lore || '').slice(0, 240),
      nextHint: String(h.nextHint || '').slice(0, 80),
      landmarks: Array.isArray(h.landmarks) ? h.landmarks.slice(0, 10).map(x => String(x || '').slice(0, 24)) : [],
      counts: (h.counts && typeof h.counts === 'object') ? h.counts : {},
      source: String(h.source || '').slice(0, 24), seed: String(h.seed || '').slice(0, 64),
      digest: String(h.digest || '').slice(0, 64),
    }));
  }
  return st;
}
function worldLoad(){
  if(WORLD_STATE) return WORLD_STATE;
  try{
    const raw = fs.readFileSync(WORLD_FILE, 'utf8');
    WORLD_STATE = worldSanitizeState(JSON.parse(raw));
  }catch(e){ WORLD_STATE = worldEmptyState(); }
  return WORLD_STATE;
}
function worldSave(st){
  WORLD_STATE = st;
  try{
    const tmp = WORLD_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(st), 'utf8');
    fs.renameSync(tmp, WORLD_FILE);
  }catch(e){ console.error('[world] save failed:', e && e.message || e); }
}
function worldPublic(st){
  const o = st || worldLoad();
  return { seed:o.seed, seq:o.seq, updated:o.updated, totals:Object.assign({}, o.totals),
    history:o.history.slice(-12) };
}

function parseModelJson(txt){
  if(txt && typeof txt === 'object') return txt;
  let s = String(txt == null ? '' : txt).trim();
  s = s.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  try{ return JSON.parse(s); }catch(e){}
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if(a >= 0 && b > a){
    try{ return JSON.parse(s.slice(a, b + 1)); }catch(e){}
  }
  throw new Error('model did not return valid JSON');
}

async function worldCallPollinations(messages, seed, timeoutMs){
  if(process.env.WORLD_GEN_MOCK === '1' || process.env.POLLINATIONS_MOCK === '1')
    throw new Error('mock mode');
  const key = String(process.env.POLLINATIONS_API_KEY || '').trim();
  const url = process.env.POLLINATIONS_URL || (key ? 'https://gen.pollinations.ai/v1/chat/completions' : 'https://text.pollinations.ai/openai');
  const baseModel = process.env.POLLINATIONS_MODEL || (key ? 'openai' : 'openai-fast');
  /* 云端实测：无 API Key 时 legacy 端点会间歇性 400/402/503；换显式模型别名并短退避重试。
     legacy 端点带 response_format / 采样参数 / 无 UA 也会被误判成无效模型，请求体保持最简。 */
  const models = key ? [baseModel] : Array.from(new Set([baseModel, 'gpt-6-luna-classic']));
  let lastErr = null;
  for(let attempt = 0; attempt < 3; attempt++){
    const model = models[Math.min(attempt, models.length - 1)];
    try{
      const res = await fetch(url, { method:'POST',
        headers:{ 'Content-Type':'application/json', 'Accept':'application/json', 'User-Agent':'BorderOps/1.0',
          ...(key ? { 'Authorization':'Bearer ' + key } : {}) },
        body:JSON.stringify({ model, messages }),
        signal: AbortSignal.timeout(Math.max(2500, Math.min(9000, Number(timeoutMs) || 10000))) });
      if(res.ok){
        const j = await res.json();
        const txt = (j && j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content)
          || (j && j.choices && j.choices[0] && j.choices[0].text) || j;
        return parseModelJson(txt);
      }
      let detail = '';
      try{ detail = (await res.text()).replace(/\s+/g,' ').slice(0, 160); }catch(e){ /* 忽略 */ }
      lastErr = new Error('pollinations http ' + res.status + (detail ? (' ' + detail) : ''));
    }catch(e){ lastErr = e; }
    if(attempt < 2) await new Promise(r=>setTimeout(r, 450 * (attempt + 1)));
  }
  throw lastErr || new Error('pollinations failed');
}

function worldQueue(fn){
  const p = WORLD_CHAIN.then(fn, fn);
  WORLD_CHAIN = p.catch(() => {});
  return p;
}

/* 核心：一次生成 + 落盘。返回 {source, pack, state, error?} */
function worldExpandCore(body, ip){
  return worldQueue(async ()=>{
    const st = worldLoad();
    const direction = ['north','south','east','west'].indexOf(body && body.direction) >= 0 ? body.direction : 'north';
    const sessionId = String((body && body.sessionId) || 'anon').slice(0, 80);
    const seq = (st.seq || 0) + 1;
    const prevSeed = st.seed || 'genesis';
    const last = st.history && st.history.length ? st.history[st.history.length - 1] : {};
    const ctx = { seed: prevSeed, seq, direction, sessionId,
      history: (st.history || []).slice(-10), totals: Object.assign({}, st.totals),
      nextHint: last.nextHint || '', area: body && body.area };
    const messages = WorldPrompt.buildWorldMessages(ctx);
    const genSeed = WorldPack.hashSeed(prevSeed + '|' + seq + '|' + direction + '|' + sessionId);
    let pack = null, source = '', errMsg = '';
    try{
      const raw = await worldCallPollinations(messages, genSeed, process.env.POLLINATIONS_TIMEOUT_MS);
      const cand = WorldPack.normalizePack(raw);
      if(cand && WorldPack.isRich(cand)){ pack = cand; source = 'pollinations'; }
      else { errMsg = '模型输出内容过少或不合法'; }
    }catch(e){ errMsg = String(e && e.message || e).slice(0, 160); }
    if(!pack){
      pack = WorldPack.fallbackPack(ctx);
      source = (process.env.WORLD_GEN_MOCK === '1' || process.env.POLLINATIONS_MOCK === '1') ? 'mock' : 'fallback';
      st.totals.errors = (st.totals.errors || 0) + 1;
    }
    const digest = crypto.createHash('sha256').update(JSON.stringify(pack)).digest('hex').slice(0, 24);
    const nextSeed = crypto.createHash('sha256').update(prevSeed + '|' + digest + '|' + seq + '|' + direction).digest('hex').slice(0, 24);
    const c = WorldPack.counts(pack);
    st.seed = nextSeed; st.seq = seq; st.updated = now();
    st.totals.expansions = (st.totals.expansions || 0) + 1;
    for(const k of ['enemies','containers','props','buildings','landmarks']) st.totals[k] = (st.totals[k] || 0) + (c[k] || 0);
    const rec = WorldPack.summaryOf(pack, { seq, at:now(), direction, source, seed:nextSeed });
    rec.digest = digest;
    st.history.push(rec);
    if(st.history.length > WORLD_HISTORY_MAX) st.history = st.history.slice(-WORLD_HISTORY_MAX);
    worldSave(st);
    return { source, pack, state: worldPublic(st), error: errMsg || undefined };
  });
}

/* ----------------------------- 接口 ----------------------------- */
async function handleApi(req, res, urlPath){
  if(req.method==='OPTIONS'){
    const h=corsHeaders(req);
    if(!Object.keys(h).length) return sendText(req,res,405,'method not allowed');
    res.writeHead(204,h);
    return res.end();
  }

  if(urlPath==='/api/ping' && req.method==='GET'){
    if(!rate(clientIp(req)+':ping',120,60000))
      return json(req,res,{ok:false,msg:'too many requests'},429);
    return json(req,res,{ok:true,t:now(),rooms:ROOMS.size,up:Math.round(process.uptime()),build:'43.1',worldModel:process.env.POLLINATIONS_MODEL||'openai-fast'});
  }

  if(urlPath==='/api/world/state' && req.method==='GET'){
    if(!rate(clientIp(req)+':worldstate',120,60000))
      return json(req,res,{ok:false,msg:'too many requests'},429);
    const st = worldLoad();
    return json(req,res,{ok:true,state:worldPublic(st)});
  }

  if(req.method!=='POST')
    return json(req,res,{ok:false,msg:'method not allowed'},405);

  const ip=clientIp(req);
  if(!rate(ip+':api',6000,60000))
    return json(req,res,{ok:false,msg:'too many requests'},429);

  const rb=await readBody(req);
  if(!rb.ok) return json(req,res,{ok:false,msg:rb.msg},rb.error);
  const body=rb.value;

  if(urlPath==='/api/ping'){
    if(!rate(ip+':ping',120,60000))
      return json(req,res,{ok:false,msg:'too many requests'},429);
    return json(req,res,{ok:true,t:now(),rooms:ROOMS.size,up:Math.round(process.uptime())});
  }

  if(urlPath==='/api/world/expand'){
    if(!rate(clientIp(req)+':worldexpand',10,60000))
      return json(req,res,{ok:false,msg:'新战区生成过于频繁，请稍后再试'},429);
    const out = await worldExpandCore(body, clientIp(req));
    return json(req,res,{ok:true, source:out.source, pack:out.pack, state:out.state, warn:out.error||''});
  }

  if(urlPath==='/api/create'){
    if(!rate(ip+':create',10,60000))
      return json(req,res,{ok:false,msg:'创建房间过于频繁，请稍后再试'},429);
    gc();
    if(ROOMS.size>=MAX_ROOMS)
      return json(req,res,{ok:false,msg:'服务器房间已满，请稍后再试'},503);
    const code=newCode();
    const room=makeRoom(code);
    const peer=makePeer(body.name);
    room.hostId=peer.id;
    room.peers.set(peer.id, peer);
    room.touched=now();
    ROOMS.set(code, room);
    return json(req,res,{ok:true,code,peerId:peer.id,secret:peer.secret,seed:room.seed,host:true,room:roomPublic(room)});
  }

  if(urlPath==='/api/join'){
    if(!rate(ip+':join',60,60000))
      return json(req,res,{ok:false,msg:'加入过于频繁，请稍后再试'},429);
    /* v0.31.1：4 位房间码只有 32^4≈105 万种，60/min 的通用限速足够让扫描者
       在约一小时内撞进别人的房间。失败 join 单独按 IP 严限速（10/min），
       成功 join 不占这个额度，正常分享房间码不受影响。 */
    if(!ratePeek(ip+':joinfail',10,60000))
      return json(req,res,{ok:false,msg:'尝试次数过多，请稍后再试'},429);
    const fail=()=>rate(ip+':joinfail',10,60000);
    const code=String(body.code||'').toUpperCase().trim();
    if(!/^[A-Z0-9]{4,8}$/.test(code)){
      fail(); return json(req,res,{ok:false,msg:'房间码格式不正确'},400);
    }
    const room=ROOMS.get(code);
    if(!room){ fail(); return json(req,res,{ok:false,msg:'房间不存在或已解散'},404); }
    if(room.started){ fail(); return json(req,res,{ok:false,msg:'这一局已经开始了'},409); }
    if(room.peers.size>=MAX_PEERS){ fail(); return json(req,res,{ok:false,msg:'房间已满（最多 4 人）'},409); }
    const peer=makePeer(body.name);
    room.peers.set(peer.id, peer);
    room.touched=now();
    pushEvent(room, peer.id, 'join', { id:peer.id, name:peer.name });
    return json(req,res,{ok:true,code,peerId:peer.id,secret:peer.secret,seed:room.seed,host:room.hostId===peer.id,room:roomPublic(room)});
  }

  if(urlPath==='/api/sync'){
    if(!rate(ip+':sync',240,1000))
      return json(req,res,{ok:false,msg:'同步过于频繁'},429);
    const code=String(body.code||'').toUpperCase().trim();
    const room=ROOMS.get(code);
    if(!room) return json(req,res,{ok:false,msg:'房间已解散'},404);
    let peer=authPeer(room, body);
    if(!peer){
      // 掉线超时后允许用同一 peerId + 原 secret 在 60 秒内恢复；
      // 没有 secret 的人永远不能“自动挂载”进别人的房间。
      const pid=String(body.peerId||'');
      const secret=String(body.secret||'');
      const g=room.gone.get(pid);
      if(g && secret && g.secret===secret && now()<=g.expires && room.peers.size<MAX_PEERS){
        peer={ id:pid, name:g.name, secret:g.secret, state:null, last:now() };
        room.peers.set(pid, peer);
        room.gone.delete(pid);
        if(!room.hostId) room.hostId=pid;
        pushEvent(room, pid, 'join', { id:pid, name:peer.name });
      } else {
        return json(req,res,{ok:false,auth:false,msg:'联机身份已失效'},403);
      }
    }

    peer.last=now();
    if(body.state) peer.state=sanitizeState(body.state);
    if(Array.isArray(body.ai) && peer.id===room.hostId){
      room.ai=body.ai.slice(0,MAX_AI).map(sanitizeAI).filter(Boolean).slice(0,MAX_AI);
    }
    if(Array.isArray(body.events)){
      for(const ev of body.events.slice(0,40)){
        const s=sanitizeEvent(room, peer, ev);
        if(s) pushEvent(room, peer.id, s.type, s.data);
      }
    }
    const n=Number(body.cursor);
    const cursor=Number.isFinite(n)?Math.max(0,Math.floor(n)):0;
    const events=room.events
      .filter(e=>e.seq>cursor && e.from!==peer.id)
      .slice(0,80);
    // 只推进到“实际发出”的最后一条；剩余事件下次继续取，避免 cursor 跳号丢事件。
    const nextCursor=events.length ? events[events.length-1].seq : cursor;
    room.touched=now();
    return json(req,res,{
      ok:true, host:room.hostId===peer.id, seed:room.seed, started:room.started,
      startAt:room.startAt, room:roomPublic(room), ai:room.ai,
      events, cursor:nextCursor,
    });
  }

  if(urlPath==='/api/start'){
    if(!rate(ip+':start',20,60000))
      return json(req,res,{ok:false,msg:'操作过于频繁'},429);
    const code=String(body.code||'').toUpperCase().trim();
    const room=ROOMS.get(code);
    if(!room) return json(req,res,{ok:false,msg:'房间已解散'},404);
    const peer=authPeer(room, body);
    if(!peer) return json(req,res,{ok:false,auth:false,msg:'联机身份已失效'},403);
    if(room.hostId!==peer.id) return json(req,res,{ok:false,msg:'只有房主能开始'},403);
    if(!room.started){
      room.started=true; room.startAt=now();
      pushEvent(room, peer.id, 'start', { seed:room.seed, at:room.startAt });
    }
    room.touched=now();
    return json(req,res,{ok:true,seed:room.seed,startAt:room.startAt});
  }

  if(urlPath==='/api/leave'){
    if(!rate(ip+':leave',60,60000))
      return json(req,res,{ok:false,msg:'操作过于频繁'},429);
    const code=String(body.code||'').toUpperCase().trim();
    const room=ROOMS.get(code);
    if(!room) return json(req,res,{ok:true});
    const peer=authPeer(room, body);
    if(!peer) return json(req,res,{ok:false,auth:false,msg:'联机身份已失效'},403);
    room.peers.delete(peer.id);
    room.gone.delete(peer.id);
    pushEvent(room, peer.id, 'leave', { id:peer.id, name:peer.name });
    if(room.hostId===peer.id){
      const rest=[...room.peers.keys()];
      room.hostId=rest[0]||null;
      if(room.hostId) pushEvent(room, peer.id, 'host', { id:room.hostId });
    }
    room.touched=now();
    return json(req,res,{ok:true});
  }

  return json(req,res,{ok:false,msg:'unknown api'},404);
}

/* ----------------------------- 启动 ----------------------------- */
const server = http.createServer((req, res)=>{
  try{
    const urlPath=String(req.url||'/').split('?')[0];
    if(urlPath.startsWith('/api/')){
      handleApi(req, res, urlPath).catch(err=>{
        console.error('[api]', err && err.stack || err);
        /* 响应头可能已发出（流式响应走到一半报错），此时无法再改状态码；
           原始错误已在上一行 console.error 记录，这里不再二次上报。 */
        try{ json(req,res,{ok:false,msg:'server error'},500); }
        catch(e){ /* 无法补发：响应已结束 */ }
      });
      return;
    }
    if(req.method!=='GET' && req.method!=='HEAD') return sendText(req,res,405,'method not allowed');
    serveStatic(req, res, req.url);
  }catch(err){
    console.error('[http]', err && err.stack || err);
    try{ sendText(req,res,500,'server error'); }
    catch(e){ /* 同上：响应已结束时写不进去，原始错误已记录 */ }
  }
});

server.on('clientError', (err, socket)=>{
  /* 对端在解析阶段就 RST 时写入必然失败，属于正常网络竞态 */
  try{ socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); }
  catch(e){ /* socket 已不可写 */ }
});

/* v0.22.0：被 require 做单测时不启动监听（纯函数可测） */
if(require.main === module){
  server.listen(PORT, HOST, ()=>{
    console.log(`[border-ops] serving ${ROOT} on http://${HOST}:${PORT}`);
    console.log(`[border-ops] host=${os.hostname()} node=${process.version}`);
  });

  process.on('uncaughtException', e=>console.error('[uncaught]', e && e.stack || e));
  process.on('unhandledRejection', e=>console.error('[reject]', e && e.stack || e));
}

// 暴露纯函数供 verify.cjs 做 sanitizeEvent 回归断言
module.exports = { text, num, sanitizeState, sanitizeAI, sanitizeEvent, CLIENT_EVENT_TYPES,
  _world:{ worldLoad, worldSanitizeState, parseModelJson, worldExpandCore, worldCallPollinations, worldPublic } };
