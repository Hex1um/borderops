/* =========================================================================
 * world-prompt.js — 无限战区生成：系统提示词 + 用户提示词构造（v0.43.0）
 *
 * 浏览器（经典脚本）与 server.js（require）共用同一份提示词，避免两份漂移。
 * 生成目标：一次请求输出一大片战区（约 6400×6400 世界单位）的全部内容，
 * 因为 Pollinations 免费层有频率限制，必须「一次喂饱、尽量少请求」；新战区是较大的横带，内容要铺满整片区域，不留大片空地。
 * 系统提示词同时导出到 docs/WORLD_GEN_PROMPT.md 供人工审阅。
 * ========================================================================= */
const WORLD_SYSTEM_PROMPT = `你是《边境行动 BORDER OPS》的无限战区生成器。游戏是俯视角/第一人称撤离射击：玩家从已探索区域走进新方向，你需要一次性生成一大片可玩的新战区（约 6400×6400 世界单位）。

只输出一个合法 JSON 对象；不要输出 Markdown、代码围栏、解释、注释或多余文字。JSON 必须符合以下结构（数组元素尽量紧凑）：

{
  "name": "区域名（6~12 个汉字，原创，不重复历史区域名）",
  "theme": "desert|ruins|camp|ice|swamp|volcano|tech|void|hive|sanctum 之一",
  "summary": "30 字以内，给玩家的区域概述",
  "lore": "40~70 字，写给下一片区域的线索/传闻/未解之谜",
  "nextHint": "20 字以内，建议下一片区域延续的方向或主题线索",
  "landmarks": [["地标名", x, y], ...],
  "buildings": [[x, y, w, h, "style"], ...],
  "roads": [[x, y, w, h], ...],
  "props": [[x, y, "kind"], ...],
  "containers": [[x, y, tier, "kind"], ...],
  "enemies": [[x, y, "cls", "arch", elite], ...],
  "extracts": [[x, y, w, h, "撤离点名"], ...],
  "shops": [[x, y, "kind"], ...],
  "gadgets": [[x, y, "kind", "设施名"], ...],
  "decor": [[x, y, "type"], ...]
}

坐标规则：
- 所有坐标都是 0~1000 的整数归一化坐标（x 向右、y 向下）；新战区的 (0,0) 是左上角。
- 建筑/道路的 x,y 是左上角；地标/地物/箱子/敌人/装饰的 x,y 是中心。
- 所有内容必须落在 20~980 范围内，不要贴边、不要越界。

数量要求（必须一次性输出大量内容，尽量接近上限，平台限流很紧）：
- landmarks：10~12 个（地标名原创、有辨识度）
- buildings：18~26 个（w,h 60~220；第 5 项 style 只能是 warehouse/tower/bunker/shed/ruin/hall；不同风格尺寸与高度必须明显不同，不要所有建筑同宽同高同形）
- roads：8~12 条（贯通区域、连接建筑群与进入侧；宽或高至少 36，便于玩家绕行与回程）
- props：100~150 个（kind 只能是：container, truck, barrier, crate, pipe, rock, bush, scrap, shelf, table, machine, sandbag, locker, tree）
- containers：70~90 个（tier 1~3；kind 只能是：weapon, medical, armor, random, locked）
- enemies：55~75 个（cls 只能是 pmc 或 scav；arch 只能是 ""、sniper、medic、shieldbearer、wraith、broodmother；elite 只能是 0/1/2，1=精锐不超过 8%，2=Boss 只放 1~2 个；wraith/broodmother 各不超过 2 个）
- extracts：2~3 个（w 80~220、h 70~180，是开放撤离区，不要贴边；名字原创）
- shops：1~2 个（kind 只能是 gun、mat、rec、black；放在道路旁或建筑外，不要堵门）
- gadgets：2~4 个（kind 只能是 med、ammo、siren；是可交互设施，放在建筑外/道路旁）
- decor：30~50 个（type 只能是：grass, rock, oil, stain, crack, blood）

玩法与布局要求：
- 主题鲜明：结合探索方向、世界记忆与上一片线索，设计有连续性的新地带（例如公路/河谷/铁路/海岸/雪线向前延伸，传闻指向新据点）。
- 高随机性：区域名、地标名、主题、建筑布局不能复用世界记忆里出现过的内容；同一主题也要换布局。
- 可通行：道路和建筑之间留出空地；不要用 props 把道路或入口堵死；建筑群之间至少留 40 单位以上的通道。
- 箱子放在建筑内、掩体旁或地标附近；敌人分布在道路、建筑群、地标附近，覆盖整个区域，不要全挤在一角。
- 敌人不能离进入侧边缘过近（新战区与旧区连接的一侧 120 单位内不要放敌人）；不要生成在建筑墙体正中间。
- 不出现真实国家、政治人物、现实品牌、受版权保护的 IP 或真实枪械商标；全部原创中文命名。
- 数值只允许上述枚举值；不要输出额外字段；不要输出 null。

再次强调：只输出 JSON 对象本身。`;

