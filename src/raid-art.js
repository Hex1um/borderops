/* =========================================================================
 * raid-art.js — 俯视角程序化角色 / 枪械美术（v0.42.0）
 *
 * 为什么自己画而不是贴图：
 *   · 项目零构建、零外部依赖，贴图会增加包体与素材版权风险；
 *   · 角色需要按「面向角 / 行走 / 护甲 / 武器 / 精英原型」实时变化，
 *     程序化绘制能直接复用游戏状态，不用维护几十张图集。
 *
 * 绘制层次（世界坐标，已 translate 到单位位置）：
 *   腿（行走摆动）→ 背包 → 躯干/防弹衣 → [回调：枪械] → 双臂 → 头盔/面罩 → 原型特征
 * 枪械单独在 handWeapon / aiGun 里画，保持与物品栏同一套 gunModelSpec。
 * ========================================================================= */
const RaidArt = {
  _phaseOf(o){
    let h = 0;
    const s = String(o.id || o.name || "op");
    for(let i=0;i<s.length;i++) h = (h*31 + s.charCodeAt(i)) | 0;
    return ((h % 1000) / 1000) * 6.283;
  },

  _isMoving(o){
    if(o.isPlayer) return Math.hypot(o.vx||0, o.vy||0) > 24;
    const st = o.state;
    return st==="move" || st==="chase" || st==="hunt" || st==="roam" || st==="flee" || st==="loot";
  },

  /* 把阵容色混进深灰战术底色：保留一点色相用于区分敌我，但不让角色变成发光色块 */
  _tint(hex, t){
    const c = (typeof parseHex === "function") ? parseHex(hex) : { r:120, g:130, b:140 };
    const base = { r:62, g:72, b:82 };
    const m = k => Math.round(base[k] + (c[k]-base[k])*t);
    return `rgb(${m("r")},${m("g")},${m("b")})`;
  },

  _rr(ctx,x,y,w,h,r){
    ctx.beginPath();
    if(ctx.roundRect) ctx.roundRect(x,y,w,h,r);
    else {
      ctx.moveTo(x+r,y); ctx.lineTo(x+w-r,y); ctx.quadraticCurveTo(x+w,y,x+w,y+r);
      ctx.lineTo(x+w,y+h-r); ctx.quadraticCurveTo(x+w,y+h,x+w-r,y+h);
      ctx.lineTo(x+r,y+h); ctx.quadraticCurveTo(x,y+h,x,y+h-r);
      ctx.lineTo(x,y+r); ctx.quadraticCurveTo(x,y,x+r,y); ctx.closePath();
    }
  },

  _limb(ctx, pts, width, col, outline){
    ctx.lineCap = "round"; ctx.lineJoin = "round";
    if(outline){
      ctx.strokeStyle = outline; ctx.lineWidth = width + 2.4;
      ctx.beginPath(); ctx.moveTo(pts[0], pts[1]);
      for(let i=2;i<pts.length;i+=2) ctx.lineTo(pts[i], pts[i+1]);
      ctx.stroke();
    }
    ctx.strokeStyle = col; ctx.lineWidth = width;
    ctx.beginPath(); ctx.moveTo(pts[0], pts[1]);
    for(let i=2;i<pts.length;i+=2) ctx.lineTo(pts[i], pts[i+1]);
    ctx.stroke();
  },

  /* 角色本体：不画阴影（unit 已有），不画血条/状态环（由 unit 统一叠加） */
  operator(ctx, o, r, drawWeapon){
    const accent = o.color || "#7d8a99";
    /* 小尺寸下只保留「躯干 + 头 + 手臂 + 枪」四个大形，肩部不另画圆球，
       否则 30px 的角色会变成几个发光点。亮色只出现在护目镜与臂章细线。 */
    const uniform  = this._tint(accent, 0.22);
    const uniformHi = this._tint(accent, 0.36);
    const uniformLo = this._tint(accent, 0.08);
    const moving = this._isMoving(o);
    const ph = M.now()*9.5 + this._phaseOf(o);
    const stride = moving ? Math.sin(ph)*r*0.38 : 0;
    const bob = moving ? Math.abs(Math.sin(ph))*r*0.04 : Math.sin(M.now()*1.6 + this._phaseOf(o))*r*0.012;
    const playerLike = !!(o.isPlayer || o.remote);
    const armored = !!(o.armorTier>0 || o.arch || o.bounty || o.smart);
    const hasGun = !!o.gun;
    const reload = (o.reloadT||0) > 0;

    ctx.save();
    ctx.translate(o.x, o.y);
    ctx.rotate(o.angle || 0);

    /* v0.44.0：行走扬尘（身后两团淡尘，随步频轻微摆动） */
    if(moving){
      const dph=Math.abs(Math.sin(ph*0.5));
      ctx.fillStyle="rgba(170,156,128,"+(0.10+0.10*dph).toFixed(3)+")";
      for(const sd of [-1,1]){
        ctx.beginPath();
        ctx.ellipse(-r*0.62 - dph*r*0.35, sd*r*0.34, r*0.34, r*0.16, sd*0.3, 0, 6.2832);
        ctx.fill();
      }
      ctx.fillStyle="rgba(190,178,150,"+(0.07+0.08*(1-dph)).toFixed(3)+")";
      ctx.beginPath(); ctx.ellipse(-r*0.95, 0, r*0.42, r*0.22, 0, 0, 6.2832); ctx.fill();
    }

    /* ---- 腿：只露后方两只军靴，行走时交替前后摆 ---- */
    const legCol = this._tint(accent, 0.12);
    const leg = (side, sw)=>{
      const y = side*r*0.40;
      this._limb(ctx, [-r*0.10, y, -r*0.10 + sw, y*1.04], r*0.30, legCol, "#05070a");
      ctx.fillStyle = "#0f1418";
      this._rr(ctx, -r*0.24 + sw, y - r*0.17, r*0.38, r*0.34, r*0.10); ctx.fill();
    };
    leg(1, stride);
    leg(-1, -stride);

    /* ---- 背包（身后） ---- */
    ctx.fillStyle = "#05070a";
    this._rr(ctx, -r*0.82, -r*0.42, r*0.48, r*0.84, r*0.16); ctx.fill();
    ctx.fillStyle = uniformLo;
    this._rr(ctx, -r*0.78, -r*0.38, r*0.40, r*0.76, r*0.13); ctx.fill();
    if(o.arch === "medic"){
      ctx.fillStyle = "#e8edf2";
      this._rr(ctx, -r*0.70, -r*0.13, r*0.24, r*0.26, r*0.04); ctx.fill();
      ctx.fillStyle = "#e04a4a"; ctx.fillRect(-r*0.60, -r*0.04, r*0.06, r*0.10);
      ctx.fillRect(-r*0.63, -r*0.07, r*0.12, r*0.03);
    }
    if(o.arch === "broodmother"){
      for(let i=-1;i<=1;i++){
        ctx.fillStyle = i===0 ? "#66c971" : "#3f8f4c";
        ctx.beginPath(); ctx.arc(-r*0.58, i*r*0.28, r*0.19, 0, 6.2832); ctx.fill();
      }
    }

    /* ---- 躯干 / 防弹衣 ---- */
    const tg = ctx.createLinearGradient(0, -r, 0, r);
    tg.addColorStop(0, uniformHi); tg.addColorStop(0.5, uniform); tg.addColorStop(1, uniformLo);
    ctx.beginPath(); ctx.ellipse(0, 0, r*0.62, r*0.82, 0, 0, 6.2832);
    ctx.fillStyle = tg; ctx.fill();
    ctx.lineWidth = 3.2; ctx.strokeStyle = "#05070a"; ctx.stroke();   // v0.43.0 更粗的卡通墨线
    /* 两侧肩甲：小圆角块，仅比制服亮一档 + 粗描边 */
    for(const sd of [-1, 1]){
      ctx.save(); ctx.translate(-r*0.04, sd*r*0.66); ctx.rotate(sd*0.42);
      ctx.fillStyle = "#05070a"; this._rr(ctx, -r*0.28, -r*0.20, r*0.52, r*0.40, r*0.14); ctx.fill();
      ctx.fillStyle = uniformHi; this._rr(ctx, -r*0.23, -r*0.15, r*0.42, r*0.28, r*0.10); ctx.fill();
      ctx.fillStyle = "rgba(255,255,255,0.16)"; this._rr(ctx, -r*0.19, -r*0.12, r*0.30, r*0.08, r*0.04); ctx.fill();
      ctx.restore();
    }

    ctx.fillStyle = "rgba(0,0,0,0.30)";
    this._rr(ctx, -r*0.32, -r*0.52, r*0.66, r*1.02, r*0.16); ctx.fill();
    ctx.fillStyle = armored ? "#252e36" : "#2c363d";
    this._rr(ctx, -r*0.34, -r*0.48, r*0.62, r*0.96, r*0.14); ctx.fill();
    ctx.strokeStyle = "rgba(255,255,255,0.14)"; ctx.lineWidth = 1.1;
    this._rr(ctx, -r*0.31, -r*0.45, r*0.56, r*0.88, r*0.12); ctx.stroke();
    /* 胸前弹匣袋：只画两格，小尺寸下不糊成噪点 */
    for(let i=-1;i<=1;i+=2){
      ctx.fillStyle = "#141a1f";
      this._rr(ctx, r*0.10, i*r*0.22 - r*0.11, r*0.22, r*0.22, r*0.05); ctx.fill();
    }
    /* 高等级护甲 / 精英：窄亮边 */
    if(o.armorTier >= 3 || o.bounty || o.smart || o.arch){
      const ac = (o.armorTier>=3 && typeof ARMOR_TIER_COLOR !== "undefined" && ARMOR_TIER_COLOR[o.armorTier])
        || (o.bounty ? "#ffd23f" : "rgba(255,210,63,0.75)");
      ctx.strokeStyle = ac; ctx.lineWidth = 1.8;
      this._rr(ctx, -r*0.33, -r*0.49, r*0.60, r*0.98, r*0.15); ctx.stroke();
    }

    /* ---- 阵容色臂章：肩侧一小条 ---- */
    ctx.strokeStyle = accent; ctx.lineWidth = Math.max(1.3, r*0.08); ctx.lineCap = "round";
    ctx.globalAlpha = 0.95;
    ctx.beginPath(); ctx.moveTo(-r*0.12, r*0.58); ctx.lineTo(r*0.06, r*0.56); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(-r*0.12, -r*0.58); ctx.lineTo(r*0.06, -r*0.56); ctx.stroke();
    ctx.globalAlpha = 1;
    ctx.restore();

    /* ---- 枪械（在躯干之上、手臂之下） ---- */
    if(drawWeapon) drawWeapon();

    /* ---- 手臂 + 手套 + 头 ---- */
    ctx.save();
    ctx.translate(o.x, o.y);
    ctx.rotate(o.angle || 0);
    ctx.translate(bob, 0);

    const armCol = this._tint(accent, 0.34);
    const gloveCol = "#12191d";
    const rh = { x:r*0.42, y:r*0.84 };
    const lh = reload ? { x:r*0.24, y:r*0.52 }
              : hasGun ? { x:r*0.84, y:r*0.54 }
              : { x:r*0.58, y:-r*0.10 };
    this._limb(ctx, [0, r*0.60, r*0.16, r*0.80, rh.x, rh.y], r*0.26, armCol, "#05070a");
    this._limb(ctx, [0, -r*0.60, r*0.28, -r*0.34, lh.x, lh.y], r*0.24, armCol, "#05070a");
    const glove = (h, rad)=>{
      ctx.beginPath(); ctx.arc(h.x, h.y, rad, 0, 6.2832);
      ctx.fillStyle = gloveCol; ctx.fill();
      ctx.strokeStyle = "#05070a"; ctx.lineWidth = 2; ctx.stroke();
    };
    glove(lh, r*0.17);
    glove(rh, r*0.19);

    /* 头 / 头盔：比躯干亮一档，面罩用阵容色 */
    const hx = r*0.16, hy = 0, hr = r*0.50;
    const hg = ctx.createRadialGradient(hx - hr*0.30, hy - hr*0.35, hr*0.08, hx, hy, hr*1.05);
    hg.addColorStop(0, this._tint(accent, 0.48)); hg.addColorStop(0.7, uniformHi); hg.addColorStop(1, uniform);
    ctx.beginPath(); ctx.arc(hx, hy, hr, 0, 6.2832);
    ctx.fillStyle = hg; ctx.fill();
    ctx.strokeStyle = "#05070a"; ctx.lineWidth = 3.2; ctx.stroke();
    /* 头盔硬边高光块（卡通两阶受光） */
    ctx.beginPath(); ctx.arc(hx - hr*0.18, hy - hr*0.22, hr*0.34, Math.PI*1.05, Math.PI*1.65);
    ctx.strokeStyle = "rgba(255,255,255,0.34)"; ctx.lineWidth = Math.max(1.4, hr*0.16); ctx.lineCap = "round"; ctx.stroke();

    const helm = playerLike || o.cls === "pmc" || o.arch || o.smart;
    if(helm){
      /* 头盔高光弧 */
      ctx.beginPath(); ctx.arc(hx, hy, hr*0.72, -Math.PI*0.75, -Math.PI*0.15);
      ctx.strokeStyle = "rgba(255,255,255,0.20)"; ctx.lineWidth = hr*0.16; ctx.lineCap = "round"; ctx.stroke();
      /* 护目镜：深色镜片 + 阵容色反光条 */
      ctx.save(); ctx.translate(hx + hr*0.40, 0);
      ctx.fillStyle = "#060b10";
      this._rr(ctx, -hr*0.34, -hr*0.60, hr*0.62, hr*1.20, hr*0.24); ctx.fill();
      ctx.strokeStyle = "#03060a"; ctx.lineWidth = 1.4; ctx.stroke();
      const vis = playerLike ? (o.isPlayer ? "#7ff0ff" : "#8fe0a0")
                : (o.smart || o.arch ? "#ffc14d" : "#ff7a66");
      ctx.fillStyle = vis;
      this._rr(ctx, -hr*0.16, -hr*0.42, hr*0.20, hr*0.84, hr*0.10); ctx.fill();
      ctx.restore();
    } else {
      /* Scav：兜帽 + 蒙面 */
      ctx.beginPath(); ctx.arc(hx, hy, hr*0.84, 0, 6.2832);
      ctx.fillStyle = "rgba(0,0,0,0.26)"; ctx.fill();
      ctx.fillStyle = "#1a1f22";
      this._rr(ctx, hx + hr*0.16, -hr*0.56, hr*0.58, hr*1.12, hr*0.24); ctx.fill();
      ctx.fillStyle = "#ffb08a";
      ctx.fillRect(hx + hr*0.34, -hr*0.22, hr*0.18, hr*0.11);
      ctx.fillRect(hx + hr*0.34, hr*0.11, hr*0.18, hr*0.11);
    }

    /* 原型特征 */
    if(o.arch === "sniper"){
      ctx.strokeStyle = "rgba(94,112,72,0.85)"; ctx.lineWidth = r*0.08; ctx.lineCap = "round";
      for(let i=-2;i<=2;i++){
        ctx.beginPath(); ctx.moveTo(-r*0.08, i*r*0.18);
        ctx.quadraticCurveTo(-r*0.42, i*r*0.32, -r*0.62, i*r*0.48); ctx.stroke();
      }
    }
    if(o.arch === "wraith"){
      ctx.strokeStyle = "rgba(176,97,255,0.55)"; ctx.lineWidth = 1.6;
      for(let i=0;i<2;i++){
        ctx.beginPath(); ctx.arc(-r*0.2, 0, r*(0.9+i*0.18), 1.9, 4.38); ctx.stroke();
      }
    }
    if(o.arch === "shieldbearer"){
      ctx.beginPath(); ctx.arc(r*0.10, 0, r*1.20, -1.02, 1.02);
      ctx.strokeStyle = "rgba(126,198,255,0.22)"; ctx.lineWidth = r*0.44; ctx.stroke();
      ctx.strokeStyle = "rgba(170,225,255,0.78)"; ctx.lineWidth = r*0.10; ctx.stroke();
    }
    /* v0.44.0：开火抛壳 —— 每发一枚铜色弹壳从右后抛出并下落淡出（muzzleT 驱动，无需新状态） */
    if((o.muzzleT||0) > 0 && o.gun){
      const eph=1-Math.max(0,Math.min(1,(o.muzzleT||0)/0.075));
      ctx.save();
      ctx.translate(r*0.16 + eph*r*1.35, r*0.92 - eph*r*0.85 + eph*eph*r*0.75);
      ctx.rotate(eph*8.8);
      ctx.fillStyle="rgba(214,176,92,"+(0.9*(1-eph*eph)).toFixed(2)+")";
      ctx.fillRect(-r*0.11, -r*0.045, r*0.24, r*0.09);
      ctx.fillStyle="rgba(255,236,170,"+(0.5*(1-eph)).toFixed(2)+")";
      ctx.fillRect(-r*0.08, -r*0.045, r*0.12, r*0.035);
      ctx.restore();
    }
    ctx.restore();
  },

  /* AI 用的轻量枪械轮廓（比玩家模型便宜，但不再是单线） */
  aiGun(ctx, o, r){
    const g = o.gun;
    if(!g) return;
    const ang = o.angle || 0, ca = Math.cos(ang), sa = Math.sin(ang);
    const k = (r/15) * 1.15;
    const spec = (typeof gunModelSpec === "function") ? gunModelSpec(g) : { len:30, stock:true, barrel:20 };
    const len = spec.len * k, bar = spec.barrel * k * 0.62;
    const col = (g.element && g.element !== "none" && ELEMENTS[g.element]) ? ELEMENTS[g.element].color : "#39424b";
    ctx.save();
    ctx.translate(o.x + ca*r*0.40 - sa*r*0.86, o.y + sa*r*0.40 + ca*r*0.86);
    ctx.rotate(ang);
    ctx.translate(-(o.kick||0)*1.1, 0);
    ctx.fillStyle = "#151a1f"; ctx.strokeStyle = "#07090c"; ctx.lineWidth = 1.2;
    /* 枪托 */
    if(spec.stock){
      ctx.beginPath(); ctx.moveTo(-len*0.62, -3*k); ctx.lineTo(-len*0.28, -4*k);
      ctx.lineTo(-len*0.28, 4*k); ctx.lineTo(-len*0.62, 3*k); ctx.closePath(); ctx.fill(); ctx.stroke();
    }
    /* 机匣 */
    this._rr(ctx, -len*0.30, -4.5*k, len*0.55, 9*k, 1.6*k); ctx.fill(); ctx.stroke();
    /* 枪管 + 元素色 */
    ctx.fillStyle = col; ctx.fillRect(len*0.24, -2*k, bar, 4*k);
    /* 弹匣 */
    if(g.type !== "pistol" && g.type !== "shotgun"){
      ctx.fillStyle = "#1b2128"; ctx.fillRect(-len*0.04, 4*k, 3.2*k, 8*k);
    }
    /* 瞄具金点 */
    if(spec.optic || spec.scope){
      ctx.fillStyle = "#ffd23f"; ctx.beginPath(); ctx.arc(len*0.04, -5*k, 1.5*k, 0, 6.2832); ctx.fill();
    }
    ctx.restore();
  },

  /* ===================== 地图 / 环境点缀（v0.42.0） ===================== */

  _hash(x, y){
    let n = (Math.imul(x|0, 374761393) + Math.imul(y|0, 668265263)) | 0;
    n = Math.imul(n ^ (n >>> 13), 1274126177);
    return ((n ^ (n >>> 16)) >>> 0) / 4294967296;
  },

  /* 地面碎屑 / 草簇 / 浅裂纹：按 88px 网格确定性生成，只画视野内，
     叠在分区底色与道路之上（建筑地面随后盖住它）。 */
  groundDetail(ctx, cam, vw, vh){
    const CELL = 88;
    const gx0 = Math.floor((cam.x - 20) / CELL), gx1 = Math.floor((cam.x + vw + 20) / CELL);
    const gy0 = Math.floor((cam.y - 20) / CELL), gy1 = Math.floor((cam.y + vh + 20) / CELL);
    for(let gy = gy0; gy <= gy1; gy++){
      for(let gx = gx0; gx <= gx1; gx++){
        const h = this._hash(gx * 5 + 17, gy * 9 + 31);
        if(h < 0.18) continue;
        const cx = gx * CELL + this._hash(gx + 1, gy + 2) * CELL;
        const cy = gy * CELL + this._hash(gx + 7, gy + 3) * CELL;
        if(h < 0.48){
          /* 碎石：1~3 颗小石子，带一个更亮的高光面 */
          const n = 1 + Math.floor(this._hash(gx + 3, gy + 5) * 3);
          for(let k = 0; k < n; k++){
            const ox = (this._hash(gx * 3 + k, gy * 7 + k) - 0.5) * 46;
            const oy = (this._hash(gx * 11 + k, gy * 5 + k) - 0.5) * 38;
            const sz = 1.6 + this._hash(gx + k, gy + k) * 2.2;
            ctx.fillStyle = "rgba(168,180,170,0.24)";
            ctx.fillRect(cx + ox, cy + oy, sz, sz * 0.8);
            ctx.fillStyle = "rgba(0,0,0,0.34)";
            ctx.fillRect(cx + ox + 1.5, cy + oy + 1.8, sz, 1.4);
          }
        } else if(h < 0.62){
          /* 泥地/积尘浅斑 */
          ctx.fillStyle = "rgba(146,128,96,0.11)";
          ctx.beginPath();
          ctx.ellipse(cx, cy, 18 + this._hash(gx, gy) * 22, 10 + this._hash(gx + 2, gy + 4) * 12, h * 3.1, 0, 6.2832);
          ctx.fill();
        } else if(h < 0.84){
          /* 草簇 */
          ctx.strokeStyle = "rgba(104,148,80,0.55)"; ctx.lineWidth = 1.5; ctx.lineCap = "round";
          const base = this._hash(gx + 4, gy + 6) * 6.283;
          for(let k = 0; k < 4; k++){
            const ang = base + k * 0.45 - 0.7;
            ctx.beginPath(); ctx.moveTo(cx, cy);
            ctx.quadraticCurveTo(cx + Math.cos(ang) * 5, cy + Math.sin(ang) * 5 - 3,
                                 cx + Math.cos(ang) * 9, cy + Math.sin(ang) * 9);
            ctx.stroke();
          }
        } else if(h < 0.92){
          /* 地表浅裂纹 */
          ctx.strokeStyle = "rgba(158,170,160,0.20)"; ctx.lineWidth = 1.2;
          const a = this._hash(gx + 8, gy + 1) * 6.283, len = 14 + this._hash(gx + 2, gy + 2) * 20;
          ctx.beginPath(); ctx.moveTo(cx, cy);
          ctx.lineTo(cx + Math.cos(a) * len, cy + Math.sin(a) * len);
          ctx.lineTo(cx + Math.cos(a + 0.4) * len * 1.5, cy + Math.sin(a + 0.4) * len * 1.5);
          ctx.stroke();
        } else if(h < 0.97){
          /* 雨后的浅水洼：深蓝灰底 + 一条反光 */
          const rx = 14 + this._hash(gx + 2, gy + 8) * 16;
          ctx.fillStyle = "rgba(38,62,74,0.30)";
          ctx.beginPath(); ctx.ellipse(cx, cy, rx, rx * 0.48, h * 2.2, 0, 6.2832); ctx.fill();
          ctx.strokeStyle = "rgba(160,205,220,0.18)"; ctx.lineWidth = 1;
          ctx.beginPath(); ctx.ellipse(cx - rx * 0.2, cy - rx * 0.12, rx * 0.5, rx * 0.18, h * 2.2, 3.4, 5.4); ctx.stroke();
        }
      }
    }
  },

  /* 道路：路肩 / 边线 / 磨损斑，让沥青路不再是一块纯色矩形 */
  roadDetail(ctx, rd){
    const x = rd.x, y = rd.y, w = rd.w, h = rd.h;
    if(w >= h){
      ctx.fillStyle = "rgba(0,0,0,0.26)"; ctx.fillRect(x, y, w, 3); ctx.fillRect(x, y + h - 3, w, 3);
      ctx.fillStyle = "rgba(200,195,170,0.24)"; ctx.fillRect(x, y + 4, w, 1.5); ctx.fillRect(x, y + h - 5.5, w, 1.5);
      ctx.fillStyle = "rgba(0,0,0,0.26)";
      for(let sx = x + 40; sx < x + w; sx += 170){
        const hh = 8 + this._hash(Math.round(sx), Math.round(y)) * 20;
        ctx.fillRect(sx, y + h * 0.5 - hh * 0.5, 34, hh);
      }
    } else {
      ctx.fillStyle = "rgba(0,0,0,0.26)"; ctx.fillRect(x, y, 3, h); ctx.fillRect(x + w - 3, y, 3, h);
      ctx.fillStyle = "rgba(200,195,170,0.24)"; ctx.fillRect(x + 4, y, 1.5, h); ctx.fillRect(x + w - 5.5, y, 1.5, h);
      ctx.fillStyle = "rgba(0,0,0,0.26)";
      for(let sy = y + 40; sy < y + h; sy += 170){
        const hw = 8 + this._hash(Math.round(x), Math.round(sy)) * 20;
        ctx.fillRect(x + w * 0.5 - hw * 0.5, sy, hw, 34);
      }
    }
  },

  /* 室内地面：不再是一整块纯黑；带轻微明暗分区，室内结构能看见 */
  roomFloor(ctx, rm){
    const x = rm.x, y = rm.y, w = rm.w, h = rm.h;
    ctx.fillStyle = rm.extract ? "#28492f" : "#121a1f";
    ctx.fillRect(x, y, w, h);
    if(!rm.extract){
      const h1 = this._hash(Math.round(x / 48), Math.round(y / 48));
      if(h1 > 0.5){ ctx.fillStyle = "rgba(255,255,255,0.045)"; ctx.fillRect(x, y, w * 0.52, h); }
      else { ctx.fillStyle = "rgba(255,255,255,0.045)"; ctx.fillRect(x, y, w, h * 0.52); }
      ctx.fillStyle = "rgba(0,0,0,0.10)"; ctx.fillRect(x, y, w, h);
      /* 大块棋盘地砖：让室内地面有可辨的铺装纹理（每块 100px，交替极淡明暗） */
      const TS = 100;
      ctx.fillStyle = "rgba(255,255,255,0.030)";
      for(let gy = 0; gy * TS < h; gy++){
        for(let gx = (gy & 1); gx * TS < w; gx += 2){
          ctx.fillRect(x + gx * TS, y + gy * TS, Math.min(TS, w - gx * TS), Math.min(TS, h - gy * TS));
        }
      }
    }
  },

  /* 墙体：投影 + 顶面高光 + 板缝 + 角柱 + 锈迹，不再是一条扁平灰条 */
  wall(ctx, w){
    const x = w.x, y = w.y, ww = w.w, wh = w.h;
    if(w.dam){
      ctx.fillStyle = "rgba(0,0,0,0.40)"; ctx.fillRect(x + 5, y + 6, ww, wh);
      ctx.fillStyle = "#4b545c"; ctx.fillRect(x, y, ww, wh);
      /* 坝顶护栏 + 迎水面水痕 */
      ctx.fillStyle = "rgba(208,222,232,0.24)"; ctx.fillRect(x, y, ww, 5);
      ctx.fillStyle = "rgba(10,14,17,0.48)"; ctx.fillRect(x, y + wh - 7, ww, 7);
      ctx.fillStyle = "rgba(0,0,0,0.18)";
      for(let sx = x + 44; sx < x + ww - 10; sx += 58) ctx.fillRect(sx, y + 6, 2, wh - 13);
      ctx.fillStyle = "rgba(170,190,200,0.25)";
      for(let sx = x + 12; sx < x + ww - 8; sx += 92) ctx.fillRect(sx, y + 2, 5, 6);
      ctx.strokeStyle = "rgba(120,170,200,0.30)"; ctx.lineWidth = 2;
      for(let sx = x + 26; sx < x + ww - 10; sx += 58){
        ctx.beginPath(); ctx.moveTo(sx, y + wh - 4); ctx.lineTo(sx, y + wh - 4 - Math.min(26, wh * 0.4)); ctx.stroke();
      }
      ctx.strokeStyle = "#070a0c"; ctx.lineWidth = 2; ctx.strokeRect(x, y, ww, wh);
      return;
    }
    /* 投影 */
    ctx.fillStyle = "rgba(0,0,0,0.34)"; ctx.fillRect(x + 4, y + 5, ww, wh);
    /* 墙身 */
    ctx.fillStyle = "#3a464d"; ctx.fillRect(x, y, ww, wh);
    /* 顶面受光 / 底部压暗 */
    const topH = Math.min(4, wh * 0.30), botH = Math.min(4, wh * 0.30);
    ctx.fillStyle = "rgba(196,220,230,0.38)"; ctx.fillRect(x, y, ww, topH);
    ctx.fillStyle = "rgba(0,0,0,0.30)"; ctx.fillRect(x, y + wh - botH, ww, botH);
    /* 混凝土板缝（沿长边按 48px 分缝） */
    if(ww >= wh){
      for(let sx = x + 48; sx < x + ww - 14; sx += 48){
        ctx.fillStyle = "rgba(0,0,0,0.24)"; ctx.fillRect(sx, y + topH, 2, Math.max(1, wh - topH - botH));
        ctx.fillStyle = "rgba(255,255,255,0.10)"; ctx.fillRect(sx + 2, y + topH, 1, Math.max(1, wh - topH - botH));
      }
      /* 顶面内侧一条淡淡的结构线 */
      ctx.fillStyle = "rgba(130,155,165,0.10)"; ctx.fillRect(x + 1, y + wh * 0.42, ww - 2, 1);
    } else {
      for(let sy = y + 48; sy < y + wh - 14; sy += 48){
        ctx.fillStyle = "rgba(0,0,0,0.24)"; ctx.fillRect(x + 3, sy, Math.max(1, ww - 6), 2);
        ctx.fillStyle = "rgba(255,255,255,0.10)"; ctx.fillRect(x + 3, sy + 2, Math.max(1, ww - 6), 1);
      }
      ctx.fillStyle = "rgba(130,155,165,0.10)"; ctx.fillRect(x + ww * 0.42, y + 1, 1, wh - 2);
    }
    /* 角柱螺栓 */
    ctx.fillStyle = "rgba(0,0,0,0.38)";
    ctx.fillRect(x + 3, y + 3, 3, 3); ctx.fillRect(x + ww - 6, y + 3, 3, 3);
    ctx.fillRect(x + 3, y + wh - 6, 3, 3); ctx.fillRect(x + ww - 6, y + wh - 6, 3, 3);
    /* 局部锈迹 / 苔痕（确定性，避免每帧闪烁） */
    const hv = this._hash(Math.round(x / 16), Math.round(y / 16));
    if(hv > 0.62){
      ctx.fillStyle = "rgba(104,76,44,0.16)";
      ctx.fillRect(x + ww * 0.18 + hv * 10, y + wh - 4, ww * 0.20, 4);
    }
    if(hv < 0.18){
      ctx.fillStyle = "rgba(70,98,62,0.14)";
      ctx.fillRect(x + ww * 0.62, y + 1, ww * 0.18, 3);
    }
    /* 清晰描边 + 内沿高光 */
    ctx.strokeStyle = "#06080a"; ctx.lineWidth = 2; ctx.strokeRect(x, y, ww, wh);
    ctx.strokeStyle = "rgba(190,210,220,0.09)"; ctx.lineWidth = 1;
    ctx.strokeRect(x + 2.5, y + 2.5, ww - 5, wh - 5);
  },
};
