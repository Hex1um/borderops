/* =========================================================================
 * fpview.js — 第一人称视图渲染器（纯 Canvas 2D 软件渲染，零依赖）
 *   地面 = 2D 地物的真透视投影；墙体 = 按方块面光栅化 + 逐列深度缓冲
 *
 *   不做第二套游戏逻辑：直接读 Raid 已有的 walls / props / roomRects /
 *   yards / roads / forests / waterCircles / reservoirRect / bridges /
 *   ops / containers / grounds / shops / extracts / gadgets / floodlights，
 *   把同一份 2D 世界数据投射成第一人称画面。
 *
 *   v0.19.0 起与 2D 场景逐层对齐：
 *     · 地面：分区底色（_hash2 网格）→ 密林 → 道路 → 水面 / 水库 → 桥 → 院子 → 房间
 *     · 墙体：取 2D 同款 #272d31 / 坝体冷灰，带板缝、上下沿、距离雾
 *     · 装饰：树 / 灌木 / 岩石 / 集装箱 / 卡车 / 木箱 / 油桶 / 沙袋 / 路障…
 *     · 光照：与 2D _lightLayer 同色温的暖光——玩家手电（560 射程）+ 静态探照灯
 *
 *   拾取、AI、伤害、撤离、联机快照在 2D / 3D 下完全一致，切换零状态迁移。
 * ========================================================================= */