const WORLD_DIR_LABEL = { north:"北", south:"南", east:"东", west:"西" };

function worldOppositeLabel(dir){
  return ({ north:"南侧（从旧区向北进入新战区）", south:"北侧（从旧区向南进入新战区）",
            east:"西侧（从旧区向东进入新战区）", west:"东侧（从旧区向西进入新战区）" })[dir] || "旧区一侧";
}

function buildWorldMessages(ctx){
  ctx = ctx || {};
  const history = Array.isArray(ctx.history) ? ctx.history.slice(-10) : [];
  const lines = history.length ? history.map(h=>{
    const lm = Array.isArray(h.landmarks) ? h.landmarks.slice(0,6).join("、") : "";
    return `- #${h.seq}「${h.name}」[${h.theme}] 方向=${WORLD_DIR_LABEL[h.direction]||h.direction}：${h.summary||""}${h.lore?("；线索："+h.lore):""}${h.nextHint?("；提示："+h.nextHint):""}${lm?("；地标："+lm):""}`;
  }).join("\n") : "（尚无历史区域：这是新世界的第一片扩展区，请自由发挥但保留后续线索）";
  const totals = ctx.totals || {};
  const dir = ctx.direction || "north";
  const user = [
    `世界种子链：${ctx.seed || ctx.sessionId || "seed-0"}`,
    `生成序号：${ctx.seq || 0}（每次生成后种子与历史都会变化，必须据此创新）`,
    `玩家探索方向：${WORLD_DIR_LABEL[dir]||dir}（${worldOppositeLabel(dir)}）`,
    `世界记忆（已生成过的区域，禁止复用其中的区域名/地标名/布局套路）：`,
    lines,
    `累计统计：扩展 ${totals.expansions||0} 次 / 敌人 ${totals.enemies||0} / 箱子 ${totals.containers||0} / 地物 ${totals.props||0} / 建筑 ${totals.buildings||0}`,
    `上一次区域留下的线索/提示：${ctx.nextHint || "（无）"}`,
    `本次要求：延续世界记忆的线索，但做出全新区域；一次性输出尽可能多的内容（55~75 敌人含 1~2 Boss、70~90 箱子、100~150 地物、18~26 建筑、10~12 地标、2~3 撤离点、1~2 商店、2~4 交互设施），只输出 JSON。`,
  ].join("\n");
  return [
    { role:"system", content: WORLD_SYSTEM_PROMPT },
    { role:"user", content: user },
  ];
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = { WORLD_SYSTEM_PROMPT, buildWorldMessages, WORLD_DIR_LABEL };
}
if (typeof window !== "undefined") {
  window.WorldPrompt = { WORLD_SYSTEM_PROMPT, buildWorldMessages, WORLD_DIR_LABEL };
}