const FPView = {
  FOV: Math.PI*0.40,     // 72° 水平视角（略宽于 60°，近距离墙体不再糊满屏）
  WALL_H: 168,           // 墙体世界高度
  EYE_H: 84,             // 视点离地高度
  MAX_D: 2600,           // 最远可见距离（同时是雾的终点）
  MIN_D: 22,             // 近裁剪：贴脸墙不参与求交，避免投影爆炸
  CELL: 256,             // 参照网格（地面分区 / 网格间距对照用）
  LIGHT_REACH: 560,      // 与 raid.js _lightLayer 的手电射程一致

  _zbuf: null,
  _cols: 0,
  _step: 3,
  _colors: null,
  _shells: [],          // 抛出的弹壳（屏幕空间，开火时生成）
  _smoke: [],           // 枪口烟（屏幕空间）
  _lm: 0,               // 上一帧 muzzleT，用于检测开火上升沿

  /* 面法线明暗：0 = X 面（与视轴垂直，最亮），1 = Z 面（侧向，压暗）
     色阶 0 = 最远（融进雾里），15 = 最近（2D 同款 #272d31） */
  _initColors(){
    if(this._colors) return;
    const haze = [26, 35, 41];
    const base = [[39, 45, 49], [29, 34, 38]];       // 与 2D 墙体填充 #272d31 一致，Z 面压暗
    this._colors = [];
    for(let s=0;s<2;s++){
      const arr=[];
      for(let i=0;i<16;i++){
        const m = 0.26 + 0.74*(i/15);
        arr.push(`rgb(${Math.round(haze[0]+(base[s][0]-haze[0])*m)},${Math.round(haze[1]+(base[s][1]-haze[1])*m)},${Math.round(haze[2]+(base[s][2]-haze[2])*m)})`);
      }
      this._colors.push(arr);
    }
  },

  render(ctx, game, R){
    const p = R.player;
    const v = game.view, w = v.w, h = v.h;
    if(!p || w < 2 || h < 2) return;

    /* 开局 / 切维度时按「最开阔方向」定一次朝向，避免一睁眼糊在墙柱上 */
    if(typeof ViewMode !== "undefined" && ViewMode.ensureYaw) ViewMode.ensureYaw(R);

    this._initColors();
    const yaw = ViewMode.yaw;
    const ca = Math.cos(yaw), sa = Math.sin(yaw);
    const proj = (w/2) / Math.tan(this.FOV/2);
    /* v0.33.0：俯仰直接移动地平线 —— 天空/墙/地面/精灵/光照全以 horizon 为垂直基准，
       所以一处改动就能让整个 3D 世界跟着抬头/低头。 */
    const pitch = (typeof ViewMode!=="undefined" && ViewMode.pitch) ? ViewMode.pitch : 0;
    const horizon = h*0.5 + pitch*proj;
    const step = w > 1100 ? 3 : 2;
    const n = Math.ceil(w/step);
    if(!this._zbuf || this._zbuf.length < n){
      this._zbuf = new Float32Array(n);
    }
    this._cols = n;
    this._step = step;

    ctx.save();
    this._sky(ctx, w, h, horizon);
    /* 画家算法三段式：算遮挡深度（只写 _zbuf） → 铺地面 → 按面画墙盖住地面 → 精灵 */
    this._setProj(p, w, h, horizon, proj, yaw, ca, sa);
    const near = this._castWalls(ctx, R, p, w, h, horizon, proj, yaw, step, n);
    this._floorLayer(ctx, R, p, w, h, horizon, proj, yaw);
    this._paintWalls(ctx, near);
    this._drawSprites(ctx, R, p, w, h, horizon, proj, yaw, ca, sa, step, n, near);
    this._lighting(ctx, R, p, w, h, horizon, proj, yaw, ca, sa);
    this._motes(ctx, w, h);
    this._drawWeapon(ctx, R, w, h);
    this._crosshair(ctx, R, w, h);
    ctx.restore();
  },

  /* ----------------------------- 天空 ----------------------------- */
  _sky(ctx, w, h, horizon){
    const sky = ctx.createLinearGradient(0, 0, 0, horizon);
    sky.addColorStop(0, "#070a0d");
    sky.addColorStop(0.65, "#111a20");
    sky.addColorStop(1, "#26313a");
    ctx.fillStyle = sky; ctx.fillRect(0, 0, w, horizon);

    // 地表反光把地平线托亮一点，避免上半屏死黑
    const haze = ctx.createLinearGradient(0, horizon-70, 0, horizon+6);
    haze.addColorStop(0, "rgba(38,49,58,0)");
    haze.addColorStop(1, "rgba(58,72,82,0.55)");
    ctx.fillStyle = haze; ctx.fillRect(0, horizon-70, w, 76);
  },

  _castWalls(ctx, R, p, w, h, horizon, proj, yaw, step, n){
    const src = R.walls || [];
    let pool = (typeof R._nearWalls === "function") ? R._nearWalls(p.x, p.y, this.MAX_D) : src;

    /* 预筛：一次算好每面墙的「方位角 + 角半径」。
       内层是 400 多列 × 上千面墙，逐个做 slab 求交是这一帧最贵的地方；
       先用方位角把不在该列视锥里的墙剔掉，能砍掉九成以上。 */
    const near = [];
    const TAU = Math.PI*2;
    /* v0.34.3（用户实机 profiling：_castWalls 最粗）：FOV 预筛。
       旧版把 360° 内所有近墙都塞进 near，逐列循环时再靠 halfAng 一个个 continue ——
       O(列数 × 墙数) 里约四分之三的墙根本不可能被任何一列命中（FOV 约 90°）。
       这里先算整面墙的角区间，与视野完全不相交的直接整面跳过，near 能瘦一大圈。 */
    const halfFov = Math.atan((w*0.5)/proj) + 0.02;
    const yawN = Math.atan2(Math.sin(yaw), Math.cos(yaw));   // 归一化，便于环形比较
    for(let i=0;i<pool.length;i++){
      const wl = pool[i];
      /* 掩体（灌木 / 岩石 / 木箱 / 油桶 / 沙袋 / 卡车…）同时登记在 walls 与 props 里：
       * walls 那份只给 2D 碰撞与视线用，2D 渲染那边本来就 `kind!=="wall"` 跳过。
       * 3D 若不过滤，它们会被当成 168 高的墙体画成一片灰板，而精灵贴片正好卡在板子里
       * —— 玩家看到的就是「片状物品嵌在墙里」。这里跟 2D 一样只收真正的墙。 */
      if((wl.kind || "wall") !== "wall") continue;
      // 站在墙里（出生点容差 / 贴墙滑行）时忽略这一面，否则整屏糊死
      if(p.x >= wl.x-0.5 && p.x <= wl.x+wl.w+0.5 && p.y >= wl.y-0.5 && p.y <= wl.y+wl.h+0.5) continue;
      const cx = wl.x + wl.w/2, cy = wl.y + wl.h/2;
      const dx0 = cx-p.x, dy0 = cy-p.y;
      if(Math.abs(dx0) > this.MAX_D + wl.w/2) continue;
      if(Math.abs(dy0) > this.MAX_D + wl.h/2) continue;
      const dist = Math.hypot(dx0, dy0);
      const rad = Math.hypot(wl.w, wl.h)/2;
      if(dist - rad > this.MAX_D) continue;
      // 包围圆含相机时不裁角度（贴墙时整面墙都在视野里）
      const halfAng = (dist <= rad + 1) ? Math.PI : Math.atan2(rad, dist-rad) + 0.02;
      const ac = Math.atan2(dy0, dx0);
      if(halfAng < Math.PI){
        let da = ac - yawN;
        if(da > Math.PI) da -= TAU; else if(da < -Math.PI) da += TAU;
        if(da - halfAng > halfFov || da + halfAng < -halfFov) continue;   // 完全不在视野里
      }
      near.push({ wl, ac, halfAng });
    }
    const MAX = this.MAX_D, MIND = this.MIN_D;

    /* 逐列求「最近墙面距离」——只写深度缓冲，供精灵遮挡使用。
     * v0.19.2 起墙面几何不再从这里出：逐列矩形是「墙壁伸缩」的根源，见 _paintWalls。 */
    for(let c=0; c<n; c++){
      const sx = c*step;
      const a = yaw + Math.atan((sx + step*0.5 - w/2)/proj);
      const dx = Math.cos(a), dy = Math.sin(a);
      const adx = Math.abs(dx) < 1e-9, ady = Math.abs(dy) < 1e-9;
      let best = MAX;

      for(let i=0;i<near.length;i++){
        const item = near[i], wl = item.wl;
        // 方位角粗筛：这一列根本不朝这面墙，直接跳过
        if(item.halfAng < Math.PI){
          let da = a - item.ac;
          if(da > Math.PI) da -= TAU; else if(da < -Math.PI) da += TAU;
          if(da > item.halfAng || da < -item.halfAng) continue;
        }
        let tmin = MIND, tmax = best;
        if(adx){ if(p.x < wl.x || p.x > wl.x+wl.w) continue; }
        else {
          let t1 = (wl.x-p.x)/dx, t2 = (wl.x+wl.w-p.x)/dx;
          if(t1 > t2){ const t=t1; t1=t2; t2=t; }
          if(t1 > tmin){ tmin=t1; }
          if(t2 < tmax) tmax=t2;
          if(tmin > tmax) continue;
        }
        if(ady){ if(p.y < wl.y || p.y > wl.y+wl.h) continue; }
        else {
          let t1 = (wl.y-p.y)/dy, t2 = (wl.y+wl.h-p.y)/dy;
          if(t1 > t2){ const t=t1; t1=t2; t2=t; }
          if(t1 > tmin){ tmin=t1; }
          if(t2 < tmax) tmax=t2;
          if(tmin > tmax) continue;
        }
        if(tmin < best) best = tmin;
      }

      /* 存「沿视轴的垂直深度」而不是射线长度：
       * t 沿射线量、精灵用垂直深度比，屏幕两侧 t 会系统性地大于真实深度，
       * 于是贴在墙前的精灵在画面边缘会「穿」到墙后面去（看着像一片纸嵌进墙里）。 */
      this._zbuf[c] = best * Math.cos(a - yaw);
    }

    return near;
  },

  /* ===================== 墙面：按「面」渲染（v0.19.2 · Minecraft 式） =====================
   *
   *  上一版为了省绘制调用，把「颜色相同的相邻列」合批成一次 fillRect —— 整段墙共用
   *  一个 yTop/yBot，墙面因此退化成矩形（正确形状是梯形）；批次边界还随移动不断变化，
   *  屏幕上看就成了「墙壁在伸缩」。这里改成按面渲染：
   *
   *    每面墙 = 一个长方体 · 只画朝向相机的侧面（最多 2 个）
   *    每个侧面 = 4 个世界顶点 → 近平面裁剪 → 透视投影 → 填充
   *    面内的板缝 / 水平缝 / 墙裙 / 顶沿都在世界空间里定位后再投影，天然跟着透视收拢
   *
   *  明暗按面法线固定（X 面亮、Z 面暗），与《我的世界》一致：不管怎么转身、
   *  同一个面的亮度都不变，眼睛就不会读到「明暗在流动」。
   *
   *  性能约束：单帧最多几百个面，所以
   *    · 顶点缓冲复用，热路径不分配数组（每帧上千个临时数组是最大的一笔开销）
   *    · 不用 createLinearGradient（每面一个渐变对象，几百个直接吃掉 20ms）
   *      长墙改成沿长度切 ≤3 段、每段一个雾阶，肉眼是连续渐变，代价只是几次 fill
   * ====================================================================================== */

  _fq: null,       // 复用的四点世界坐标缓冲
  _fs: null,       // 复用的四点屏幕坐标缓冲

  /* 世界点 (x, y, 世界高度 hgt) → [sx, sy, depth]；在相机后方返回 null
     （面渲染的热路径不调它，见 _facePoly；这条给缝线 / 顶沿用，数量少） */
  _p3(x, y, hgt){
    const c = this._pf;
    const rx = x-c.p.x, ry = y-c.p.y;
    const d = rx*c.ca + ry*c.sa;
    if(d < 8) return null;
    const lat = -rx*c.sa + ry*c.ca;
    return [c.w/2 + (lat/d)*c.proj, c.horizon + ((this.EYE_H-hgt)/d)*c.proj, d];
  },

  /* 三维顶点多边形裁到 depth >= near（Sutherland–Hodgman，只裁一个平面） */
  _clipNear3(pts, near){
    const c = this._pf, ca = c.ca, sa = c.sa, px = c.p.x, py = c.p.y;
    const out = [];
    for(let i=0;i<pts.length;i++){
      const a = pts[i], b = pts[(i+1)%pts.length];
      const da = (a[0]-px)*ca + (a[1]-py)*sa - near;
      const db = (b[0]-px)*ca + (b[1]-py)*sa - near;
      if(da >= 0) out.push(a);
      if((da >= 0) !== (db >= 0)){
        const t = da/(da-db);
        out.push([a[0]+(b[0]-a[0])*t, a[1]+(b[1]-a[1])*t, a[2]+(b[2]-a[2])*t]);
      }
    }
    return out;
  },

  /* 把一个世界矩形面 (x0,y0)-(x1,y1) × 高度 [h0,h1] 建成 ctx path。
     顶点缓冲复用 → 每帧零分配；完全在身后 / 屏幕上太小时返回 false。 */
  _facePoly(ctx, x0, y0, x1, y1, h0, h1){
    const c = this._pf, ca = c.ca, sa = c.sa, px = c.p.x, py = c.p.y;
    const b = this._fq || (this._fq = [[0,0,0],[0,0,0],[0,0,0],[0,0,0]]);
    b[0][0]=x0; b[0][1]=y0; b[0][2]=h0;
    b[1][0]=x1; b[1][1]=y1; b[1][2]=h0;
    b[2][0]=x1; b[2][1]=y1; b[2][2]=h1;
    b[3][0]=x0; b[3][1]=y0; b[3][2]=h1;
    let need = false;
    for(let i=0;i<4;i++){ if((b[i][0]-px)*ca + (b[i][1]-py)*sa < 12){ need = true; break; } }
    const poly = need ? this._clipNear3(b, 12) : b;
    if(poly.length < 3) return false;

    const proj = c.proj, hw = c.w/2, hor = c.horizon, eye = this.EYE_H;
    ctx.beginPath();
    for(let i=0;i<poly.length;i++){
      const rx = poly[i][0]-px, ry = poly[i][1]-py;
      const d = rx*ca + ry*sa;
      if(d < 8) return false;
      const sx = hw + ((-rx*sa + ry*ca)/d)*proj;
      const sy = hor + ((eye-poly[i][2])/d)*proj;
      if(i === 0) ctx.moveTo(sx, sy); else ctx.lineTo(sx, sy);
    }
    ctx.closePath();
    return true;
  },

  /* 距离 → 雾阶（0 = 纯雾，15 = 最近） */
  _fogLvl(d){
    const f = 1 - d/this.MAX_D;
    return Math.max(0, Math.min(15, Math.round((f > 0 ? f : 0)*15)));
  },

  /* 把一条「世界高度 = hh 的水平线」加进当前 path；任一端在身后就放弃 */
  _faceH(ctx, f, hh){
    const p0 = this._p3(f.ax, f.ay, hh), p1 = this._p3(f.bx, f.by, hh);
    if(!p0 || !p1) return false;
    ctx.moveTo(p0[0], p0[1]); ctx.lineTo(p1[0], p1[1]);
    return true;
  },

  _paintWalls(ctx, near){
    const pf = this._pf;
    if(!pf || !near || !near.length) return;
    const P = pf.p, ca = pf.ca, sa = pf.sa, proj = pf.proj;
    const MAX = this.MAX_D;
    const faces = [];

    /* 只收朝向相机的侧面：法线点向相机才画（背面剔除） */
    for(let i=0;i<near.length;i++){
      const wl = near[i].wl;
      const x0 = wl.x, y0 = wl.y, x1 = wl.x+wl.w, y1 = wl.y+wl.h;
      const top = wl.hgt || this.WALL_H;
      if(P.y <= y0) faces.push({ wl, ax:x0, ay:y0, bx:x1, by:y0, top, sh:1 });   // 北面（-Z）
      if(P.y >= y1) faces.push({ wl, ax:x1, ay:y1, bx:x0, by:y1, top, sh:1 });   // 南面（+Z）
      if(P.x <= x0) faces.push({ wl, ax:x0, ay:y1, bx:x0, by:y0, top, sh:0 });   // 西面（-X）
      if(P.x >= x1) faces.push({ wl, ax:x1, ay:y0, bx:x1, by:y1, top, sh:0 });   // 东面（+X）
    }
    if(!faces.length) return;

    const valid = [];
    for(let i=0;i<faces.length;i++){
      const f = faces[i];
      f.d1 = (f.ax-P.x)*ca + (f.ay-P.y)*sa;
      f.d2 = (f.bx-P.x)*ca + (f.by-P.y)*sa;
      f.dm = (f.d1+f.d2)*0.5;
      const dn = f.d1 < f.d2 ? f.d1 : f.d2;
      const df = f.d1 < f.d2 ? f.d2 : f.d1;
      if(df < 14 || dn > MAX) continue;             // 整面在身后 / 整面在雾外
      /* 屏幕上不到 1px 的面直接丢：远墙段有上千段，省下来的是纯利润 */
      const len = Math.abs(f.bx-f.ax) + Math.abs(f.by-f.ay);
      const widthPx = (len/Math.max(14, f.dm))*proj;
      if(widthPx < 1) continue;
      f.len = len; f.widthPx = widthPx;
      valid.push(f);
    }
    if(!valid.length) return;
    valid.sort((a,b)=> b.dm - a.dm);               // 远 → 近（画家算法）

    const step = this._step||3, n = this._cols||0, zb = this._zbuf;
    for(let i=0;i<valid.length;i++){
      const f = valid[i];
      /* v0.22.2：只渲染玩家能看到的墙。_zbuf[c] 是该列最近墙的垂直深度。
         v0.22.3 修正一处会「漏墙」的判定：原来拿 zb 跟这面墙的**中点深度 f.dm**
         比，可一面斜着离开相机的长墙，近端的自身深度远小于 dm，于是近端明明全裸
         也被判成「被挡住」，整面被剔掉 → 屏幕上直接破一个洞（就是玩家说的「透视」）。
         现在每个探针都用**这面墙在该列自己的深度**（沿屏幕横坐标做透视插值）去比，
         探针也从 5 个加到 9 个，保守剔除但不误杀。 */
      if(zb && n>0){
        const latA = -(f.ax-P.x)*sa + (f.ay-P.y)*ca;
        const latB = -(f.bx-P.x)*sa + (f.by-P.y)*ca;
        const d1s = Math.max(14, f.d1), d2s = Math.max(14, f.d2);
        const sxA = pf.w*0.5 + (latA/d1s)*proj;
        const sxB = pf.w*0.5 + (latB/d2s)*proj;
        const lo = Math.max(0, Math.min(n-1, Math.floor(Math.min(sxA,sxB)/step)));
        const hi = Math.max(0, Math.min(n-1, Math.ceil(Math.max(sxA,sxB)/step)));
        const span = sxB - sxA;
        let seen = false;
        for(let k=0;k<9;k++){
          const col = lo + Math.round((hi-lo)*k/8);
          const px = col*step;
          const u = Math.abs(span) < 1e-6 ? 0 : Math.max(0, Math.min(1, (px-sxA)/span));
          const own = 1/((1-u)/d1s + u/d2s);        // 这一列上这面墙自己的深度
          if(zb[col] >= own - 12){ seen = true; break; }
        }
        if(!seen) continue;
      }
      const fog = Math.max(0, Math.min(1, 1 - f.dm/MAX));
      const pal = this._colors[f.sh];

      /* 主体：长墙沿长度切段，每段一个雾阶 —— 视觉上是渐变，代价只有几次 fill。
         避免 createLinearGradient：每面一个渐变对象，几百面就是 20ms 级别。 */
      const pieces = f.len > 420 ? Math.min(3, Math.ceil(f.len/420)) : 1;
      for(let s=0; s<pieces; s++){
        const u0 = s/pieces, u1 = (s+1)/pieces;
        const xa = f.ax+(f.bx-f.ax)*u0, ya = f.ay+(f.by-f.ay)*u0;
        const xb = f.ax+(f.bx-f.ax)*u1, yb = f.ay+(f.by-f.ay)*u1;
        const dm = f.d1+(f.d2-f.d1)*((u0+u1)*0.5);
        if(!this._facePoly(ctx, xa, ya, xb, yb, 0, f.top)) continue;
        ctx.fillStyle = pal[this._fogLvl(Math.max(14, dm))];
        ctx.fill();
      }

      /* 坝体 / 牢房隔断：2D 的混凝土冷灰叠加 */
      if(f.wl.dam || f.wl.cell){
        if(this._facePoly(ctx, f.ax, f.ay, f.bx, f.by, 0, f.top)){
          ctx.fillStyle = "rgba(92,120,140," + (0.12 + 0.20*fog).toFixed(3) + ")";
          ctx.fill();
        }
      }

      /* 远墙只保留轮廓；近墙才补细节（每面 5~7 次绘制，不能无条件铺开） */
      if(f.dm > 900 || f.widthPx < 34) continue;

      /* 墙裙（2D 房间里的踢脚板） */
      const sk = f.top*0.12;
      if(this._facePoly(ctx, f.ax, f.ay, f.bx, f.by, 0, sk)){
        ctx.fillStyle = "rgba(0,0,0," + (0.22*fog).toFixed(3) + ")";
        ctx.fill();
      }

      /* 板缝：按世界 X/Y 每 170 一条，锚在世界上而不是屏幕上 —— 移动时会正确滑动收拢 */
      const spanX = Math.abs(f.bx-f.ax) > 0.5;
      const t0 = spanX ? f.ax : f.ay, t1 = spanX ? f.bx : f.by;
      const lo = t0 < t1 ? t0 : t1, hi = t0 < t1 ? t1 : t0;
      if(hi - lo > 170){
        ctx.beginPath();
        let drew = false;
        for(let t = Math.ceil(lo/170)*170; t < hi; t += 170){
          if(t - lo < 24 || hi - t < 24) continue;
          const u = (t - t0)/(t1 - t0);
          const x = f.ax + (f.bx-f.ax)*u, y = f.ay + (f.by-f.ay)*u;
          const pb = this._p3(x, y, 0), pt = this._p3(x, y, f.top);
          if(!pb || !pt) continue;
          ctx.moveTo(pb[0], pb[1]); ctx.lineTo(pt[0], pt[1]);
          drew = true;
        }
        if(drew){
          ctx.strokeStyle = "rgba(0,0,0," + (0.26*fog).toFixed(3) + ")";
          ctx.lineWidth = 1;
          ctx.stroke();
        }
      }

      /* 水平砖缝：世界高度 1/4、2/4、3/4 三档，近处不再是灰板 */
      ctx.beginPath();
      let anyH = false;
      anyH = this._faceH(ctx, f, f.top*0.25) || anyH;
      anyH = this._faceH(ctx, f, f.top*0.50) || anyH;
      anyH = this._faceH(ctx, f, f.top*0.75) || anyH;
      if(anyH){
        ctx.strokeStyle = "rgba(0,0,0," + (0.18*fog).toFixed(3) + ")";
        ctx.lineWidth = 1;
        ctx.stroke();
      }

      /* 顶沿：2D 的 #0b0e10 外框 + rgba(170,195,205,0.16) 高光 */
      const e0 = this._p3(f.ax, f.ay, f.top), e1 = this._p3(f.bx, f.by, f.top);
      if(e0 && e1){
        ctx.beginPath();
        ctx.moveTo(e0[0], e0[1]); ctx.lineTo(e1[0], e1[1]);
        ctx.strokeStyle = "rgba(6,9,11," + (0.45 + 0.40*fog).toFixed(3) + ")";
        ctx.lineWidth = 2;
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(e0[0], e0[1]+1.5); ctx.lineTo(e1[0], e1[1]+1.5);
        ctx.strokeStyle = "rgba(170,195,205," + (0.10 + 0.16*fog).toFixed(3) + ")";
        ctx.lineWidth = Math.max(1, Math.min(2.5, f.top*0.012));
        ctx.stroke();
      }
    }

    /* ---- 手电光束：打在墙上才算「跟着视角走」 ----
     * 旧做法是屏幕正中一块固定的暖色渐变 —— 转身时世界在转、光斑不动，
     * 看起来就像手电永远照着同一个方向。改成按面加色：离视点越近越亮、
     * 越偏离视线中心越暗（锥半角与 2D _lightLayer 的 0.42rad 对齐），
     * 光斑于是会随视线在墙面上扫过。 */
    /* v0.28.0：手持狙击枪时 3D 手电也「细而长」（reach 900 / 锥更窄），
       与 2D 的 raidPlayerBeam 同源。 */
    const _pb = (typeof raidPlayerBeam==="function" && typeof Raid!=="undefined") ? raidPlayerBeam(Raid) : null;
    const REACH = _pb ? _pb.reach : this.LIGHT_REACH;
    const halfW = pf.w*0.5, HALF = (_pb && _pb.sniper) ? 0.34 : 0.64;
    ctx.save();
    ctx.globalCompositeOperation = "lighter";
    for(let i=valid.length-1; i>=0; i--){            // 近 → 远，加色与顺序无关
      const f = valid[i];
      if(f.dm > REACH) continue;
      const mx = (f.ax+f.bx)*0.5, my = (f.ay+f.by)*0.5;
      const lat = -(mx-P.x)*sa + (my-P.y)*ca;
      const off = Math.abs((lat/f.dm)*proj) / halfW;
      if(off > HALF) continue;
      const cone = 1 - (off/HALF)*(off/HALF);
      const fall = 1 - f.dm/REACH;
      const a = 0.22 * cone * fall;
      if(a < 0.012) continue;
      if(!this._facePoly(ctx, f.ax, f.ay, f.bx, f.by, 0, f.top)) continue;
      ctx.fillStyle = "rgba(255,224,160," + a.toFixed(3) + ")";
      ctx.fill();
    }
    ctx.restore();
  },

  /* ===================== 地面层：与 2D scene() 同数据 · 同顺序 · 真透视 =====================
   *
   *  2D 里所有地面元素都是「平铺在地面上」的矩形 / 椭圆 / 线段。地面是一个平面，
   *  平面上的直线投影到图像后仍然是直线，所以只要把世界坐标顶点做透视变换再连线，
   *  形状、位置、遮挡关系就与 2D 完全一致，而不是近似画几块色板。
   *
   *  地面在墙之前铺（一次无裁剪的全铺），墙体随后按面盖上去 —— 画家算法，
   *  不需要一条 400 多点的裁剪路径（那种 clip 会让每次 fill 都重新栅格化）。
   *  图层顺序照抄 2D scene()：
   *    底面 → 分区 → 密林 → 道路 → 草丛碎石 → 网格 → 泄洪库底 → 水库 → 水面
   *    → 桥 → 铁路 → 院子 → 房间 → 贴花 → 暗斑 → 距离雾
   * ====================================================================================== */

  _pf: null,       // 本帧投影上下文

  _setProj(p, w, h, horizon, proj, yaw, ca, sa){
    this._pf = { p, w, h, horizon, proj, ca, sa };
  },

  /* 世界点 → [sx, sy, depth]；在相机后方返回 null */
  _toScreen(x, y){
    const c = this._pf;
    const rx = x-c.p.x, ry = y-c.p.y;
    const d = rx*c.ca + ry*c.sa;
    if(d < 6) return null;
    const lat = -rx*c.sa + ry*c.ca;
    return [c.w/2 + (lat/d)*c.proj, c.horizon + (this.EYE_H/d)*c.proj, d];
  },

  /* 对象整体在相机后方就跳过（省掉逐顶点判断） */
  _behind(x, y, r){
    const c = this._pf;
    return ((x-c.p.x)*c.ca + (y-c.p.y)*c.sa) < -(r||0) - 6;
  },

  /* 世界多边形裁到 depth >= near 再投影填充 */
  _clipNear(pts, near){
    const c = this._pf, ca = c.ca, sa = c.sa, px = c.p.x, py = c.p.y;
    const out = [];
    for(let i=0;i<pts.length;i++){
      const a = pts[i], b = pts[(i+1)%pts.length];
      const da = (a[0]-px)*ca + (a[1]-py)*sa - near;
      const db = (b[0]-px)*ca + (b[1]-py)*sa - near;
      if(da >= 0) out.push(a);
      if((da >= 0) !== (db >= 0)){
        const t = da/(da-db);
        out.push([a[0]+(b[0]-a[0])*t, a[1]+(b[1]-a[1])*t]);
      }
    }
    return out;
  },

  _poly(ctx, pts, style){
    if(!pts || pts.length < 3) return false;
    const c = this._pf;
    let needClip = false;
    for(let i=0;i<pts.length;i++){
      if((pts[i][0]-c.p.x)*c.ca + (pts[i][1]-c.p.y)*c.sa < 8){ needClip = true; break; }
    }
    const poly = needClip ? this._clipNear(pts, 8) : pts;
    if(poly.length < 3) return false;
    ctx.beginPath();
    for(let i=0;i<poly.length;i++){
      const s = this._toScreen(poly[i][0], poly[i][1]);
      if(!s) return false;
      if(i === 0) ctx.moveTo(s[0], s[1]); else ctx.lineTo(s[0], s[1]);
    }
    ctx.closePath();
    ctx.fillStyle = style;
    ctx.fill();
    return true;
  },

  /* 只追加子路径、不 fill：同色的大批多边形可以一次 stroke / fill 掉 */
  _polyPath(ctx, pts){
    if(!pts || pts.length < 3) return false;
    const c = this._pf;
    let needClip = false;
    for(let i=0;i<pts.length;i++){
      if((pts[i][0]-c.p.x)*c.ca + (pts[i][1]-c.p.y)*c.sa < 8){ needClip = true; break; }
    }
    const poly = needClip ? this._clipNear(pts, 8) : pts;
    if(poly.length < 3) return false;
    for(let i=0;i<poly.length;i++){
      const sp = this._toScreen(poly[i][0], poly[i][1]);
      if(!sp) return false;
      if(i === 0) ctx.moveTo(sp[0], sp[1]); else ctx.lineTo(sp[0], sp[1]);
    }
    ctx.closePath();
    return true;
  },

  /* 视锥 / 距离裁剪：后方、屏幕外、超远的对象直接跳过，省掉逐顶点投影 */
  _off(x, y, r){
    const c = this._pf;
    const rx = x-c.p.x, ry = y-c.p.y;
    const d = rx*c.ca + ry*c.sa;
    if(d < -(r||0) - 6) return true;
    if(d > this.MAX_D + (r||0)) return true;
    if(d <= (r||0) + 8) return false;                    // 包围球含相机：不裁
    const lat = -rx*c.sa + ry*c.ca;
    const sx = c.w/2 + (lat/d)*c.proj;
    const half = ((r||0)/d)*c.proj;
    return (sx + half < -20 || sx - half > c.w + 20);
  },

  _rectPoly(x, y, w, h){ return [[x,y],[x+w,y],[x+w,y+h],[x,y+h]]; },

  _circlePoly(x, y, r, seg){
    seg = seg || 16;
    const a = [];
    for(let i=0;i<seg;i++){ const t = i/seg*6.2832; a.push([x+Math.cos(t)*r, y+Math.sin(t)*r]); }
    return a;
  },

  /* 地面上的一条线段（两端近裁剪后投影，线宽不随距离变化，够用且便宜） */
  _line(ctx, x1, y1, x2, y2, style, width){
    const c = this._pf;
    const d1 = (x1-c.p.x)*c.ca + (y1-c.p.y)*c.sa - 8;
    const d2 = (x2-c.p.x)*c.ca + (y2-c.p.y)*c.sa - 8;
    if(d1 < 0 && d2 < 0) return;
    let ax = x1, ay = y1, bx = x2, by = y2;
    if(d1 < 0){ const t = d1/(d1-d2); ax = x1+(x2-x1)*t; ay = y1+(y2-y1)*t; }
    else if(d2 < 0){ const t = d2/(d2-d1); bx = x2+(x1-x2)*t; by = y2+(y1-y2)*t; }
    const s1 = this._toScreen(ax, ay), s2 = this._toScreen(bx, by);
    if(!s1 || !s2) return;
    /* v0.34.3：地面装饰线每帧 7000+ 条，逐条 beginPath+stroke 是 _floorLayer
       的主要开销。按「颜色+线宽」累积端点，帧末一次 stroke。 */
    const buf = this._lineBatch;
    if(buf){
      const key = style + "|" + (width || 1);
      let arr = buf.get(key);
      if(!arr){ arr = []; buf.set(key, arr); }
      arr.push(s1[0], s1[1], s2[0], s2[1]);
      return;
    }
    ctx.strokeStyle = style; ctx.lineWidth = width || 1;
    ctx.beginPath(); ctx.moveTo(s1[0], s1[1]); ctx.lineTo(s2[0], s2[1]); ctx.stroke();
  },

  _flushLines(ctx){
    const buf = this._lineBatch;
    if(!buf || !buf.size) return;
    for(const [key, arr] of buf){
      const i = key.lastIndexOf("|");
      ctx.strokeStyle = key.slice(0, i);
      ctx.lineWidth = Number(key.slice(i+1)) || 1;
      ctx.beginPath();
      for(let k=0;k<arr.length;k+=4){
        ctx.moveTo(arr[k], arr[k+1]); ctx.lineTo(arr[k+2], arr[k+3]);
      }
      ctx.stroke();
    }
    buf.clear();
  },

  /* 把一条地面线段追加进当前 path（不 stroke），用于批量画网格 */
  _segPath(ctx, x1, y1, x2, y2){
    const c = this._pf;
    const d1 = (x1-c.p.x)*c.ca + (y1-c.p.y)*c.sa - 8;
    const d2 = (x2-c.p.x)*c.ca + (y2-c.p.y)*c.sa - 8;
    if(d1 < 0 && d2 < 0) return;
    let ax = x1, ay = y1, bx = x2, by = y2;
    if(d1 < 0){ const t = d1/(d1-d2); ax = x1+(x2-x1)*t; ay = y1+(y2-y1)*t; }
    else if(d2 < 0){ const t = d2/(d2-d1); bx = x2+(x1-x2)*t; by = y2+(y1-y2)*t; }
    const s1 = this._toScreen(ax, ay), s2 = this._toScreen(bx, by);
    if(!s1 || !s2) return;
    ctx.moveTo(s1[0], s1[1]); ctx.lineTo(s2[0], s2[1]);
  },

  /* 贴地的椭圆（油渍 / 血渍 / 草丛）：按透视压扁，模拟平铺在地面上 */
  _flatEllipse(ctx, x, y, r, style, ratio){
    if(this._behind(x, y, r)) return;
    const s = this._toScreen(x, y);
    if(!s || s[2] < 30) return;
    const rx = (r/s[2])*this._pf.proj;
    if(rx < 0.7 || rx > 6000) return;
    const ry = Math.max(0.5, rx*(ratio || 0.42));
    ctx.fillStyle = style;
    ctx.beginPath(); ctx.ellipse(s[0], s[1], rx, ry, 0, 0, 6.2832); ctx.fill();
  },

  /* 贴地的旋转矩形（枕木 / 停车线 / 桥墩）：给中心 + 半长 + 半宽 + 角度 */
  _flatBar(ctx, x, y, halfLen, halfWid, ang, style){
    if(this._behind(x, y, Math.max(halfLen, halfWid))) return;
    const cx = Math.cos(ang), sy = Math.sin(ang);
    const ex = cx*halfLen, ey = sy*halfLen;      // 长轴方向
    const fx = -sy*halfWid, fy = cx*halfWid;     // 短轴方向
    this._poly(ctx, [
      [x-ex-fx, y-ey-fy], [x+ex-fx, y+ey-fy],
      [x+ex+fx, y+ey+fy], [x-ex+fx, y-ey+fy],
    ], style);
  },

  /* ---------------------------------------------------------------- 主入口 */
  _floorLayer(ctx, R, p, w, h, horizon, proj, yaw){
    const ca = Math.cos(yaw), sa = Math.sin(yaw);
    this._setProj(p, w, h, horizon, proj, yaw, ca, sa);
    const MAX = this.MAX_D;

    ctx.save();
    if(!this._lineBatch) this._lineBatch = new Map();
    this._lineBatch.clear();
    /* ---- 1. 底面 ---- */
    ctx.fillStyle = "#0d1114"; ctx.fillRect(0, horizon-2, w, h-horizon+2);

    /* ---- 2. 地表分区（2D 同款 560 网格 + 同款四色） ---- */
    const ZS = 560, ZR = 1650;
    const gx0 = Math.floor((p.x-ZR)/ZS), gx1 = Math.floor((p.x+ZR)/ZS);
    const gy0 = Math.floor((p.y-ZR)/ZS), gy1 = Math.floor((p.y+ZR)/ZS);
    /* 四种底色按色分批：格子互不重叠，同色合并成一个 path 只 fill 一次 */
    const ZPAL = ["#14191b", "#101618", "#181a1c", "#0c1012"];
    const zb = this._zbuckets || (this._zbuckets = [[], [], [], []]);
    for(let k=0;k<4;k++) zb[k].length = 0;
    for(let gy=gy0; gy<=gy1; gy++){
      for(let gx=gx0; gx<=gx1; gx++){
        if(this._off(gx*ZS+ZS/2, gy*ZS+ZS/2, ZS*0.75)) continue;
        const hv = (typeof R._hash2 === "function") ? R._hash2(gx*7+3, gy*11+5) : 0.5;
        zb[hv < 0.32 ? 0 : hv < 0.62 ? 1 : hv < 0.84 ? 2 : 3].push(this._rectPoly(gx*ZS, gy*ZS, ZS, ZS));
      }
    }
    for(let k=0;k<4;k++){
      if(!zb[k].length) continue;
      ctx.beginPath();
      for(const poly of zb[k]) this._polyPath(ctx, poly);
      ctx.fillStyle = ZPAL[k]; ctx.fill();
    }

    /* ---- 3. 密林地表 ---- */
    for(const fz of (R.forests||[])){
      if(this._behind(fz.x+fz.w/2, fz.y+fz.h/2, Math.hypot(fz.w, fz.h)/2)) continue;
      if(!this._poly(ctx, this._rectPoly(fz.x, fz.y, fz.w, fz.h), "rgba(30,44,26,0.55)")) continue;
      this._poly(ctx, this._rectPoly(fz.x+12, fz.y+12, fz.w-24, fz.h-24), "rgba(46,64,36,0.30)");
    }

    /* ---- 4. 道路 / 门外铺装 ---- */
    for(const rd of (R.roads||[])){
      if(this._behind(rd.x+rd.w/2, rd.y+rd.h/2, Math.hypot(rd.w, rd.h)/2)) continue;
      if(!this._poly(ctx, this._rectPoly(rd.x, rd.y, rd.w, rd.h), "rgba(52,50,43,0.62)")) continue;
      // 上沿高光
      if(rd.w >= rd.h) this._line(ctx, rd.x, rd.y, rd.x+rd.w, rd.y, "rgba(96,92,78,0.20)", 2);
      else this._line(ctx, rd.x, rd.y, rd.x, rd.y+rd.h, "rgba(96,92,78,0.20)", 2);
      // 中线虚线（2D：26 划 / 30 空）
      const horiz = rd.w >= rd.h;
      const len = horiz ? rd.w : rd.h;
      if(len <= 420) continue;
      const lx = horiz ? rd.x : rd.x+rd.w/2;
      const ly = horiz ? rd.y+rd.h/2 : rd.y;
      for(let d=0; d+26<len; d+=56){
        if(horiz) this._line(ctx, lx+d, ly, lx+d+26, ly, "rgba(150,140,100,0.15)", 2);
        else      this._line(ctx, lx, ly+d, lx, ly+d+26, "rgba(150,140,100,0.15)", 2);
      }
    }

    /* ---- 5. 草丛 / 碎石斑块（134 网格，2D 同源哈希） ---- */
    const PS = 134, PR = 1150;
    const px0 = Math.floor((p.x-PR)/PS), px1 = Math.floor((p.x+PR)/PS);
    const py0 = Math.floor((p.y-PR)/PS), py1 = Math.floor((p.y+PR)/PS);
    for(let gy=py0; gy<=py1; gy++){
      for(let gx=px0; gx<=px1; gx++){
        const hv = (typeof R._hash2 === "function") ? R._hash2(gx*5+91, gy*3+37) : 0;
        if(hv < 0.54) continue;
        const cx = gx*PS + R._hash2(gx, gy*7)*PS;
        const cy = gy*PS + R._hash2(gx*13, gy)*PS;
        if(this._off(cx, cy, 40)) continue;
        this._flatEllipse(ctx, cx, cy, 14+hv*22,
          hv > 0.88 ? "rgba(86,116,72,0.085)" : (hv > 0.70 ? "rgba(62,86,58,0.070)" : "rgba(48,60,44,0.060)"), 0.66);
      }
    }

    /* ---- 6. 户外 160 网格（真投影：地面直线的两端投影后连线，近粗远细自然出现） ---- */
    const G = 160, span = 1900;
    ctx.beginPath();
    for(let gx=Math.floor((p.x-span)/G)*G; gx<=p.x+span; gx+=G) this._segPath(ctx, gx, p.y-span, gx, p.y+span);
    for(let gy=Math.floor((p.y-span)/G)*G; gy<=p.y+span; gy+=G) this._segPath(ctx, p.x-span, gy, p.x+span, gy);
    ctx.strokeStyle = "rgba(120,160,110,0.062)"; ctx.lineWidth = 1; ctx.stroke();

    /* ---- 7. 泄洪后的库底：淤泥 + 残水洼 ---- */
    if(R.damOpen && R.reservoirRect){
      const rr = R.reservoirRect;
      if(this._poly(ctx, this._rectPoly(rr.x, rr.y, rr.w, rr.h), "#35312a")){
        for(let y=rr.y+46; y<rr.y+rr.h; y+=72){
          this._poly(ctx, this._rectPoly(rr.x, y, rr.w, 24), "rgba(72,66,52,0.45)");
        }
        for(let i=0;i<7;i++){
          const bx2 = rr.x+120+((i*283)%Math.max(1, rr.w-260));
          const by2 = rr.y+90+((i*197)%Math.max(1, rr.h-160));
          if(this._poly(ctx, this._rectPoly(bx2, by2, 52, 34), "rgba(58,46,34,0.92)")) continue;
        }
        for(let i=0;i<9;i++){
          const wx = rr.x+80+((i*157)%Math.max(1, rr.w-160));
          const wy = rr.y+rr.h-80-((i*211)%260);
          this._flatEllipse(ctx, wx, wy, 58+((i*37)%46), "rgba(46,86,104,0.55)", 0.36);
        }
      }
    }

    /* ---- 8. 大坝水库 ---- */
    if(R.reservoirRect && !R.damOpen){
      const rr = R.reservoirRect;
      if(this._poly(ctx, this._rectPoly(rr.x, rr.y, rr.w, rr.h), "rgba(20,38,50,0.97)")){
        this._poly(ctx, this._rectPoly(rr.x, rr.y+26, rr.w, rr.h-26), "rgba(32,58,74,0.5)");
        this._line(ctx, rr.x, rr.y+2, rr.x+rr.w, rr.y+2, "rgba(130,190,210,0.22)", 3);
        for(let i=0;i<26;i++){
          const wy = rr.y+44+((i*67)%Math.max(1, rr.h-64));
          const wx = rr.x+30+((i*233)%Math.max(1, rr.w-200));
          this._line(ctx, wx, wy, wx+120+((i*31)%110), wy, "rgba(150,200,215,0.10)", 2);
        }
      }
    }

    /* ---- 9. 中央河谷水面 ---- */
    if(R.waterCircles){
      const wOut = this._wout || (this._wout = []), wIn = this._win || (this._win = []);
      wOut.length = 0; wIn.length = 0;
      for(const c of R.waterCircles){
        if(this._off(c.x, c.y, c.r)) continue;
        wOut.push(this._circlePoly(c.x, c.y, c.r+2, 14));
        wIn.push(this._circlePoly(c.x, c.y, c.r*0.52, 12));
      }
      if(wOut.length){
        ctx.beginPath(); for(const q of wOut) this._polyPath(ctx, q);
        ctx.fillStyle = "rgba(20,38,50,0.96)"; ctx.fill();
        ctx.beginPath(); for(const q of wIn) this._polyPath(ctx, q);
        ctx.fillStyle = "rgba(30,56,72,0.55)"; ctx.fill();
      }
      for(let i=0;i<R.waterCircles.length;i+=5){
        const c = R.waterCircles[i];
        if(this._behind(c.x, c.y, c.r)) continue;
        const wv = R._hash2(c.x|0, c.y|0);
        this._line(ctx, c.x-c.r*0.36, c.y+(wv-0.5)*50, c.x+c.r*0.36, c.y+(wv-0.5)*50, "rgba(150,200,215,0.12)", 1.6);
      }
    }

    /* ---- 10. 桥面 ---- */
    for(const b of (R.bridges||[])){
      const x0 = b.x-b.w/2, y0 = b.y-b.h/2;
      if(this._behind(b.x, b.y, Math.hypot(b.w, b.h)/2)) continue;
      if(!this._poly(ctx, this._rectPoly(x0, y0, b.w, b.h), b.big ? "#2b3036" : "#25282c")) continue;
      this._poly(ctx, this._rectPoly(x0, y0, b.w, 4), "rgba(150,160,170,0.14)");
      // 桥墩
      for(let px=x0+40; px<x0+b.w-30; px+=110){
        this._poly(ctx, this._rectPoly(px, y0+b.h*0.32, 16, b.h*0.36), "rgba(24,28,32,0.55)");
      }
      if(b.big){
        for(let d=10; d<b.w-28; d+=32) this._line(ctx, x0+d, b.y, x0+d+18, b.y, "rgba(226,196,86,0.55)", 2);
      }
      this._line(ctx, x0, y0, x0+b.w, y0, "rgba(96,106,116,0.85)", 3);
      this._line(ctx, x0, y0+b.h, x0+b.w, y0+b.h, "rgba(96,106,116,0.85)", 3);
    }

    /* ---- 11. 铁路：路基 + 枕木 + 双轨 ---- */
    for(const rl of (R.rails||[])){
      for(let s=0;s<rl.pts.length-1;s++){
        const [x1,y1] = rl.pts[s], [x2,y2] = rl.pts[s+1];
        const ang = Math.atan2(y2-y1, x2-x1), len = Math.hypot(x2-x1, y2-y1);
        const mx = (x1+x2)/2, my = (y1+y2)/2;
        if(this._behind(mx, my, len/2+26)) continue;
        // 路基（一条与轨道同向的带）
        this._flatBar(ctx, mx, my, len/2, 26, ang, "rgba(40,40,38,0.55)");
        // 枕木
        const cx = Math.cos(ang), sy2 = Math.sin(ang);
        const stepD = len > 900 ? 60 : 30;          // 远处枕木抽稀，肉眼分辨不出来
        for(let d=0; d<len; d+=stepD){
          const px2 = x1+cx*d, py2 = y1+sy2*d;
          if(this._off(px2, py2, 26)) continue;
          this._flatBar(ctx, px2, py2, 5, 22, ang, "rgba(58,48,36,0.9)");
        }
        // 双轨
        const nx = -Math.sin(ang), ny = Math.cos(ang);
        this._line(ctx, x1+nx*14, y1+ny*14, x2+nx*14, y2+ny*14, "rgba(150,158,166,0.55)", 3);
        this._line(ctx, x1-nx*14, y1-ny*14, x2-nx*14, y2-ny*14, "rgba(150,158,166,0.55)", 3);
      }
    }

    /* ---- 12. 建筑院子：水泥地 + 分块缝 ---- */
    for(const yd of (R.yards||[])){
      if(this._behind(yd.x+yd.w/2, yd.y+yd.h/2, Math.hypot(yd.w, yd.h)/2)) continue;
      if(!this._poly(ctx, this._rectPoly(yd.x, yd.y, yd.w, yd.h), yd.tint || "#2a2f2c")) continue;
      ctx.save();
      for(let i=yd.x+70;i<yd.x+yd.w;i+=70) this._line(ctx, i, yd.y, i, yd.y+yd.h, "rgba(170,200,180,0.05)", 1);
      for(let i=yd.y+70;i<yd.y+yd.h;i+=70) this._line(ctx, yd.x, i, yd.x+yd.w, i, "rgba(170,200,180,0.05)", 1);
      ctx.restore();
    }

    /* ---- 13. 房间地面 + 砖缝 + 踢脚板 ---- */
    for(const rm of (R.roomRects||[])){
      if(this._behind(rm.x+rm.w/2, rm.y+rm.h/2, Math.hypot(rm.w, rm.h)/2)) continue;
      if(!this._poly(ctx, this._rectPoly(rm.x, rm.y, rm.w, rm.h), rm.extract ? "#25452f" : (rm.tint || "#2a2f2c"))) continue;
      this._poly(ctx, this._rectPoly(rm.x, rm.y, rm.w, rm.h), "rgba(0,0,0,0.16)");
      for(let gx=rm.x+40; gx<rm.x+rm.w; gx+=60) this._line(ctx, gx, rm.y, gx, rm.y+rm.h, "rgba(170,200,180,0.06)", 1);
      for(let gy=rm.y+40; gy<rm.y+rm.h; gy+=60) this._line(ctx, rm.x, gy, rm.x+rm.w, gy, "rgba(170,200,180,0.06)", 1);
      // 踢脚板：沿房间内侧一圈深色墙裙（2D 同款 inset 4 / 8）
      const ix = rm.x+4, iy = rm.y+4, iw = rm.w-8, ih = rm.h-8;
      this._line(ctx, ix, iy, ix+iw, iy, "rgba(0,0,0,0.20)", 4);
      this._line(ctx, ix, iy+ih, ix+iw, iy+ih, "rgba(0,0,0,0.20)", 4);
      this._line(ctx, ix, iy, ix, iy+ih, "rgba(0,0,0,0.20)", 4);
      this._line(ctx, ix+iw, iy, ix+iw, iy+ih, "rgba(0,0,0,0.20)", 4);
    }

    /* ---- 14. 地表贴花：油渍 / 血渍 / 裂缝 / 草簇 / 碎石 / 标线 / 涂鸦 ---- */
    const pfc = this._pf;
    for(const d of (R.decals||[])){
      const dep = (d.x-pfc.p.x)*pfc.ca + (d.y-pfc.p.y)*pfc.sa;
      /* v0.34.3：8544 个贴花，900px 外只有一两个像素却照样要画椭圆+渐变。
         收到 480px（近处细节完全保留，远处地面本来就被雾吃掉），
         _floorLayer 里 _flatEllipse 的调用能砍掉大半。 */
      if(dep < 8 || dep > 480) continue;
      if(this._off(d.x, d.y, 60)) continue;
      switch(d.t){
        case "oil":
          this._flatEllipse(ctx, d.x, d.y, d.r||16, "rgba(8,14,10,"+(d.a||0.08)+")", 0.5);
          this._flatEllipse(ctx, d.x-d.r*0.18, d.y-d.r*0.14, (d.r||16)*0.34, "rgba(90,110,95,"+((d.a||0.08)*0.5)+")", 0.5);
          break;
        case "stain":
          this._flatEllipse(ctx, d.x, d.y, d.r||14, "rgba(70,54,38,"+(d.a||0.06)+")", 0.5);
          break;
        case "blood":
          this._flatEllipse(ctx, d.x, d.y, d.r||12, "rgba(120,22,26,"+(d.a||0.1)+")", 0.5);
          this._flatEllipse(ctx, d.x+d.r*0.4, d.y+d.r*0.2, (d.r||12)*0.4, "rgba(90,16,20,"+((d.a||0.1)*0.8)+")", 0.5);
          break;
        case "grass":
          this._flatEllipse(ctx, d.x, d.y, d.r||14, "rgba(74,104,62,0.13)", 0.6);
          break;
        case "rocklet":
          this._flatEllipse(ctx, d.x, d.y, d.r||6, "rgba(150,158,150,0.16)", 0.6);
          break;
        case "crack": {
          const ang = d.ang||0, ww = d.w||40;
          const c0 = Math.cos(ang), s0 = Math.sin(ang);
          this._line(ctx, d.x-c0*ww/2, d.y-s0*ww/2, d.x+c0*ww/2, d.y+s0*ww/2, "rgba(150,160,150,0.13)", 1.4);
          this._line(ctx, d.x, d.y, d.x+Math.cos(ang+1.1)*ww*0.3, d.y+Math.sin(ang+1.1)*ww*0.3, "rgba(150,160,150,0.13)", 1.2);
          break;
        }
        case "line": {
          const ang = d.ang||0, ww = d.w||60;
          this._flatBar(ctx, d.x, d.y, ww/2, 3, ang, "rgba(220,210,150,"+(d.a||0.06)+")");
          break;
        }
        case "glyph":
          this._flatEllipse(ctx, d.x, d.y, d.r||16, d.c || "#b84a3a", 0.55);
          break;
      }
    }

    /* ---- 15. 区域明暗暗斑（2D 同源数据，压成地面上的大椭圆） ---- */
    for(const s of (R.darkSpots||[])){
      if(this._behind(s.x, s.y, s.r)) continue;
      const sc = this._toScreen(s.x, s.y);
      if(!sc || sc[2] < 20) continue;
      const rr = (s.r/sc[2])*this._pf.proj;
      if(rr < 2 || rr > 4000) continue;
      const g = ctx.createRadialGradient(sc[0], sc[1], 0, sc[0], sc[1], rr);
      g.addColorStop(0, "rgba(2,6,10,"+(s.a||0.1)+")");
      g.addColorStop(1, "rgba(2,6,10,0)");
      ctx.fillStyle = g;
      ctx.beginPath(); ctx.ellipse(sc[0], sc[1], rr, rr*0.5, 0, 0, 6.2832); ctx.fill();
    }

    /* ---- 15.5 房间名（2D 在房间底部写名字，3D 贴到房间中心偏下，近处才显示） ---- */
    ctx.textAlign = "center";
    for(const rm of (R.roomRects||[])){
      if(rm.extract || !rm.name) continue;
      const cx = rm.x + rm.w/2, cy = rm.y + rm.h - 40;
      const sp = this._toScreen(cx, cy);
      if(!sp || sp[2] > 1300 || sp[2] < 40) continue;
      const size = Math.max(11, Math.min(26, (46/sp[2])*this._pf.proj*0.55));
      ctx.font = "bold " + size.toFixed(0) + "px system-ui,sans-serif";
      ctx.fillStyle = "rgba(210,222,235,0.30)";
      ctx.fillText(rm.name, sp[0], sp[1]);
    }

    /* ---- 16. 地面距离雾：把远景压进雾里，地面才不像一块立起来的色板 ---- */
    const fog = ctx.createLinearGradient(0, horizon, 0, h);
    fog.addColorStop(0, "rgba(20,27,32,0.62)");
    fog.addColorStop(0.10, "rgba(19,25,30,0.34)");
    fog.addColorStop(0.30, "rgba(16,21,25,0.10)");
    fog.addColorStop(1, "rgba(14,18,21,0)");
    ctx.fillStyle = fog; ctx.fillRect(0, horizon, w, h-horizon);
    // 补一层极淡的环境光：2D 的画面是全场可见的，3D 不该压成纯夜景
    ctx.fillStyle = "rgba(150,172,184,0.045)"; ctx.fillRect(0, horizon, w, h-horizon);

    this._flushLines(ctx);
    ctx.restore();
  },

  /* ----------------------------- 精灵（单位 / 盒子 / 掩体 / 设施 / 探照灯） ----------------------------- */
  _propHeight(q){
    const k = q.kind || "";
    const base = {
      tree:270, bush:64, rock:78, container:135, truck:180, crate:88, barrel:82,
      sandbag:54, barrier:74, pipe:74, shelf:100, table:64, machine:96, wall:120,
      locker:104, railcar:170,
    }[k];
    if(base) return base * (k==="tree" ? (0.85 + Math.min(0.5, (q.w||40)/120)) : 1);
    return Math.max(50, Math.min(160, Math.max(q.w||40, q.h||40)*1.1));
  },

  _drawSprites(ctx, R, p, w, h, horizon, proj, yaw, ca, sa, step, n, near){
    const list = [];
    const add = (x,y,kind,obj,hh,label,color)=>{ list.push({x,y,kind,obj,hh,label,color}); };

    for(const o of (R.ops||[])){
      if(o.isPlayer || (o.hp!==undefined && o.hp<=0)) continue;
      const col = o.remote ? "#7ee08a"
                : o.bounty ? "#d8b04a"
                : (o.shield>0) ? "#6fb6d6"
                : (o.cls === "scav") ? "#c0705a" : "#88a078";
      add(o.x, o.y, "unit", o, 168, o.name||"", col);
    }
    /* v0.26.0：容器可见性统一走 raidContainerVisible（玩家手电 / 近身），
       与 2D raid-render 共用同一套判定；v0.25.0 的「同房间才可见」过滤已删除。 */
    for(const c of (R.containers||[])){
      if(!raidContainerVisible(R,c)) continue;
      add(c.x, c.y, "box", c, 76, c.locked?"上锁箱":"物资箱", c.searched?"#5d5a50":"#a2895c");
    }
    for(const g of (R.grounds||[])){
      if(!raidContainerVisible(R,g)) continue;
      add(g.x, g.y, "ground", g, 34, "", "#e2c46a");
    }
    for(const s of (R.shops||[])){
      add(s.x, s.y, "shop", s, 124, s.name || s.label || "摊位", "#c8a86a");
    }
    for(const e of (R.extracts||[])){
      add(e.x+e.w/2, e.y+e.h/2, "extract", e, 210, "撤离点", "#7fd6a0");
    }
    for(const g of (R.gadgets||[])){
      add(g.x, g.y, "gadget", g, 96, g.label||"设施", "#7fa8c0");
    }
    for(const f of (R.floodlights||[])){
      add(f.x, f.y, "light", f, 150, "", "#ffe4a0");
    }
    /* 掩体：与 2D 相同的种类，按种类给不同高度与外观。
       kind==="wall" 的模板会被 _pushProp 同时塞进 props 与 walls —— 墙已经由 _paintWalls
       按面渲染过了，这里再画一张 billboard 就会变成「一张灰片插在墙里」。
       与 2D 那边 `kind!=="wall"` 跳过的处理保持一致。 */
    for(const q of (R.props||[])){
      if((q.kind || "wall") === "wall") continue;
      /* v0.31.0：复合装饰按碰撞用的三个子矩形分别立 billboard，
         3D 里看到的缝隙和 2D / 碰撞 / 光线是同一处，不再是一整块灰片。 */
      /* v0.34.3：hex（rock）的碰撞是三横带，但贴图只能有一张六边形 */
      if(q.compound && q.compound!=="hex" && q.boxes && q.boxes.length){
        for(const b of q.boxes){
          const sub={ x:b.x, y:b.y, w:b.w, h:b.h, kind:q.kind, fill:q.fill, edge:q.edge, compoundSub:true };
          add(sub.x+sub.w/2, sub.y+sub.h/2, "prop", sub, this._propHeight(sub), "", sub.fill||"#6e6552");
        }
        continue;
      }
      add(q.x+q.w/2, q.y+q.h/2, "prop", q, this._propHeight(q), "", q.fill||"#6e6552");
    }

    const projList = [];
    for(const s of list){
      const rx = s.x-p.x, ry = s.y-p.y;
      const depth = rx*ca + ry*sa;
      /* 近裁剪：贴脸的箱子 / 掩体投出来动辄三四千像素，会把整屏糊成一块色板；
       * 单位放宽一点（近战单位还要看得见），其余按 0.9m 级别切掉。 */
      const nearClip = s.kind === "unit" ? 40 : 74;
      if(depth < nearClip || depth > this.MAX_D) continue;
      const lateral = -rx*sa + ry*ca;
      const sx = w/2 + (lateral/depth)*proj;
      const size = (s.hh/depth)*proj;
      /* v0.23.2：掩体的横向宽度不再从高度推。
         旧写法宽度 = 高度 × 固定系数，与碰撞矩形 q.w/q.h 完全无关，于是
         沙袋墙(134×38) 被画成 59 宽的小方块、隔离栏(206×38) 画成 81 ——
         玩家看着能侧身过去，实际撞上一整道墙；卡车反过来被画大近 3 倍。
         现在取碰撞矩形在**相机右向量**上的支撑半径，斜看自动变窄、横竖朝向自动区分。
         相机右向量 = (-sa, ca)，故支撑半径 = |sa|·w/2 + |ca|·h/2。 */
      let kw = 0;
      if(s.kind === "prop" && s.obj){
        const q = s.obj;
        const halfR = Math.abs(sa)*(q.w||40)*0.5 + Math.abs(ca)*(q.h||40)*0.5;
        kw = (halfR*2/depth)*proj;
      }
      // 横向剔除要按宽度而不是高度判断，否则长条掩体在画面边缘会被提前丢掉
      const halfSpan = Math.max(size, kw*0.5);
      if(sx + halfSpan < -40 || sx - halfSpan > w+40) continue;
      projList.push({s, depth, lateral, sx, size, kw, footY: horizon + (this.EYE_H/depth)*proj});
    }
    projList.sort((a,b)=> b.depth - a.depth);   // 远 → 近

    /* v0.33.0：3D 准星爆头 —— 准星固定在屏幕中心，判断它是否压在某个**可见**单位的
       头部带（贴片上缘往下 28%）。只有它成立时才允许暴击（见 raid-core3 的 _damage）。 */
    let aimHead=null, aimHeadDepth=Infinity;
    for(const it of projList){
      const {s, depth, sx, size} = it;
      if(size < 0.8) continue;
      const half = Math.max(2, size*0.42, (it.kw||0)*0.55);
      const c0 = Math.max(0, Math.floor((sx-half)/step));
      const c1 = Math.min(n-1, Math.ceil((sx+half)/step));
      let seg = -1;
      for(let c=c0; c<=c1+1; c++){
        const vis = c<=c1 && this._zbuf[c] > depth;
        if(vis && seg<0) seg=c;
        if(!vis && seg>=0){
          ctx.save();
          ctx.beginPath(); ctx.rect(seg*step, 0, (c-seg)*step, h); ctx.clip();
          /* v0.44.0：实体障碍物不再画成「面朝玩家的贴片」——按固定世界坐标的 3D 盒体/棱柱
             投影，随视角变化看到真实的不同侧面（静止立体）；树/灌木/废料等有机装饰保留贴片。 */
          if(s.kind === "prop" && this._isSolid3D(s.obj)){
            this._propBox3D(ctx, s.obj, s.hh, p, w, h, horizon, proj, ca, sa);
          } else {
            if(s.kind === "prop") this._propFootprint(ctx, it, horizon, proj, ca, sa);
            this._sprite(ctx, s, sx, it.footY, size, depth, it.kw);
          }
          ctx.restore();
          seg=-1;
        }
      }
      /* 头部命中判定：只看可见单位（准星那一列没有被更近的墙挡住） */
      if(s.kind==="unit" && s.obj && s.obj.isPlayer!==true && s.obj.alive!==false){
        const top=it.footY - size, bot=top + size*0.28;
        const hw=Math.max(4, size*0.20);
        const col=Math.max(0, Math.min(n-1, Math.floor(sx/step)));
        const visible=(this._zbuf[col] > depth) && Math.abs(sx - w/2) <= hw;
        if(visible && h/2 >= top && h/2 <= bot && depth < aimHeadDepth){
          aimHead=s.obj; aimHeadDepth=depth;
        }
      }
    }
    if(R) R.aimHead = aimHead;
  },

  /* =========================================================================
   * v0.44.0：3D 静态立体障碍物（真 3D 盒体 / 棱柱投影）
   *   · 每个障碍物按世界 AABB 与高度生成 8 个固定角点，随相机位置看到不同侧面；
   *   · 侧面可见性按「面法线 · 相机方向」剔除，顶面按眼高判断；
   *   · 亮度按固定世界光向（不随相机变化）做三阶卡通明暗 —— 转视角时物体的
   *     受光面保持不变，和《无主之地》的静态光源一致；
   *   · 支持容器瓦楞、木箱 X 撑、隔离墩斜纹、机器指示灯、卡车驾驶室等表面细节。
   * ========================================================================= */
  _SOLID3D: { container:1, truck:1, crate:1, barrier:1, shelf:1, table:1, machine:1,
              sandbag:1, locker:1, barrel:1, pipe:1, railcar:1, rock:1 },
  _isSolid3D(q){ return !!(q && this._SOLID3D[q.kind]); },

  _camPt(p, x, y, z, ca, sa){
    const rx=x-p.x, ry=y-p.y;
    return { d:rx*ca+ry*sa, l:-rx*sa+ry*ca, z:z };
  },
  /* 相机近平面裁剪（depth >= nearD），返回裁剪后的相机空间多边形 */
  _clipCam(poly, nearD){
    const out=[]; const n=poly.length;
    for(let i=0;i<n;i++){
      const a=poly[i], b=poly[(i+1)%n];
      const inA=a.d>=nearD, inB=b.d>=nearD;
      if(inA) out.push(a);
      if(inA !== inB){
        const t=(nearD-a.d)/(b.d-a.d||1e-6);
        out.push({ d:nearD, l:a.l+(b.l-a.l)*t, z:a.z+(b.z-a.z)*t });
      }
    }
    return out;
  },
  _screenCam(c, horizon, proj, w, h){
    return [w/2 + (c.l/c.d)*proj, horizon + ((this.EYE_H - c.z)/c.d)*proj];
  },
  _pathCam(ctx, poly, horizon, proj, w, h){
    ctx.beginPath();
    for(let i=0;i<poly.length;i++){
      const q=this._screenCam(poly[i], horizon, proj, w, h);
      if(i===0) ctx.moveTo(q[0],q[1]); else ctx.lineTo(q[0],q[1]);
    }
    ctx.closePath();
  },
  _line3(ctx, a, b, p, horizon, proj, ca, sa){
    /* 两个世界点连线（用于箱体表面细节），各自裁剪近平面 */
    let A=this._camPt(p,a[0],a[1],a[2],ca,sa), B=this._camPt(p,b[0],b[1],b[2],ca,sa);
    const nearD=18;
    if(A.d<nearD && B.d<nearD) return;
    if(A.d<nearD){ const t=(nearD-A.d)/(B.d-A.d||1e-6); A={d:nearD,l:A.l+(B.l-A.l)*t,z:A.z+(B.z-A.z)*t}; }
    if(B.d<nearD){ const t=(nearD-B.d)/(A.d-B.d||1e-6); B={d:nearD,l:B.l+(A.l-B.l)*t,z:B.z+(A.z-B.z)*t}; }
    const qa=this._screenCam(A,horizon,proj,1,1), qb=this._screenCam(B,horizon,proj,1,1);
    // 屏幕坐标需要 w,h 居中：由 _pathCam 统一处理；这里只用于已建立 clip 后的局部坐标
    ctx.beginPath(); ctx.moveTo(qa[0],qa[1]); ctx.lineTo(qb[0],qb[1]); ctx.stroke();
  },
  _shadeFace(ctx, ptsWorld, p, w, h, horizon, proj, ca, sa, fill, normal, kind){
    const poly=[]; for(const pt of ptsWorld) poly.push(this._camPt(p,pt[0],pt[1],pt[2],ca,sa));
    const clipped=this._clipCam(poly, 18);
    if(clipped.length<3) return;
    // 固定世界光向（左前上方）→ 面亮度恒定，不随观察者移动（静止立体感）
    const LX=-0.55, LY=-0.62, LZ=0.56;
    const nl=Math.hypot(normal[0],normal[1],normal[2])||1;
    const dot=(normal[0]*LX+normal[1]*LY+normal[2]*LZ)/nl;
    const shade=M.clamp(dot*0.42 + (normal[2]>0.5?0.06:0), -0.34, 0.24);
    const col=hexLighten(fill, shade);
    this._pathCam(ctx, clipped, horizon, proj, w, h);
    ctx.fillStyle=col; ctx.fill();
    ctx.strokeStyle="#070a0c"; ctx.lineWidth=1.35; ctx.lineJoin="round"; ctx.stroke();
    /* 面内细节：使用世界坐标定义的线，经过投影后在面内裁剪绘制 */
    if(kind && (kind==="container"||kind==="crate"||kind==="barrier"||kind==="shelf"||kind==="locker"||kind==="sandbag"||kind==="machine"||kind==="truck"||kind==="railcar")){
      ctx.save();
      this._pathCam(ctx, clipped, horizon, proj, w, h); ctx.clip();
      const P=ptsWorld; // [A,B,C,D] 顺序
      const lerp3=(a,b,t)=>[a[0]+(b[0]-a[0])*t, a[1]+(b[1]-a[1])*t, a[2]+(b[2]-a[2])*t];
      const seg=(a,b,style,width)=>{
        const pa=this._camPt(p,a[0],a[1],a[2],ca,sa), pb=this._camPt(p,b[0],b[1],b[2],ca,sa);
        if(pa.d<18||pb.d<18) return;
        const qa=this._screenCam(pa,horizon,proj,w,h), qb=this._screenCam(pb,horizon,proj,w,h);
        ctx.strokeStyle=style||"rgba(5,7,10,0.45)"; ctx.lineWidth=width||1;
        ctx.beginPath(); ctx.moveTo(qa[0],qa[1]); ctx.lineTo(qb[0],qb[1]); ctx.stroke();
      };
      const A=P[0], B=P[1], C=P[2], D=P[3];
      const isTop = Math.abs(A[2]-B[2])<1e-6 && Math.abs(B[2]-C[2])<1e-6 && Math.abs(C[2]-D[2])<1e-6;
      if(!isTop){
        if(kind==="container" || kind==="railcar"){
          const n=kind==="container"?4:3;
          for(let i=1;i<n;i++){
            const a=lerp3(A,D,i/n), b=lerp3(B,C,i/n);
            seg(a,b,"rgba(5,7,10,0.34)",1.1);
            seg([a[0],a[1],a[2]-2.5],[b[0],b[1],b[2]-2.5],"rgba(255,255,255,0.09)",1);
          }
          const midA=lerp3(A,D,0.15), midB=lerp3(B,C,0.15);
          seg(midA,midB,"rgba(255,255,255,0.14)",1.2);
        } else if(kind==="crate"){
          seg(A,C,"rgba(5,7,10,0.38)",1.4); seg(B,D,"rgba(5,7,10,0.38)",1.4);
          seg(lerp3(A,B,0.16),lerp3(C,D,0.16),"rgba(255,255,255,0.10)",1);
        } else if(kind==="barrier"){
          for(let i=0;i<4;i++){
            seg(lerp3(A,D,0.10+i*0.22),lerp3(lerp3(A,B,0.55),D,0.10+i*0.22),"rgba(232,202,92,0.42)",5);
          }
        } else if(kind==="sandbag"){
          seg(lerp3(A,D,0.5),lerp3(B,C,0.5),"rgba(5,7,10,0.30)",1.4);
          seg(lerp3(A,B,0.5),lerp3(D,C,0.5),"rgba(5,7,10,0.28)",1.2);
        } else if(kind==="machine"){
          seg(lerp3(A,D,0.18),lerp3(B,C,0.18),"rgba(140,230,205,0.55)",2.2);
          seg(lerp3(A,D,0.82),lerp3(B,C,0.82),"rgba(5,7,10,0.35)",1.2);
        } else if(kind==="shelf" || kind==="locker"){
          for(let i=1;i<3;i++) seg(lerp3(A,D,i/3),lerp3(B,C,i/3),"rgba(5,7,10,0.30)",1.1);
        } else if(kind==="truck"){
          const winA=lerp3(lerp3(A,D,0.10),B,0.48), winB=lerp3(lerp3(A,D,0.10),B,0.88);
          seg(winA,winB,"rgba(8,12,16,0.55)",6);
          seg(lerp3(A,D,0.62),lerp3(B,C,0.62),"rgba(5,7,10,0.35)",1.2);
        }
      } else if(kind==="container"){
        // 顶面内缩一圈 + 纵向棱线
        const inset=0.10;
        const a=lerp3(lerp3(A,B,inset),D,inset), b=lerp3(lerp3(B,A,inset),C,inset);
        const c=lerp3(lerp3(C,D,inset),B,inset), d=lerp3(lerp3(D,C,inset),A,inset);
        seg(a,b,"rgba(255,255,255,0.14)",1.2); seg(b,c,"rgba(255,255,255,0.14)",1.2);
        seg(c,d,"rgba(5,7,10,0.30)",1.2); seg(d,a,"rgba(5,7,10,0.30)",1.2);
        for(let i=1;i<4;i++) seg(lerp3(a,d,i/4),lerp3(b,c,i/4),"rgba(5,7,10,0.26)",1);
      } else if(kind==="crate"){
        seg(lerp3(A,B,0.12),lerp3(D,C,0.12),"rgba(255,255,255,0.10)",1);
        seg(lerp3(A,B,0.88),lerp3(D,C,0.88),"rgba(5,7,10,0.28)",1);
      }
      ctx.restore();
    }
  },
  /* 障碍物真实立体入口：盒体（AABB 拉伸）或 8 边棱柱（岩石/油桶） */
  _propBox3D(ctx, q, hh, p, w, h, horizon, proj, ca, sa){
    if(!q || !p) return;
    const cx=q.x+(q.w||40)*0.5, cy=q.y+(q.h||40)*0.5;
    const hx=Math.max(8,(q.w||40)*0.5), hy=Math.max(8,(q.h||40)*0.5);
    const H=Math.max(10, hh || this._propHeight(q));
    const kind=q.kind||"";
    const fill=q.fill||"#6e6552";
    // 近处投影太大时轻夹一下宽度，避免单个贴脸物体占满整屏（保留真实比例优先）
    if(this._camPt(p,cx,cy,0,ca,sa).d < 26) return;

    /* 地面接触阴影（静态椭圆/矩形，按世界朝向） */
    const corners=[[cx-hx,cy-hy,cx+hx,cy+hy]];
    let minX=1e9,maxX=-1e9,minY=1e9,maxY=-1e9;
    const pts4=[[cx-hx,cy-hy],[cx+hx,cy-hy],[cx+hx,cy+hy],[cx-hx,cy+hy]];
    for(const pt of pts4){
      const c=this._camPt(p,pt[0],pt[1],0,ca,sa);
      if(c.d>18){ const q2=this._screenCam(c,horizon,proj,w,h); minX=Math.min(minX,q2[0]); maxX=Math.max(maxX,q2[0]); minY=Math.min(minY,q2[1]); maxY=Math.max(maxY,q2[1]); }
    }
    if(maxX>minX && maxY>minY){
      ctx.fillStyle="rgba(0,0,0,0.34)";
      ctx.beginPath(); ctx.ellipse((minX+maxX)/2, (minY+maxY)/2, Math.max(4,(maxX-minX)*0.56), Math.max(2,(maxY-minY)*0.55), 0, 0, 6.2832); ctx.fill();
    }

    if(kind==="rock" || kind==="barrel"){
      /* 8 边棱柱：岩石用不规则半径，油桶用正圆 */
      const n=8, base=[], top=[];
      const seed=(Math.round(q.x||0)*13+Math.round(q.y||0)*7);
      for(let i=0;i<n;i++){
        const a=i/n*6.2832 + 0.3927;
        let rx=hx*0.94, ry=hy*0.94;
        if(kind==="rock"){ const j=0.82+((Math.imul(seed+i, 2654435761)>>>0)%100)/100*0.38; rx*=j; ry*=j; }
        const topK=kind==="barrel"?1:0.78;
        base.push([cx+Math.cos(a)*rx, cy+Math.sin(a)*ry, 0]);
        top.push([cx+Math.cos(a)*rx*topK, cy+Math.sin(a)*ry*topK, H]);
      }
      // 侧面（远→近排序，按面中点深度）
      const faces=[];
      for(let i=0;i<n;i++){
        const j=(i+1)%n;
        const A=base[i], B=base[j], C=top[j], D=top[i];
        const mx=(A[0]+B[0])/2, my=(A[1]+B[1])/2;
        const nx=mx-cx, ny=my-cy;
        // 外法线朝相机才画
        if(nx*(p.x-mx)+ny*(p.y-my) <= 0) continue;
        const md=this._camPt(p,mx,my,H*0.5,ca,sa).d;
        faces.push({pts:[A,B,C,D], n:[nx/ (hx||1), ny/(hy||1), 0], depth:md});
      }
      faces.sort((a,b)=>b.depth-a.depth);
      // 亮暗：统一按面法线固定光向
      for(const f of faces){
        const nl=Math.hypot(f.n[0],f.n[1])||1;
        const dot=(f.n[0]*(-0.55)+f.n[1]*(-0.62))/nl;
        const shade=M.clamp(dot*0.42,-0.34,0.24);
        this._shadeFace(ctx, f.pts, p, w, h, horizon, proj, ca, sa, fill, f.n, "");
      }
      if(this.EYE_H > H*0.9){
        this._shadeFace(ctx, top.slice().reverse(), p, w, h, horizon, proj, ca, sa, fill, [0,0,1], kind==="rock"?"rock":"");
      }
      if(kind==="barrel"){
        // 桶箍：围绕柱体中段的三条水平线（用前侧可见点）
        // 简化：在已绘制的整体轮廓上补一圈暗线
      }
      return;
    }

    /* 盒体：世界坐标 AABB，固定朝向，不随相机旋转 */
    const x0=cx-hx,x1=cx+hx,y0=cy-hy,y1=cy+hy;
    const A=[x0,y0,0], B=[x1,y0,0], C=[x1,y1,0], D=[x0,y1,0];
    const A2=[x0,y0,H], B2=[x1,y0,H], C2=[x1,y1,H], D2=[x0,y1,H];
    const sideFaces=[
      { n:[0,-1,0], pts:[A,B,B2,A2], vis:p.y<y0 },     // 北面 y=y0
      { n:[0,1,0],  pts:[C,D,D2,C2], vis:p.y>y1 },     // 南面 y=y1
      { n:[-1,0,0], pts:[D,A,A2,D2], vis:p.x<x0 },     // 西面 x=x0
      { n:[1,0,0],  pts:[B,C,C2,B2], vis:p.x>x1 },     // 东面 x=x1
    ];
    const drawList=[];
    for(const f of sideFaces){
      if(!f.vis) continue;
      const mx=(f.pts[0][0]+f.pts[1][0])/2, my=(f.pts[0][1]+f.pts[1][1])/2;
      const md=this._camPt(p,mx,my,H*0.5,ca,sa).d;
      drawList.push({pts:f.pts, n:f.n, depth:md, kind});
    }
    // 画家算法：远面先画
    drawList.sort((a,b)=>b.depth-a.depth);
    for(const f of drawList){
      this._shadeFace(ctx, f.pts, p, w, h, horizon, proj, ca, sa, fill, f.n, f.kind);
    }
    // 顶面（眼睛高于顶面才可见）；固定法线 (0,0,1)
    if(this.EYE_H > H - 2){
      this._shadeFace(ctx, [D2,C2,B2,A2], p, w, h, horizon, proj, ca, sa, fill, [0,0,1], kind);
    }
  },

  _sprite(ctx, s, cx, foot, size, depth, kw){
    /* v0.33.0（用户反馈「3D 仍能透视、墙后东西锯齿」）：旧版给**所有**精灵设了
       globalAlpha = 雾衰减（最远 0.16），于是建筑 / 箱子 / 树干 / 岩石全体半透明 ——
       背后已经画过的内容会透出来，看起来就是「能透视」，边缘还会因反复 alpha 混合
       出现毛边（像锯齿）。
       正解：**实体必须不透明**，距离感交给颜色（远雾色）而不是透明度。
       unit 仍留一点点雾（远处人影朦胧），但不低于 0.82，不会透出背后的墙。 */
    const fog = Math.max(0.82, 1-depth/this.MAX_D*0.18);
    ctx.globalAlpha = (s.kind === "prop") ? 1 : fog;
    const k = size;

    if(s.kind === "unit"){
      /* v0.43.0：3D 角色精灵也加卡通粗描边 + 两阶受光（与无主之地持枪视角统一） */
      const ink = "#05070a";
      const bw = k*0.42;
      ctx.fillStyle = "rgba(0,0,0,0.38)";
      ctx.beginPath(); ctx.ellipse(cx, foot, bw*0.66, k*0.048, 0, 0, 6.2832); ctx.fill();
      /* 腿 + 靴 */
      ctx.fillStyle = ink; ctx.fillRect(cx-bw*0.46, foot-k*0.34, bw*0.40, k*0.36);
      ctx.fillRect(cx+bw*0.06, foot-k*0.34, bw*0.40, k*0.36);
      ctx.fillStyle = "#1b2327"; ctx.fillRect(cx-bw*0.40, foot-k*0.30, bw*0.28, k*0.30);
      ctx.fillRect(cx+bw*0.12, foot-k*0.30, bw*0.28, k*0.30);
      /* 肩甲 + 躯干：黑描边两层 */
      ctx.fillStyle = ink;
      ctx.beginPath(); ctx.ellipse(cx, foot-k*0.52, bw*0.72, k*0.26, 0, 0, 6.2832); ctx.fill();
      ctx.fillStyle = s.color;
      ctx.beginPath(); ctx.ellipse(cx, foot-k*0.52, bw*0.62, k*0.21, 0, 0, 6.2832); ctx.fill();
      ctx.fillStyle = "rgba(255,255,255,0.20)";
      ctx.fillRect(cx-bw*0.46, foot-k*0.68, bw*0.92, k*0.055);
      ctx.fillStyle = "rgba(0,0,0,0.30)";
      ctx.fillRect(cx-bw*0.50, foot-k*0.44, bw, k*0.075);
      /* 头盔 + 护目镜 */
      ctx.fillStyle = ink; ctx.beginPath(); ctx.arc(cx, foot-k*0.82, bw*0.32, 0, 6.2832); ctx.fill();
      ctx.fillStyle = "#69757c"; ctx.beginPath(); ctx.arc(cx, foot-k*0.82, bw*0.25, 0, 6.2832); ctx.fill();
      ctx.fillStyle = "#aebcc2"; ctx.beginPath(); ctx.arc(cx-bw*0.07, foot-k*0.88, bw*0.11, 0, 6.2832); ctx.fill();
      const visC = (s.obj && s.obj.bounty) ? "#ffd23f" : ((s.obj && s.obj.smart) ? "#ffc14d" : "#7ff0ff");
      ctx.fillStyle = ink; ctx.fillRect(cx-bw*0.14, foot-k*0.84, bw*0.32, k*0.055);
      ctx.fillStyle = visC; ctx.fillRect(cx-bw*0.10, foot-k*0.835, bw*0.22, k*0.030);
      /* 手中武器轮廓 */
      ctx.strokeStyle = ink; ctx.lineWidth = Math.max(3, k*0.038); ctx.lineCap = "round";
      ctx.beginPath(); ctx.moveTo(cx-bw*0.18, foot-k*0.58); ctx.lineTo(cx+bw*0.56, foot-k*0.70); ctx.stroke();
      ctx.strokeStyle = "#98a6ad"; ctx.lineWidth = Math.max(1.2, k*0.014);
      ctx.beginPath(); ctx.moveTo(cx-bw*0.05, foot-k*0.60); ctx.lineTo(cx+bw*0.50, foot-k*0.70); ctx.stroke();
      if(s.obj && (s.obj.muzzleT||0) > 0){
        /* v0.44.0：3D 敌人 / 队友开火枪口闪光 */
        const mx=cx+bw*0.64, my=foot-k*0.70;
        const fl=ctx.createRadialGradient(mx,my,0,mx,my,Math.max(10,k*0.62));
        fl.addColorStop(0,"rgba(255,240,190,0.92)"); fl.addColorStop(0.45,"rgba(255,176,74,0.45)"); fl.addColorStop(1,"rgba(255,140,40,0)");
        ctx.fillStyle=fl; ctx.beginPath(); ctx.arc(mx,my,Math.max(10,k*0.62),0,6.2832); ctx.fill();
      }
      if(s.obj && s.obj.shield > 0){
        ctx.strokeStyle = "rgba(105,190,230,0.82)"; ctx.lineWidth = Math.max(1.5,k*0.016);
        ctx.strokeRect(cx-bw*0.66, foot-k*0.92, bw*1.32, k*0.92);
      }
      const o = s.obj||{};
      if(o.maxHP){
        const bw2 = bw*1.20, ratio = Math.max(0, Math.min(1, (o.hp||0)/o.maxHP));
        ctx.fillStyle = "rgba(0,0,0,0.65)"; ctx.fillRect(cx-bw2/2, foot-k*0.99, bw2, Math.max(2,k*0.028));
        ctx.fillStyle = o.bounty ? "#d8b04a" : "#c85a4a";
        ctx.fillRect(cx-bw2/2, foot-k*0.99, bw2*ratio, Math.max(2,k*0.028));
      }
      if(depth < 620 && s.label){
        ctx.fillStyle = "rgba(230,235,230,0.88)";
        ctx.textAlign = "center"; ctx.font = `${Math.max(9, Math.min(16, k*0.10))}px system-ui,sans-serif`;
        ctx.fillText(String(s.label).slice(0,12), cx, foot-k*1.05);
      }
    } else if(s.kind === "box"){
      const bw = k*1.25, bh = k;
      ctx.fillStyle = s.color; ctx.fillRect(cx-bw/2, foot-bh, bw, bh);
      ctx.strokeStyle = "rgba(20,20,18,0.85)"; ctx.lineWidth = Math.max(1,k*0.045);
      ctx.strokeRect(cx-bw/2, foot-bh, bw, bh);
      ctx.beginPath(); ctx.moveTo(cx-bw/2, foot-bh); ctx.lineTo(cx+bw/2, foot); ctx.stroke();
      ctx.fillStyle = s.obj && s.obj.locked ? "#e0c060" : "rgba(230,220,190,0.55)";
      ctx.fillRect(cx-k*0.09, foot-bh*0.58, k*0.18, k*0.18);
    } else if(s.kind === "ground"){
      ctx.fillStyle = "rgba(226,196,106,0.35)";
      ctx.beginPath(); ctx.arc(cx, foot-k*0.3, k*1.1, 0, 6.2832); ctx.fill();
      ctx.fillStyle = "#e2c46a";
      ctx.beginPath(); ctx.moveTo(cx, foot-k*0.9); ctx.lineTo(cx+k*0.5, foot-k*0.35);
      ctx.lineTo(cx, foot); ctx.lineTo(cx-k*0.5, foot-k*0.35); ctx.closePath(); ctx.fill();
    } else if(s.kind === "shop"){
      const bw = k*1.6, bh = k*0.78;
      ctx.fillStyle = "rgba(18,22,24,0.88)"; ctx.fillRect(cx-bw/2, foot-k, bw, bh);
      ctx.strokeStyle = "#c8a86a"; ctx.lineWidth = Math.max(1,k*0.035);
      ctx.strokeRect(cx-bw/2, foot-k, bw, bh);
      ctx.fillStyle = "#c8a86a"; ctx.textAlign = "center";
      ctx.font = `bold ${Math.max(9, Math.min(18, k*0.19))}px system-ui,sans-serif`;
      ctx.fillText(String(s.label||"摊位").slice(0,6), cx, foot-k*0.55);
      ctx.fillStyle = "rgba(90,84,70,0.9)"; ctx.fillRect(cx-bw*0.42, foot-k*0.22, bw*0.84, k*0.22);
    } else if(s.kind === "extract"){
      ctx.fillStyle = "rgba(80,200,130,0.16)"; ctx.fillRect(cx-k*0.5, foot-k, k, k);
      ctx.strokeStyle = "rgba(120,230,165,0.8)"; ctx.lineWidth = Math.max(1,k*0.02);
      ctx.strokeRect(cx-k*0.5, foot-k, k, k);
      ctx.fillStyle = "#9ce8b8"; ctx.textAlign = "center";
      ctx.font = `bold ${Math.max(10, Math.min(20, k*0.11))}px system-ui,sans-serif`;
      ctx.fillText("撤 离", cx, foot-k*0.48);
    } else if(s.kind === "gadget"){
      ctx.fillStyle = "rgba(20,28,32,0.85)";
      ctx.beginPath(); ctx.arc(cx, foot-k*0.5, k*0.42, 0, 6.2832); ctx.fill();
      ctx.strokeStyle = s.color; ctx.lineWidth = Math.max(1,k*0.04);
      ctx.stroke();
      if(depth < 700 && s.label){
        ctx.fillStyle = "rgba(200,225,235,0.9)"; ctx.textAlign="center";
        ctx.font = `${Math.max(9, Math.min(15, k*0.15))}px system-ui,sans-serif`;
        ctx.fillText(String(s.label).slice(0,6), cx, foot-k*1.05);
      }
    } else if(s.kind === "light"){
      // 探照灯：灯杆 + 暖色光晕（与 2D _lightLayer 的暖光同色）
      const r = Math.max(8, k*0.55);
      const glow = ctx.createRadialGradient(cx, foot-k*0.55, 0, cx, foot-k*0.55, r);
      glow.addColorStop(0, "rgba(255,228,160,0.42)");
      glow.addColorStop(0.55, "rgba(255,210,140,0.14)");
      glow.addColorStop(1, "rgba(255,210,140,0)");
      ctx.fillStyle = glow;
      ctx.beginPath(); ctx.arc(cx, foot-k*0.55, r, 0, 6.2832); ctx.fill();
      ctx.fillStyle = "#2b3336"; ctx.fillRect(cx-Math.max(1,k*0.03), foot-k*0.62, Math.max(2,k*0.06), k*0.62);
      ctx.fillStyle = "#ffe9b8"; ctx.beginPath(); ctx.arc(cx, foot-k*0.72, Math.max(2,k*0.09), 0, 6.2832); ctx.fill();
    } else if(s.kind === "prop"){
      this._propSprite(ctx, s, cx, foot, size, kw);
    }
    ctx.globalAlpha = 1;
  },

  /* 地面碰撞轮廓（v0.23.2）
   * ------------------------------------------------------------------
   * 把 q.w × q.h 的**碰撞矩形**按透视投到地面上，画成一个梯形。
   * 为什么要这个：片状立面在斜看时厚度为 0，玩家根本无法从它判断边界在哪 ——
   * 长条掩体（沙袋墙 / 隔离栏 / 货架 / 管道）最典型，看着只是几个小方块，
   * 走过去才发现整条都是实心的。地面轮廓直接把「这块地不能走」摊开给人看。
   *
   * 几何：矩形在相机前向量上的半宽 halfF 决定脚下投影的纵深，
   * 在右向量上的半宽 halfR 决定左右展开；近端更宽、远端更窄，故为梯形。
   */
  _propFootprint(ctx, it, horizon, proj, ca, sa){
    if(this._noFootprint) return;     // 调试 / A-B 对比开关
    const s = it.s, q = s.obj;
    if(!q) return;
    const depth = it.depth;
    const halfF = Math.abs(ca)*(q.w||0)*0.5 + Math.abs(sa)*(q.h||0)*0.5;  // 前后
    const halfR = Math.abs(sa)*(q.w||0)*0.5 + Math.abs(ca)*(q.h||0)*0.5;  // 左右
    const dNear = depth - halfF, dFar = depth + halfF;
    // 贴脸 / 跨越相机平面时投影会翻到无穷远，直接不画（玩家已经站在里面了）
    if(dNear < 18) return;
    const yNear = horizon + (this.EYE_H/dNear)*proj;
    const yFar  = horizon + (this.EYE_H/dFar)*proj;
    if(!Number.isFinite(yNear) || !Number.isFinite(yFar)) return;
    const lat = it.lateral || 0;
    const xNear = it.sx + (lat*(1/dNear - 1/depth))*proj;
    const xFar  = it.sx + (lat*(1/dFar  - 1/depth))*proj;
    const wNear = (halfR/dNear)*proj;
    const wFar  = (halfR/dFar)*proj;

    ctx.beginPath();
    ctx.moveTo(xFar-wFar, yFar);
    ctx.lineTo(xFar+wFar, yFar);
    ctx.lineTo(xNear+wNear, yNear);
    ctx.lineTo(xNear-wNear, yNear);
    ctx.closePath();
    /* 两套对比同时上：
     *   - 填充用暗色（压住地面）→ 在**亮**地面上能看出「这整块是实心的」；
     *   - 描边用淡白（提亮边界）→ 在**暗**地面 / 夜战光照下也能看到一条边线。
     * 只用暗色时，暗环境里轮廓和地面糊在一起，等于没画（实测 0.24 的纯黑几乎看不见）。
     * 片状立面本来就只能显示正对的那一面 —— 玩家绕到侧面时看到的是一个薄端面，
     * 只有地面轮廓能同时表达「它有多长、朝向哪边」。 */
    /* 只看近处：远景里每个小物件都挂一圈白框会变成满地 UI 标记，又乱又没用 ——
       玩家真正需要判断「能不能过去」的时候，都是站在跟前。260px 内满强度，
       680px 外完全消失。 */
    const atten = M.clamp(1 - (depth-260)/420, 0, 1);
    if(atten <= 0.02) return;

    /* 强度必须给足：_lighting 在精灵层之后用加色（lighter）打光，
     * 会把这里的暗部重新提亮 —— 实测 0.44 的填充最终只差 26 个色阶，
     * 肉眼基本看不见（等于没画）。0.62 填充 + 0.55 白描边才在打光后仍然成立。 */
    ctx.save();
    ctx.globalAlpha = atten;
    ctx.fillStyle = "rgba(3,6,9,0.62)";
    ctx.fill();
    ctx.strokeStyle = "rgba(226,240,248,0.55)";
    ctx.lineWidth = 1.6;
    ctx.stroke();
    ctx.restore();
  },

  /* 掩体外观：与 2D prop() 同种类、同配色（树 / 灌木 / 岩石 / 集装箱 / 卡车 / 木箱 / 油桶…）
   *
   * v0.23.2：横向尺寸一律改用 `kw`（碰撞矩形在视线方向的投影宽度），不再用 `k`（高度）乘系数。
   * 各分支的**纵向**仍以 k 为基准，所以形状比例和描边粗细都不受影响 ——
   * 这也是没用 ctx.scale 整体拉伸的原因：非等比缩放会把 lineWidth 一起拉粗。 */
  _propSprite(ctx, s, cx, foot, k, kw){
    const q = s.obj || {}, kind = q.kind || "";
    const fill = q.fill || "#6e6552", edge = q.edge || "rgba(0,0,0,0.55)";
    // kw 在极近处可能非常大，限一个上限避免一张贴片糊满整屏
    const bwBase = (kw > 2) ? Math.min(kw, k*3.2) : k*0.95;

    // 统一投影（圆物用椭圆，方物用矩形）
    /* v0.25.0：长条形（长宽比 > 1.7）不再画椭圆 —— 与 2D prop()、
       _pushProp 的 round 标记同一条规则（raidRoundShape），三处判定必须一致。 */
    const roundOK = (typeof raidRoundShape==="function") ? raidRoundShape(q.w||1, q.h||1) : true;
    ctx.fillStyle = "rgba(0,0,0,0.30)";
    if(roundOK && (kind==="tree"||kind==="bush"||kind==="rock")){
      ctx.beginPath(); ctx.ellipse(cx, foot, bwBase*0.5, k*0.055, 0, 0, 6.2832); ctx.fill();
    } else {
      ctx.fillRect(cx-bwBase/2, foot-k*0.05, bwBase, k*0.07);
    }

    if(kind === "tree"){
      const trunkW = Math.max(2, k*0.10), trunkH = k*0.46;
      ctx.fillStyle = "#3a2f22"; ctx.fillRect(cx-trunkW/2, foot-trunkH, trunkW, trunkH);
      ctx.fillStyle = "rgba(24,40,22,0.96)";
      ctx.beginPath(); ctx.ellipse(cx, foot-k*0.70, bwBase*0.50, k*0.30, 0, 0, 6.2832); ctx.fill();
      ctx.fillStyle = fill;
      ctx.beginPath(); ctx.ellipse(cx-bwBase*0.15, foot-k*0.80, bwBase*0.38, k*0.22, 0.3, 0, 6.2832); ctx.fill();
      ctx.beginPath(); ctx.ellipse(cx+bwBase*0.18, foot-k*0.64, bwBase*0.35, k*0.20, -0.2, 0, 6.2832); ctx.fill();
      ctx.fillStyle = "rgba(140,190,120,0.14)";
      ctx.beginPath(); ctx.ellipse(cx-bwBase*0.06, foot-k*0.88, bwBase*0.21, k*0.09, 0, 0, 6.2832); ctx.fill();
    } else if(kind === "bush"){
      if(!roundOK){
        /* v0.25.0：长条形灌木改画矩形堆叠（与 2D prop() 的长条分支同款），
           三层内缩色块保留「一丛草」的层次，但不再出现两端收尖的弧形。 */
        ctx.fillStyle = "rgba(28,46,26,0.95)";
        ctx.fillRect(cx-bwBase*0.50, foot-k*0.58, bwBase, k*0.58);
        ctx.fillStyle = fill;
        ctx.fillRect(cx-bwBase*0.42, foot-k*0.52, bwBase*0.84, k*0.46);
        ctx.fillStyle = "rgba(140,190,120,0.14)";
        ctx.fillRect(cx-bwBase*0.34, foot-k*0.46, bwBase*0.38, k*0.20);
        return;
      }
      ctx.fillStyle = "rgba(28,46,26,0.95)";
      ctx.beginPath(); ctx.ellipse(cx, foot-k*0.34, bwBase*0.50, k*0.34, 0, 0, 6.2832); ctx.fill();
      ctx.fillStyle = fill;
      ctx.beginPath(); ctx.ellipse(cx-bwBase*0.13, foot-k*0.40, bwBase*0.33, k*0.24, 0.3, 0, 6.2832); ctx.fill();
      ctx.beginPath(); ctx.ellipse(cx+bwBase*0.15, foot-k*0.30, bwBase*0.30, k*0.22, -0.2, 0, 6.2832); ctx.fill();
    } else if(kind === "rock"){
      ctx.fillStyle = fill;
      ctx.beginPath();
      /* 横向顶点按「原本 ±0.44k 为满宽」等比映射到 ±bwBase/2 */
      ctx.moveTo(cx-bwBase*0.500, foot-k*0.44);
      ctx.lineTo(cx-bwBase*0.273, foot-k*0.92);
      ctx.lineTo(cx+bwBase*0.182, foot-k*0.98);
      ctx.lineTo(cx+bwBase*0.500, foot-k*0.58);
      ctx.lineTo(cx+bwBase*0.386, foot-k*0.06);
      ctx.lineTo(cx-bwBase*0.159, foot);
      ctx.closePath(); ctx.fill();
      ctx.fillStyle = "rgba(180,190,170,0.16)";
      ctx.beginPath();
      ctx.moveTo(cx-bwBase*0.273, foot-k*0.92); ctx.lineTo(cx+bwBase*0.182, foot-k*0.98);
      ctx.lineTo(cx+bwBase*0.114, foot-k*0.62); ctx.lineTo(cx-bwBase*0.295, foot-k*0.56);
      ctx.closePath(); ctx.fill();
    } else if(kind === "barrel"){
      // 油桶是圆柱：正面宽度就等于碰撞直径
      const bw = bwBase, bh = k*0.94;
      ctx.fillStyle = fill;
      ctx.fillRect(cx-bw/2, foot-bh, bw, bh);
      ctx.beginPath(); ctx.ellipse(cx, foot-bh, bw/2, k*0.07, 0, 0, 6.2832); ctx.fill();
      ctx.strokeStyle = "rgba(0,0,0,0.5)"; ctx.lineWidth = Math.max(1,k*0.03);
      ctx.strokeRect(cx-bw/2, foot-bh, bw, bh);
      ctx.beginPath(); ctx.moveTo(cx-bw/2, foot-bh*0.66); ctx.lineTo(cx+bw/2, foot-bh*0.66);
      ctx.moveTo(cx-bw/2, foot-bh*0.34); ctx.lineTo(cx+bw/2, foot-bh*0.34); ctx.stroke();
    } else if(kind === "container" || kind === "truck" || kind === "crate" || kind === "shelf" || kind === "table" || kind === "machine"){
      const bw = bwBase;
      const bh = k*(kind==="container"?0.85:kind==="truck"?0.95:0.9);
      ctx.fillStyle = fill; ctx.fillRect(cx-bw/2, foot-bh, bw, bh);
      ctx.strokeStyle = edge; ctx.lineWidth = Math.max(1,k*0.028);
      ctx.strokeRect(cx-bw/2, foot-bh, bw, bh);
      ctx.strokeStyle = "rgba(0,0,0,0.22)"; ctx.lineWidth = 1;
      ctx.beginPath();
      for(let i=1;i<4;i++){ const xx=cx-bw/2+bw*i/4; ctx.moveTo(xx, foot-bh+2); ctx.lineTo(xx, foot-2); }
      ctx.stroke();
      ctx.fillStyle = "rgba(255,255,255,0.08)";
      ctx.fillRect(cx-bw/2+1, foot-bh+1, bw-2, Math.max(1,k*0.03));
      if(kind==="truck"){
        ctx.fillStyle = "#171512";
        ctx.fillRect(cx-bw*0.42, foot-k*0.10, bw*0.18, k*0.16);
        ctx.fillRect(cx+bw*0.22, foot-k*0.10, bw*0.18, k*0.16);
        ctx.fillStyle = "rgba(150,190,210,0.16)";
        ctx.fillRect(cx-bw*0.46, foot-bh+k*0.10, bw*0.42, bh*0.34);
      }
    } else if(kind === "sandbag"){
      const bw = bwBase, bh = k*0.46;
      ctx.fillStyle = fill;
      for(let i=0;i<3;i++){
        ctx.beginPath();
        ctx.ellipse(cx-bw/3+bw*i/3, foot-bh*0.6, bw*0.20, bh*0.52, 0, 0, 6.2832);
        ctx.fill();
      }
      ctx.strokeStyle = "rgba(0,0,0,0.28)"; ctx.lineWidth = 1;
      for(let i=0;i<3;i++){
        ctx.beginPath(); ctx.ellipse(cx-bw/3+bw*i/3, foot-bh*0.6, bw*0.20, bh*0.52, 0, 0, 6.2832); ctx.stroke();
      }
    } else if(kind === "barrier"){
      const bw = bwBase, bh = k*0.62;
      ctx.fillStyle = fill; ctx.fillRect(cx-bw/2, foot-bh, bw, bh);
      ctx.strokeStyle = edge; ctx.lineWidth = 1; ctx.strokeRect(cx-bw/2, foot-bh, bw, bh);
      ctx.fillStyle = "rgba(196,164,58,0.55)";
      for(let i=0;i<5;i++){
        ctx.beginPath();
        const x0 = cx-bw/2 + i*bw/5;
        ctx.moveTo(x0, foot); ctx.lineTo(x0+bw/10, foot-bh);
        ctx.lineTo(x0+bw/10+4, foot-bh); ctx.lineTo(x0+4, foot);
        ctx.closePath(); ctx.fill();
      }
    } else {
      const bw = bwBase, bh = k*0.85;
      ctx.fillStyle = fill; ctx.fillRect(cx-bw/2, foot-bh, bw, bh);
      ctx.strokeStyle = edge; ctx.lineWidth = Math.max(1,k*0.03);
      ctx.strokeRect(cx-bw/2, foot-bh, bw, bh);
    }
  },

  /* ----------------------------- 光照（与 2D 暖光层对齐） ----------------------------- */
  _lighting(ctx, R, p, w, h, horizon, proj, yaw, ca, sa){
    /* 1) 夜视暗角：2D 里视野边缘本来就比手电锥暗，第一人称用暗角还原这个层次，
     *    否则整屏一层平光，墙和地分不开。 */
    const cx = w*0.5, cy = h*0.55;
    const vig = ctx.createRadialGradient(cx, cy, Math.min(w,h)*0.18, cx, cy, Math.max(w,h)*0.78);
    vig.addColorStop(0, "rgba(5,8,10,0)");
    vig.addColorStop(0.55, "rgba(5,8,10,0.14)");
    vig.addColorStop(1, "rgba(4,7,9,0.42)");
    ctx.fillStyle = vig; ctx.fillRect(0, 0, w, h);

    /* v0.22.2：室内压暗。用 Raid.indoor（跨门口约 0.4s 平滑）而不是硬切，
       放在 lighter 光池之前 —— 手电 / 探照灯随后会加回来，形成「屋子黑、只有手电照亮」。
       纯深色叠加，不动暖色色值（verify 的色温断言锁着那三个 rgb）。 */
    const indoor = R.indoor||0;
    if(indoor > 0.01){
      ctx.fillStyle = "rgba(2,3,5," + (0.82*indoor).toFixed(3) + ")";
      ctx.fillRect(0, 0, w, h);
    }

    ctx.save();
    ctx.globalCompositeOperation = "lighter";
    /* 2) 手电在地面 / 墙面上的散射。
     *
     *  v0.22.2 只按「每列最近墙面深度」整列压一遍 —— 结果是：只要这一列里有一面近墙，
     *  整列（含墙顶以上的天空、门口的远处房间）都跟着满亮，看着就是「光穿墙」。
     *
     *  v0.22.3 改成按列分三段，段边界由墙面在该列的屏幕位置决定：
     *    墙顶以上 → 那是天空 / 墙后面的东西，给最暗的 kFar
     *    墙顶~墙脚 → 墙面本身，按它自己的深度衰减（光程 560px 内满亮）
     *    墙脚以下 → 脚下地面，离得近，满亮
     *  这样「光停在哪面墙上」在屏幕上是明确的一条线，而不是一整块矩形。
     *  条带用 64 条（竖向），每条 3 段，总像素量仍≈一次全屏 fill。
     *  边界全部取整对齐、互不重叠 —— 加色模式下重叠会叠出一条亮缝，那正是「锯齿」的来源。 */
    const reach = Math.max(w, h) * 0.46;
    /* v0.23.0 引入 / v0.23.3 提到 ×3.2：室内手电增益与 2D 共用 RAID_FLASH 同一套参数，
       避免两边调不同步。室内满值时中心 alpha ×3.2、亮核位置由 0.50 前移到 0.40
       —— 光柱更亮也更收束。射程不含在内：reach 由屏幕尺寸决定，与 indoor 无关，
       挡住「加射程就穿墙」的路。 */
    const ind = Math.max(0, Math.min(1, indoor));
    const fh = raidFlashGain(ind);
    const g = ctx.createRadialGradient(cx, h*0.62, Math.max(8, reach*0.05), cx, h*0.62, reach);
    // 色值与 2D _lightLayer 手电锥完全一致（255,236,182 / 255,224,160）
    g.addColorStop(0, "rgba(255,236,182,"+(RAID_FLASH.cone3d*fh).toFixed(4)+")");
    g.addColorStop(0.5 - RAID_FLASH.coreShift*ind, "rgba(255,224,160,"+(RAID_FLASH.cone3dMid*fh).toFixed(4)+")");
    g.addColorStop(1, "rgba(255,224,160,0)");
    ctx.fillStyle = g;
    const zb = this._zbuf, zstep = this._step||3, zn = this._cols||0;
    if(!zb || zn <= 0){
      ctx.fillRect(0, 0, w, h);
    } else {
      const _pb2 = (typeof raidPlayerBeam==="function" && typeof Raid!=="undefined") ? raidPlayerBeam(Raid) : null;
      const LIGHT_REACH = _pb2 ? _pb2.reach : 560;
      const SEGS = 64, KFAR = 0.16, wallH = this.WALL_H;
      for(let s=0; s<SEGS; s++){
        const x0 = Math.round(s*w/SEGS), x1 = Math.round((s+1)*w/SEGS);
        const sw = x1 - x0;
        if(sw <= 0) continue;
        // 取条带中心那一列的墙面深度（列步长 3px，64 条时一条带覆盖 8~17 列，够用）
        const c = Math.max(0, Math.min(zn-1, Math.floor((x0+sw*0.5)/zstep)));
        const d = Math.max(14, zb[c]);
        /* 光程内满亮，560px 附近收干净 —— 用 560/d 的软衰减会「远墙永远有一层亮」，
           那正是玩家说的「光能透过墙」，所以改成截止式：340px 以内 1.0，之后 220px 内线性落到 kFar。 */
        const kWall = KFAR + (1-KFAR)*Math.max(0, Math.min(1, (LIGHT_REACH-d)/220));
        const wallBot = horizon + (this.EYE_H/d)*proj;              // 墙脚在屏幕上的 y
        const wallTop = horizon + ((this.EYE_H-wallH)/d)*proj;      // 墙顶在屏幕上的 y
        const yTop = Math.max(0, Math.min(h, wallTop));
        const yBot = Math.max(0, Math.min(h, wallBot));
        // 墙上沿以上：天空 / 墙后面的东西
        if(yTop > 0){ ctx.globalAlpha = KFAR; ctx.fillRect(x0, 0, sw, yTop); }
        // 墙面
        if(yBot > yTop){ ctx.globalAlpha = kWall; ctx.fillRect(x0, yTop, sw, yBot-yTop); }
        // 墙脚以下：脚下地面
        if(yBot < h){ ctx.globalAlpha = 1; ctx.fillRect(x0, yBot, sw, h-yBot); }
      }
      ctx.globalAlpha = 1;
    }

    /* 2b) v0.23.0：室内中心热点。
     * 只把散射 alpha 整体乘上去，观感是「整片变白」而不是「手电照着」；
     * 再叠一个窄而亮的中心斑（半径 = reach×0.24）才有直射过曝的感觉。
     * 画在加色层里、条带之后，所以它会盖在墙面上 —— 这是对的：手电正对的那面墙就是最亮处。 */
    if(ind > 0.02){
      const hr = Math.max(40, reach*RAID_FLASH.hotR);
      const hotA = RAID_FLASH.hot*ind;
      const hg = ctx.createRadialGradient(cx, h*0.62, 0, cx, h*0.62, hr);
      hg.addColorStop(0, "rgba(255,236,182,"+hotA.toFixed(4)+")");
      hg.addColorStop(0.55, "rgba(255,236,182,"+(hotA*0.35).toFixed(4)+")");
      hg.addColorStop(1, "rgba(255,236,182,0)");
      ctx.fillStyle = hg; ctx.fillRect(0, 0, w, h);
    }

    // 3) 静态探照灯：把 2D 的光池按世界坐标投到屏幕上（超出视锥自动裁剪）
    for(const f of (R.floodlights||[])){
      const rx = f.x-p.x, ry = f.y-p.y;
      const depth = rx*ca + ry*sa;
      if(depth < 30 || depth > this.MAX_D) continue;
      const lat = -rx*sa + ry*ca;
      const sx = w/2 + (lat/depth)*proj;
      const sy = horizon + (this.EYE_H/depth)*proj;
      const rr = Math.max(30, (f.r||220)/depth*proj*0.8);
      if(sx+rr < 0 || sx-rr > w) continue;
      /* v0.22.2：灯被墙挡住就不要把光池投过来。取灯心所在列的最前面墙面深度，
         比灯还近就说明中间隔着墙 —— 少这一下，探照灯会从墙后透出一整片亮斑。 */
      if(zb && zn > 0 && sx >= 0 && sx < w){
        const c = Math.max(0, Math.min(zn-1, Math.floor(sx/zstep)));
        if(zb[c] < depth - 24) continue;
      }
      const lg = ctx.createRadialGradient(sx, sy, 0, sx, sy, rr);
      lg.addColorStop(0, "rgba(255,228,160,0.20)");
      lg.addColorStop(0.55, "rgba(255,210,140,0.06)");
      lg.addColorStop(1, "rgba(255,210,140,0)");
      ctx.fillStyle = lg;
      ctx.beginPath(); ctx.arc(sx, sy, rr, 0, 6.2832); ctx.fill();
    }

    /* 4) v0.25.0：其他 AI / 远端玩家的手电。
     * 与 2D _lightLayer 的 op 光锥同一套参数（RAID_FLASH_OP），但 3D 里没法复用
     * 2D 的射线扇形 —— 这里是透视投影，光斑必须落在**它自己的前方地面**上。
     * 做法：把 op 位置与它前方 170px 的点各投一次屏，在「前方那个点」上画一团
     * 暖色椭圆光池，再在脚下补一小圈余晖。远淡近亮，和 2D 的距离衰减同源。
     * 遮挡用同一张 z-buffer：光池中心那一列前面有近墙就直接不画（否则会透墙）。 */
    {
      const ops = (R.ops||[]).filter(o=>o!==p && !o.isPlayer && o.alive!==false
        && (o.hp===undefined || o.hp>0) && o.flash!==false);
      if(ops.length){
        const near = 700, far = 1300;             // 与 2D 的 620/1200 略放宽（3D 视野更远）
        for(const o of ops){
          const rx0 = o.x-p.x, ry0 = o.y-p.y;
          const d0 = rx0*ca + ry0*sa;
          if(d0 < 40 || d0 > far) continue;
          const lat0 = -rx0*sa + ry0*ca;
          const sx0 = w/2 + (lat0/d0)*proj;
          const sy0 = horizon + (this.EYE_H/d0)*proj;      // 脚下（光源本体）
          const a = o.angle||0;
          /* v0.27.0：长度跟感知档位走（与 2D / raidAiLit 同源），不再一律 560。 */
          const opReach = (typeof raidAiBeamReach==="function") ? raidAiBeamReach(o) : 560;
          /* 光池中心 = 朝向前方 40% 射程处（贴脸时 40% 已经够近，不会飘到天上） */
          const fwd = Math.min(170, Math.max(70, opReach*0.30));
          const rx1 = (o.x + Math.cos(a)*fwd) - p.x;
          const ry1 = (o.y + Math.sin(a)*fwd) - p.y;
          const d1 = rx1*ca + ry1*sa;
          if(d1 < 20) continue;
          const lat1 = -rx1*sa + ry1*ca;
          const sx1 = w/2 + (lat1/d1)*proj;
          const sy1 = horizon + (this.EYE_H/d1)*proj;
          const rr = Math.max(14, (fwd*1.35/d1)*proj);
          if(sx1+rr < 0 || sx1-rr > w) continue;
          // 遮挡：光池中心那一列若有更近的墙，跳过（与探照灯同一条判定）
          if(zb && zn > 0 && sx1 >= 0 && sx1 < w){
            const c = Math.max(0, Math.min(zn-1, Math.floor(sx1/zstep)));
            if(zb[c] < d1 - 24) continue;
          }
          const k = M.clamp((far-d0)/(far-near), 0, 1) * M.clamp((opReach-d1)/220, 0.15, 1);
          if(k <= 0.02) continue;
          const pool = ctx.createRadialGradient(sx1, sy1, 0, sx1, sy1, rr);
          pool.addColorStop(0,   "rgba(255,234,178,"+(0.20*k).toFixed(4)+")");
          pool.addColorStop(0.55,"rgba(255,222,158,"+(0.08*k).toFixed(4)+")");
          pool.addColorStop(1,   "rgba(255,222,158,0)");
          ctx.fillStyle = pool;
          ctx.save();
          // 贴地压扁：光池躺在地面上，不是一个正圆球
          ctx.translate(sx1, sy1); ctx.scale(1, 0.55); ctx.translate(-sx1, -sy1);
          ctx.beginPath(); ctx.arc(sx1, sy1, rr, 0, 6.2832); ctx.fill();
          ctx.restore();
          // 脚下余晖：让人一眼看出「这团光的源头站着一个人」
          const gr = Math.max(8, (46/d0)*proj);
          if(sx0+gr > 0 && sx0-gr < w){
            const glow = ctx.createRadialGradient(sx0, sy0, 0, sx0, sy0, gr);
            glow.addColorStop(0, "rgba(255,236,182,"+(0.16*k).toFixed(4)+")");
            glow.addColorStop(1, "rgba(255,236,182,0)");
            ctx.fillStyle = glow;
            ctx.beginPath(); ctx.arc(sx0, sy0, gr, 0, 6.2832); ctx.fill();
          }
        }
      }
    }
    ctx.restore();
  },

  /* ----------------------------- 手持武器模型 ----------------------------- */
  /* v0.44.0：屏幕空间浮尘/飞絮 —— 给静止场景一点空气流动感（26 颗，廉价） */
  _motes(ctx, w, h){
    const t=(typeof Raid!=="undefined" && Raid.elapsed) ? Raid.elapsed : 0;
    ctx.save();
    for(let i=0;i<26;i++){
      const spd=14+(i%5)*7;
      const x=((i*137 + t*spd*(i%2?1:-0.6)) % (w+60) + (w+60)) % (w+60) - 30;
      const y=((i*89 + Math.sin(t*0.7+i*1.3)*16 + t*(6+(i%4)*4)) % (h+40) + (h+40)) % (h+40) - 20;
      const r=0.8+(i%4)*0.45;
      ctx.fillStyle="rgba(255,242,214,"+(0.10+(i%3)*0.05).toFixed(2)+")";
      ctx.beginPath(); ctx.arc(x,y,r,0,6.2832); ctx.fill();
    }
    ctx.restore();
  },

  _drawWeapon(ctx, R, w, h){
    const p = R.player;
    if(!p) return;
    /* v0.43.0：类无主之地持枪视角 —— 枪身更大、更靠右，占据近景 1/3 画面 */
    const sc = Math.max(0.80, Math.min(1.52, Math.min(w, h)/800));
    const mv = Math.hypot(p.vx||0, p.vy||0);
    const t = R.elapsed||0;
    const bobX = Math.cos(t*4.6) * Math.min(5, mv*0.012) + Math.sin(t*1.35)*2.0;
    const bobY = Math.sin(t*6.4) * Math.min(6, mv*0.016) + Math.cos(t*1.9)*2.4;   // v0.44.0 待机呼吸摆动
    const kick = Math.max(0, Math.min(2.2, p.kick||0));          // 开火后坐冲量
    const reload = p.reloadT > 0 ? Math.min(1, p.reloadT/1.1) : 0;
    let ejectX=null, ejectY=null, muzX=null, muzY=null;           // 抛壳口 / 枪口屏幕坐标（用于开火特效）

    ctx.save();
    if(p.gun){
      /* v0.44.1：改为「从后上方看枪」—— 画的是机匣/护木/瞄具的顶面，不再是一张侧视图。
         局部模型沿 -Y 指出枪口，锚点在右下；枪管斜向左上指向准星。 */
      const g=p.gun;
      /* v0.44.1：枪管指向画面深处（准星/地平线），枪托压在屏幕下缘 —— 透视缩短的俯视前方视角 */
      const rotTop=-0.36 + kick*0.045 + reload*0.20;
      const ax=w*0.675 + bobX - kick*4, ay=h + 118 + bobY + kick*30 + reload*70;
      const scTop=0.90*sc;
      const cs=Math.cos(rotTop), sn=Math.sin(rotTop);
      const topPt=(lx,ly)=>({ x: ax + (lx*cs - ly*sn)*scTop, y: ay + (lx*sn + ly*cs)*scTop });
      const fh=topPt(-44,-232), rh=topPt(48,44);
      const gunAng=rotTop+Math.PI*0.5;
      this._fpArms(ctx, w, h, fh, rh, gunAng, false);
      ctx.save();
      ctx.translate(ax, ay); ctx.rotate(rotTop); ctx.scale(scTop, scTop);
      this._gunModelForward(ctx, p, g, true);
      ctx.restore();
      this._fpArms(ctx, w, h, fh, rh, gunAng, true);
      const ej=topPt(44,-84), mz=topPt(0,-556);
      ejectX=ej.x; ejectY=ej.y; muzX=mz.x; muzY=mz.y;
    } else {
      /* 空手：匕首特写（原本就是枪口朝左上方的构图，单独一套锚点） */
      ctx.translate(w*0.745 + bobX, h - 4 + bobY + reload*52);
      ctx.rotate(0.132 - reload*0.40);
      ctx.scale(sc, sc);
      this._meleeModel(ctx, p);
    }

    /* ---- 开火特效：弹壳抛出 + 枪口烟（屏幕空间自由飞行，不随枪摆动）---- */
    const mzNow = p.muzzleT||0;
    if(mzNow > (this._lm||0) + 0.0005 && mzNow > 0){
      if(ejectX!=null){
        const n = 1 + (Math.random()<0.45?1:0);
        for(let s=0;s<n;s++){
          this._shells.push({ x:ejectX+(Math.random()*6-3), y:ejectY+(Math.random()*6-3),
            vx:(45+Math.random()*60)*sc, vy:-(130+Math.random()*100)*sc,
            rot:Math.random()*6.283, vr:(6+Math.random()*9)*(Math.random()<0.5?-1:1),
            born:t, life:0.85 });
        }
      }
      if(muzX!=null){
        for(let s=0;s<2;s++){
          this._smoke.push({ x:muzX+(Math.random()*8-4), y:muzY+(Math.random()*8-4),
            vx:(Math.random()*44-22)*sc, vy:(-26-Math.random()*46)*sc,
            born:t, life:0.30+Math.random()*0.18, r:6+Math.random()*4 });
        }
      }
    }
    this._lm = mzNow;

    if(!this._shells) this._shells=[];
    if(!this._smoke) this._smoke=[];
    for(let i=this._shells.length-1;i>=0;i--){
      const sh=this._shells[i], age=t-sh.born;
      if(age<0||age>sh.life){ this._shells.splice(i,1); continue; }
      const x=sh.x+sh.vx*age, y=sh.y+sh.vy*age+260*sc*age*age, a=1-age/sh.life;
      ctx.save(); ctx.translate(x,y); ctx.rotate(sh.rot+sh.vr*age);
      ctx.fillStyle="rgba(216,178,98,"+a.toFixed(3)+")";
      ctx.fillRect(-3*sc,-1.7*sc,6*sc,3.4*sc);
      ctx.restore();
    }
    for(let i=this._smoke.length-1;i>=0;i--){
      const sm=this._smoke[i], age=t-sm.born;
      if(age<0||age>sm.life){ this._smoke.splice(i,1); continue; }
      const k=age/sm.life, r=sm.r*sc*(1+k*2.4);
      ctx.fillStyle="rgba(222,222,228,"+(0.20*(1-k)).toFixed(3)+")";
      ctx.beginPath(); ctx.arc(sm.x+sm.vx*age, sm.y+sm.vy*age, r, 0, 6.2832); ctx.fill();
    }

    ctx.restore();
  },

  /* 第一人称的两条胳膊：主手从右下角伸向握把，支撑手从左下角斜插到护木。
   * 全部在屏幕坐标里画 —— 枪身竖起来之后，模型自带的「向下伸」前臂会变成横飞，
   * 所以 _gunModel 里那两条胳膊被关掉了，改由这里重画。 */
  _fpArms(ctx, w, h, fh, rh, gunAng, glovesOnly){
    /* v0.43.0：无主之地式手臂 —— 粗黑外轮廓、橄榄绿装甲袖套、亮色护块与缝线 */
    const ink = "#05070a";
    const seg=(pts, width, col, hi)=>{
      ctx.lineCap = "round"; ctx.lineJoin = "round";
      ctx.strokeStyle = ink; ctx.lineWidth = width + 10;
      ctx.beginPath(); ctx.moveTo(pts[0], pts[1]);
      for(let i=2;i<pts.length;i+=2) ctx.lineTo(pts[i], pts[i+1]);
      ctx.stroke();
      ctx.strokeStyle = col; ctx.lineWidth = width;
      ctx.beginPath(); ctx.moveTo(pts[0], pts[1]);
      for(let i=2;i<pts.length;i+=2) ctx.lineTo(pts[i], pts[i+1]);
      ctx.stroke();
      /* 上缘高光条：硬边色块，不做渐变 —— 卡通渲染的「两阶受光」 */
      if(hi){
        ctx.strokeStyle = hi; ctx.lineWidth = Math.max(4, width*0.24);
        ctx.beginPath(); ctx.moveTo(pts[0] + width*0.16, pts[1] - width*0.18);
        for(let i=2;i<pts.length;i+=2) ctx.lineTo(pts[i] + width*0.16, pts[i+1] - width*0.18);
        ctx.stroke();
      }
    };
    if(!glovesOnly){
      // 支撑手前臂：从左下方伸向护木（收窄并压暗，避免抢过枪身）
      seg([fh.x-w*0.12, h+70, fh.x-w*0.05, h*0.80, fh.x, fh.y], 64, "#2f3b25", "#51683a");
      // 主手前臂：从右下方上来
      seg([rh.x+w*0.11, h+80, rh.x+w*0.05, h*0.78, rh.x, rh.y], 72, "#374628", "#5d763f");
      // 腕部护套：窄一圈的深色 + 亮色边
      const band=(px,py,wid,ang)=>{
        ctx.save(); ctx.translate(px, py); ctx.rotate(ang);
        ctx.fillStyle = ink; ctx.fillRect(-wid*0.36, -5, wid*0.72, 20);
        ctx.fillStyle = "#27321c"; ctx.fillRect(-wid*0.32, -2, wid*0.64, 14);
        ctx.fillStyle = "#a8bd4c"; ctx.fillRect(-wid*0.32, -2, wid*0.64, 4);
        ctx.restore();
      };
      band(fh.x - w*0.02, fh.y + 44, 48, -0.40);
      band(rh.x + w*0.03, rh.y + 48, 54, 0.36);
    } else {
      this._glove(ctx, fh.x, fh.y, 0.98, gunAng);
      this._glove(ctx, rh.x, rh.y, 1.08, gunAng);
    }
  },

  /* 有枪：按枪型给出不同轮廓（手枪 / 冲锋枪 / 霰弹枪 / 步枪 / 狙击 / 榴弹），
   * 并读取配件（瞄具 / 弹匣 / 枪口 / 枪托）改变外观，颜色取该枪的品质色。 */
  /* =========================================================================
   * v0.44.1：第一人称「朝前」枪模 —— 俯视 + 透视缩短
   *   枪托在屏幕下方近处（大），枪管伸向画面深处的准星（小），看到的是机匣/瞄具顶面。
   *   用逐层宽度收窄模拟向前，而不是把整把枪斜指向天空。
   * ========================================================================= */
  _gunModelForward(ctx, p, g, skipHands){
    const col=g.color||g.qColor||(typeof gunRarColor==="function"?gunRarColor(g.rarity):"")||"#a6b83e";
    const ink="#05070a", hi=(typeof hexLighten==="function")?hexLighten(col,0.42):"#e8f3a0",
          lo=(typeof hexLighten==="function")?hexLighten(col,-0.42):"#4c5a22";
    const metal="#3a454b", metalHi="#95a7ae", dark="#141a1e";
    const has=s=>(g.parts||[]).some(pt=>pt.slot===s);
    const per=y=>Math.max(0.38,Math.min(1,0.40+0.60*(y+580)/760));   // 远小近大
    const X=(x,y)=>x*per(y);
    const poly=(pts,fill,lw)=>{
      ctx.beginPath(); ctx.moveTo(X(pts[0],pts[1]),pts[1]);
      for(let i=2;i<pts.length;i+=2) ctx.lineTo(X(pts[i],pts[i+1]),pts[i+1]);
      ctx.closePath(); ctx.fillStyle=fill; ctx.fill();
      ctx.strokeStyle=ink; ctx.lineWidth=lw||4; ctx.lineJoin="round"; ctx.stroke();
    };
    const box=(x0,y0,x1,y1,fill,lw)=>poly([x0,y0,x1,y0,x1,y1,x0,y1],fill,lw);
    /* 枪托（近端最大） */
    poly([-76,160,76,160,58,34,-58,34],lo,5);
    box(-42,54,42,134,col,3);
    ctx.strokeStyle="rgba(5,7,10,0.40)"; ctx.lineWidth=3;
    ctx.beginPath(); ctx.moveTo(X(-48,96),96); ctx.lineTo(X(48,96),96); ctx.stroke();
    /* 机匣顶面（近） */
    poly([-70,34,70,34,58,-184,-58,-184],col,6);
    poly([-52,20,52,20,44,-166,-44,-166],hi,3);
    box(22,-136,54,-64,dark,4); ctx.fillStyle="#d9b35c";
    ctx.beginPath(); ctx.ellipse(X(38,-100),-100,14*per(-100),11,0,0,6.2832); ctx.fill();
    /* 弹匣顶部：右侧突出的暗块 */
    poly([58,-20,116,-6,116,112,58,96],lo,5);
    box(68,0,104,12,col,3);
    /* 护木 + 顶部导轨（向远处收窄） */
    poly([-58,-184,58,-184,40,-424,-40,-424],col,5);
    box(-15,-420,15,-190,metalHi,4);
    for(let y=-404;y<-196;y+=22){ ctx.fillStyle=ink; ctx.fillRect(X(-12,y),y,24*per(y),7); }
    for(const sx of [-30,30]) for(let i=0;i<3;i++){
      ctx.fillStyle=dark; ctx.beginPath(); ctx.arc(X(sx,-240-i*54),-240-i*54,5*per(-240),0,6.2832); ctx.fill();
    }
    /* 枪管 / 枪口（远端最小，贴近准星） */
    poly([-16,-424,16,-424,12,-552,-12,-552],metal,4);
    poly([-24,-552,24,-552,20,-584,-20,-584],dark,4);
    ctx.strokeStyle="rgba(190,215,225,0.38)"; ctx.lineWidth=2;
    for(let i=0;i<3;i++){ const y=-560+i*10; ctx.beginPath(); ctx.moveTo(X(-16,y),y); ctx.lineTo(X(16,y),y); ctx.stroke(); }
    /* 瞄具：镜筒从近到远收窄，物镜是远端一个小圆面 */
    if((g.type||"rifle")==="sniper"||has("scope")||has("optic")){
      const y0=-406,y1=-128;
      poly([-56,y1,56,y1,38,y0,-38,y0],"#263037",6);
      poly([-42,y1-14,42,y1-14,28,y0+12,-28,y0+12],"#3d4a51",3);
      ctx.fillStyle="rgba(255,255,255,0.12)";
      poly([-34,y1-20,-20,y1-20,-14,y0+18,-24,y0+18],hi,0);
      for(const ry of [y0+22,y1-46]) poly([-60,ry+12,60,ry+12,48,ry-12,-48,ry-12],dark,4);
      const lr=30*per(y0);
      ctx.fillStyle=ink; ctx.beginPath(); ctx.arc(0,y0,lr+6,0,6.2832); ctx.fill();
      ctx.fillStyle="#b9dd48"; ctx.beginPath(); ctx.arc(0,y0,lr+2,0,6.2832); ctx.fill();
      const lg=ctx.createRadialGradient(-8,y0-8,2,0,y0,lr);
      lg.addColorStop(0,"#9de9ff"); lg.addColorStop(0.4,"#1c6b86"); lg.addColorStop(1,"#061018");
      ctx.fillStyle=lg; ctx.beginPath(); ctx.arc(0,y0,lr,0,6.2832); ctx.fill();
      ctx.strokeStyle="rgba(220,255,255,0.5)"; ctx.lineWidth=3;
      ctx.beginPath(); ctx.arc(0,y0,lr*0.7,3.5,5.1); ctx.stroke();
      for(const kx of [-58,58]){
        ctx.fillStyle=ink; ctx.beginPath(); ctx.arc(X(kx,-270),-270,11*per(-270),0,6.2832); ctx.fill();
        ctx.fillStyle="#b9dd48"; ctx.beginPath(); ctx.arc(X(kx,-270),-270,4*per(-270),0,6.2832); ctx.fill();
      }
    } else {
      box(-12,-470,12,-430,dark,3); ctx.fillStyle="#7be0ff"; ctx.fillRect(X(-5,-460),-460,10*per(-460),14);
    }
    /* 枪口焰（远端小星芒 + 光晕） */
    if((p.muzzleT||0)>0){
      const fy=-598;
      ctx.save(); ctx.globalAlpha=Math.min(1,(p.muzzleT||0)/0.06)*(0.75+0.25*Math.random());
      ctx.globalCompositeOperation="lighter";
      const gl=ctx.createRadialGradient(0,fy,0,0,fy,90);
      gl.addColorStop(0,"rgba(255,236,170,0.8)"); gl.addColorStop(0.5,"rgba(255,150,50,0.28)"); gl.addColorStop(1,"rgba(255,120,30,0)");
      ctx.fillStyle=gl; ctx.beginPath(); ctx.arc(0,fy,90,0,6.2832); ctx.fill();
      ctx.globalCompositeOperation="source-over";
      poly([0,fy+26,-22,fy-6,-7,fy-4,-30,fy-40,0,fy-18,30,fy-40,7,fy-4,22,fy-6],"#ffd25a",3);
      ctx.restore();
    }
    if(!skipHands){ this._glove(ctx,X(-40,-250),-250,0.8,0.1); this._glove(ctx,X(62,54),54,0.9,0.1); }
  },

  /* =========================================================================
   * v0.44.1：第一人称顶面枪模
   *   局部坐标：枪管朝 -Y，机匣在原点附近，枪托在 +Y；画的是俯视/后俯视的顶面，
   *   所以看到的是机匣盖板、顶部导轨、瞄准镜镜筒与物镜、弹匣顶部等，而不是侧视图。
   *   仍保持粗黑描边 + 三阶色块的卡通渲染，与 2D 角色同一套视觉语言。
   * ========================================================================= */
  _gunModelTop(ctx, p, g, skipHands){
    const col = g.color || g.qColor || (typeof gunRarColor==="function" ? gunRarColor(g.rarity) : "") || "#a6b83e";
    const ink="#05070a", hi=(typeof hexLighten==="function")?hexLighten(col,0.40):"#e5f29a",
          lo=(typeof hexLighten==="function")?hexLighten(col,-0.42):"#4c5a22";
    const metal="#394348", metalHi="#93a3aa", dark="#141a1e";
    const type=g.type||"rifle";
    const has=s=>(g.parts||[]).some(pt=>pt.slot===s);
    const elC=(g.element&&g.element!=="none"&&typeof ELEMENTS!=="undefined"&&ELEMENTS[g.element])?ELEMENTS[g.element].color:null;
    const rr=(x,y,w,h,r,fill,lw)=>{
      ctx.beginPath();
      if(ctx.roundRect) ctx.roundRect(x,y,w,h,r); else ctx.rect(x,y,w,h);
      ctx.fillStyle=fill; ctx.fill();
      ctx.strokeStyle=ink; ctx.lineWidth=lw||5; ctx.stroke();
    };
    const poly=(pts,fill,lw)=>{
      ctx.beginPath(); ctx.moveTo(pts[0],pts[1]);
      for(let i=2;i<pts.length;i+=2) ctx.lineTo(pts[i],pts[i+1]);
      ctx.closePath(); ctx.fillStyle=fill; ctx.fill();
      ctx.strokeStyle=ink; ctx.lineWidth=lw||5; ctx.lineJoin="round"; ctx.stroke();
    };

    /* 枪托（后部）：顶面梯形 + 两道结构线 */
    poly([-58,20,-76,150,76,150,58,20], lo);
    poly([-42,34,-54,128,54,128,42,34], col, 3);
    ctx.strokeStyle="rgba(5,7,10,0.42)"; ctx.lineWidth=3;
    ctx.beginPath(); ctx.moveTo(-48,92); ctx.lineTo(48,92); ctx.stroke();
    ctx.fillStyle="rgba(255,255,255,0.12)"; ctx.fillRect(-34,42,68,7);

    /* 机匣顶面 */
    rr(-60,-166,120,200,18,col,6);
    rr(-48,-154,96,20,8,hi,3);
    ctx.fillStyle="rgba(5,7,10,0.40)"; ctx.fillRect(-50,-6,100,16);
    if(elC){ ctx.fillStyle=elC; ctx.fillRect(-54,-142,10,150); ctx.fillRect(44,-142,10,150); }
    /* 抛壳窗 / 拉机柄（从上方看到的一条暗槽 + 铜色弹壳） */
    rr(18,-108,34,70,7,dark,4);
    ctx.fillStyle="#d9b35c"; ctx.fillRect(26,-86,18,22);
    rr(50,-118,18,14,4,metal,3);
    /* 弹匣顶部：从上方看是右侧突出的一块深色矩形 */
    rr(44,-28,58,124,12,lo,5);
    rr(52,-18,40,18,6,col,3);
    ctx.strokeStyle="rgba(5,7,10,0.55)"; ctx.lineWidth=2;
    for(let i=0;i<3;i++){ ctx.beginPath(); ctx.moveTo(54,-2+i*30); ctx.lineTo(92,-2+i*30); ctx.stroke(); }

    /* 护木 / 顶部导轨 / 散热孔 */
    const hgLen = type==="smg"?180:type==="sniper"?300:238;
    rr(-44,-166-hgLen,88,hgLen+12,12,col,5);
    ctx.fillStyle="rgba(5,7,10,0.38)"; ctx.fillRect(-34,-166-hgLen+14,68,hgLen-20);
    rr(-15,-168-hgLen,30,hgLen+16,5,metalHi,4);
    for(let y=-164-hgLen; y<-170; y+=18){
      ctx.fillStyle=ink; ctx.fillRect(-12,y,24,8);
      ctx.fillStyle="rgba(255,255,255,0.10)"; ctx.fillRect(-9,y+8,18,3);
    }
    for(const sx of [-28,28]){
      ctx.fillStyle=dark;
      for(let i=0;i<4;i++){ ctx.beginPath(); ctx.arc(sx,-200-hgLen*0.68+i*44,5,0,6.2832); ctx.fill(); }
    }

    /* 枪管 / 枪口装置 */
    rr(-14,-542,28,140,6,metal);
    ctx.fillStyle=metalHi; ctx.fillRect(-10,-536,8,128);
    rr(-27,-568,54,42,7,dark,5);
    ctx.strokeStyle="rgba(190,210,220,0.35)"; ctx.lineWidth=3;
    for(let i=0;i<3;i++){ ctx.beginPath(); ctx.moveTo(-20,-558+i*12); ctx.lineTo(20,-558+i*12); ctx.stroke(); }
    if(has("muzzle")||type==="sniper") rr(-34,-584,68,26,8,"#2b3439",5);

    /* 大瞄准镜：从上方看到的镜筒 + 物镜圆面 + 调节旋钮 */
    if(type==="sniper"||has("scope")||has("optic")){
      const sy=-456, sh=type==="sniper"?292:232;
      rr(-54,sy,108,sh,26,"#263037",6);
      rr(-42,sy+10,84,sh-20,18,"#3b474e",3);
      ctx.fillStyle="rgba(255,255,255,0.12)"; ctx.fillRect(-34,sy+16,16,sh-32);
      /* 镜环 */
      for(const ry of [sy+28, sy+sh-42]) rr(-62,ry,124,24,9,dark,5);
      /* 物镜（靠枪口一端）：亮黄绿镜框 + 青蓝镜片 + 反光弧 */
      const ly=sy, lr=52;
      ctx.fillStyle=ink; ctx.beginPath(); ctx.arc(0,ly,lr+8,0,6.2832); ctx.fill();
      ctx.fillStyle="#b9dd48"; ctx.beginPath(); ctx.arc(0,ly,lr+2,0,6.2832); ctx.fill();
      const lg=ctx.createRadialGradient(-12,ly-12,3,0,ly,lr);
      lg.addColorStop(0,"#9de9ff"); lg.addColorStop(0.38,"#1c6b86"); lg.addColorStop(1,"#061018");
      ctx.fillStyle=lg; ctx.beginPath(); ctx.arc(0,ly,lr,0,6.2832); ctx.fill();
      ctx.strokeStyle="rgba(225,255,255,0.55)"; ctx.lineWidth=5;
      ctx.beginPath(); ctx.arc(0,ly,lr*0.72,3.4,5.2); ctx.stroke();
      /* 调节旋钮：从顶上能看到的两个小圆钮 */
      for(const kx of [-64,64]){
        rr(kx-12,sy+sh*0.52-12,24,24,7,dark,4);
        ctx.fillStyle="#b9dd48"; ctx.beginPath(); ctx.arc(kx,sy+sh*0.52,5,0,6.2832); ctx.fill();
      }
    } else {
      rr(-12,-476,24,48,7,dark,4);
      ctx.fillStyle="#7be0ff"; ctx.fillRect(-5,-466,10,20);
    }

    /* 枪口火焰：顶面视角同样看得见（星芒 + 光晕） */
    if((p.muzzleT||0)>0){
      const fy=-590, flick=0.75+0.25*Math.random();
      ctx.save(); ctx.globalAlpha=Math.min(1,(p.muzzleT||0)/0.06)*flick;
      ctx.globalCompositeOperation="lighter";
      const gl=ctx.createRadialGradient(0,fy,0,0,fy,110);
      gl.addColorStop(0,"rgba(255,236,170,0.75)"); gl.addColorStop(0.5,"rgba(255,150,50,0.26)"); gl.addColorStop(1,"rgba(255,120,30,0)");
      ctx.fillStyle=gl; ctx.beginPath(); ctx.arc(0,fy,110,0,6.2832); ctx.fill();
      ctx.globalCompositeOperation="source-over";
      poly([0,fy+30,-28,fy-8,-9,fy-6,-38,fy-52,0,fy-22,38,fy-52,9,fy-6,28,fy-8],"#ffd25a",4);
      ctx.restore();
    }
    if(!skipHands){
      this._glove(ctx,-34,-232,1.0,rotTop+1.57);
      this._glove(ctx,72,44,1.05,rotTop+1.57);
    }
  },

  _gunModel(ctx, p, g, skipHands){
    /* v0.43.0：类无主之地枪模 —— 粗黑描边 + 三阶色块（亮/中/暗）+ 排线阴影；
       枪身/护木/瞄具按品质与厂商换色，配件（瞄具/瞄准镜/枪口/下挂/扩容弹匣）全可见。 */
    /* 不用 raidGunColor：它受「精简显示」影响会返回灰白，持枪近景需要稳定高饱和配色 */
    const col = g.color || g.qColor || (typeof gunRarColor === "function" ? gunRarColor(g.rarity) : "") || "#a6b83e";
    const ink = "#05070a";
    const hi = (typeof hexLighten === "function") ? hexLighten(col, 0.50) : "#e2ef8a";
    const lo = (typeof hexLighten === "function") ? hexLighten(col, -0.45) : "#4e5a1e";
    const metal = "#3f484d", metalHi = "#9aa9ae", metalLo = "#1a2125";
    const elC = (g.element && g.element !== "none" && typeof ELEMENTS !== "undefined" && ELEMENTS[g.element])
      ? ELEMENTS[g.element].color : null;
    const type = g.type || "rifle";
    const has = (slot)=>(g.parts||[]).some(pt=>pt.slot===slot);

    const y0 = -238;
    const len = type==="pistol" ? 210 : type==="smg" ? 300 : type==="shotgun" ? 360 : type==="sniper" ? 470 : 410;
    const muzzle = -len;
    const barrelEnd = muzzle + len*0.30;
    const hgEnd = barrelEnd + len*0.24;
    const recvEnd = hgEnd + (type==="pistol" ? 92 : 138);
    const stockEnd = recvEnd + (type==="pistol" ? 0 : 112);
    const LW = 6;

    const poly = (pts, fill, lw)=>{
      ctx.beginPath(); ctx.moveTo(pts[0], pts[1]);
      for(let i=2;i<pts.length;i+=2) ctx.lineTo(pts[i], pts[i+1]);
      ctx.closePath(); ctx.fillStyle = fill; ctx.fill();
      ctx.strokeStyle = ink; ctx.lineWidth = lw || LW; ctx.stroke();
    };
    const rr = (x,y,w,h,r,fill,lw)=>{
      ctx.beginPath();
      if(ctx.roundRect) ctx.roundRect(x,y,w,h,r);
      else ctx.rect(x,y,w,h);
      ctx.fillStyle = fill; ctx.fill();
      ctx.strokeStyle = ink; ctx.lineWidth = lw || LW; ctx.stroke();
    };
    const hatch = (x,y,w,h,n,ang)=>{
      ctx.save(); ctx.beginPath(); ctx.rect(x,y,w,h); ctx.clip();
      ctx.strokeStyle = "rgba(5,7,10,0.52)"; ctx.lineWidth = 3; ctx.lineCap = "round";
      const step = w / Math.max(1, n);
      for(let i=0;i<n+2;i++){
        const sx = x + i*step;
        ctx.beginPath(); ctx.moveTo(sx, y+h); ctx.lineTo(sx + h*Math.tan(ang||0.5), y); ctx.stroke();
      }
      ctx.restore();
    };
    const bolt = (x,y)=>{
      ctx.fillStyle = ink; ctx.beginPath(); ctx.arc(x,y,4,0,6.2832); ctx.fill();
      ctx.fillStyle = metalHi; ctx.beginPath(); ctx.arc(x-1,y-1,1.5,0,6.2832); ctx.fill();
    };

    /* 枪托：粗黑边 + 镂空 + 两阶受光 */
    if(type !== "pistol"){
      poly([recvEnd-4, y0-34, stockEnd-8, y0-44, stockEnd+6, y0-34, stockEnd+6, y0+30,
            stockEnd-8, y0+40, recvEnd-4, y0+32], col);
      poly([recvEnd+4, y0-28, stockEnd-14, y0-36, stockEnd-14, y0-24, recvEnd+22, y0-20], hi, 4);
      ctx.fillStyle = ink; ctx.beginPath();
      if(ctx.roundRect) ctx.roundRect(stockEnd-88, y0-12, 54, 24, 8); else ctx.rect(stockEnd-88, y0-12, 54, 24);
      ctx.fill();
      rr(stockEnd-2, y0-40, 14, 78, 6, "#232b2f", 4);
    }

    /* 机匣 */
    rr(hgEnd-8, y0-38, recvEnd-hgEnd+10, 76, 10, col);
    rr(hgEnd-2, y0-32, recvEnd-hgEnd-6, 16, 5, hi, 3);               // 受光面
    ctx.fillStyle = lo; ctx.fillRect(hgEnd-2, y0+22, recvEnd-hgEnd+2, 10); // 暗面
    hatch(hgEnd+20, y0+18, recvEnd-hgEnd-44, 16, 5, 0.55);           // 排线阴影
    rr(hgEnd+24, y0-14, 50, 20, 4, "#0a0e11", 4);                    // 抛壳窗
    ctx.fillStyle = "#d9b35c"; ctx.fillRect(hgEnd+34, y0-7, 20, 7);  // 铜色弹壳
    ctx.fillStyle = ink; ctx.fillRect(hgEnd+72, y0-16, 22, 7);       // 拉机柄
    bolt(hgEnd+8, y0+30); bolt(recvEnd-12, y0+30);                   // 铆钉
    if(has("body")) rr(hgEnd+6, y0-46, recvEnd-hgEnd-18, 12, 4, lo, 4);

    /* 护木 + 散热孔 + 下挂 */
    rr(barrelEnd-4, y0-30, len*0.24+8, 60, 8, col);
    ctx.fillStyle = lo; ctx.fillRect(barrelEnd, y0+14, len*0.24, 14);
    ctx.fillStyle = ink;
    for(let i=0;i<4;i++) rr(barrelEnd+8+i*(len*0.05), y0-18, 12, 9, 3, "#0a0e11", 3);
    for(let x=barrelEnd+4; x<barrelEnd+len*0.24-4; x+=16){          // 顶部导轨齿
      ctx.fillStyle = ink; ctx.fillRect(x, y0-34, 9, 8);
    }
    if(has("underbarrel")) rr(barrelEnd+30, y0+24, 70, 22, 6, elC || metal, 4);

    /* 枪管 + 枪口装置 */
    rr(muzzle, y0-10, len*0.30, 20, 5, metal);
    ctx.fillStyle = metalHi; ctx.fillRect(muzzle+4, y0-8, len*0.30-12, 4);
    ctx.fillStyle = metalLo; ctx.fillRect(muzzle+4, y0+4, len*0.30-12, 5);
    if(has("muzzle") || type === "sniper"){
      rr(muzzle-26, y0-17, 30, 34, 6, "#2f383d", 5);
      ctx.fillStyle = ink;
      for(let i=0;i<3;i++) ctx.fillRect(muzzle-20, y0-10+i*9, 16, 4);
    } else {
      rr(muzzle-14, y0-14, 18, 28, 5, "#353e44", 5);
    }
    if(elC){
      ctx.save(); ctx.shadowColor = elC; ctx.shadowBlur = 12;
      ctx.fillStyle = elC;
      if(ctx.roundRect) ctx.beginPath(), ctx.roundRect(muzzle-24, y0-20, 6, 40, 3), ctx.fill();
      else ctx.fillRect(muzzle-24, y0-20, 6, 40);
      ctx.restore();
      ctx.fillStyle = elC; ctx.fillRect(hgEnd+26, y0-42, recvEnd-hgEnd-48, 5); // 能量条
    }

    /* 握把 + 扳机护圈 */
    poly([hgEnd+30, y0+34, hgEnd+78, y0+34, hgEnd+96, y0+136, hgEnd+42, y0+138], "#1d2428");
    hatch(hgEnd+44, y0+44, 46, 78, 4, -0.35);
    ctx.strokeStyle = ink; ctx.lineWidth = 5;
    ctx.beginPath(); ctx.arc(hgEnd+18, y0+46, 18, 0.15, Math.PI-0.2); ctx.stroke();

    /* 弹匣：斜角 + 侧棱高光 */
    const magLen = has("mag") ? 100 : 74;
    poly([hgEnd-6, y0+38, hgEnd+34, y0+38, hgEnd+48, y0+38+magLen, hgEnd+2, y0+38+magLen], lo);
    poly([hgEnd+2, y0+46, hgEnd+14, y0+46, hgEnd+24, y0+38+magLen-10, hgEnd+10, y0+38+magLen-10], col, 3);
    ctx.fillStyle = ink; ctx.fillRect(hgEnd-2, y0+38+magLen-2, 50, 8);

    /* 瞄具：大瞄准镜（类无主之地标志性大镜筒） */
    if(type === "sniper" || has("scope") || has("optic")){
      const big = type === "sniper" || has("scope");
      const sx = hgEnd + 26, sy = y0 - 70;
      rr(sx, sy, big ? 118 : 72, big ? 42 : 30, 12, "#2a3338", 5);
      rr(sx+8, sy+6, big ? 96 : 54, 9, 4, "#4b5a61", 3);
      ctx.fillStyle = "#1b2429"; ctx.fillRect(sx+28, sy+30, 16, 26); ctx.fillRect(sx+(big?84:48), sy+30, 16, 26);
      /* 物镜（朝左/枪口方向）：大镜片 + 青蓝反光 */
      const lr = big ? 30 : 20, lx = sx, ly = sy + (big ? 21 : 15);
      ctx.fillStyle = ink; ctx.beginPath(); ctx.arc(lx, ly, lr+7, 0, 6.2832); ctx.fill();
      ctx.fillStyle = "#b6d63e"; ctx.beginPath(); ctx.arc(lx, ly, lr+2, 0, 6.2832); ctx.fill();   // 亮黄绿镜框
      const lg = ctx.createRadialGradient(lx-6, ly-6, 2, lx, ly, lr);
      lg.addColorStop(0, "#9fe8ff"); lg.addColorStop(0.35, "#1f6f88"); lg.addColorStop(1, "#061018");
      ctx.fillStyle = lg; ctx.beginPath(); ctx.arc(lx, ly, lr, 0, 6.2832); ctx.fill();
      ctx.strokeStyle = "rgba(220,255,255,0.55)"; ctx.lineWidth = 4;
      ctx.beginPath(); ctx.arc(lx, ly, lr*0.72, 3.5, 5.1); ctx.stroke();
      ctx.fillStyle = ink; ctx.beginPath(); ctx.arc(lx+4, ly+4, lr*0.16, 0, 6.2832); ctx.fill();
      /* 目镜（朝右） */
      rr(sx+(big?108:64), sy+(big?8:4), 18, big ? 26 : 20, 6, "#1c2428", 4);
    } else {
      rr(hgEnd+44, y0-52, 30, 16, 5, "#1a2125", 4);
      ctx.fillStyle = "#7be0ff"; ctx.fillRect(hgEnd+52, y0-48, 6, 8);
    }

    /* 枪口火焰（粗描边星芒 + 光晕，muzzleT 驱动） */
    if((p.muzzleT||0) > 0){
      const fx = muzzle - 28, fy = y0;
      const flick = 0.75 + 0.25*Math.random();
      ctx.save();
      ctx.globalAlpha = Math.min(1, (p.muzzleT||0)/0.05) * flick;
      ctx.globalCompositeOperation = "lighter";
      const gl = ctx.createRadialGradient(fx, fy, 0, fx, fy, 120);
      gl.addColorStop(0, "rgba(255,236,170,0.75)"); gl.addColorStop(0.5, "rgba(255,150,50,0.28)"); gl.addColorStop(1, "rgba(255,120,30,0)");
      ctx.fillStyle = gl; ctx.beginPath(); ctx.arc(fx, fy, 120, 0, 6.2832); ctx.fill();
      ctx.globalCompositeOperation = "source-over";
      poly([fx+18, fy, fx-42, fy-34, fx-22, fy-6, fx-80, fy, fx-22, fy+6, fx-42, fy+34], "#ffd25a", 5);
      poly([fx+10, fy, fx-26, fy-12, fx-18, fy, fx-26, fy+12], "#fff3c4", 3);
      ctx.restore();
    }
    if(!skipHands){
      this._glove(ctx, hgEnd-24, y0+18, 1.0, -0.18);
      this._glove(ctx, hgEnd+72, y0+84, 1.05, 0.12);
    }
  },

  _glove(ctx, x, y, sc, rot){
    /* v0.43.0：手套也走卡通描边 —— 粗黑外轮廓 + 橄榄绿甲片 + 亮黄绿指节护条 */
    ctx.save();
    ctx.translate(x, y); ctx.rotate(rot||0); ctx.scale(sc||1, sc||1);
    const ink = "#05070a";
    ctx.fillStyle = ink;
    ctx.beginPath();
    if(ctx.roundRect) ctx.roundRect(-31, -23, 62, 48, 14); else ctx.rect(-31, -23, 62, 48);
    ctx.fill();
    ctx.fillStyle = "#4b5b30";
    ctx.beginPath();
    if(ctx.roundRect) ctx.roundRect(-26, -18, 52, 38, 11); else ctx.rect(-26, -18, 52, 38);
    ctx.fill();
    ctx.fillStyle = "#8ea653";                       // 手背受光块
    ctx.beginPath();
    if(ctx.roundRect) ctx.roundRect(-22, -15, 44, 14, 6); else ctx.rect(-22, -15, 44, 14);
    ctx.fill();
    ctx.fillStyle = "#d6e35a";                       // 指节护条
    ctx.beginPath();
    if(ctx.roundRect) ctx.roundRect(-18, -8, 36, 6, 3); else ctx.rect(-18, -8, 36, 6);
    ctx.fill();
    ctx.strokeStyle = ink; ctx.lineWidth = 3.2; ctx.lineCap = "round";
    for(let i=0;i<3;i++){ ctx.beginPath(); ctx.moveTo(-14+i*12, -2); ctx.lineTo(-14+i*12, 16); ctx.stroke(); }
    ctx.restore();
  },

  /* 空手：握战术匕首的前臂特写（跑刀状态也有模型，而不是一把凭空的长枪） */
  _meleeModel(ctx, p){
    ctx.save();
    // 前臂：从画布底边伸上来，握拳位置在 (10, -128)
    ctx.fillStyle = "#333f39";
    ctx.beginPath();
    ctx.moveTo(-14, -112); ctx.lineTo(78, -150); ctx.lineTo(196, 150); ctx.lineTo(74, 210);
    ctx.closePath(); ctx.fill();
    ctx.fillStyle = "rgba(255,255,255,0.05)";
    ctx.beginPath();
    ctx.moveTo(4, -120); ctx.lineTo(56, -140); ctx.lineTo(122, 70); ctx.lineTo(70, 92);
    ctx.closePath(); ctx.fill();
    // 袖口
    ctx.fillStyle = "#28322d";
    ctx.beginPath();
    ctx.moveTo(96, 40); ctx.lineTo(196, 150); ctx.lineTo(74, 210); ctx.lineTo(34, 110);
    ctx.closePath(); ctx.fill();

    // 刀柄（握拳处）
    ctx.fillStyle = "#1f2529";
    ctx.beginPath();
    ctx.moveTo(-16, -152); ctx.lineTo(46, -174); ctx.lineTo(68, -114); ctx.lineTo(2, -94);
    ctx.closePath(); ctx.fill();
    // 护手
    ctx.fillStyle = "#3a4448";
    ctx.beginPath();
    ctx.moveTo(-28, -160); ctx.lineTo(0, -172); ctx.lineTo(20, -124); ctx.lineTo(-10, -112);
    ctx.closePath(); ctx.fill();
    // 刀身（指向左上方）
    ctx.fillStyle = "#8894a0";
    ctx.beginPath();
    ctx.moveTo(-24, -162); ctx.lineTo(-168, -244); ctx.lineTo(-192, -232); ctx.lineTo(-40, -128);
    ctx.closePath(); ctx.fill();
    // 刀背高光
    ctx.fillStyle = "rgba(220,232,240,0.26)";
    ctx.beginPath();
    ctx.moveTo(-28, -164); ctx.lineTo(-164, -240); ctx.lineTo(-166, -230); ctx.lineTo(-34, -150);
    ctx.closePath(); ctx.fill();
    // 握拳
    this._glove(ctx, 6, -124, 1.0, -0.16);
    ctx.restore();
  },

  _crosshair(ctx, R, w, h){
    const p = R.player;
    const moving = Math.hypot(p.vx||0, p.vy||0);
    const spread = 6 + (p.fireCd>0 ? 4 : 0) + Math.min(7, moving*0.022);
    const cx = w/2, cy = h/2;
    ctx.strokeStyle = "rgba(232,240,234,0.85)";
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(cx-spread-7, cy); ctx.lineTo(cx-spread, cy);
    ctx.moveTo(cx+spread, cy);   ctx.lineTo(cx+spread+7, cy);
    ctx.moveTo(cx, cy-spread-7); ctx.lineTo(cx, cy-spread);
    ctx.moveTo(cx, cy+spread);   ctx.lineTo(cx, cy+spread+7);
    ctx.stroke();
    ctx.fillStyle = "rgba(232,240,234,0.9)";
    ctx.fillRect(cx-1, cy-1, 2, 2);
  },
};
